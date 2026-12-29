//! 导出：PDF / HTML / DOCX 的落盘。
//!
//! PDF 走「隐藏窗口 + WebView2 PrintToPdf」：先让渲染层把导出 HTML 写进 viewer 页面，
//! 等字体与图片就绪后再打印，避免打印出空白图。

use std::sync::mpsc;
use std::time::Duration;

use serde_json::json;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use crate::core::{paths, print_options};
use crate::error::{AppError, Result};
use crate::state::AppState;

fn ensure_viewer(app: &AppHandle) -> Result<WebviewWindow> {
  if let Some(window) = app.get_webview_window("viewer") {
    return Ok(window);
  }
  WebviewWindowBuilder::new(app, "viewer", WebviewUrl::App("pages/viewer.html".into()))
    .title("M 导出")
    .visible(false)
    .skip_taskbar(true)
    .decorations(false)
    .inner_size(920.0, 1200.0)
    .additional_browser_args(crate::WEBVIEW_BROWSER_ARGS)
    .build()
    .map_err(|error| AppError::new(format!("导出窗口创建失败：{error}")))
}

fn guess_title(html: &str) -> String {
  let lower = html.to_lowercase();
  let start = match lower.find("<title>") {
    Some(index) => index + 7,
    None => return String::new(),
  };
  let end = match lower[start..].find("</title>") {
    Some(index) => start + index,
    None => return String::new(),
  };
  html[start..end].trim().to_string()
}

#[tauri::command]
pub async fn export_pdf(app: AppHandle, html: String, file_path: String) -> Result<String> {
  tauri::async_runtime::spawn_blocking(move || render_pdf(&app, &html, &file_path))
    .await
    .map_err(|error| AppError::new(format!("导出失败：{error}")))?
}

fn render_pdf(app: &AppHandle, html: &str, file_path: &str) -> Result<String> {
  let target = paths::guard(file_path)?;
  if let Some(dir) = target.parent() {
    std::fs::create_dir_all(dir)?;
  }
  let options = print_options::from_html(html, &guess_title(html));
  let window = ensure_viewer(app)?;
  let state = app.state::<AppState>();

  let (sender, receiver) = mpsc::channel::<()>();
  let id = {
    let mut guard = state
      .pdf_seq
      .lock()
      .map_err(|_| AppError::new("导出状态异常"))?;
    *guard += 1;
    *guard
  };
  // 任务先入队，由 viewer 页面加载后主动 `export_take` 取走。
  // 之前是用 emit 推给窗口，但窗口首次加载要几百毫秒，事件必然早于监听而丢失。
  if let Ok(mut guard) = state.pdf_pending.lock() {
    guard.insert(id, html.to_string());
  }
  if let Ok(mut guard) = state.pdf_waiters.lock() {
    guard.insert(id, sender);
  }

  let ready = receiver.recv_timeout(Duration::from_secs(20));
  if let Ok(mut guard) = state.pdf_pending.lock() {
    guard.remove(&id);
  }
  if let Ok(mut guard) = state.pdf_waiters.lock() {
    guard.remove(&id);
  }
  if ready.is_err() {
    return Err(AppError::new(
      "导出窗口没有响应，请重试；若反复失败请重启 M",
    ));
  }

  #[cfg(windows)]
  crate::platform::webview2::print_to_pdf(&window, &target, &options)?;
  #[cfg(not(windows))]
  {
    return Err(AppError::new("PDF 导出目前仅支持 Windows"));
  }

  Ok(paths::to_slash(&target))
}

/// 导出窗口加载后主动拉取任务；没有任务就返回 null，前端隔一会儿再问
#[tauri::command]
pub fn export_take(state: State<'_, AppState>) -> Option<serde_json::Value> {
  let mut guard = state.pdf_pending.lock().ok()?;
  // 取最小 id，保证先来的先渲染
  let id = *guard.keys().min()?;
  let html = guard.remove(&id)?;
  Some(json!({ "id": id, "html": html }))
}

/// 渲染层完成排版后回调，唤醒等待中的 export_pdf
#[tauri::command]
pub fn export_ready(state: State<'_, AppState>, id: u64) {
  let sender = state
    .pdf_waiters
    .lock()
    .ok()
    .and_then(|mut guard| guard.remove(&id));
  if let Some(sender) = sender {
    let _ = sender.send(());
  }
}

/// 把主窗口当前内容直接打印成 PDF（导出预览里的「打印」）
#[tauri::command]
pub async fn export_pdf_window(app: AppHandle, file_path: String) -> Result<String> {
  tauri::async_runtime::spawn_blocking(move || {
    let target = paths::guard(&file_path)?;
    if let Some(dir) = target.parent() {
      std::fs::create_dir_all(dir)?;
    }
    let window = app
      .get_webview_window("main")
      .ok_or_else(|| AppError::new("窗口已关闭"))?;
    let options = print_options::PrintOptions::default();
    #[cfg(windows)]
    crate::platform::webview2::print_to_pdf(&window, &target, &options)?;
    #[cfg(not(windows))]
    {
      let _ = &window;
      return Err(AppError::new("PDF 导出目前仅支持 Windows"));
    }
    Ok(paths::to_slash(&target))
  })
  .await
  .map_err(|error| AppError::new(format!("导出失败：{error}")))?
}

#[tauri::command]
pub fn export_write_text(file_path: String, content: String) -> Result<String> {
  let target = paths::guard(&file_path)?;
  if let Some(dir) = target.parent() {
    std::fs::create_dir_all(dir)?;
  }
  std::fs::write(&target, content)?;
  Ok(paths::to_slash(&target))
}

#[tauri::command]
pub fn export_write_base64(file_path: String, base64: String) -> Result<String> {
  use base64::{engine::general_purpose::STANDARD, Engine as _};
  let target = paths::guard(&file_path)?;
  if let Some(dir) = target.parent() {
    std::fs::create_dir_all(dir)?;
  }
  let bytes = STANDARD
    .decode(base64.trim())
    .map_err(|_| AppError::new("文件数据解码失败"))?;
  std::fs::write(&target, bytes)?;
  Ok(paths::to_slash(&target))
}
