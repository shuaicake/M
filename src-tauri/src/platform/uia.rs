//! Windows UI Automation：取鼠标所在点的元素及其祖先链。
//!
//! 自动选区（PixPin 的「自动识别窗口/元素」）依赖这里：
//! 先在 Z 序上找到鼠标下面那个**未被排除**的顶层窗口（只排除截图工具自己的覆盖层
//! 窗口句柄——它们是置顶全屏窗，直接 `ElementFromPoint` 只会拿到覆盖层自己的 WebView。
//! 注意不能按进程排除，否则会把主窗口 M 一起跳过，选到压在它下面的别的应用），
//! 用 `ElementFromHandle` 拿到目标窗口的 UIA 根，在目标窗口内部自顶向下找最深元素
//! （带回溯：只沿「包含鼠标点」的子元素往下钻，保证蓝框永远包住鼠标光标；
//! 不跨元素跳到旁边的块上，避免框跑到离鼠标几十像素外的地方）。
//! 收集祖先链时把所有候选框裁剪到目标窗口的可视边框内——蓝框永远不冲出当前选中的软件窗口，
//! 沿父链返回（最小元素 → 祖先 → 窗口可视区）。
//! 前端把这串候选做成悬停高亮 / 滚轮切换层级 / 单击选中当前高亮元素。
//!
//! 注意：UIA 走 COM，调用线程要先初始化 COM，并且跨进程调用比较慢（几十毫秒），
//! 所以调用方必须放在后台线程（`spawn_blocking`），不能占主线程。

use std::cell::RefCell;

use windows::core::BOOL;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::System::Com::{
  CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
  CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationTreeWalker,
};
use windows::Win32::UI::WindowsAndMessaging::{
  EnumWindows, GetWindowLongPtrW, GetWindowRect, IsWindowVisible,
  GWL_EXSTYLE, WS_EX_TRANSPARENT,
};

use crate::error::{AppError, Result};

// CUIAutomation 的 CoCreateInstance 很慢（每次 10~30ms）：缓存到线程本地，
// 复用同一个 automation 对象 + ControlView walker，循环调用才不会卡顿。
thread_local! {
  static UIA: RefCell<Option<(IUIAutomation, IUIAutomationTreeWalker)>> = RefCell::new(None);
}

fn automation_and_walker() -> Option<(IUIAutomation, IUIAutomationTreeWalker)> {
  UIA.with(|cell| {
    let mut guard = cell.borrow_mut();
    if guard.is_none() {
      unsafe {
        // 失败也无妨：线程可能已经初始化过 COM，只要不是 RPC_E_CHANGED_MODE 就继续
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        if let Ok(automation) =
          CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
        {
          if let Ok(walker) = automation.ControlViewWalker() {
            *guard = Some((automation, walker));
          }
        }
      }
    }
    guard.clone()
  })
}

struct Search {
  x: i32,
  y: i32,
  exclude: Vec<usize>,
  found: Option<HWND>,
}

unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
  let search = &mut *(lparam.0 as *mut Search);
  if search.found.is_some() {
    return BOOL(0);
  }
  if !IsWindowVisible(hwnd).as_bool() {
    return BOOL(1);
  }
  // 只跳过截图工具自己的覆盖层/遮罩窗口句柄（由调用方传入），不排除主窗口等其它本进程窗口
  if search.exclude.contains(&(hwnd.0 as usize)) {
    return BOOL(1);
  }
  // 跳过被 DWM 隐藏（cloaked）的 UWP 壳窗口
  let mut cloaked = 0u32;
  let cloaked_ok = DwmGetWindowAttribute(
    hwnd,
    DWMWA_CLOAKED,
    &mut cloaked as *mut u32 as *mut core::ffi::c_void,
    std::mem::size_of::<u32>() as u32,
  )
  .is_ok();
  if cloaked_ok && cloaked != 0 {
    return BOOL(1);
  }
  // 鼠标穿透的窗口不参与拾取
  let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
  if ex & WS_EX_TRANSPARENT.0 != 0 {
    return BOOL(1);
  }
  let mut rect = RECT::default();
  if GetWindowRect(hwnd, &mut rect).is_err() {
    return BOOL(1);
  }
  if rect.right - rect.left <= 1 || rect.bottom - rect.top <= 1 {
    return BOOL(1);
  }
  if search.x >= rect.left
    && search.x < rect.right
    && search.y >= rect.top
    && search.y < rect.bottom
  {
    // EnumWindows 按 Z 序从上到下枚举，第一个命中的就是最上层的那个窗口
    search.found = Some(hwnd);
    return BOOL(0);
  }
  BOOL(1)
}

/// 鼠标 (x, y) 下方最上层、且不在 `exclude` 里的顶层窗口。
fn window_under_point(x: i32, y: i32, exclude: &[usize]) -> Option<HWND> {
  let mut search = Search {
    x,
    y,
    exclude: exclude.to_vec(),
    found: None,
  };
  unsafe {
    let _ = EnumWindows(
      Some(enum_proc),
      LPARAM(&mut search as *mut Search as isize),
    );
  }
  search.found
}

fn push_rect(out: &mut Vec<crate::capture::Rect>, rect: RECT) {
  let width = (rect.right - rect.left) as f64;
  let height = (rect.bottom - rect.top) as f64;
  if width <= 1.0 || height <= 1.0 {
    return;
  }
  // 相邻框尺寸与位置几乎一样（<6px）视为同一层，避免滚轮往上切时连跳几个看不出区别的假层级
  if let Some(last) = out.last() {
    if (last.x - rect.left as f64).abs() < 6.0
      && (last.y - rect.top as f64).abs() < 6.0
      && (last.width - width).abs() < 6.0
      && (last.height - height).abs() < 6.0
    {
      return;
    }
  }
  out.push(crate::capture::Rect {
    x: rect.left as f64,
    y: rect.top as f64,
    width,
    height,
  });
}


#[inline]
fn is_stale(seq: u64) -> bool {
  crate::capture::ELEMENT_SEQ.load(std::sync::atomic::Ordering::Relaxed) != seq
}

fn rect_contains_point(rect: RECT, point: POINT) -> bool {
  rect.right > rect.left
    && rect.bottom > rect.top
    && point.x >= rect.left
    && point.x <= rect.right
    && point.y >= rect.top
    && point.y <= rect.bottom
}

fn rect_area(rect: RECT) -> f64 {
  ((rect.right - rect.left).max(0)) as f64 * ((rect.bottom - rect.top).max(0)) as f64
}

fn intersect_rect(a: RECT, b: RECT) -> Option<RECT> {
  let r = RECT {
    left: a.left.max(b.left),
    top: a.top.max(b.top),
    right: a.right.min(b.right),
    bottom: a.bottom.min(b.bottom),
  };
  if r.right - r.left > 1 && r.bottom - r.top > 1 {
    Some(r)
  } else {
    None
  }
}

/// 带回溯的最深元素查找：只沿「包围鼠标点」的子元素下钻（最多试面积最小的 5 个候选，
/// 取能走到的最深分支）。若鼠标落在行距/边距缝隙等无子框包含的位置，就停在当前容器
/// （该容器本身包含鼠标点，外层再裁剪到窗口可视区），绝不跳去包含不了鼠标的邻近块。
fn find_deepest(
  walker: &IUIAutomationTreeWalker,
  current: &IUIAutomationElement,
  point: POINT,
  depth: i32,
  budget: &mut i32,
  seq: u64,
) -> (IUIAutomationElement, i32) {
  if depth >= 40 || *budget > 600 || is_stale(seq) {
    return (current.clone(), depth);
  }
  let mut containing: Vec<(f64, IUIAutomationElement)> = Vec::new();
  unsafe {
    if let Ok(mut child) = walker.GetFirstChildElement(current) {
      for _ in 0..80 {
        *budget += 1;
        if *budget > 600 || is_stale(seq) {
          break;
        }
        if let Ok(rect) = child.CurrentBoundingRectangle() {
          if rect.right > rect.left && rect.bottom > rect.top && rect_contains_point(rect, point) {
            containing.push((rect_area(rect), child.clone()));
          }
        }
        match walker.GetNextSiblingElement(&child) {
          Ok(next) => child = next,
          Err(_) => break,
        }
      }
    }
  }

  if containing.is_empty() {
    return (current.clone(), depth);
  }

  containing.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
  let mut best: Option<(i32, f64, IUIAutomationElement)> = None;
  for (area, child) in containing.into_iter().take(5) {
    if is_stale(seq) {
      break;
    }
    let (node, d) = find_deepest(walker, &child, point, depth + 1, budget, seq);
    let better = match &best {
      None => true,
      Some((bd, ba, _)) => d > *bd || (d == *bd && area < *ba),
    };
    if better {
      best = Some((d, area, node));
    }
    let deep_enough = best.as_ref().map(|(bd, _, _)| *bd >= 25).unwrap_or(false);
    if deep_enough || *budget > 600 || is_stale(seq) {
      break;
    }
  }
  match best {
    Some((d, _, node)) => (node, d),
    None => (current.clone(), depth),
  }
}

/// 屏幕坐标上的元素链（最小元素 → 祖先…），最多取 14 层；所有框均裁剪在目标窗口可视区内。
pub fn element_chain(x: i32, y: i32, exclude: &[usize], seq: u64) -> Result<Vec<crate::capture::Rect>> {
  unsafe {
    if is_stale(seq) {
      return Ok(Vec::new());
    }
    let Some(hwnd) = window_under_point(x, y, exclude) else {
      return Ok(Vec::new());
    };
    let mut window_rect_out: Vec<crate::capture::Rect> = Vec::new();
    // 窗口自身的外框兜底（就算目标应用没实现 UIA，也至少能选整个窗口）
    let mut window_rect = RECT::default();
    if GetWindowRect(hwnd, &mut window_rect).is_ok() {
      push_rect(&mut window_rect_out, window_rect);
    }

    let Some((automation, walker)) = automation_and_walker() else {
      if window_rect_out.is_empty() {
        return Err(AppError::new("初始化 UI Automation 失败"));
      }
      return Ok(window_rect_out);
    };
    // 目标窗口的可视边框（去掉 DWM 阴影透明边；蓝框绝不超出当前选中的软件窗口）
    let mut visible_frame = window_rect;
    // 读取失败时保持上面 GetWindowRect 的结果
    let _ = DwmGetWindowAttribute(
      hwnd,
      DWMWA_EXTENDED_FRAME_BOUNDS,
      &mut visible_frame as *mut RECT as *mut core::ffi::c_void,
      std::mem::size_of::<RECT>() as u32,
    );

    let root: IUIAutomationElement = match automation.ElementFromHandle(hwnd) {
      Ok(value) => value,
      Err(_) => return Ok(window_rect_out),
    };
    let point = POINT { x, y };
    let mut budget = 0i32;
    let (current, _) = find_deepest(&walker, &root, point, 0, &mut budget, seq);

    let mut out: Vec<crate::capture::Rect> = Vec::new();
    let mut element = current;
    for _ in 0..14 {
      if is_stale(seq) {
        return Ok(Vec::new());
      }
      if let Ok(rect) = element.CurrentBoundingRectangle() {
        if let Some(clipped) = intersect_rect(rect, visible_frame) {
          push_rect(&mut out, clipped);
        }
      }
      match walker.GetParentElement(&element) {
        Ok(parent) => element = parent,
        Err(_) => break,
      }
    }
    // 祖先链的最外层补上窗口可视区外框（避免重复）
    let frame = crate::capture::Rect {
      x: visible_frame.left as f64,
      y: visible_frame.top as f64,
      width: (visible_frame.right - visible_frame.left) as f64,
      height: (visible_frame.bottom - visible_frame.top) as f64,
    };
    if frame.width > 2.0 && frame.height > 2.0 {
      let exists = out.iter().any(|item| {
        (item.x - frame.x).abs() < 6.0
          && (item.y - frame.y).abs() < 6.0
          && (item.width - frame.width).abs() < 6.0
          && (item.height - frame.height).abs() < 6.0
      });
      if !exists {
        out.push(frame);
      }
    }
    Ok(out)
  }
}
