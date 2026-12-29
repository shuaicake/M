//! 覆盖层窗口的 Win32 细节。
//!
//! 两件事必须绕开 tao 的封装：
//! 1. DWM 会给窗口的显示/隐藏加过渡动画，全屏覆盖层带过渡时，
//!    关闭瞬间整屏会「抖一下」/淡出，体感很差；
//! 2. 直接改 HWND 可见性会让 tao 内部的 `WindowFlags::VISIBLE` 与实际状态脱节，
//!    之后任意一次 `set_window_flags`（改样式、改置顶、改焦点）都会按旧标记把窗口
//!    重新隐藏 —— 这就是「第一次截图窗口闪一下就没了」的根因。
//!    所以每次硬操作后都要再调一次 tao 的 show/hide，把内部标记同步回来。

use tauri::WebviewWindow;

/// 取出可跨 windows crate 版本使用的裸句柄
#[cfg(windows)]
fn webview(window: &WebviewWindow) -> &tauri::Webview<tauri::Wry> {
  window.as_ref()
}

#[cfg(windows)]
fn raw_hwnd(window: &WebviewWindow) -> Option<*mut core::ffi::c_void> {
  window
    .hwnd()
    .ok()
    .map(|hwnd| hwnd.0 as isize as *mut core::ffi::c_void)
}


/// 把 WebView2 的 CoreWebView2Controller.IsVisible 置为 true（窗口可见性不动）。
///
/// 必须在窗口创建后尽快调用一次：可见性为 false 时 Chromium 会把页面定时器
/// 节流到 ~1 秒，前端图片加载/等待帧的 40ms 兜底会变成 600ms+。
/// 之后**不要**再把它设回 false（hide_now 里已去掉），窗口的显隐走 Win32。
#[cfg(windows)]
pub fn webview_visible(window: &WebviewWindow) {
  let _ = webview(window).show();
}

/// 关掉这个窗口的 DWM 过渡动画
#[cfg(windows)]
pub fn disable_transitions(window: &WebviewWindow) {
  use windows::Win32::Foundation::HWND;
  use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_TRANSITIONS_FORCEDISABLED};
  let Some(raw) = raw_hwnd(window) else { return };
  let value: i32 = 1;
  unsafe {
    let _ = DwmSetWindowAttribute(
      HWND(raw),
      DWMWA_TRANSITIONS_FORCEDISABLED,
      &value as *const i32 as *const core::ffi::c_void,
      std::mem::size_of::<i32>() as u32,
    );
  }
}

/// 给遮罩窗口挖掉选区所在的矩形（SetWindowRgn）。
///
/// 长截图时选区内部不能有任何本进程窗口覆盖：
/// - 覆盖层虽然有鼠标穿透，但 BitBlt 抓屏仍会把窗口内容截进去；
/// - 用 WDA_EXCLUDEFROMCAPTURE 防截屏会让 BitBlt 抓到黑块（而且用户用别的截图
///   工具也截不到我们的界面）；
/// - 遮罩窗口铺满全屏还会把鼠标滚轮拦在自己身上。
/// 所以只让遮罩窗口覆盖选区外，选区那块直接是窗口的「洞」，抓屏和滚轮都直达下面的应用。
#[cfg(windows)]
pub fn set_hole_region(window: &WebviewWindow, sx: f64, sy: f64, sw: f64, sh: f64) {
  use windows::Win32::Foundation::{HWND, RECT};
  use windows::Win32::Graphics::Gdi::{
    CombineRgn, CreateRectRgn, DeleteObject, SetWindowRgn, RGN_DIFF,
  };
  use windows::Win32::UI::WindowsAndMessaging::GetClientRect;
  let Some(raw) = raw_hwnd(window) else { return };
  let scale = window.scale_factor().unwrap_or(1.0).max(0.01);
  unsafe {
    let mut rc = RECT::default();
    if GetClientRect(HWND(raw), &mut rc).is_err() {
      return;
    }
    let w = rc.right.max(1);
    let h = rc.bottom.max(1);
    let full = CreateRectRgn(0, 0, w, h);
    if full.is_invalid() {
      return;
    }
    let x1 = (sx * scale).round() as i32;
    let y1 = (sy * scale).round() as i32;
    let x2 = ((sx + sw) * scale).round() as i32;
    let y2 = ((sy + sh) * scale).round() as i32;
    let hole = CreateRectRgn(
      x1.clamp(0, w),
      y1.clamp(0, h),
      x2.clamp(0, w),
      y2.clamp(0, h),
    );
    if !hole.is_invalid() {
      let _ = CombineRgn(Some(full), Some(full), Some(hole), RGN_DIFF);
      let _ = DeleteObject(hole.into());
    }
    if SetWindowRgn(HWND(raw), Some(full), true) == 0 {
      let _ = DeleteObject(full.into());
    }
  }
}

#[cfg(not(windows))]
pub fn set_hole_region(_window: &WebviewWindow, _sx: f64, _sy: f64, _sw: f64, _sh: f64) {}

/// 让窗口点击时不抢焦点（WS_EX_NOACTIVATE）。
/// 长截图工具条用它：点按钮不把前台切走，滚轮/键盘仍留在被截的应用上。
#[cfg(windows)]
pub fn set_no_activate(window: &WebviewWindow) {
  use windows::Win32::Foundation::HWND;
  use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_NOACTIVATE,
  };
  let Some(raw) = raw_hwnd(window) else { return };
  unsafe {
    let hwnd = HWND(raw);
    let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | WS_EX_NOACTIVATE.0 as isize);
  }
}

#[cfg(not(windows))]
pub fn set_no_activate(_window: &WebviewWindow) {}

/// 硬隐藏：Win32 立即消失（没有 DWM 淡出），并同步 tao 的内部可见标记
#[cfg(windows)]
pub fn hide_now(window: &WebviewWindow) {
  use windows::Win32::Foundation::HWND;
  use windows::Win32::UI::WindowsAndMessaging::{
    SetWindowPos, SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
  };
  if let Some(raw) = raw_hwnd(window) {
    unsafe {
      let _ = SetWindowPos(
        HWND(raw),
        None,
        0,
        0,
        0,
        0,
        SWP_HIDEWINDOW | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER,
      );
    }
  }
  // 此时窗口已隐藏，tao 再执行一次 ShowWindow(SW_HIDE) 无副作用，但会把
  // WindowFlags::VISIBLE 置回 false，避免后续操作把窗口又「闪」出来
  let _ = window.hide();
  // **不要**在这里调 webview.hide()（SetIsVisible(false)）！
  // IsVisible=false 时 Chromium 会把页面定时器节流到 ~1s：前端的 canvas 加载/
  // 40ms 兜底从 77ms 变成 600ms+，600ms 兜底抢着强显 → 画面还没画好就露出来 →
  // 用户看到的就是「更闪了 / 一直超时强显」。
  // WebView2 的 IsVisible 保持 true（由 show_now 置位后不再改），窗口本身用
  // Win32 隐藏即可，用户看不到。
}

/// 强制 DWM 把当前所有待处理的合成请求做完。
///
/// 关键：改窗口可见性 / 透明度（SetWindowPos 隐藏、SetLayeredWindowAttributes）
/// 只是改了窗口状态，**屏幕上真正显示的画面要等 DWM 合成下一帧才更新**。
/// 紧接着就 BitBlt 抓屏，抓到的是「改动之前」的合成结果 —— 覆盖层还在画面里，
/// 于是抓到它的底色 rgb(10,11,14)，也就是黑屏。
/// 抓屏前调用一次 DwmFlush()，保证抓到的是最新合成结果。
#[cfg(windows)]
pub fn dwm_flush() {
  use windows::Win32::Graphics::Dwm::DwmFlush;
  unsafe {
    let _ = DwmFlush();
  }
}

#[cfg(not(windows))]
pub fn dwm_flush() {}

/// 当前前台窗口句柄（isize，方便存进 State）。
#[cfg(windows)]
pub fn foreground_window() -> Option<isize> {
  use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
  unsafe {
    let hwnd = GetForegroundWindow();
    if hwnd.0.is_null() {
      None
    } else {
      Some(hwnd.0 as isize)
    }
  }
}

#[cfg(not(windows))]
pub fn foreground_window() -> Option<isize> {
  None
}

/// 把焦点还给指定窗口（仅在它还存在时）。
#[cfg(windows)]
pub fn restore_foreground(target: Option<isize>) {
  use windows::Win32::Foundation::HWND;
  use windows::Win32::UI::WindowsAndMessaging::{IsWindow, SetForegroundWindow};
  let Some(raw) = target else { return };
  let hwnd = HWND(raw as *mut core::ffi::c_void);
  unsafe {
    if IsWindow(Some(hwnd)).as_bool() {
      let _ = SetForegroundWindow(hwnd);
    }
  }
}

#[cfg(not(windows))]
pub fn restore_foreground(_target: Option<isize>) {}

/// 把覆盖层窗口停到屏幕外（保持「已显示」状态，WebView2 继续正常合成出帧）。
///
/// 不能用 hide/alpha=0：隐藏或移出屏幕时 WebView2 会认为窗口被遮挡/不可见，
/// 暂停提交新帧；等显示出来那一瞬间 DWM 先画窗口底色 #0A0B0E（整屏黑一下），
/// 要 1~3 帧（50~70ms）WebView2 才把画面 present 上来 —— 这就是「每次截屏黑屏
/// 闪一下/闪动」的根因。（另：WebView2 走 DirectComposition，SetLayeredWindow
/// Attributes 的 alpha 对它无效，实测 alpha=0 时窗口仍会被抓屏抓到黑块。）
/// 配合 WebView2 启动参数 `--disable-features=CalculateNativeWinOcclusion`，
/// 屏外窗口也会持续出帧；reveal 时直接移回屏幕内，一帧到位。
#[cfg(windows)]
pub fn park_offscreen(window: &WebviewWindow) {
  use windows::Win32::Foundation::HWND;
  use windows::Win32::UI::WindowsAndMessaging::{
    SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOSIZE, SWP_SHOWWINDOW,
  };
  if let Some(raw) = raw_hwnd(window) {
    unsafe {
      let _ = SetWindowPos(
        HWND(raw),
        Some(HWND_TOPMOST),
        -32000,
        -32000,
        0,
        0,
        SWP_NOACTIVATE | SWP_NOSIZE | SWP_SHOWWINDOW,
      );
    }
  }
  // 同步 tao 的 VISIBLE 标记（ShowWindow(SW_SHOW)，不改位置，仍在屏外）
  let _ = window.show();
  let _ = webview(window).show();
}

/// 把停在屏幕外的覆盖层窗口移到 (x, y, w, h)（物理像素）并置顶/抢焦点。
/// 窗口一直在屏外显示、新画面已在合成器里，移回来这一下就是完整画面。
#[cfg(windows)]
pub fn place_overlay(window: &WebviewWindow, x: i32, y: i32, width: i32, height: i32) {
  use windows::Win32::Foundation::HWND;
  use windows::Win32::UI::WindowsAndMessaging::{
    SetForegroundWindow, SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_SHOWWINDOW,
  };
  let _ = window.show();
  let _ = webview(window).show();
  if let Some(raw) = raw_hwnd(window) {
    let hwnd = HWND(raw);
    unsafe {
      let _ = SetWindowPos(
        hwnd,
        Some(HWND_TOPMOST),
        x,
        y,
        width,
        height,
        SWP_NOACTIVATE | SWP_SHOWWINDOW,
      );
      let _ = SetForegroundWindow(hwnd);
    }
  }
}

#[cfg(not(windows))]
pub fn park_offscreen(window: &WebviewWindow) {
  let _ = window.hide();
}

#[cfg(not(windows))]
pub fn place_overlay(window: &WebviewWindow, _x: i32, _y: i32, _width: i32, _height: i32) {
  let _ = window.show();
}

#[cfg(not(windows))]
pub fn webview_visible(_window: &WebviewWindow) {}

#[cfg(not(windows))]
pub fn disable_transitions(_window: &WebviewWindow) {}

#[cfg(not(windows))]
pub fn hide_now(window: &WebviewWindow) {
  let _ = window.hide();
}
