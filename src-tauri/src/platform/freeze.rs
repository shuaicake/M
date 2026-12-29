//! 按下热键后立刻铺满屏幕的「原生冻结层」。
//!
//! 为什么需要它：WebView2 覆盖层从抓屏到把新画面真正 present 到屏幕上要
//! ~100~200ms（8MB 像素过 IPC + 解码 + 合成提交），而且窗口刚上屏的头 1~3 帧
//! WebView2 还没来得及出帧，屏幕上先露出来的是窗口底色 #0A0B0E —— 用户看到的
//! 就是「黑屏闪一下 / 闪动 / 截图里的文字退回去」。
//!
//! 所以抓屏完成后**立刻**用一个原生 Win32 窗口把冻结帧直接画到屏幕上（GDI
//! StretchDIBits，几毫秒），它盖在 WebView 覆盖层上面顶住整屏；等覆盖层真正
//! 呈现好（capture_ready 之后约 150ms）再撤掉它。整个过程中，屏幕上从按下热键
//! 那一刻起就是冻结画面，中间没有任何黑帧、旧帧、闪烁。

#![cfg(windows)]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use windows::core::PCWSTR;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Gdi::{
  BeginPaint, EndPaint, StretchDIBits, UpdateWindow, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
  DIB_RGB_COLORS, PAINTSTRUCT, SRCCOPY,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::{
  CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetWindowLongPtrW,
  LoadCursorW, PeekMessageW, RegisterClassW, SetCursor, SetWindowLongPtrW, SetWindowPos,
  ShowWindow, TranslateMessage, GWLP_USERDATA, HWND_TOPMOST, IDC_CROSS,
  MA_NOACTIVATE, MSG, PM_REMOVE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_SHOWNOACTIVATE,
  WM_ERASEBKGND, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEACTIVATE, WM_PAINT, WM_RBUTTONDOWN,
  WM_RBUTTONUP, WM_SETCURSOR, WNDCLASSW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
  WS_POPUP,
};

/// 一屏的冻结帧：物理像素矩形 + BGRA 原始像素（前面带 8 字节宽高头，offset=8）。
#[derive(Clone)]
pub struct FreezeFrame {
  pub x: i32,
  pub y: i32,
  pub w: i32,
  pub h: i32,
  pub data: Arc<Vec<u8>>,
  pub offset: usize,
}

struct Live {
  frame: FreezeFrame,
}

static FRAMES: OnceLock<Mutex<Vec<Live>>> = OnceLock::new();
static HWNDS: OnceLock<Mutex<Vec<isize>>> = OnceLock::new();
static STOP: OnceLock<Mutex<Option<Arc<AtomicBool>>>> = OnceLock::new();
static CLASS: OnceLock<u16> = OnceLock::new();

fn frames() -> &'static Mutex<Vec<Live>> {
  FRAMES.get_or_init(|| Mutex::new(Vec::new()))
}

fn hwnds() -> &'static Mutex<Vec<isize>> {
  HWNDS.get_or_init(|| Mutex::new(Vec::new()))
}

fn stop_slot() -> &'static Mutex<Option<Arc<AtomicBool>>> {
  STOP.get_or_init(|| Mutex::new(None))
}

const CLASS_NAME: &str = "MFreezeOverlay";

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
  match msg {
    WM_ERASEBKGND => LRESULT(1),
    WM_PAINT => {
      let mut ps = PAINTSTRUCT::default();
      let hdc = BeginPaint(hwnd, &mut ps);
      let index = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as usize;
      let snapshot = frames().lock().ok().and_then(|guard| {
        guard.get(index).map(|live| {
          (
            live.frame.w,
            live.frame.h,
            live.frame.data.as_ptr() as usize,
            live.frame.offset,
          )
        })
      });
      if let Some((w, h, ptr, offset)) = snapshot {
        if w > 0 && h > 0 {
          let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
              biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
              biWidth: w,
              biHeight: -h, // 负高度 = 自顶向下（与抓到的像素顺序一致）
              biPlanes: 1,
              biBitCount: 32,
              biCompression: BI_RGB.0,
              ..Default::default()
            },
            ..Default::default()
          };
          let bits = (ptr + offset) as *const core::ffi::c_void;
          StretchDIBits(
            hdc,
            0,
            0,
            w,
            h,
            0,
            0,
            w,
            h,
            Some(bits),
            &bmi,
            DIB_RGB_COLORS,
            SRCCOPY,
          );
        }
      }
      let _ = EndPaint(hwnd, &ps);
      LRESULT(0)
    }
    WM_SETCURSOR => {
      if let Ok(cursor) = LoadCursorW(None, IDC_CROSS) {
        SetCursor(Some(cursor));
      }
      LRESULT(1)
    }
    WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
    WM_LBUTTONDOWN | WM_LBUTTONUP | WM_RBUTTONDOWN | WM_RBUTTONUP => LRESULT(0),
    _ => DefWindowProcW(hwnd, msg, wp, lp),
  }
}

fn register_class() -> Option<u16> {
  if let Some(atom) = CLASS.get() {
    return Some(*atom);
  }
  let instance = unsafe { GetModuleHandleW(None).ok()? };
  let class_name: Vec<u16> = CLASS_NAME.encode_utf16().chain(std::iter::once(0)).collect();
  let wc = WNDCLASSW {
    style: Default::default(),
    lpfnWndProc: Some(wndproc),
    cbClsExtra: 0,
    cbWndExtra: 0,
    hInstance: windows::Win32::Foundation::HINSTANCE(instance.0),
    hIcon: Default::default(),
    hCursor: unsafe { LoadCursorW(None, IDC_CROSS).unwrap_or_default() },
    hbrBackground: Default::default(),
    lpszMenuName: PCWSTR::null(),
    lpszClassName: PCWSTR(class_name.as_ptr()),
  };
  let atom = unsafe { RegisterClassW(&wc) };
  if atom == 0 {
    return None;
  }
  let _ = CLASS.set(atom);
  Some(atom)
}

/// 立刻把冻结帧铺上屏（非激活、置顶、鼠标停在上面也点不动下面的东西，避免误操作）。
/// 每一屏一个窗口，直接画 BGRA 像素。
pub fn show(list: Vec<FreezeFrame>) {
  // 上一轮如果还在显示，先撤掉
  dismiss();
  if list.is_empty() {
    return;
  }
  let stop = Arc::new(AtomicBool::new(false));
  if let Ok(mut slot) = stop_slot().lock() {
    *slot = Some(Arc::clone(&stop));
  }
  std::thread::spawn(move || {
    let Some(_atom) = register_class() else {
      return;
    };
    let started = Instant::now();
    if let Ok(mut guard) = frames().lock() {
      *guard = list.into_iter().map(|frame| Live { frame }).collect();
    }
    if let Ok(mut guard) = hwnds().lock() {
      guard.clear();
    }
    let instance = unsafe { GetModuleHandleW(None).ok() };
    let class_name: Vec<u16> = CLASS_NAME.encode_utf16().chain(std::iter::once(0)).collect();
    let created = frames().lock().ok().map(|guard| guard.len()).unwrap_or(0);
    for index in 0..created {
      let frame = frames()
        .lock()
        .ok()
        .and_then(|guard| guard.get(index).map(|live| live.frame.clone()));
      let Some(frame) = frame else { continue };
      let hwnd = unsafe {
        CreateWindowExW(
          WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
          PCWSTR(class_name.as_ptr()),
          PCWSTR::null(),
          WS_POPUP,
          frame.x,
          frame.y,
          frame.w,
          frame.h,
          None,
          None,
          instance.map(|module| windows::Win32::Foundation::HINSTANCE(module.0)),
          None,
        )
      };
      if let Ok(hwnd) = hwnd {
        unsafe {
          SetWindowLongPtrW(hwnd, GWLP_USERDATA, index as isize);
          let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
          // 立刻同步画一遍，不等消息循环
          let _ = UpdateWindow(hwnd);
        }
        if let Ok(mut guard) = hwnds().lock() {
          guard.push(hwnd.0 as isize);
        }
      }
    }
    // 消息循环：顶住屏幕直到被 dismiss()，最多 1.5s（兜底自动撤）
    let mut msg = MSG::default();
    while !stop.load(Ordering::SeqCst) && started.elapsed() < Duration::from_millis(1500) {
      unsafe {
        while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
          let _ = TranslateMessage(&msg);
          DispatchMessageW(&msg);
        }
      }
      std::thread::sleep(Duration::from_millis(6));
    }
    // 撤掉窗口 + 释放像素
    let windows: Vec<isize> = hwnds()
      .lock()
      .ok()
      .map(|mut guard| std::mem::take(&mut *guard))
      .unwrap_or_default();
    for raw in windows {
      unsafe {
        let _ = DestroyWindow(HWND(raw as *mut core::ffi::c_void));
      }
    }
    if let Ok(mut guard) = frames().lock() {
      guard.clear();
    }
    if let Ok(mut slot) = stop_slot().lock() {
      if let Some(current) = slot.as_ref() {
        if Arc::ptr_eq(current, &stop) {
          *slot = None;
        }
      }
    }
  });
}

/// 把冻结层重新压回最顶层（WebView 覆盖层 place 上屏时会被顶到它上面）。
pub fn raise() {
  let windows: Vec<isize> = hwnds()
    .lock()
    .ok()
    .map(|guard| guard.clone())
    .unwrap_or_default();
  for raw in windows {
    if raw == 0 {
      continue;
    }
    unsafe {
      let _ = SetWindowPos(
        HWND(raw as *mut core::ffi::c_void),
        Some(HWND_TOPMOST),
        0,
        0,
        0,
        0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
      );
    }
  }
}

/// 撤掉冻结层（等 WebView 覆盖层已经呈现好之后调用）。
pub fn dismiss() {
  if let Ok(slot) = stop_slot().lock() {
    if let Some(stop) = slot.as_ref() {
      stop.store(true, Ordering::SeqCst);
    }
  }
}
