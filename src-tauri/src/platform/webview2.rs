//! WebView2 专属能力：PDF 打印、执行脚本。
//!
//! Tauri 没有 `printToPDF` 等价物，只能下探到 `ICoreWebView2_7::PrintToPdf`；
//! 纸张与页边距由 `core::print_options` 从导出 HTML 的 `@page` 里解析后显式传入
//! （WebView2 不支持 Chromium 的 `preferCSSPageSize`）。

use std::path::Path;
use std::sync::mpsc;
use std::time::Duration;

use tauri::WebviewWindow;
use webview2_com::Microsoft::Web::WebView2::Win32::{
  ICoreWebView2, ICoreWebView2Environment6, ICoreWebView2PrintSettings, ICoreWebView2_7,
};
use webview2_com::PrintToPdfCompletedHandler;
use windows::core::{Interface, HSTRING};

use crate::core::print_options::PrintOptions;
use crate::error::{AppError, Result};

/// 把窗口当前内容打印成 PDF，写到 target
pub fn print_to_pdf(window: &WebviewWindow, target: &Path, options: &PrintOptions) -> Result<()> {
  let (tx, rx) = mpsc::channel::<std::result::Result<(), String>>();
  let sender = tx.clone();
  let path = target.to_string_lossy().to_string();
  let options = options.clone();

  window
    .with_webview(move |webview| {
      let outcome = (|| -> std::result::Result<(), String> {
        let controller = webview.controller();
        let core: ICoreWebView2 = unsafe { controller.CoreWebView2() }.map_err(|e| e.to_string())?;
        let core7: ICoreWebView2_7 = core.cast().map_err(|e| e.to_string())?;
        let environment: ICoreWebView2Environment6 =
          webview.environment().cast().map_err(|e| e.to_string())?;
        let settings: ICoreWebView2PrintSettings =
          unsafe { environment.CreatePrintSettings() }.map_err(|e| e.to_string())?;
        unsafe {
          settings.SetPageWidth(options.page_width_in).map_err(|e| e.to_string())?;
          settings.SetPageHeight(options.page_height_in).map_err(|e| e.to_string())?;
          settings.SetMarginTop(options.margin_top_in).map_err(|e| e.to_string())?;
          settings.SetMarginBottom(options.margin_bottom_in).map_err(|e| e.to_string())?;
          settings.SetMarginLeft(options.margin_left_in).map_err(|e| e.to_string())?;
          settings.SetMarginRight(options.margin_right_in).map_err(|e| e.to_string())?;
          let _ = settings.SetShouldPrintBackgrounds(true);
          let _ = settings.SetShouldPrintHeaderAndFooter(options.header_footer);
          if !options.title.is_empty() {
            let _ = settings.SetHeaderTitle(&HSTRING::from(options.title.as_str()));
          }
          // 页脚默认会打印 URI（asset://localhost/... 之类），对用户没有意义
          let _ = settings.SetFooterUri(&HSTRING::from(""));
        }

        let done = tx.clone();
        let handler = PrintToPdfCompletedHandler::create(Box::new(move |result, ok| {
          let _ = done.send(if ok && result.is_ok() {
            Ok(())
          } else {
            Err(match result {
              Ok(()) => "PDF 生成失败".to_string(),
              Err(error) => format!("PDF 生成失败：{}", error.message()),
            })
          });
          Ok(())
        }));
        unsafe {
          core7
            .PrintToPdf(&HSTRING::from(path.as_str()), &settings, &handler)
            .map_err(|e| e.to_string())?;
        }
        Ok(())
      })();

      if let Err(message) = outcome {
        let _ = sender.send(Err(message));
      }
    })
    .map_err(|error| AppError::new(format!("打印窗口不可用：{error}")))?;

  match rx.recv_timeout(Duration::from_secs(40)) {
    Ok(Ok(())) => Ok(()),
    Ok(Err(message)) => Err(AppError::new(message)),
    Err(_) => Err(AppError::new("PDF 生成超时，请重试")),
  }
}

/// 在页面里执行脚本（不取返回值）。用于右键菜单的剪切/复制/粘贴/全选。
pub fn run_script(window: &WebviewWindow, script: &str) -> Result<()> {
  let script = script.to_string();
  window
    .with_webview(move |webview| {
      let controller = webview.controller();
      if let Ok(core) = unsafe { controller.CoreWebView2() } {
        unsafe {
          let handler = webview2_com::ExecuteScriptCompletedHandler::create(Box::new(|_, _| Ok(())));
          let _ = core.ExecuteScript(&HSTRING::from(script.as_str()), &handler);
        }
      }
    })
    .map_err(|error| AppError::new(format!("执行脚本失败：{error}")))
}

/// 强制 WebView2 把当前页面渲染出一帧，并等到这一帧真的画完（最多等 timeout）。
///
/// 为什么需要：窗口创建时是隐藏的（visible(false)），WebView2 在这期间虽然已经
/// 加载并执行了 JS、canvas 也画好了，但 Chromium 对「父窗口隐藏」的 WebView
/// 会按遮挡处理、不提交合成帧。于是 `show_now` 把窗口显示出来的第一瞬间，
/// 屏幕上出现的是上一帧（空白/底色），几十毫秒后新帧才到 —— 这就是「第一次
/// 截图闪一下」的来源。
///
/// `ICoreWebView2::CapturePreview` 会要求渲染进程按当前画面生成一帧并把结果
/// 写进流里。我们不需要图本身，只要等它回调就说明渲染进程已经把当前内容提交
/// 出来了；随后再显示窗口，屏幕上直接就是截图画面。
#[allow(dead_code)]
pub fn force_paint(window: &WebviewWindow, timeout: Duration) -> bool {
  let (tx, rx) = mpsc::channel::<()>();
  let ok = window
    .with_webview(move |webview| {
      let controller = webview.controller();
      let core = match unsafe { controller.CoreWebView2() } {
        Ok(core) => core,
        Err(_) => {
          let _ = tx.send(());
          return;
        }
      };
      let stream = unsafe {
        windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal(
          windows::Win32::Foundation::HGLOBAL(std::ptr::null_mut()),
          true,
        )
      };
      let Ok(stream) = stream else {
        let _ = tx.send(());
        return;
      };
      let done = tx.clone();
      let handler = webview2_com::CapturePreviewCompletedHandler::create(Box::new(move |_| {
        let _ = done.send(());
        Ok(())
      }));
      unsafe {
        if core
          .CapturePreview(
            webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
            &stream,
            &handler,
          )
          .is_err()
        {
          let _ = tx.send(());
        }
      }
    });
  if ok.is_err() {
    return false;
  }
  // 等回调：超时也算失败（调用方据此决定是否仍然显示）
  rx.recv_timeout(timeout).is_ok()
}
