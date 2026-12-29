//! 窗口控制。主窗口关闭是「收进托盘」，其他窗口直接关。

use tauri::{WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::error::{AppError, Result};

#[tauri::command]
pub fn window_minimize(window: WebviewWindow) -> Result<()> {
  window.minimize().map_err(AppError::from)
}

#[tauri::command]
pub fn window_maximize(window: WebviewWindow) -> Result<bool> {
  let maximized = window.is_maximized().unwrap_or(false);
  if maximized {
    window.unmaximize().map_err(AppError::from)?;
  } else {
    window.maximize().map_err(AppError::from)?;
  }
  Ok(window.is_maximized().unwrap_or(false))
}

#[tauri::command]
pub fn window_is_maximized(window: WebviewWindow) -> bool {
  window.is_maximized().unwrap_or(false)
}

#[tauri::command]
pub fn window_close(window: WebviewWindow) -> Result<()> {
  if window.label() == "main" {
    // 主窗口收进托盘：真正退出走托盘菜单
    window.hide().map_err(AppError::from)?;
    return Ok(());
  }
  // sync 命令跑在主线程，主线程上调 close() 会被 tauri-runtime-wry 直接 panic
  // （cannot handle WindowMessage::Close on the main thread）。放后台线程。
  std::thread::spawn(move || {
    let _ = window.close();
  });
  Ok(())
}

#[tauri::command]
pub async fn window_new(app: tauri::AppHandle) -> Result<bool> {
  let label = format!(
    "win-{}",
    std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .map(|value| value.as_millis())
      .unwrap_or(0)
  );
  WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("index.html".into()))
    .title("M")
    .inner_size(1180.0, 780.0)
    .min_inner_size(880.0, 560.0)
    .decorations(false)
    .background_color(tauri::window::Color(15, 15, 14, 255))
    .additional_browser_args(crate::WEBVIEW_BROWSER_ARGS)
    .build()
    .map_err(|error| AppError::new(format!("新建窗口失败：{error}")))?;
  Ok(true)
}

/// 主窗口显示状态变化时通知前端（标题栏按钮据此切换图标）
pub fn notify_maximized(window: &tauri::Window) {
  use tauri::Emitter;
  let maximized = window.is_maximized().unwrap_or(false);
  let _ = window.emit("window:maximized", maximized);
}
