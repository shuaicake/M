//! M 的 Rust 外壳。分层：ipc（只做转发）→ core/platform（业务与系统调用）。

mod capture;
mod core;
mod error;
mod ipc;
mod platform;
mod state;

pub use error::{AppError, Result};

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Emitter, Manager, WindowEvent};

use crate::core::{kinds, paths, settings};

/// 所有 WebView 窗口必须共用的 WebView2 启动参数（与 tauri.conf.json 主窗口保持一致）。
///
/// WebView2 的硬性限制：同一个 user data 目录下，不同 CoreWebView2EnvironmentOptions
/// 的多个环境不能并存 —— 后创建的环境会直接失败并报 0x8007139F（ERROR_INVALID_STATE）。
/// 主窗口在 tauri.conf.json 里带了这组参数，所以运行时用 WebviewWindowBuilder 建的
/// 窗口（贴图、长截图工具条、录屏条、新窗口、导出 viewer）都必须带上完全相同的参数。
pub(crate) const WEBVIEW_BROWSER_ARGS: &str =
  "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion --force-renderer-accessibility";
use crate::state::AppState;

/// 最近一次窗口尺寸变化的时间刻度，用来做 500ms 防抖写盘
static BOUNDS_TICK: AtomicU64 = AtomicU64::new(0);

/// 从命令行参数里挑出要打开的文件（资源管理器双击 / 「打开方式」都走这条路）
fn openable_arg(args: &[String]) -> Option<String> {
  for arg in args.iter().skip(1) {
    if arg.is_empty() || arg.starts_with('-') || arg == "." {
      continue;
    }
    let name = std::path::Path::new(arg)
      .file_name()
      .map(|value| value.to_string_lossy().to_string())
      .unwrap_or_default();
    if !kinds::is_openable(&name) {
      continue;
    }
    let path = std::path::PathBuf::from(arg);
    if path.is_file() {
      return Some(paths::to_slash(&path));
    }
  }
  None
}

fn restore_main_window(app: &tauri::App) {
  let state = app.state::<AppState>();
  let current = state.read_settings();
  let window = match app.get_webview_window("main") {
    Some(window) => window,
    None => return,
  };
  let bounds = match current.get("windowBounds") {
    Some(value) if value.is_object() => value,
    _ => return,
  };
  let width = bounds
    .get("width")
    .and_then(|value| value.as_f64())
    .unwrap_or(1320.0)
    .max(980.0);
  let height = bounds
    .get("height")
    .and_then(|value| value.as_f64())
    .unwrap_or(860.0)
    .max(640.0);
  let _ = window.set_size(tauri::LogicalSize::new(width, height));
  if let (Some(x), Some(y)) = (
    bounds.get("x").and_then(|value| value.as_f64()),
    bounds.get("y").and_then(|value| value.as_f64()),
  ) {
    let _ = window.set_position(tauri::LogicalPosition::new(x, y));
  }
}

fn persist_bounds(window: &tauri::Window) {
  if window.is_maximized().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
    return;
  }
  let app = window.app_handle();
  let state = app.state::<AppState>();
  let scale = window.scale_factor().unwrap_or(1.0);
  let (position, size) = match (window.outer_position(), window.inner_size()) {
    (Ok(position), Ok(size)) => (position, size),
    _ => return,
  };
  let payload = serde_json::json!({
    "windowBounds": {
      "x": (position.x as f64 / scale).round(),
      "y": (position.y as f64 / scale).round(),
      "width": (size.width as f64 / scale).round(),
      "height": (size.height as f64 / scale).round(),
    }
  });
  let _ = state.patch_settings(&payload);
}

fn schedule_persist_bounds(window: tauri::Window) {
  let tick = BOUNDS_TICK.fetch_add(1, Ordering::SeqCst) + 1;
  std::thread::spawn(move || {
    std::thread::sleep(Duration::from_millis(500));
    if BOUNDS_TICK.load(Ordering::SeqCst) == tick {
      persist_bounds(&window);
    }
  });
}

/// Electron 的 accelerator 写法 → Tauri 的写法（`CommandOrControl` → `CmdOrCtrl`）
fn translate_accel(input: &str) -> String {
  input
    .split('+')
    .map(|part| {
      let lower = part.trim().to_lowercase();
      match lower.as_str() {
        "commandorcontrol" | "cmdorctrl" | "commandorctrl" | "controlorcommand" => {
          "CmdOrCtrl".to_string()
        }
        "command" | "cmd" => "Cmd".to_string(),
        "control" | "ctrl" => "Ctrl".to_string(),
        "alt" | "option" => "Alt".to_string(),
        "shift" => "Shift".to_string(),
        "super" | "meta" | "win" => "Super".to_string(),
        other => other.to_uppercase(),
      }
    })
    .collect::<Vec<_>>()
    .join("+")
}

/// 按设置注册截图全局快捷键（设置里改键后重新调用）
pub fn apply_capture_shortcut(app: &tauri::AppHandle) {
  use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

  let state = app.state::<AppState>();
  let current = state.read_settings();
  let accelerator =
    settings::get_str(&current, "captureShortcut").unwrap_or_else(|| "CommandOrControl+Q".into());
  let manager = app.global_shortcut();
  let _ = manager.unregister_all();
  let translated = translate_accel(&accelerator);
  let shortcut = match translated.parse::<Shortcut>() {
    Ok(shortcut) => shortcut,
    Err(error) => {
      eprintln!("[m] 截图热键「{accelerator}」解析失败（转成 {translated}）：{error}");
      return;
    }
  };
  if let Err(error) = manager.on_shortcut(shortcut, |app, _shortcut, event| {
    if event.state() == ShortcutState::Pressed {
      // 诊断「冻结时刻」：热键回调触发的时刻（和 capture_start enter 的时间差
      // 就是回调→抓屏之间的调度延迟）
      capture::dbg_log("hotkey pressed");
      let handle = app.clone();
      tauri::async_runtime::spawn(async move {
        if let Err(error) = capture::capture_start(handle).await {
          eprintln!("[m] 截图启动失败：{error}");
        }
      });
    }
  }) {
    // 注册失败以前是静默忽略的，表现就是「热键按了没反应」，只能靠猜
    eprintln!("[m] 截图热键「{translated}」注册失败（可能被其他程序占用）：{error}");
  }
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
  let open = MenuItem::with_id(app, "open", "打开 M", true, None::<&str>)?;
  let new_window = MenuItem::with_id(app, "new", "新建窗口", true, None::<&str>)?;
  let capture = MenuItem::with_id(app, "capture", "截图", true, None::<&str>)?;
  let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
  let menu = Menu::with_items(
    app,
    &[
      &open,
      &new_window,
      &capture,
      &PredefinedMenuItem::separator(app)?,
      &quit,
    ],
  )?;

  let mut builder = TrayIconBuilder::with_id("main")
    .tooltip("M")
    .menu(&menu)
    .show_menu_on_left_click(false)
    .on_menu_event(|app, event| match event.id.as_ref() {
      "open" => ipc::app::focus_main(app),
      "new" => {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
          let _ = ipc::window::window_new(handle).await;
        });
      }
      "capture" => {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
          if let Err(error) = capture::capture_start(handle).await {
            eprintln!("[m] 截图启动失败：{error}");
          }
        });
      }
      "quit" => app.exit(0),
      _ => {}
    });
  if let Some(icon) = app.default_window_icon() {
    builder = builder.icon(icon.clone());
  }
  builder.build(app)?;
  Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  // 记录 panic（0xCFFFFFFF 这类退出多半是 panic=abort 或 abort 引起）。
  // 默认 hook 会打到 stderr，但 GUI 启动或管道被接管时看不到；这里再落一份到
  // %APPDATA%\com.miao.m\last-panic.log，下次崩溃可以直接查。
  let default_hook = std::panic::take_hook();
  std::panic::set_hook(Box::new(move |info| {
    default_hook(info);
    // "panic in a function that cannot unwind" 不会打印调用栈，这里主动抓一份
    let text = format!("{info}\n{}", std::backtrace::Backtrace::force_capture());
    // 不依赖 tauri 的 path API（hook 可能在 tauri 初始化前就触发）
    if let Some(appdata) = std::env::var_os("APPDATA") {
      let dir = std::path::PathBuf::from(appdata).join("com.miao.m");
      let _ = std::fs::create_dir_all(&dir);
      let _ = std::fs::write(dir.join("last-panic.log"), text);
    }
  }));
  tauri::Builder::default()
    .on_menu_event(|app, event| {
      let id = event.id.as_ref();
      if let Some(rest) = id.strip_prefix("pinact:") {
        if let Some((pin_id, action)) = rest.split_once(':') {
          if let Some(win) = app.get_webview_window(pin_id) {
            let _ = win.emit("pin:action", serde_json::json!({ "action": action }));
          }
        }
      }
    })
    .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
      let state = app.state::<AppState>();
      if let Some(file) = openable_arg(&argv) {
        match app.get_webview_window("main") {
          Some(window) => {
            let _ = window.emit("app:open-file", file);
          }
          None => {
            if let Ok(mut guard) = state.launch_file.lock() {
              *guard = Some(file);
            }
          }
        }
      }
      ipc::app::focus_main(app);
    }))
    .plugin(tauri_plugin_opener::init())
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_global_shortcut::Builder::new().build())
    .setup(|app| {
      let handle = app.handle().clone();
      let data_dir = handle
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法定位应用数据目录：{error}"))?;
      std::fs::create_dir_all(&data_dir)?;
      let state = AppState::new(data_dir);
      let args: Vec<String> = std::env::args().collect();
      if let Some(file) = openable_arg(&args) {
        if let Ok(mut guard) = state.launch_file.lock() {
          *guard = Some(file);
        }
      }
      // 启动即落一份设置，确保首启就有文件可读
      let _ = settings::save_atomic(&state.settings_path(), &state.read_settings());
      app.manage(state);
      restore_main_window(app);
      setup_tray(app)?;
      apply_capture_shortcut(app.handle());
      // 截图覆盖层的预热改由前端首屏就绪后调用 `capture_warm` 触发（见 capture/mod.rs）：
      // 建第二个 WebView2 窗口要在主线程完成，启动瞬间做会拖慢页面加载和首个文档的
      // 编辑器初始化。
      // 主线程看门狗：每 300ms 往主线程投一个「ping」任务，若超过 2s 没回来
      // （= 主线程被卡住），打一行日志带上时间。AppHang（0xCFFFFFFF）时能定位
      // 到卡住的时刻；正常运行时只是每 300ms 一次的空任务，开销可忽略。
      {
        let handle = app.handle().clone();
        std::thread::spawn(move || {
          let mut last_ok = std::time::Instant::now();
          loop {
            std::thread::sleep(std::time::Duration::from_millis(300));
            let sent = std::time::Instant::now();
            let h = handle.clone();
            let (tx, rx) = std::sync::mpsc::channel::<()>();
            let _ = h.run_on_main_thread(move || {
              let _ = tx.send(());
            });
            match rx.recv_timeout(std::time::Duration::from_millis(2000)) {
              Ok(()) => {
                last_ok = sent;
              }
              Err(_) => {
                let stalled = last_ok.elapsed().as_secs_f64() * 1000.0;
                let line = format!(
                  "[watchdog] 主线程无响应 {:.1}s（累积卡住）\n",
                  stalled
                );
                eprintln!("{line}");
                // 同时落盘，重启后仍然能看到（AppHang 后终端会丢）
                if let Some(appdata) = std::env::var_os("APPDATA") {
                  let path = std::path::PathBuf::from(appdata)
                    .join("com.miao.m")
                    .join("watchdog.log");
                  use std::io::Write as _;
                  if let Ok(mut f) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&path)
                  {
                    let _ = f.write_all(line.as_bytes());
                  }
                }
              }
            }
          }
        });
      }
      Ok(())
    })
    .on_window_event(|window, event| match event {
      WindowEvent::CloseRequested { api, .. } => {
        if window.label() == "main" {
          // 主窗口关闭 = 收进托盘，真正退出走托盘菜单
          api.prevent_close();
          let _ = window.hide();
        }
      }
      WindowEvent::Resized(_) => {
        if window.label() == "main" {
          ipc::window::notify_maximized(window);
          schedule_persist_bounds(window.clone());
        }
      }
      WindowEvent::Moved(_) => {
        if window.label() == "main" {
          schedule_persist_bounds(window.clone());
        }
      }
      _ => {}
    })
    .invoke_handler(tauri::generate_handler![
      ipc::app::app_info,
      ipc::app::app_log,
      ipc::app::app_native_theme,
      ipc::app::app_open_external,
      ipc::app::app_default_apps,
      ipc::app::app_take_open_file,
      ipc::app::app_open_folder_new_window,
      ipc::app::settings_get,
      ipc::app::settings_set,
      ipc::app::clipboard_read_text,
      ipc::app::clipboard_write_text,
      ipc::app::editor_role,
      ipc::app::editor_copy_state,
      ipc::app::editor_claim_context,
      ipc::app::capture_set_context,
      ipc::window::window_minimize,
      ipc::window::window_maximize,
      ipc::window::window_is_maximized,
      ipc::window::window_close,
      ipc::window::window_new,
      ipc::dialog::dialog_open_folder,
      ipc::dialog::dialog_open_file,
      ipc::dialog::dialog_save_as,
      ipc::dialog::dialog_pick_dir,
      ipc::fs::fs_read_tree,
      ipc::fs::fs_read_file,
      ipc::fs::fs_image_info,
      ipc::fs::fs_video_info,
      ipc::fs::fs_write_file,
      ipc::fs::fs_create_file,
      ipc::fs::fs_create_folder,
      ipc::fs::fs_rename,
      ipc::fs::fs_remove,
      ipc::fs::fs_exists,
      ipc::fs::fs_stat,
      ipc::fs::fs_show_in_folder,
      ipc::fs::fs_open_path,
      ipc::fs::fs_save_image,
      ipc::fs::fs_read_base64,
      ipc::fs::fs_search,
      ipc::fs::fs_watch,
      ipc::fs::file_is_inside,
      ipc::fs::file_path_for_doc,
      ipc::export::export_pdf,
      ipc::export::export_pdf_window,
      ipc::export::export_take,
      ipc::export::export_ready,
      ipc::export::export_write_text,
      ipc::export::export_write_base64,
      capture::capture_start,
      capture::capture_session,
      capture::capture_warm,
      capture::capture_frame_raw,
      capture::capture_cursor_pos,
      capture::capture_ready,
      capture::capture_refresh,
      capture::capture_close,
      capture::capture_peek,
      capture::capture_unpeek,
      capture::capture_save,
      capture::capture_save_as,
      capture::capture_save_to,
      capture::capture_default_save_dir,
      capture::capture_copy,
      capture::capture_prepare_copy,
      capture::capture_paste,
      capture::capture_ocr,
      capture::capture_ocr_detail,
      capture::capture_element,
      capture::capture_regions,
      capture::capture_regions_add,
      capture::capture_insert_text,
      capture::capture_pin,
      capture::pin_get,
      capture::pin_current,
      capture::pin_self_id,
      capture::pin_close,
      capture::pin_set_image,
      capture::pin_move,
      capture::pin_zoom,
      capture::pin_resize,
      capture::pin_set_top,
      capture::pin_ready,
      capture::pin_set_through,
      capture::pin_menu,
      capture::capture_history,
      capture::capture_history_add,
      capture::capture_history_snapshot,
      capture::capture_history_get,
      capture::capture_history_copy,
      capture::capture_history_save,
      capture::capture_history_remove,
      capture::capture_history_pin,
      capture::record::capture_record_start,
      capture::record::capture_record_info,
      capture::record::capture_record_audio,
      capture::record::capture_record_pass,
      capture::record::capture_toolbar_move,
      capture::record::capture_toolbar_position,
      capture::record::capture_record_save,
      capture::record::capture_record_close,
      capture::record::capture_record_demo_start,
      capture::record::capture_record_demo_stop,
      capture::scroll::capture_scroll_start,
      capture::scroll::capture_scroll_tick,
      capture::scroll::capture_scroll_finish,
      capture::scroll::capture_scroll_cancel,
      capture::scroll::capture_scroll_notify,
      capture::scroll::capture_scroll_auto,
      capture::scroll::capture_scroll_pause,
      capture::scroll::capture_scroll_set_pass,
      capture::scroll::capture_scroll_window_open,
      capture::scroll::capture_scroll_window_resize,
      capture::scroll::capture_scroll_shift,
      capture::scroll::capture_scroll_refocus,
      capture::scroll::capture_scroll_peek_image,
      capture::scroll::capture_scroll_mask_open,
      capture::scroll::capture_scroll_mask_info,
      capture::scroll::capture_scroll_preview_open,

      capture::scroll::capture_scroll_window_close,
      capture::scroll::capture_scroll_trim,
      capture::scroll::capture_scroll_meta,
      capture::scroll::capture_scroll_take_finished,
      capture::scroll::capture_scroll_axis,
      capture::scroll::capture_scroll_wheel,
    ])
    .run(tauri::generate_context!())
    .expect("M 启动失败");
}
