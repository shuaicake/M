//! 录屏：参数会话、控制条窗口、成品落盘、输入回显开关。
//!
//! 抓帧与编码留在渲染层（WebView2 的 `getDisplayMedia` + `MediaRecorder`），
//! 主进程负责它擅长的部分：窗口创建、坐标、落盘、输入钩子。
//! 这样「选区域 → canvas 裁切合成 → 编码」这条已有链路不用推倒重来。

use std::sync::Mutex;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;
use serde_json::Value;
use tauri::{State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::core::{image_store, paths};
use crate::error::{AppError, Result};
use crate::state::AppState;

#[derive(Default)]
pub struct RecordState {
  /// 本次录制的区域参数（来自截图覆盖层的框选）
  pub params: Mutex<Option<Value>>,
  pub window: Mutex<Option<WebviewWindow>>,
  /// 是否把系统声音送进这次录制
  pub audio: Mutex<bool>,
  pub demo: Mutex<bool>,
}

/// 必须 async：这里要建录屏控制条窗口，sync 命令跑在主线程上会在
/// `WebviewWindowBuilder::build()` 里卡死（同上长截图工具条 / 贴图窗口）。
#[tauri::command]
pub async fn capture_record_start(
  app: tauri::AppHandle,
  state: State<'_, AppState>,
  payload: Value,
) -> Result<bool> {
  if let Ok(mut guard) = state.capture.record.params.lock() {
    *guard = Some(payload.clone());
  }
  if let Ok(mut guard) = state.capture.record.audio.lock() {
    *guard = payload
      .get("audio")
      .and_then(Value::as_bool)
      .unwrap_or(false);
  }
  // 上一根控制条还在就先关掉，避免飘两个
  if let Ok(mut guard) = state.capture.record.window.lock() {
    if let Some(old) = guard.take() {
      let _ = old.close();
    }
  }

  let x = payload.get("x").and_then(Value::as_f64).unwrap_or(120.0);
  let y = payload.get("y").and_then(Value::as_f64).unwrap_or(120.0);
  let width = payload
    .get("width")
    .and_then(Value::as_f64)
    .unwrap_or(1280.0);
  let height = payload
    .get("height")
    .and_then(Value::as_f64)
    .unwrap_or(720.0);

  // 控制条贴在选区右下角内侧，跟着录制区域走，不挡画面主体
  const BAR_W: f64 = 372.0;
  const BAR_H: f64 = 56.0;
  let bar_x = (x + width - BAR_W - 24.0).max(0.0);
  let bar_y = (y + height - BAR_H - 24.0).max(0.0);

  let window = WebviewWindowBuilder::new(&app, "record", WebviewUrl::App("pages/record.html".into()))
    .title("M 录屏")
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .position(bar_x, bar_y)
    .inner_size(BAR_W, BAR_H)
    .additional_browser_args(crate::WEBVIEW_BROWSER_ARGS)
    .build()
    .map_err(|error| AppError::new(format!("创建录制控制条失败：{error}")))?;

  if let Ok(mut guard) = state.capture.record.window.lock() {
    *guard = Some(window);
  }
  Ok(true)
}

#[tauri::command]
pub fn capture_record_info(state: State<'_, AppState>) -> Option<Value> {
  state
    .capture
    .record
    .params
    .lock()
    .ok()
    .and_then(|guard| guard.clone())
}

#[tauri::command]
pub fn capture_record_audio(state: State<'_, AppState>, on: bool) -> bool {
  if let Ok(mut guard) = state.capture.record.audio.lock() {
    *guard = on;
  }
  true
}

/// 录屏条要透出鼠标，免得挡住正在录的画面
#[tauri::command]
pub fn capture_record_pass(window: WebviewWindow, pass: bool) {
  let _ = window.set_ignore_cursor_events(pass);
}

/// 拖动工具条窗口到屏幕上的某个位置（物理像素）。
/// 录屏条、长截图条都用它做「按住抓手拖动」。
#[tauri::command]
pub fn capture_toolbar_move(
  window: WebviewWindow,
  app: tauri::AppHandle,
  x: f64,
  y: f64,
) -> Result<bool> {
  use tauri::Manager;
  let label = window.label().to_string();
  let target = app
    .get_webview_window(&label)
    .ok_or_else(|| AppError::new("找不到工具条窗口"))?;
  target
    .set_position(tauri::PhysicalPosition::new(x, y))
    .map_err(|error| AppError::new(format!("移动工具条失败：{error}")))?;
  Ok(true)
}

/// 读取工具条窗口当前位置（物理像素）。
#[tauri::command]
pub fn capture_toolbar_position(window: WebviewWindow) -> Result<Value> {
  let position = window
    .outer_position()
    .map_err(|error| AppError::new(format!("读取工具条位置失败：{error}")))?;
  Ok(serde_json::json!({ "x": position.x, "y": position.y }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveVideo {
  /// webm | gif
  pub kind: String,
  pub base64: String,
}

#[tauri::command]
pub fn capture_record_save(
  state: State<'_, AppState>,
  payload: SaveVideo,
) -> Result<String> {
  let bytes = STANDARD
    .decode(payload.base64.trim())
    .map_err(|_| AppError::new("录制数据解码失败"))?;
  if bytes.is_empty() {
    return Err(AppError::new("没有录到内容"));
  }
  let is_gif = payload.kind == "gif";
  let dir = if is_gif {
    image_store::pictures_dir()
  } else {
    image_store::videos_dir()
  };
  std::fs::create_dir_all(&dir)?;
  let stamp = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|value| value.as_millis())
    .unwrap_or(0);
  let target = dir.join(format!(
    "M-录制-{stamp}.{}",
    if is_gif { "gif" } else { "webm" }
  ));
  std::fs::write(&target, bytes)?;
  if let Ok(mut guard) = state.capture.record.params.lock() {
    *guard = None;
  }
  Ok(paths::to_slash(&target))
}

#[tauri::command]
pub fn capture_record_close(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<bool> {
  crate::platform::keyhook::stop();
  if let Ok(mut guard) = state.capture.record.demo.lock() {
    *guard = false;
  }
  if let Ok(mut guard) = state.capture.record.params.lock() {
    *guard = None;
  }
  let closing = state
    .capture
    .record
    .window
    .lock()
    .ok()
    .and_then(|mut guard| guard.take());
  if let Some(window) = closing {
    // sync 命令跑在主线程，主线程上 close() 会 panic（见 pin_close 注释）。
    std::thread::spawn(move || {
      let _ = window.close();
    });
  }
  // 录完把主窗口拉回来，不然用户面对空桌面
  crate::ipc::app::focus_main(&app);
  Ok(true)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DemoOptions {
  pub click_highlight: Option<bool>,
  pub key_echo: Option<bool>,
  /// 前端会传，但当前实现按整屏/主屏录制，暂不裁剪
  #[allow(dead_code)]
  pub region: Option<Value>,
}

#[tauri::command]
pub fn capture_record_demo_start(
  app: tauri::AppHandle,
  state: State<'_, AppState>,
  options: DemoOptions,
) -> Result<bool> {
  let click = options.click_highlight.unwrap_or(true);
  let keys = options.key_echo.unwrap_or(true);
  if let Ok(mut guard) = state.capture.record.demo.lock() {
    if *guard {
      // 已经在跑，先停再按新参数起，避免两套轮询同时 emit
      crate::platform::keyhook::stop();
    }
    *guard = true;
  }
  crate::platform::keyhook::start(app, click, keys);
  Ok(true)
}

#[tauri::command]
pub fn capture_record_demo_stop(state: State<'_, AppState>) -> bool {
  crate::platform::keyhook::stop();
  if let Ok(mut guard) = state.capture.record.demo.lock() {
    *guard = false;
  }
  true
}
