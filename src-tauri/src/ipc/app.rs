//! 应用级命令：版本信息、系统主题、外部链接、剪贴板、编辑器命令、当前文档上下文。
//!
//! 这一层只做参数校验与转发，业务逻辑都在 core/ 与 platform/ 里。

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, Theme, WebviewWindow, WebviewWindowBuilder, WebviewUrl};
use tauri_plugin_opener::OpenerExt;

use crate::core::paths;
use crate::error::{AppError, Result};
use crate::state::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
  pub version: String,
  pub platform: String,
  /// 保留字段：前端契约里叫 electron，用来展示外壳版本
  pub electron: String,
  pub user_data: String,
}

#[tauri::command]
pub fn app_info(app: AppHandle, state: State<'_, AppState>) -> AppInfo {
  AppInfo {
    version: app.package_info().version.to_string(),
    platform: "win32".to_string(),
    electron: tauri::VERSION.to_string(),
    user_data: state.data_dir.to_string_lossy().to_string(),
  }
}

/// 前端往终端里打日志。
///
/// WebView 的 console 在 `tauri dev` 终端里是看不到的，覆盖层这种「热键按了却没反应」
/// 的问题就完全无从下手。需要诊断的少数位置（目前只有覆盖层初始化链）通过这里
/// 把进度打到 Rust 的 stderr，和 `[capture] ...` 那些行出现在同一个终端里。
#[tauri::command]
pub fn app_log(message: String) {
  eprintln!("[web] {message}");
  // 诊断：同时写入 capture.log，便于离线排查（dev 终端日志看不到时）
  use std::io::Write as _;
  if let Some(appdata) = std::env::var_os("APPDATA") {
    let path = std::path::PathBuf::from(appdata)
      .join("com.miao.m")
      .join("capture.log");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
      let _ = writeln!(f, "web: {message}");
    }
  }
}

#[tauri::command]
pub fn app_native_theme(window: WebviewWindow) -> bool {
  matches!(window.theme(), Ok(Theme::Dark))
}

#[tauri::command]
pub async fn app_open_external(app: AppHandle, url: String) -> Result<bool> {
  if !url.starts_with("http://") && !url.starts_with("https://") && !url.starts_with("ms-settings:") {
    return Ok(false);
  }
  app
    .opener()
    .open_url(url, None::<&str>)
    .map_err(|error| AppError::new(format!("打开链接失败：{error}")))?;
  Ok(true)
}

#[tauri::command]
pub async fn app_default_apps(app: AppHandle) -> Result<bool> {
  app
    .opener()
    .open_url("ms-settings:defaultapps", None::<&str>)
    .map_err(|error| AppError::new(format!("打开系统设置失败：{error}")))?;
  Ok(true)
}

#[tauri::command]
pub fn app_take_open_file(state: State<'_, AppState>) -> Option<String> {
  state
    .launch_file
    .lock()
    .ok()
    .and_then(|mut guard| guard.take())
}

#[tauri::command]
pub fn settings_get(state: State<'_, AppState>) -> serde_json::Value {
  state.read_settings()
}

#[tauri::command]
pub fn settings_set(
  app: AppHandle,
  state: State<'_, AppState>,
  patch: serde_json::Value,
) -> Result<serde_json::Value> {
  let next = state.patch_settings(&patch)?;
  // 改键后立刻重新注册，不然要重启才生效
  if patch.get("captureShortcut").is_some() {
    crate::apply_capture_shortcut(&app);
  }
  Ok(next)
}

#[tauri::command]
pub async fn app_open_folder_new_window(app: AppHandle, folder: String) -> Result<bool> {
  let folder = paths::guard(&folder)?.to_string_lossy().to_string();
  let label = format!(
    "win-{}",
    std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .map(|value| value.as_millis())
      .unwrap_or(0)
  );
  let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("index.html".into()))
    .title("M")
    .inner_size(1180.0, 780.0)
    .min_inner_size(880.0, 560.0)
    .decorations(false)
    .background_color(tauri::window::Color(15, 15, 14, 255))
    .additional_browser_args(crate::WEBVIEW_BROWSER_ARGS)
    .build()
    .map_err(|error| AppError::new(format!("新建窗口失败：{error}")))?;
  let _ = window.emit("app:open-folder", folder);
  Ok(true)
}

#[tauri::command]
pub fn clipboard_read_text() -> Result<String> {
  let mut clipboard =
    arboard::Clipboard::new().map_err(|error| AppError::new(format!("读取剪贴板失败：{error}")))?;
  Ok(clipboard.get_text().unwrap_or_default())
}

#[tauri::command]
pub fn clipboard_write_text(text: String) -> Result<bool> {
  let mut clipboard =
    arboard::Clipboard::new().map_err(|error| AppError::new(format!("写入剪贴板失败：{error}")))?;
  clipboard
    .set_text(text)
    .map_err(|error| AppError::new(format!("写入剪贴板失败：{error}")))?;
  Ok(true)
}

/// 右键菜单里的剪切/复制/粘贴/全选：走页面自己的编辑命令，比 execCommand 之外的路径更稳
#[tauri::command]
pub fn editor_role(window: WebviewWindow, role: String) -> Result<bool> {
  let script = match role.as_str() {
    "cut" => "document.execCommand('cut')",
    "copy" => "document.execCommand('copy')",
    "paste" => "document.execCommand('paste')",
    "selectAll" => "document.execCommand('selectAll')",
    "undo" => "document.execCommand('undo')",
    "redo" => "document.execCommand('redo')",
    _ => return Ok(false),
  };
  #[cfg(windows)]
  {
    crate::platform::webview2::run_script(&window, script)?;
    Ok(true)
  }
  #[cfg(not(windows))]
  {
    let _ = (window, script);
    Ok(false)
  }
}

/// 渲染层是否握着「原生选区表达不了」的精确选区（跨进代码块的情况）
#[tauri::command]
pub fn editor_copy_state(state: State<'_, AppState>, window: WebviewWindow, has: bool) {
  if let Ok(mut guard) = state.copy_state.lock() {
    guard.insert(window.label().to_string(), has);
  }
}

/// 正文右键由页面自己画菜单，让开系统菜单这一次
#[tauri::command]
pub fn editor_claim_context(state: State<'_, AppState>) {
  if let Ok(mut guard) = state.skip_context_menu.lock() {
    *guard = *guard + 1;
  }
}

/// 当前文档路径：截图落地时用它决定图片目录
#[tauri::command]
pub fn capture_set_context(state: State<'_, AppState>, doc_path: Option<String>) -> bool {
  if let Ok(mut guard) = state.doc_path.lock() {
    *guard = doc_path.filter(|value| !value.trim().is_empty());
  }
  true
}

/// 把窗口重新拉回前台（截图/贴图结束后用）
pub fn focus_main(app: &AppHandle) {
  if let Some(window) = app.get_webview_window("main") {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
  }
}
