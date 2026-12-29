//! 长截图（滚动拼接）。
//!
//! 前端负责交互（选区、预览、滚轮），这里做基础工作：
//! 1. 按选区反复抓屏，每帧只取选区那一块；
//! 2. 用「重叠区间逐行比较」找相邻帧的对齐位置，把新出现的行拼到结果底部；
//! 3. 把拼接高度和当前视口位置回给前端画预览。
//!
//! 算法取舍（参考 PixPin / ShareX / deepin-screen-recorder）：
//! - 相邻两帧必须保留 15% 以上重叠才可靠，滚太快没有重叠就返回「匹配失败」；
//! - 只靠行哈希太粗（纯色、重复排版会误判），所以候选位移都要逐像素复核；
//! - 宁可让用户慢一点滚，也不拼出重影。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::error::{AppError, Result};
use crate::state::AppState;

/// 长截图进行中：低层钩子生效（吞掉右键 + 接管单键快捷键）
static SCROLL_HOOK_ACTIVE: AtomicBool = AtomicBool::new(false);
/// 钩子线程用它给前端发 scroll:hotkey 事件
static SCROLL_HOOK_APP: Mutex<Option<AppHandle>> = Mutex::new(None);

fn set_scroll_hook_active(on: bool) {
  SCROLL_HOOK_ACTIVE.store(on, Ordering::SeqCst);
  #[cfg(windows)]
  if on {
    ensure_scroll_hooks();
  }
  if !on {
    if let Ok(mut guard) = SCROLL_HOOK_APP.lock() {
      *guard = None;
    }
  }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScrollHotkeyPayload {
  key: String,
}

#[cfg(windows)]
unsafe extern "system" fn scroll_mouse_hook(
  code: i32,
  wparam: windows::Win32::Foundation::WPARAM,
  lparam: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
  use windows::Win32::Foundation::LRESULT;
  use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, WM_RBUTTONDBLCLK, WM_RBUTTONDOWN, WM_RBUTTONUP,
  };
  if code >= 0 && SCROLL_HOOK_ACTIVE.load(Ordering::Relaxed) {
    let msg = wparam.0 as u32;
    if msg == WM_RBUTTONDOWN || msg == WM_RBUTTONUP || msg == WM_RBUTTONDBLCLK {
      // 长截图期间右键一律吞掉：既不弹被截应用的右键菜单，也不会误触发退出
      return LRESULT(1);
    }
  }
  CallNextHookEx(None, code, wparam, lparam)
}

#[cfg(windows)]
unsafe extern "system" fn scroll_key_hook(
  code: i32,
  wparam: windows::Win32::Foundation::WPARAM,
  lparam: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
  use windows::Win32::Foundation::LRESULT;
  use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, VK_CONTROL, VK_MENU, VK_SHIFT,
  };
  use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, KBDLLHOOKSTRUCT, WM_KEYDOWN, WM_SYSKEYDOWN,
  };
  if code >= 0 && SCROLL_HOOK_ACTIVE.load(Ordering::Relaxed) {
    let msg = wparam.0 as u32;
    if msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN {
      let info = *(lparam.0 as *const KBDLLHOOKSTRUCT);
      let vk = info.vkCode;
      let down = |key: i32| -> bool {
        (GetAsyncKeyState(key) as u16 & 0x8000) != 0
      };
      let ctrl = down(VK_CONTROL.0 as i32);
      let shift = down(VK_SHIFT.0 as i32);
      let alt = down(VK_MENU.0 as i32);
      let action: Option<&str> = if vk == 0x1B && !ctrl && !shift && !alt {
        Some("escape")
      } else if vk == 0x0D && !ctrl && !shift && !alt {
        Some("edit")
      } else if ctrl && !alt && vk == 0x43 {
        Some("copy")
      } else if ctrl && !alt && vk == 0x54 {
        Some("pin")
      } else if ctrl && !alt && vk == 0x53 {
        Some(if shift { "quickSave" } else { "save" })
      } else if !ctrl && !alt && shift && vk == 0x43 {
        Some("ocr")
      } else if !ctrl && !shift && !alt {
        match vk {
          0x41 => Some("auto"),
          0x4A => Some("trimStart"),
          0x4B => Some("trimEnd"),
          0x45 => Some("edit"),
          _ => None,
        }
      } else {
        None
      };
      if let Some(name) = action {
        if let Ok(guard) = SCROLL_HOOK_APP.lock() {
          if let Some(app) = guard.as_ref() {
            let _ = app.emit(
              "scroll:hotkey",
              ScrollHotkeyPayload {
                key: name.to_string(),
              },
            );
          }
        }
        return LRESULT(1);
      }
    }
  }
  CallNextHookEx(None, code, wparam, lparam)
}

#[cfg(windows)]
fn ensure_scroll_hooks() {
  use std::sync::OnceLock;
  static INIT: OnceLock<()> = OnceLock::new();
  INIT.get_or_init(|| {
    std::thread::spawn(|| {
      use windows::Win32::UI::WindowsAndMessaging::{
        GetMessageW, SetWindowsHookExW, MSG, WH_KEYBOARD_LL, WH_MOUSE_LL,
      };
      unsafe {
        let _mouse = SetWindowsHookExW(WH_MOUSE_LL, Some(scroll_mouse_hook), None, 0);
        let _key = SetWindowsHookExW(WH_KEYBOARD_LL, Some(scroll_key_hook), None, 0);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {}
      }
    });
  });
}

#[derive(Default)]
pub struct ScrollState {
  inner: Mutex<Option<ScrollSession>>,
  pub auto: AtomicBool,
  pub paused: AtomicBool,
  /// 每开一轮长截图 +1。采样线程记着自己那一轮的代号，
  /// 发现代号变了就自己退出 —— 上一轮没收干净也不会留下两条线程同时抓屏。
  epoch: AtomicU64,
  /// 工具条点「完成」后最终拼接图暂存一份：覆盖层隐藏期间收不到 `scroll:finish`
  /// 事件时会卡死在 scrollMode；覆盖层可主动拉这里把结果取走。
  finished: Mutex<Option<ScrollImage>>,
  /// 长截图遮罩窗口需要画的选区信息（相对虚拟桌面 union 的逻辑坐标）
  mask_info: Mutex<Option<serde_json::Value>>,
}

impl ScrollState {
  /// 强制收掉当前这一轮：清会话、复位开关、让采样线程退出。
  /// 新一轮截图开始前调用，保证不会继承上一轮的残留状态。
  pub fn reset(&self) {
    if let Ok(mut guard) = self.inner.lock() {
      *guard = None;
    }
    if let Ok(mut guard) = self.finished.lock() {
      *guard = None;
    }
    if let Ok(mut guard) = self.mask_info.lock() {
      *guard = None;
    }
    self.auto.store(false, Ordering::SeqCst);
    self.paused.store(false, Ordering::SeqCst);
    self.epoch.fetch_add(1, Ordering::SeqCst);
    set_scroll_hook_active(false);
  }
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
pub struct Rect {
  pub x: i32,
  pub y: i32,
  pub width: u32,
  pub height: u32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollProgress {
  pub width: u32,
  pub height: u32,
  pub view_top: u32,
  pub frame_height: u32,
  pub frame_count: u32,
  pub message: Option<String>,
  /// 上/左裁剪线（px，输出坐标沿滚动方向）
  pub trim_top: u32,
  /// 下/右裁剪线（px）
  pub trim_bottom: u32,
  /// 拼接方向
  pub axis: String,
  /// 自动滚动是否开启
  pub auto: bool,
  /// 拼接结果缩略图（dataURL），前端用来画绿色当前视口框
  pub preview: Option<String>,
}

/// 拼接结果：RGBA 像素，行优先（横向长截图在内部先转置，统一按纵向算法处理）。
struct StitchBuffer {
  width: u32,
  height: u32,
  pixels: Vec<u8>,
  row_hashes: Vec<u64>,
  row_sigs: Vec<RowSig>,
}

impl StitchBuffer {
  fn new(width: u32) -> Self {
    Self {
      width,
      height: 0,
      pixels: Vec::new(),
      row_hashes: Vec::new(),
      row_sigs: Vec::new(),
    }
  }

  fn stride(&self) -> usize {
    self.width as usize * 4
  }

  fn row(&self, y: u32) -> &[u8] {
    let stride = self.stride();
    let start = y as usize * stride;
    &self.pixels[start..start + stride]
  }

  fn truncate_rows(&mut self, height: u32) {
    let height = height.min(self.height);
    self.height = height;
    self.pixels.truncate(self.stride() * height as usize);
    self.row_hashes.truncate(height as usize);
    self.row_sigs.truncate(height as usize);
  }

  fn set_from_frame(&mut self, frame: &Frame) {
    self.height = frame.height;
    self.pixels.clear();
    self.pixels.extend_from_slice(&frame.pixels);
    self.row_hashes = (0..frame.height)
      .map(|y| hash_bytes(frame.row(y)))
      .collect();
    self.row_sigs = (0..frame.height)
      .map(|y| row_sig(frame.row(y)))
      .collect();
  }

  /// 物理裁掉 [0, start) 和 [end, height) 行（PixPin 裁剪：真的把长图剪短，后续滚动从新边界继续拼）
  fn crop(&mut self, start: u32, end: u32) {
    let start = start.min(self.height);
    let end = end.clamp(start, self.height);
    if start == 0 && end == self.height {
      return;
    }
    let stride = self.stride();
    self.pixels = self.pixels[start as usize * stride..end as usize * stride].to_vec();
    self.row_hashes = self.row_hashes[start as usize..end as usize].to_vec();
    self.row_sigs = self.row_sigs[start as usize..end as usize].to_vec();
    self.height = end - start;
  }

  /// 把 frame 的 [start, end) 行接到结果末尾（只接新内容）
  fn append_rows(&mut self, frame: &Frame, start: u32, end: u32) {
    if end <= start {
      return;
    }
    let stride = self.stride();
    let old_h = self.height;
    let count = (end - start) as usize;
    self.pixels.resize(stride * (old_h as usize + count), 0);
    for i in 0..count {
      let y = start + i as u32;
      let dst = (old_h as usize + i) * stride;
      let src = y as usize * stride;
      self.pixels[dst..dst + stride].copy_from_slice(&frame.pixels[src..src + stride]);
      self.row_hashes.push(hash_bytes(&self.pixels[dst..dst + stride]));
      self.row_sigs.push(row_sig(&self.pixels[dst..dst + stride]));
    }
    self.height = old_h + count as u32;
  }

  /// 把 frame 的 [start, end) 行插到结果第 `at` 行之前（向上滚动时把新内容补到长图最前面）
  fn insert_rows(&mut self, frame: &Frame, start: u32, end: u32, at: u32) {
    if end <= start {
      return;
    }
    let stride = self.stride();
    let at = at.min(self.height);
    let count = (end - start) as usize;
    let insert_bytes = count * stride;
    let offset = at as usize * stride;
    let old_len = self.pixels.len();
    self.pixels.resize(old_len + insert_bytes, 0);
    // 先把 at 之后的内容整体后移 count 行，再把新行写进腾出来的位置
    self.pixels.copy_within(offset..old_len, offset + insert_bytes);
    for i in 0..count {
      let y = start + i as u32;
      let dst = offset + i * stride;
      let src = y as usize * stride;
      self.pixels[dst..dst + stride].copy_from_slice(&frame.pixels[src..src + stride]);
    }
    let mut hashes: Vec<u64> = (start..end).map(|y| hash_bytes(frame.row(y))).collect();
    let mut next_hashes = Vec::with_capacity(self.row_hashes.len() + count);
    next_hashes.extend_from_slice(&self.row_hashes[..at as usize]);
    next_hashes.append(&mut hashes);
    next_hashes.extend_from_slice(&self.row_hashes[at as usize..]);
    self.row_hashes = next_hashes;
    let mut sigs: Vec<RowSig> = (start..end).map(|y| row_sig(frame.row(y))).collect();
    let mut next_sigs = Vec::with_capacity(self.row_sigs.len() + count);
    next_sigs.extend_from_slice(&self.row_sigs[..at as usize]);
    next_sigs.append(&mut sigs);
    next_sigs.extend_from_slice(&self.row_sigs[at as usize..]);
    self.row_sigs = next_sigs;
    self.height += count as u32;
  }
}

fn hash_bytes(bytes: &[u8]) -> u64 {
  let mut h = 0xcbf2_9ce4_8422_2325u64;
  let chunks = bytes.len() / 8;
  for i in 0..chunks {
    let idx = i * 8;
    let value = u64::from_ne_bytes([
      bytes[idx],
      bytes[idx + 1],
      bytes[idx + 2],
      bytes[idx + 3],
      bytes[idx + 4],
      bytes[idx + 5],
      bytes[idx + 6],
      bytes[idx + 7],
    ]);
    h ^= value;
    h = h.rotate_left(13).wrapping_mul(0x100_0000_01b3);
  }
  for &byte in &bytes[chunks * 8..] {
    h ^= byte as u64;
    h = h.wrapping_mul(0x100_0000_01b3);
  }
  h ^= bytes.len() as u64;
  h = h.wrapping_mul(0x9e37_79b9_7f4a_7c15);
  h
}

/// 一帧的像素。
struct Frame {
  width: u32,
  height: u32,
  pixels: Vec<u8>,
}

impl Frame {
  fn row(&self, y: u32) -> &[u8] {
    let stride = self.width as usize * 4;
    let start = y as usize * stride;
    &self.pixels[start..start + stride]
  }

  /// 转置：原来的「列」变成「行」。横向长截图靠它复用纵向拼接算法。
  fn transpose(&self) -> Frame {
    let new_w = self.height;
    let new_h = self.width;
    let mut pixels = vec![0u8; self.pixels.len()];
    let src_stride = self.width as usize * 4;
    let dst_stride = new_w as usize * 4;
    for y in 0..self.height {
      let src_row = y as usize * src_stride;
      for x in 0..self.width {
        let src = src_row + x as usize * 4;
        let dst = x as usize * dst_stride + y as usize * 4;
        pixels[dst..dst + 4].copy_from_slice(&self.pixels[src..src + 4]);
      }
    }
    Frame {
      width: new_w,
      height: new_h,
      pixels,
    }
  }
}

struct ScrollSession {
  bounds: Rect,
  /// 内部统一按「纵向」存储，横向时帧先转置；输出时再转回来
  result: StitchBuffer,
  /// 当前视口在结果里的位置（沿滚动方向）
  view_top: u32,
  frame_count: u32,
  /// 上一帧原始像素（判断画面有没有变化，避免空抓）
  last_frame: Option<Vec<u8>>,
  /// 第一帧（转置后的方向），用来识别固定顶栏 / 底栏
  base_frame: Option<Frame>,
  bands_decided: bool,
  fixed_top: u32,
  fixed_bottom: u32,
  /// 拼接方向：纵向（默认）或横向
  axis: Axis,
  /// 裁剪线（内部结果的「行」坐标；横向下就等于输出图的左/右）
  trim_top: u32,
  trim_bottom: u32,
  /// 自动滚动状态提示
  notice: Option<String>,
  /// 自动滚动时画面连续没变化的采样次数（判断滚到底部）
  auto_stall: u32,
  /// 连续匹配失败帧数：单帧偶发失败（平滑滚动/动态内容）不弹「匹配失败」，
  /// 连续失败 >= 3 帧才提示，避免滚动时提示条疯狂闪烁
  fail_streak: u32,
  /// 当前是否处于自动滚动（同步后回给工具条）
  auto: bool,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Axis {
  Vertical,
  Horizontal,
}

/// 抓取屏幕上 `rect` 指定区域，返回 RGBA 行优先像素。
#[cfg(windows)]
fn grab_region(rect: Rect) -> Result<Frame> {
  use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ,
    SRCCOPY,
  };

  let width = rect.width as i32;
  let height = rect.height as i32;
  if width <= 0 || height <= 0 {
    return Err(AppError::new("选区尺寸无效"));
  }

  unsafe {
    let screen = GetDC(None);
    if screen.0.is_null() {
      return Err(AppError::new("获取屏幕设备上下文失败"));
    }
    let memory = CreateCompatibleDC(Some(screen));
    if memory.0.is_null() {
      ReleaseDC(None, screen);
      return Err(AppError::new("创建内存设备上下文失败"));
    }
    let bitmap = CreateCompatibleBitmap(screen, width, height);
    if bitmap.0.is_null() {
      let _ = DeleteDC(memory);
      ReleaseDC(None, screen);
      return Err(AppError::new("创建位图失败"));
    }
    let old = SelectObject(memory, HGDIOBJ(bitmap.0));

    let blit = BitBlt(
      memory,
      0,
      0,
      width,
      height,
      Some(screen),
      rect.x,
      rect.y,
      SRCCOPY,
    );

    let mut bgra = vec![0u8; (width as usize) * (height as usize) * 4];
    let mut info = BITMAPINFO {
      bmiHeader: BITMAPINFOHEADER {
        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: width,
        biHeight: -height,
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB.0,
        ..Default::default()
      },
      ..Default::default()
    };
    let lines = if blit.is_ok() {
      GetDIBits(
        memory,
        bitmap,
        0,
        height as u32,
        Some(bgra.as_mut_ptr() as *mut core::ffi::c_void),
        &mut info,
        DIB_RGB_COLORS,
      )
    } else {
      0
    };

    SelectObject(memory, old);
    let _ = DeleteObject(HGDIOBJ(bitmap.0));
    let _ = DeleteDC(memory);
    ReleaseDC(None, screen);

    if blit.is_err() || lines <= 0 {
      return Err(AppError::new("截取屏幕失败"));
    }

    for pixel in bgra.chunks_exact_mut(4) {
      pixel.swap(0, 2);
    }
    Ok(Frame {
      width: rect.width,
      height: rect.height,
      pixels: bgra,
    })
  }
}

#[cfg(not(windows))]
fn grab_region(_rect: Rect) -> Result<Frame> {
  Err(AppError::new("长截图目前仅支持 Windows"))
}

fn preview_data_url(buffer: &StitchBuffer, axis: Axis) -> Option<String> {
  use base64::{engine::general_purpose::STANDARD, Engine as _};
  use image::codecs::jpeg::JpegEncoder;
  use image::RgbImage;

  if buffer.width == 0 || buffer.height == 0 {
    return None;
  }
  let (out_w, out_h) = match axis {
    Axis::Vertical => (buffer.width, buffer.height),
    Axis::Horizontal => (buffer.height, buffer.width),
  };
  if out_w == 0 || out_h == 0 {
    return None;
  }
  // 预览窗把整张长图按屏幕可用高度等比缩放显示（最长约 1000+ 逻辑像素），
  // 缩略图分辨率要跟得上，否则放大后发糊；JPEG 体积小、编码快，不再用 PNG。
  const MAX_W: u32 = 480;
  const MAX_H: u32 = 1200;
  let scale = (MAX_W as f64 / out_w as f64)
    .min(MAX_H as f64 / out_h as f64)
    .min(1.0);
  let tw = ((out_w as f64 * scale).round() as u32).clamp(1, MAX_W);
  let th = ((out_h as f64 * scale).round() as u32).clamp(1, MAX_H);
  let mut img = RgbImage::new(tw, th);
  for ty in 0..th {
    let sy = (((ty as f64 + 0.5) / th as f64) * out_h as f64) as u32;
    let sy = sy.min(out_h - 1);
    for tx in 0..tw {
      let sx = (((tx as f64 + 0.5) / tw as f64) * out_w as f64) as u32;
      let sx = sx.min(out_w - 1);
      let idx = match axis {
        Axis::Vertical => (sy as usize * buffer.width as usize + sx as usize) * 4,
        Axis::Horizontal => (sx as usize * buffer.width as usize + sy as usize) * 4,
      };
      img.put_pixel(
        tx,
        ty,
        image::Rgb([buffer.pixels[idx], buffer.pixels[idx + 1], buffer.pixels[idx + 2]]),
      );
    }
  }
  let mut out = std::io::Cursor::new(Vec::new());
  let quality = 82u8;
  JpegEncoder::new_with_quality(&mut out, quality)
    .encode_image(&img)
    .ok()?;
  Some(format!(
    "data:image/jpeg;base64,{}",
    STANDARD.encode(out.into_inner())
  ))
}

/// 行的粗粒度「灰度指纹」：横向分 SIG_BLOCKS 块的亮度均值。
/// 精确行哈希对不上时（平滑滚动的亚像素模糊、选区里带了滚动条或小面积动态内容），
/// 整行像素全变但整体明暗轮廓仍相似，用它兜底找位移。
const SIG_BLOCKS: usize = 24;
type RowSig = [u8; SIG_BLOCKS];

fn row_sig(row: &[u8]) -> RowSig {
  let pixels = row.len() / 4;
  let mut sig = [0u8; SIG_BLOCKS];
  if pixels == 0 {
    return sig;
  }
  for b in 0..SIG_BLOCKS {
    let x0 = b * pixels / SIG_BLOCKS;
    let x1 = (((b + 1) * pixels) / SIG_BLOCKS).max(x0 + 1).min(pixels);
    let mut sum = 0u32;
    for x in x0..x1 {
      let idx = x * 4;
      // BGRA：B,G,R,A，偏绿权重贴近人眼亮度
      sum += (row[idx] as u32 * 3 + row[idx + 1] as u32 * 6 + row[idx + 2] as u32) / 10;
    }
    sig[b] = (sum / (x1 - x0).max(1) as u32).min(255) as u8;
  }
  sig
}

fn sig_dist(a: &RowSig, b: &RowSig) -> u32 {
  let mut sum = 0u32;
  for i in 0..SIG_BLOCKS {
    sum += (a[i] as i32 - b[i] as i32).unsigned_abs();
  }
  sum / SIG_BLOCKS as u32
}

impl ScrollSession {
  fn new(bounds: Rect, axis: Axis) -> Self {
    let width = match axis {
      Axis::Vertical => bounds.width,
      Axis::Horizontal => bounds.height,
    };
    Self {
      bounds,
      result: StitchBuffer::new(width),
      view_top: 0,
      frame_count: 0,
      last_frame: None,
      base_frame: None,
      bands_decided: false,
      fixed_top: 0,
      fixed_bottom: 0,
      axis,
      trim_top: 0,
      trim_bottom: 0,
      notice: None,
      auto_stall: 0,
      fail_streak: 0,
      auto: false,
    }
  }

  /// 当前视口沿滚动方向的长度（去掉固定顶/底栏后的可滚动部分）
  fn viewport_len(&self) -> u32 {
    let fh = match self.axis {
      Axis::Vertical => self.bounds.height,
      Axis::Horizontal => self.bounds.width,
    };
    fh.saturating_sub(self.fixed_top + self.fixed_bottom).max(1)
  }

  /// 在结果里找当前帧的位置。返回带符号的 shift：
  ///   frame 的第 y 行 ↔ 结果的第 (y + shift) 行（y 只在可滚动带内）。
  ///   shift >= 0：向下滚（往后追加）；shift < 0：向上滚（往前补新内容）。
  fn locate(
    &self,
    frame: &Frame,
    frame_hashes: &[u64],
    moving_start: u32,
    moving_end: u32,
  ) -> Option<i32> {
    let rh = self.result.height;
    if rh == 0 || moving_end <= moving_start {
      return None;
    }
    let rh_i = rh as i64;
    let moving_height = moving_end - moving_start;
    let min_overlap = (((moving_height as f64) * 0.15).ceil() as u32)
      .max(4)
      .min(moving_height.saturating_sub(1).max(1));
    if rh < min_overlap {
      return None;
    }
    let mut candidates: Vec<i32> = Vec::new();
    // 多取几行做锚点：中间行被动态内容占到也不会整帧匹配失败。
    // 锚点行在结果里的位置 p 直接决定 shift = p - y（可为负 = 向上滚）。
    for (index, frac) in [0.5f64, 0.35, 0.65, 0.2, 0.8].iter().enumerate() {
      if index > 0 && !candidates.is_empty() {
        break;
      }
      let y = moving_start + (((moving_height as f64) * frac) as u32).min(moving_height - 1);
      let anchor_hash = frame_hashes[y as usize];
      for p in 0..rh {
        if self.result.row_hashes[p as usize] == anchor_hash
          && self.result.row(p) == frame.row(y)
        {
          candidates.push(p as i32 - y as i32);
        }
      }
    }
    if candidates.is_empty() {
      return None;
    }
    candidates.sort_unstable();
    candidates.dedup();
    let mut best: Option<(i32, u32, u32)> = None; // (shift, diff, overlap)
    for shift in candidates {
      let s = shift as i64;
      // frame 行 y 与结果行 y + s 都有效的区间
      let y0 = (moving_start as i64).max(-s);
      let y1 = (moving_end as i64).min(rh_i - s);
      if y1 <= y0 {
        continue;
      }
      let overlap = (y1 - y0) as u32;
      if overlap < min_overlap {
        continue;
      }
      // 允许少量动态行（光标闪烁、进度条等）：最多 8% 的行不一致
      let max_diff = (((overlap as f64) * 0.08).floor() as u32)
        .max(3)
        .min(overlap);
      let mut diff = 0u32;
      let mut ok = true;
      for y in y0..y1 {
        let ry = (y + s) as usize;
        if self.result.row_hashes[ry] != frame_hashes[y as usize] {
          diff += 1;
          if diff > max_diff {
            ok = false;
            break;
          }
        }
      }
      if !ok {
        continue;
      }
      let better = match best {
        None => true,
        Some((_, best_diff, best_overlap)) => {
          if diff != best_diff {
            diff < best_diff
          } else {
            overlap > best_overlap
          }
        }
      };
      if better {
        best = Some((shift, diff, overlap));
      }
    }
    best.map(|(shift, _, _)| shift)
  }

  /// 模糊定位：用行灰度指纹找最可能的位移。
  /// 触发条件（精确匹配失败）通常是：页面平滑滚动的亚像素模糊、选区含滚动条、滚动时有少量动态内容。
  /// 返回带符号 shift，语义与 locate 相同。
  fn locate_fuzzy(
    &self,
    frame_sigs: &[RowSig],
    moving_start: u32,
    moving_end: u32,
  ) -> Option<i32> {
    let rh = self.result.height;
    if rh == 0 || moving_end <= moving_start || frame_sigs.len() < moving_end as usize {
      return None;
    }
    let rh_i = rh as i64;
    let moving_height = moving_end - moving_start;
    let min_overlap = (((moving_height as f64) * 0.15).ceil() as u32)
      .max(4)
      .min(moving_height.saturating_sub(1).max(1));
    if rh < min_overlap {
      return None;
    }
    // 行指纹平均差（0~255）：锚点行接受上限 / 单行算「好」/ 单行算「坏」/ 平均上限 / 坏行占比上限
    const ANCHOR_ACCEPT: u32 = 20;
    const ROW_BAD: u32 = 24;
    const BAD_RATIO: f64 = 0.2;
    const AVG_LIMIT: u32 = 18;
    let mut candidates: Vec<i32> = Vec::new();
    for frac in [0.5f64, 0.35, 0.65, 0.2, 0.8] {
      let y = moving_start + (((moving_height as f64) * frac) as u32).min(moving_height - 1);
      let target = &frame_sigs[y as usize];
      // 取结果里最相似的 3 行做候选（重复排版时多留几个）
      let mut top: Vec<(u32, u32)> = Vec::new();
      for p in 0..rh {
        let d = sig_dist(target, &self.result.row_sigs[p as usize]);
        if d > ANCHOR_ACCEPT {
          continue;
        }
        if top.len() < 3 {
          top.push((d, p));
          top.sort_unstable();
        } else if d < top[2].0 {
          top[2] = (d, p);
          top.sort_unstable();
        }
      }
      for (_, p) in top {
        candidates.push(p as i32 - y as i32);
      }
      if !candidates.is_empty() {
        break;
      }
    }
    if candidates.is_empty() {
      return None;
    }
    candidates.sort_unstable();
    candidates.dedup();
    let mut best: Option<(i32, u32, u32)> = None; // (shift, avg, overlap)
    for shift in candidates {
      let s = shift as i64;
      let y0 = (moving_start as i64).max(-s);
      let y1 = (moving_end as i64).min(rh_i - s);
      if y1 <= y0 {
        continue;
      }
      let overlap = (y1 - y0) as u32;
      if overlap < min_overlap {
        continue;
      }
      // 最多抽查 64 行
      let step = (overlap / 64).max(1);
      let mut total = 0u64;
      let mut count = 0u32;
      let mut bad = 0u32;
      let mut y = y0 as u32;
      while y < y1 as u32 {
        let ry = (y as i64 + s) as u32;
        let d = sig_dist(&frame_sigs[y as usize], &self.result.row_sigs[ry as usize]);
        total += d as u64;
        count += 1;
        if d > ROW_BAD {
          bad += 1;
        }
        y += step;
      }
      if count == 0 || (bad as f64 / count as f64) > BAD_RATIO {
        continue;
      }
      let avg = (total / count as u64) as u32;
      if avg > AVG_LIMIT {
        continue;
      }
      let better = match best {
        None => true,
        Some((_, best_avg, best_overlap)) => {
          if avg != best_avg {
            avg < best_avg
          } else {
            overlap > best_overlap
          }
        }
      };
      if better {
        best = Some((shift, avg, overlap));
      }
    }
    best.map(|(shift, _, _)| shift)
  }

  /// 把一帧并入拼接结果，返回新的进度。
  fn push(&mut self, raw: &Frame) -> Result<ScrollProgress> {
    // 横向：先转置，后面完全复用纵向算法；输出时再转回来
    let transposed = if self.axis == Axis::Horizontal {
      Some(raw.transpose())
    } else {
      None
    };
    let frame = transposed.as_ref().unwrap_or(raw);
    if self.result.width != 0 && frame.width != self.result.width {
      return Err(AppError::new("帧宽度与选区不一致"));
    }
    if self.frame_count == 0 {
      self.result.set_from_frame(frame);
      self.base_frame = Some(Frame {
        width: frame.width,
        height: frame.height,
        pixels: frame.pixels.clone(),
      });
      self.view_top = 0;
      self.frame_count = 1;
      self.trim_top = 0;
      self.trim_bottom = frame.height;
      return Ok(self.progress());
    }

    let fh = frame.height;
    // 第一次真正滚动后识别固定顶栏 / 底栏：例如聊天窗口标题栏、底部输入框
    if !self.bands_decided {
      if let Some(base) = &self.base_frame {
        let mut prefix = 0u32;
        while prefix < fh && base.row(prefix) == frame.row(prefix) {
          prefix += 1;
        }
        let mut suffix = 0u32;
        while suffix < fh.saturating_sub(prefix)
          && base.row(fh - 1 - suffix) == frame.row(fh - 1 - suffix)
        {
          suffix += 1;
        }
        let changed = fh.saturating_sub(prefix + suffix);
        if changed < (fh / 6).max(6) {
          // 局部动画 / 悬停变化，还不是滚动；保持原结果等下一次
          return Ok(self.progress());
        }
        let threshold = (((fh as f64) * 0.035).ceil() as u32).max(4);
        let mut top = if prefix >= threshold { prefix } else { 0 };
        let mut bottom = if suffix >= threshold { suffix } else { 0 };
        if (top + bottom) as f64 > fh as f64 * 0.55 {
          top = 0;
          bottom = 0;
        }
        self.fixed_top = top;
        self.fixed_bottom = bottom;
        self.bands_decided = true;
        // 第一帧底部那块固定底栏不应该留在结果中间，先截掉（顶部固定栏保留一次）
        if bottom > 0 {
          let keep = fh - bottom;
          self.result.truncate_rows(keep);
          if self.trim_bottom > keep {
            self.trim_bottom = keep;
          }
        }
      }
    }

    let fix_top = self.fixed_top.min(fh.saturating_sub(1));
    let fix_bottom = self
      .fixed_bottom
      .min(fh.saturating_sub(fix_top.saturating_add(1)));
    let moving_start = fix_top;
    let moving_end = fh.saturating_sub(fix_bottom);
    if moving_end <= moving_start {
      return Err(AppError::new("固定区域占比过大，请重新框选"));
    }
    let frame_hashes: Vec<u64> = (0..fh).map(|y| hash_bytes(frame.row(y))).collect();
    // 精确行哈希匹配（整行像素完全一致）；对不上时退到模糊匹配（平滑滚动 / 带滚动条 / 少量动态行）
    let located = match self.locate(frame, &frame_hashes, moving_start, moving_end) {
      Some(shift) => Some(shift),
      None => {
        let frame_sigs: Vec<RowSig> = (0..fh).map(|y| row_sig(frame.row(y))).collect();
        self.locate_fuzzy(&frame_sigs, moving_start, moving_end)
      }
    };
    match located {
      Some(shift) if shift >= 0 => {
        let shift = shift as u32;
        let old_h = self.result.height;
        // 当前帧落在结果末尾之外的行才是新内容
        let start_y = moving_start.max(old_h.saturating_sub(shift));
        self.result.append_rows(frame, start_y, moving_end);
        self.view_top = moving_start + shift;
        self.frame_count += 1;
        // 只有「底部裁剪线原本就在末尾（未手工裁过）」时才跟着长图一起延长；
        // 用户裁过底部（trim_bottom < old_h）时保持裁剪位置，不能被新拼进来的内容冲掉
        if self.trim_bottom >= old_h {
          self.trim_bottom = self.result.height;
        }
        // 关键：匹配成功后必须清掉上一条失败/提示，否则 progress().message 一直带着
        // 旧的「匹配失败」。采样线程靠 progress.message.is_none() 判断成功与否，
        // 一旦失败过一次就再也回不到成功分支 —— 表现就是一直提示匹配失败、
        // 自动滚动停摆、往回滚（向上滚）看着像没反应。
        self.notice = None;
        Ok(self.progress())
      }
      Some(shift) => {
        // 向上滚动：当前画面比长图顶部还靠前，把 frame 顶部新露出的 delta 行插到长图最前面
        let delta = ((-shift) as u32).min(moving_end.saturating_sub(moving_start));
        if delta > 0 {
          let old_h = self.result.height;
          self.result
            .insert_rows(frame, moving_start, moving_start + delta, moving_start);
          // 原内容整体下移 delta 行：裁剪边界跟着平移；原来在末尾的底部裁剪线保持到新末尾
          if self.trim_top > 0 {
            self.trim_top = (self.trim_top.saturating_add(delta))
              .min(self.result.height.saturating_sub(1));
          }
          self.trim_bottom = if self.trim_bottom >= old_h {
            self.result.height
          } else {
            self.trim_bottom.saturating_add(delta)
          };
          if self.trim_bottom <= self.trim_top {
            self.trim_bottom = self.result.height;
          }
        }
        self.view_top = moving_start;
        self.frame_count += 1;
        self.notice = None;
        Ok(self.progress())
      }
      None => {
        let mut progress = self.progress();
        progress.message = Some("匹配失败：请往回滚一点，或放慢滚动速度".into());
        Ok(progress)
      }
    }
  }

  fn progress(&self) -> ScrollProgress {
    let axis_len = self.result.height;
    let (width, height) = match self.axis {
      Axis::Vertical => (self.result.width, self.result.height),
      Axis::Horizontal => (self.result.height, self.result.width),
    };
    let trim_top = self.trim_top.min(axis_len);
    let trim_bottom = if axis_len == 0 {
      0
    } else {
      self.trim_bottom.clamp((trim_top + 1).min(axis_len), axis_len)
    };
    ScrollProgress {
      width,
      height,
      view_top: self.view_top,
      frame_height: self.viewport_len(),
      frame_count: self.frame_count,
      message: self.notice.clone(),
      trim_top,
      trim_bottom,
      axis: match self.axis {
        Axis::Vertical => "y".into(),
        Axis::Horizontal => "x".into(),
      },
      auto: self.auto,
      preview: preview_data_url(&self.result, self.axis),
    }
  }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollImage {
  pub data_url: String,
  pub width: u32,
  pub height: u32,
}

#[cfg(windows)]
fn cursor_inside(rect: Rect) -> bool {
  use windows::Win32::Foundation::POINT;
  use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
  let mut point = POINT::default();
  unsafe {
    GetCursorPos(&mut point).is_ok()
      && point.x >= rect.x
      && point.x < rect.x + rect.width as i32
      && point.y >= rect.y
      && point.y < rect.y + rect.height as i32
  }
}

#[cfg(not(windows))]
fn cursor_inside(_rect: Rect) -> bool {
  true
}

/// 往鼠标所在窗口注入滚轮。amount 正数 = 向下 / 向右；不动鼠标、不抢焦点。
#[cfg(windows)]
fn send_wheel(axis: Axis, amount: i32) -> bool {
  use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_MOUSE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_WHEEL, MOUSEINPUT,
  };
  let amount = if amount == 0 { 1 } else { amount };
  let (flags, data) = match axis {
    // 纵向滚轮：mouseData 正数是向上滚，所以向下要传负数
    Axis::Vertical => (MOUSEEVENTF_WHEEL, (-amount * 120) as u32),
    // 横向滚轮：正数是向右
    Axis::Horizontal => (MOUSEEVENTF_HWHEEL, (amount * 120) as u32),
  };
  let input = INPUT {
    r#type: INPUT_MOUSE,
    Anonymous: windows::Win32::UI::Input::KeyboardAndMouse::INPUT_0 {
      mi: MOUSEINPUT {
        dx: 0,
        dy: 0,
        mouseData: data,
        dwFlags: flags,
        time: 0,
        dwExtraInfo: 0,
      },
    },
  };
  unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) > 0 }
}

#[cfg(not(windows))]
fn send_wheel(_axis: Axis, _amount: i32) -> bool {
  false
}

/// 自动滚动每一步滚多少格：按选区大小自适应（PixPin 同款思路），保证相邻两屏有足够重叠
fn auto_notches(axis: Axis, bounds: Rect) -> i32 {
  // 每步滚动量不能超过视口高度的 ~1/3，否则相邻两屏没有重叠，匹配必失败。
  // 不同应用的滚轮一格距离不一样（Chrome 约 100px，记事本约 60px），
  // 这里按选区大小保守给 1~5 格。
  match axis {
    Axis::Vertical => ((bounds.height as f64 / 260.0).floor() as i32).clamp(1, 5),
    Axis::Horizontal => ((bounds.width as f64 / 320.0).floor() as i32).clamp(1, 4),
  }
}

#[tauri::command]
pub fn capture_scroll_wheel(axis: String, amount: i32) -> Result<bool> {
  let dir = if axis == "x" {
    Axis::Horizontal
  } else {
    Axis::Vertical
  };
  if send_wheel(dir, amount) {
    Ok(true)
  } else {
    Err(AppError::new("滚动注入失败"))
  }
}

/// 长截图期间让覆盖层穿透鼠标：滚轮和点击要落到下面的窗口，覆盖层才能继续滚动。
#[tauri::command]
pub fn capture_scroll_set_pass(window: tauri::WebviewWindow, pass: bool) {
  let _ = window.set_ignore_cursor_events(pass);
}

/// 长截图工具条窗口：浮在选区下方，负责进度显示与完成/取消。
/// 覆盖层在这期间整体隐藏，屏幕上看到的是真实桌面。
///
/// 必须 async：sync 命令会在主线程上执行，而 `WebviewWindowBuilder::build()`
/// 要等 WebView2 创建完成（内部靠消息泵等待）—— 在主线程的消息回调里再跑嵌套
/// 消息泵会把整个程序卡死：工具条命令永远不返回，之后覆盖层、热键、按钮全部没反应。
#[tauri::command]
pub async fn capture_scroll_window_open(
  app: tauri::AppHandle,
  state: State<'_, AppState>,
  x: f64,
  y: f64,
) -> Result<bool> {
  use tauri::{WebviewUrl, WebviewWindowBuilder};

  if let Some(old) = app.get_webview_window("scroll") {
    // destroy 是立刻销毁；close 走 CloseRequested，窗口还没真正消失时
    // 用同一个 label 再建会失败，长截图工具条就再也开不出来了
    let _ = old.destroy();
  }
  const W: f64 = 500.0;
  const H: f64 = 58.0;
  eprintln!("[capture] 打开长截图工具条 ({x}, {y}) {W}x{H}");
  let window = WebviewWindowBuilder::new(&app, "scroll", WebviewUrl::App("pages/scroll.html".into()))
    .title("M 长截图")
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    // 透明窗口：四周留一点透明边给浮起工具条的圆角阴影（贴图窗口同款方案）
    .transparent(true)
    // 工具条不抢焦点：点按钮后前台仍是被截的应用，滚轮/键盘继续作用于它；
    // 长截图的快捷键由低层键盘钩子统一接管（scroll:hotkey）
    .focused(false)
    .position(x, y)
    .inner_size(W, H)
    .additional_browser_args(crate::WEBVIEW_BROWSER_ARGS)
    .build()
    .map_err(|error| {
      eprintln!("[capture] 创建长截图工具条失败：{error}");
      AppError::new(format!("创建长截图工具条失败：{error}"))
    })?;
  let _ = window.set_ignore_cursor_events(false);
  crate::platform::win32::set_no_activate(&window);
  crate::platform::win32::disable_transitions(&window);
  let _ = state;
  Ok(true)
}

/// 工具条折叠/展开时调整自身高度（宽度保持 468）
#[tauri::command]
pub fn capture_scroll_window_resize(window: tauri::WebviewWindow, height: f64) -> Result<bool> {
  window
    .set_size(tauri::LogicalSize::new(500.0, height.clamp(44.0, 236.0)))
    .map_err(|error| AppError::new(format!("调整长截图工具条失败：{error}")))?;
  Ok(true)
}

/// 长截图浮窗创建完成后调用：把焦点还给截图前的应用，保证滚轮/键盘直接作用于它
#[tauri::command]
pub fn capture_scroll_refocus(state: State<'_, AppState>) -> bool {
  if let Ok(guard) = state.capture.prev_fg.lock() {
    if let Some(prev) = *guard {
      crate::platform::win32::restore_foreground(Some(prev));
      return true;
    }
  }
  false
}

/// 关闭长截图的全部浮窗：工具条 + 选区遮罩 + 拼接预览
#[tauri::command]
pub fn capture_scroll_window_close(app: tauri::AppHandle) -> Result<bool> {
  set_scroll_hook_active(false);
  let windows: Vec<_> = ["scroll", "scrollmask", "scrollpreview"]
    .into_iter()
    .filter_map(|label| app.get_webview_window(label))
    .collect();
  if windows.is_empty() {
    return Ok(false);
  }
  // 必须在后台线程调 destroy：sync 命令跑在主线程，而 tauri-runtime-wry 在
  // 主线程上处理 WindowMessage::Destroy 会直接 panic（= 0xCFFFFFFF 崩溃）。
  std::thread::spawn(move || {
    for window in windows {
      let _ = window.destroy();
    }
  });
  Ok(true)
}

/// 长截图时屏幕上的「选区遮罩」窗口：透明、鼠标穿透、对抓屏不可见。
/// 绘制选区外变暗 + 选区蓝框，让用户还看得到自己框的范围（飞书 / PixPin 同款）。
#[tauri::command]
pub async fn capture_scroll_mask_open(
  app: tauri::AppHandle,
  state: State<'_, AppState>,
  x: f64,
  y: f64,
  width: f64,
  height: f64,
  sx: f64,
  sy: f64,
  sw: f64,
  sh: f64,
) -> Result<bool> {
  use tauri::{WebviewUrl, WebviewWindowBuilder};

  if let Some(old) = app.get_webview_window("scrollmask") {
    let _ = old.destroy();
  }
  if let Ok(mut guard) = state.capture.scroll.mask_info.lock() {
    *guard = Some(serde_json::json!({
      "width": width,
      "height": height,
      "x": sx,
      "y": sy,
      "w": sw,
      "h": sh,
    }));
  }
  let window = WebviewWindowBuilder::new(&app, "scrollmask", WebviewUrl::App("pages/scrollmask.html".into()))
    .title("M 长截图选区")
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .focused(false)
    .position(x, y)
    .inner_size(width.max(1.0), height.max(1.0))
    .additional_browser_args(crate::WEBVIEW_BROWSER_ARGS)
    .build()
    .map_err(|error| AppError::new(format!("创建长截图遮罩失败：{error}")))?;
  let _ = window.set_ignore_cursor_events(true);
  crate::platform::win32::set_no_activate(&window);
  crate::platform::win32::disable_transitions(&window);
  // 遮罩窗口挖掉选区：选区内部没有任何窗口，BitBlt 抓屏和鼠标滚轮都直达下面的应用
  crate::platform::win32::set_hole_region(&window, sx, sy, sw, sh);
  crate::platform::win32::webview_visible(&window);
  Ok(true)
}

#[tauri::command]
pub fn capture_scroll_mask_info(state: State<'_, AppState>) -> serde_json::Value {
  state
    .capture
    .scroll
    .mask_info
    .lock()
    .ok()
    .and_then(|guard| guard.clone())
    .unwrap_or(serde_json::Value::Null)
}

/// 长截图侧边「拼接预览」窗口：透明、鼠标穿透、对抓屏不可见
#[tauri::command]
pub async fn capture_scroll_preview_open(
  app: tauri::AppHandle,
  x: f64,
  y: f64,
  width: f64,
  height: f64,
) -> Result<bool> {
  use tauri::{WebviewUrl, WebviewWindowBuilder};

  if let Some(old) = app.get_webview_window("scrollpreview") {
    let _ = old.destroy();
  }
  let window = WebviewWindowBuilder::new(&app, "scrollpreview", WebviewUrl::App("pages/scrollpreview.html".into()))
    .title("M 长截图预览")
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .focused(false)
    .position(x, y)
    .inner_size(width.max(1.0), height.max(1.0))
    .additional_browser_args(crate::WEBVIEW_BROWSER_ARGS)
    .build()
    .map_err(|error| AppError::new(format!("创建长截图预览失败：{error}")))?;
  let _ = window.set_ignore_cursor_events(true);
  crate::platform::win32::set_no_activate(&window);
  // 后建也要显式置顶一次，确保压在选区遮罩（同为置顶窗）之上
  let _ = window.set_always_on_top(true);
  crate::platform::win32::disable_transitions(&window);
  crate::platform::win32::webview_visible(&window);
  Ok(true)
}

#[tauri::command]
pub fn capture_scroll_start(
  app: AppHandle,
  state: State<'_, AppState>,
  bounds: Rect,
) -> Result<bool> {
  if bounds.width == 0 || bounds.height == 0 {
    return Err(AppError::new("截图区域为空"));
  }
  let first = grab_region(bounds)?;
  let mut session = ScrollSession::new(bounds, Axis::Vertical);
  let progress = session.push(&first)?;
  session.trim_bottom = session.result.height;
  session.last_frame = Some(first.pixels);

  let mut guard = state
    .capture
    .scroll
    .inner
    .lock()
    .map_err(|_| AppError::new("长截图状态异常"))?;
  *guard = Some(session);
  drop(guard);
  // 上一轮可能还留着暂停/自动滚动状态，新的一轮必须从干净状态开始
  state.capture.scroll.paused.store(false, Ordering::SeqCst);
  state.capture.scroll.auto.store(false, Ordering::SeqCst);

  // 把前台还给被截的应用：滚轮/键盘输入才能直达它（不依赖系统「悬停滚动非活动窗口」开关）
  if let Ok(guard) = state.capture.prev_fg.lock() {
    if let Some(prev) = *guard {
      crate::platform::win32::restore_foreground(Some(prev));
    }
  }
  if let Ok(mut guard) = SCROLL_HOOK_APP.lock() {
    *guard = Some(app.clone());
  }
  set_scroll_hook_active(true);
  let _ = app.emit("scroll:meta", &progress);
  spawn_sampler(app);
  Ok(true)
}

/// 后台采样：每 100ms 抓一帧，画面变了就尝试拼接；自动滚动也在这个线程里驱动。
/// 自动滚动只在鼠标位于选区内时进行（和 PixPin 一样），鼠标移出去就暂停，
/// 方便用户去点工具条；滚到底部画面长时间不变会自动停止。
fn spawn_sampler(app: AppHandle) {
  let epoch = app
    .state::<AppState>()
    .capture
    .scroll
    .epoch
    .fetch_add(1, Ordering::SeqCst)
    + 1;
  std::thread::spawn(move || loop {
    std::thread::sleep(std::time::Duration::from_millis(60));
    let state = app.state::<AppState>();
    if state.capture.scroll.epoch.load(Ordering::SeqCst) != epoch {
      return;
    }
    let active = state
      .capture
      .scroll
      .inner
      .lock()
      .map(|guard| guard.is_some())
      .unwrap_or(false);
    if !active {
      return;
    }
    if state.capture.scroll.paused.load(Ordering::Relaxed) {
      continue;
    }
    let bounds = {
      let Ok(guard) = state.capture.scroll.inner.lock() else {
        return;
      };
      match guard.as_ref() {
        Some(session) => session.bounds,
        None => return,
      }
    };
    let Ok(frame) = grab_region(bounds) else {
      continue;
    };
    let auto_enabled = state.capture.scroll.auto.load(Ordering::Relaxed);
    let cursor_ok = cursor_inside(bounds);
    let mut auto_after = auto_enabled;
    let mut emit = false;
    let mut wheel: Option<(Axis, i32)> = None;
    let mut failure_message: Option<String> = None;
    {
      let Ok(mut guard) = state.capture.scroll.inner.lock() else {
        return;
      };
      let Some(session) = guard.as_mut() else {
        return;
      };
      let auto_toggled = session.auto != auto_enabled;
      session.auto = auto_enabled;
      if auto_toggled {
        emit = true;
      }
      let changed = !session
        .last_frame
        .as_ref()
        .map(|last| last == &frame.pixels)
        .unwrap_or(false);
      if changed {
        // 不管这次匹配成功与否都记下最后一帧：否则匹配失败后每一轮都会拿同一帧
        // 反复重试、永远不进入「画面稳定」分支，自动滚动也就再也不会发下一次滚轮。
        session.last_frame = Some(frame.pixels.clone());
        match session.push(&frame) {
          Ok(progress) => {
            if progress.message.is_none() {
              session.auto_stall = 0;
              session.fail_streak = 0;
              session.notice = None;
              super::dbg_log(&format!(
                "scroll frame ok top={} h={} frames={}",
                progress.view_top, progress.height, progress.frame_count
              ));
            } else {
              let message = progress.message.clone().unwrap_or_default();
              session.fail_streak = session.fail_streak.saturating_add(1);
              super::dbg_log(&format!(
                "scroll frame fail(# {}) {} top={} h={}",
                session.fail_streak, message, progress.view_top, progress.height
              ));
              // 连续失败才提示：偶发一帧失败（动态内容/平滑滚动中间态）静默跳过，
              // 下一帧匹配上就继续，避免工具条下方提示反复闪「匹配失败」
              if session.fail_streak >= 3 {
                failure_message = Some(message.clone());
                session.notice = Some(message);
              }
              if auto_enabled {
                auto_after = false;
                session.auto = false;
                session.auto_stall = 0;
              }
            }
            emit = true;
          }
          Err(error) => {
            let message = error.to_string();
            session.fail_streak = session.fail_streak.saturating_add(1);
            if session.fail_streak >= 3 {
              failure_message = Some(message.clone());
              session.notice = Some(message);
            }
            if auto_enabled {
              auto_after = false;
              session.auto = false;
              session.auto_stall = 0;
            }
            emit = true;
          }
        }
      }
      if !auto_enabled
        && session
          .notice
          .as_deref()
          .map(|text| text.starts_with("把鼠标移到选区内"))
          .unwrap_or(false)
      {
        session.notice = None;
        emit = true;
      }
      if auto_enabled {
        if !cursor_ok {
          let outside = "把鼠标移到选区内以自动滚动";
          if session.notice.as_deref() != Some(outside) {
            session.notice = Some(outside.into());
            session.auto_stall = 0;
            emit = true;
          }
        } else {
          if session.notice.as_deref() == Some("把鼠标移到选区内以自动滚动") {
            session.notice = None;
            emit = true;
          }
          if !changed {
            session.auto_stall += 1;
            if session.auto_stall == 1 {
              wheel = Some((session.axis, auto_notches(session.axis, bounds)));
            } else if session.auto_stall >= 22 {
              auto_after = false;
              session.auto = false;
              session.auto_stall = 0;
              session.notice = Some("已滚动到底部，按 A 可继续或点完成".into());
              emit = true;
            }
          }
        }
      }
    }
    if let Some((axis, notches)) = wheel {
      let _ = send_wheel(axis, notches);
    }
    if auto_after != auto_enabled {
      state.capture.scroll.auto.store(auto_after, Ordering::Relaxed);
      emit = true;
    }
    if emit {
      let Ok(mut guard) = state.capture.scroll.inner.lock() else {
        continue;
      };
      let Some(session) = guard.as_mut() else {
        return;
      };
      session.auto = auto_after;
      let mut progress = session.progress();
      if let Some(message) = failure_message {
        progress.message = Some(message);
      }
      let _ = app.emit("scroll:meta", &progress);
    }
  });
}

#[tauri::command]
pub fn capture_scroll_tick(app: AppHandle, state: State<'_, AppState>) -> Result<bool> {
  let bounds = {
    let guard = state
      .capture
      .scroll
      .inner
      .lock()
      .map_err(|_| AppError::new("长截图状态异常"))?;
    match guard.as_ref() {
      Some(session) => session.bounds,
      None => return Ok(false),
    }
  };
  if state.capture.scroll.paused.load(Ordering::Relaxed) {
    return Ok(false);
  }
  let frame = grab_region(bounds)?;
  let progress = {
    let mut guard = state
      .capture
      .scroll
      .inner
      .lock()
      .map_err(|_| AppError::new("长截图状态异常"))?;
    let Some(session) = guard.as_mut() else {
      return Ok(false);
    };
    let changed = !session
      .last_frame
      .as_ref()
      .map(|last| last == &frame.pixels)
      .unwrap_or(false);
    if !changed {
      return Ok(true);
    }
    let progress = session.push(&frame)?;
    if progress.message.is_none() {
      session.last_frame = Some(frame.pixels.clone());
    }
    progress
  };
  let ok = progress.message.is_none();
  let _ = app.emit("scroll:meta", &progress);
  Ok(ok)
}

/// 设置上下裁剪线（结果坐标，px）。顶部 ≤ 底部。
#[tauri::command]
pub fn capture_scroll_trim(
  app: AppHandle,
  state: State<'_, AppState>,
  top: u32,
  bottom: u32,
) -> Result<bool> {
  let progress = {
    let mut guard = state
      .capture
      .scroll
      .inner
      .lock()
      .map_err(|_| AppError::new("长截图状态异常"))?;
    let Some(session) = guard.as_mut() else {
      return Ok(false);
    };
    let h = session.result.height;
    if h == 0 {
      return Ok(false);
    }
    let top = top.min(h - 1);
    let bottom = bottom.clamp(top + 1, h);
    if top > 0 || bottom < h {
      // PixPin 式裁剪：真的把长图剪短（不是悬着的裁剪线），后续上下滚动从新边界继续拼，
      // 否则裁过开头+结尾后继续滚，内容会落在裁剪线外，预览/绿框全都不动像坏了一样
      session.result.crop(top, bottom);
      session.view_top = session
        .view_top
        .saturating_sub(top)
        .min(session.result.height.saturating_sub(1));
      session.trim_top = 0;
      session.trim_bottom = session.result.height;
    }
    session.progress()
  };
  // 裁剪后必须广播一次：工具条/预览窗都等这条 meta 刷新尺寸、绿框
  let _ = app.emit("scroll:meta", &progress);
  Ok(true)
}

/// 当前拼接进度快照。
///
/// 工具条窗口是在 `capture_scroll_start` 之后才创建的，`scroll:meta` 事件发出时
/// 没人监听；前端 `listen` 又是异步 IPC，挂载时很容易错过第一条事件。
/// 工具条挂载后调用这里主动拉一次，不依赖事件时序。
#[tauri::command]
pub fn capture_scroll_meta(
  state: State<'_, AppState>,
  light: Option<bool>,
) -> Option<ScrollProgress> {
  let light = light.unwrap_or(false);
  state
    .capture
    .scroll
    .inner
    .lock()
    .ok()
    .and_then(|guard| guard.as_ref().map(|session| {
      let mut progress = session.progress();
      // 预览页兜底轮询用 light：不带缩略图，避免空闲时反复 JPEG 编码拖慢主线程
      if light {
        progress.preview = None;
      }
      progress
    }))
}

/// 切换拼接方向（纵向 / 横向）。换方向后原拼接结果没法直接沿用，从当前画面重新开始。
#[tauri::command]
pub fn capture_scroll_axis(
  app: AppHandle,
  state: State<'_, AppState>,
  axis: String,
) -> Result<bool> {
  let target = if axis == "x" {
    Axis::Horizontal
  } else {
    Axis::Vertical
  };
  let mut guard = state
    .capture
    .scroll
    .inner
    .lock()
    .map_err(|_| AppError::new("长截图状态异常"))?;
  let Some(old) = guard.as_ref() else {
    return Ok(false);
  };
  if old.axis == target {
    return Ok(true);
  }
  let bounds = old.bounds;
  let raw = match old.last_frame.clone() {
    Some(pixels) => Frame {
      width: bounds.width,
      height: bounds.height,
      pixels,
    },
    None => grab_region(bounds)?,
  };
  let mut session = ScrollSession::new(bounds, target);
  session.push(&raw)?;
  session.trim_bottom = session.result.height;
  session.last_frame = Some(raw.pixels.clone());
  session.auto = state.capture.scroll.auto.load(Ordering::Relaxed);
  session.notice = Some(if target == Axis::Horizontal {
    "已切换为横向，重新开始拼接".into()
  } else {
    "已切换为纵向，重新开始拼接".into()
  });
  let progress = session.progress();
  *guard = Some(session);
  drop(guard);
  let _ = app.emit("scroll:meta", &progress);
  Ok(true)
}

/// 取当前拼接结果的编码图，但**不结束**会话（文字识别等操作用）。
#[tauri::command]
pub fn capture_scroll_peek_image(state: State<'_, AppState>) -> Result<ScrollImage> {
  let guard = state
    .capture
    .scroll
    .inner
    .lock()
    .map_err(|_| AppError::new("长截图状态异常"))?;
  let session = guard
    .as_ref()
    .ok_or_else(|| AppError::new("没有可用的长截图"))?;
  encode_image(
    &session.result,
    session.axis,
    session.trim_top,
    session.trim_bottom,
  )
}

/// 更新遮罩窗口的选区洞与页面蓝框（移动选区框后调用）。
fn shift_mask(app: &AppHandle, dx: f64, dy: f64) {
  let Some(mask) = app.get_webview_window("scrollmask") else {
    return;
  };
  let state = app.state::<AppState>();
  let Ok(mut guard) = state.capture.scroll.mask_info.lock() else {
    return;
  };
  let Some(info) = guard.as_ref() else { return };
  let x = info.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0) + dx;
  let y = info.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0) + dy;
  let w = info.get("w").and_then(|v| v.as_f64()).unwrap_or(0.0);
  let h = info.get("h").and_then(|v| v.as_f64()).unwrap_or(0.0);
  let width = info.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
  let height = info.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
  let next = serde_json::json!({
    "width": width,
    "height": height,
    "x": x,
    "y": y,
    "w": w,
    "h": h,
  });
  *guard = Some(next.clone());
  drop(guard);
  crate::platform::win32::set_hole_region(&mask, x, y, w, h);
  let _ = mask.emit("scroll:mask-info", &next);
}

/// 按住工具条的移动按钮拖动选区框：沿截图方向把框外新露出的内容接进长图。
/// dx / dy 是物理像素位移（前端乘了 devicePixelRatio）。
#[tauri::command]
pub fn capture_scroll_shift(
  app: AppHandle,
  state: State<'_, AppState>,
  dx: f64,
  dy: f64,
) -> Result<bool> {
  let axis;
  let moved;
  let progress;
  {
    let mut guard = state
      .capture
      .scroll
      .inner
      .lock()
      .map_err(|_| AppError::new("长截图状态异常"))?;
    let Some(session) = guard.as_mut() else {
      return Ok(false);
    };
    axis = session.axis;
    let total = match axis {
      Axis::Vertical => dy.round() as i64,
      Axis::Horizontal => dx.round() as i64,
    };
    // 只允许沿截图方向（向前）移动；反方向忽略
    if total <= 0 {
      return Ok(true);
    }
    let view_len = match axis {
      Axis::Vertical => session.bounds.height as i64,
      Axis::Horizontal => session.bounds.width as i64,
    };
    let max_step = (view_len / 3).max(8);
    let mut remaining = total;
    let mut done = 0i64;
    while remaining > 0 {
      let step = remaining.min(max_step);
      let mut next = session.bounds;
      match axis {
        Axis::Vertical => next.y = next.y.saturating_add(step as i32),
        Axis::Horizontal => next.x = next.x.saturating_add(step as i32),
      }
      let Ok(frame) = grab_region(next) else { break };
      let old_bounds = session.bounds;
      session.bounds = next;
      let pushed = session.push(&frame)?;
      if pushed.message.is_some() {
        session.bounds = old_bounds;
        break;
      }
      session.last_frame = Some(frame.pixels.clone());
      done += step;
      remaining -= step;
    }
    moved = done;
    progress = session.progress();
  }
  if moved > 0 {
    let scale = app
      .get_webview_window("scrollmask")
      .and_then(|w| w.scale_factor().ok())
      .unwrap_or(1.0)
      .max(0.01);
    let logical = moved as f64 / scale;
    match axis {
      Axis::Vertical => shift_mask(&app, 0.0, logical),
      Axis::Horizontal => shift_mask(&app, logical, 0.0),
    }
  }
  let _ = app.emit("scroll:meta", &progress);
  Ok(moved > 0)
}

#[tauri::command]
pub fn capture_scroll_finish(state: State<'_, AppState>) -> Result<ScrollImage> {
  // 取走会话：拼接结束就不再需要它，采样线程也会随之退出。
  // 留着不清的话后台会一直每 120ms 抓一次屏，白白吃掉 CPU 和显存带宽。
  let session = state
    .capture
    .scroll
    .inner
    .lock()
    .map_err(|_| AppError::new("长截图状态异常"))?
    .take()
    .ok_or_else(|| AppError::new("没有可用的长截图"))?;
  state.capture.scroll.auto.store(false, Ordering::SeqCst);
  state.capture.scroll.paused.store(false, Ordering::SeqCst);
  state.capture.scroll.epoch.fetch_add(1, Ordering::SeqCst);
  set_scroll_hook_active(false);
  let image = encode_image(
    &session.result,
    session.axis,
    session.trim_top,
    session.trim_bottom,
  )?;
  // 暂存一份结果：工具条把图取走后广播 scroll:finish，覆盖层可能因为
  // 订阅晚到而错过这条事件；覆盖层在 scrollMode 时可以主动来取。
  if let Ok(mut guard) = state.capture.scroll.finished.lock() {
    *guard = Some(image.clone());
  }
  Ok(image)
}

/// 覆盖层兜底：取走「已完成」的长图（如果有）。没有就返回 null。
#[tauri::command]
pub fn capture_scroll_take_finished(state: State<'_, AppState>) -> Option<ScrollImage> {
  state
    .capture
    .scroll
    .finished
    .lock()
    .ok()
    .and_then(|mut guard| guard.take())
}

#[tauri::command]
pub fn capture_scroll_auto(app: AppHandle, state: State<'_, AppState>, on: bool) -> bool {
  state.capture.scroll.auto.store(on, Ordering::Relaxed);
  if let Ok(mut guard) = state.capture.scroll.inner.lock() {
    if let Some(session) = guard.as_mut() {
      session.auto = on;
      session.auto_stall = 0;
      if on {
        session.notice = None;
      } else if session
        .notice
        .as_deref()
        .map(|text| text.starts_with("把鼠标移到选区内"))
        .unwrap_or(false)
      {
        session.notice = None;
      }
      let _ = app.emit("scroll:meta", &session.progress());
    }
  }
  true
}
#[tauri::command]
pub fn capture_scroll_pause(state: State<'_, AppState>, on: bool) -> bool {
  state.capture.scroll.paused.store(on, Ordering::Relaxed);
  true
}

#[tauri::command]
pub fn capture_scroll_cancel(state: State<'_, AppState>) -> Result<bool> {
  if let Ok(mut guard) = state.capture.scroll.inner.lock() {
    *guard = None;
  }
  state.capture.scroll.auto.store(false, Ordering::SeqCst);
  state.capture.scroll.paused.store(false, Ordering::SeqCst);
  // 让还在跑的采样线程立刻退出
  state.capture.scroll.epoch.fetch_add(1, Ordering::SeqCst);
  set_scroll_hook_active(false);
  Ok(true)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScrollFinishPayload {
  data_url: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScrollActionPayload {
  action: String,
}

/// 工具条窗口通知覆盖层「完成 / 取消」。
///
/// 以前是工具条页面自己 `plugin:event|emit`，那条路依赖该窗口的事件权限，
/// 权限没配对就会被静默拒绝 —— 覆盖层那时已经隐藏，收不到通知就再也回不来，
/// 表现就是「截图按了没反应」。改成由 Rust 侧广播，不再依赖窗口权限。
#[tauri::command]
pub fn capture_scroll_notify(
  app: AppHandle,
  kind: String,
  data_url: Option<String>,
  action: Option<String>,
) -> Result<bool> {
  if kind == "finish" {
    let _ = app.emit(
      "scroll:finish",
      ScrollFinishPayload {
        data_url: data_url.unwrap_or_default(),
      },
    );
  } else if kind == "action" {
    // 工具条点右侧动作（编辑/贴图/保存/快速保存/复制并关闭）：
    // 只通知覆盖层动作名，由覆盖层调用 capture_scroll_finish 取图并复用现有导出流程
    let _ = app.emit(
      "scroll:action",
      ScrollActionPayload {
        action: action.unwrap_or_default(),
      },
    );
  } else {
    let _ = app.emit("scroll:cancel", ());
  }
  Ok(true)
}

fn encode_image(
  buffer: &StitchBuffer,
  axis: Axis,
  trim_top: u32,
  trim_bottom: u32,
) -> Result<ScrollImage> {
  use base64::{engine::general_purpose::STANDARD, Engine as _};
  use image::{ImageFormat, RgbaImage};

  if buffer.width == 0 || buffer.height == 0 {
    return Err(AppError::new("长图是空的"));
  }
  let top = trim_top.min(buffer.height - 1);
  let bottom = trim_bottom.clamp(top + 1, buffer.height);
  let kept = bottom - top;
  let stride = buffer.stride();
  let image = match axis {
    Axis::Vertical => RgbaImage::from_raw(
      buffer.width,
      kept,
      buffer.pixels[top as usize * stride..bottom as usize * stride].to_vec(),
    ),
    Axis::Horizontal => {
      // 内部缓冲区是转置的（行=原图的列），裁掉 top..bottom 行 = 裁掉原图左右 top..bottom 列，
      // 输出前转置回正常方向：宽 = 保留的列数，高 = 选区高度（buffer.width）。
      let out_w = kept;
      let out_h = buffer.width;
      let mut out = vec![0u8; out_w as usize * out_h as usize * 4];
      for y in 0..out_h {
        for x in 0..out_w {
          let src = ((top + x) as usize * buffer.width as usize + y as usize) * 4;
          let dst = (y as usize * out_w as usize + x as usize) * 4;
          out[dst..dst + 4].copy_from_slice(&buffer.pixels[src..src + 4]);
        }
      }
      RgbaImage::from_raw(out_w, out_h, out)
    }
  }
  .ok_or_else(|| AppError::new("长图编码失败"))?;
  let mut out = std::io::Cursor::new(Vec::new());
  image
    .write_to(&mut out, ImageFormat::Png)
    .map_err(|error| AppError::new(format!("长图编码失败：{error}")))?;
  let (width, height) = (image.width(), image.height());
  Ok(ScrollImage {
    data_url: format!("data:image/png;base64,{}", STANDARD.encode(out.into_inner())),
    width,
    height,
  })
}

#[cfg(test)]
mod tests {
  use super::*;

  fn row_color(index: u32) -> [u8; 4] {
    [
      (index % 251) as u8,
      ((index * 7) % 253) as u8,
      ((index * 13) % 255) as u8,
      255,
    ]
  }

  fn fill_row(pixels: &mut [u8], width: u32, color: [u8; 4]) {
    for x in 0..width as usize {
      pixels[x * 4..x * 4 + 4].copy_from_slice(&color);
    }
  }

  fn vertical_frame(width: u32, height: u32, scroll: u32) -> Frame {
    let mut pixels = vec![0u8; width as usize * height as usize * 4];
    let stride = width as usize * 4;
    for y in 0..height as usize {
      fill_row(&mut pixels[y * stride..(y + 1) * stride], width, row_color(scroll + y as u32));
    }
    Frame {
      width,
      height,
      pixels,
    }
  }

  #[test]
  fn vertical_stitch_overlap() {
    let bounds = Rect { x: 0, y: 0, width: 32, height: 60 };
    let mut session = ScrollSession::new(bounds, Axis::Vertical);
    session.push(&vertical_frame(32, 60, 0)).unwrap();
    session.push(&vertical_frame(32, 60, 25)).unwrap();
    let progress = session.push(&vertical_frame(32, 60, 50)).unwrap();
    assert!(progress.message.is_none());
    assert_eq!(session.result.height, 110);
    assert_eq!(progress.view_top, 50);
    let stride = session.result.stride();
    for y in 0..110u32 {
      let expected = row_color(y);
      let row = &session.result.pixels[y as usize * stride..y as usize * stride + 4];
      assert_eq!(row, expected, "row {y}");
    }
  }

  #[test]
  fn scroll_up_after_failure_recovers() {
    let bounds = Rect { x: 0, y: 0, width: 32, height: 60 };
    let mut session = ScrollSession::new(bounds, Axis::Vertical);
    session.push(&vertical_frame(32, 60, 0)).unwrap();
    session.push(&vertical_frame(32, 60, 30)).unwrap();
    assert_eq!(session.result.height, 90);
    assert_eq!(session.view_top, 30);
    // 滚太快：丢帧但保留已拼结果，给「匹配失败」提示
    let failed = session.push(&vertical_frame(32, 60, 600)).unwrap();
    assert!(failed.message.is_some());
    assert_eq!(session.result.height, 90);
    // 往回滚到重叠区域：应该能重新匹配，绿框回到新位置，结果不变长
    let back = session.push(&vertical_frame(32, 60, 15)).unwrap();
    assert!(back.message.is_none(), "msg={:?}", back.message);
    assert_eq!(session.view_top, 15);
    assert_eq!(session.result.height, 90);
    let top = session.push(&vertical_frame(32, 60, 0)).unwrap();
    assert!(top.message.is_none());
    assert_eq!(session.view_top, 0);
    assert_eq!(session.result.height, 90);
  }

  #[test]
  fn scroll_up_prepends_content() {
    let bounds = Rect { x: 0, y: 0, width: 32, height: 60 };
    let mut session = ScrollSession::new(bounds, Axis::Vertical);
    // 起始在内容 100 处，先往下滚到 130（向后追加）
    session.push(&vertical_frame(32, 60, 100)).unwrap();
    let down = session.push(&vertical_frame(32, 60, 130)).unwrap();
    assert!(down.message.is_none());
    assert_eq!(down.view_top, 30);
    assert_eq!(session.result.height, 90); // 内容 100..190
    // 往回滚到 100：绿框回到顶部，结果不变长
    let back = session.push(&vertical_frame(32, 60, 100)).unwrap();
    assert!(back.message.is_none());
    assert_eq!(back.view_top, 0);
    assert_eq!(session.result.height, 90);
    // 继续向上滚到 70（超出最初范围）：前面补 30 行，内容变成 70..190
    let up = session.push(&vertical_frame(32, 60, 70)).unwrap();
    assert!(up.message.is_none(), "msg={:?}", up.message);
    assert_eq!(up.view_top, 0);
    assert_eq!(up.height, 120);
    assert_eq!(session.result.height, 120);
    let stride = session.result.stride();
    for i in 0..120u32 {
      let row = &session.result.pixels[i as usize * stride..i as usize * stride + 4];
      assert_eq!(row, row_color(70 + i), "row {i}");
    }
    // 再向下滚到 130：命中已有内容，长度不变，绿框下移 60
    let down2 = session.push(&vertical_frame(32, 60, 130)).unwrap();
    assert!(down2.message.is_none());
    assert_eq!(down2.view_top, 60);
    assert_eq!(down2.height, 120);
  }

  #[test]
  fn crop_then_continue_scrolling() {
    let bounds = Rect { x: 0, y: 0, width: 32, height: 60 };
    let mut session = ScrollSession::new(bounds, Axis::Vertical);
    session.push(&vertical_frame(32, 60, 0)).unwrap();
    session.push(&vertical_frame(32, 60, 30)).unwrap();
    session.push(&vertical_frame(32, 60, 60)).unwrap(); // 内容 0..120，view_top=60
    assert_eq!(session.result.height, 120);
    assert_eq!(session.view_top, 60);
    // 裁掉开头（J）：保留当前画面起的内容 60..120，物理剪短
    let top = session.view_top;
    session.result.crop(top, 120);
    session.view_top -= top;
    session.trim_top = 0;
    session.trim_bottom = session.result.height;
    assert_eq!(session.result.height, 60);
    assert_eq!(session.view_top, 0);
    // 往下滚到内容 90：与长图重叠 30 行，追加 120..150
    let down = session.push(&vertical_frame(32, 60, 90)).unwrap();
    assert!(down.message.is_none(), "msg={:?}", down.message);
    assert_eq!(down.view_top, 30);
    assert_eq!(down.height, 90);
    // 往回滚到内容 60 后裁掉结尾（K）：保留到当前画面底 → 内容 60..120
    let back = session.push(&vertical_frame(32, 60, 60)).unwrap();
    assert!(back.message.is_none());
    assert_eq!(back.view_top, 0);
    let bottom = back.view_top + 60;
    session.result.crop(0, bottom);
    session.trim_top = 0;
    session.trim_bottom = session.result.height;
    assert_eq!(session.result.height, 60);
    // 裁完继续往下滚到 90、往上滚回 60、再往上滚到 30（前补）
    let down2 = session.push(&vertical_frame(32, 60, 90)).unwrap();
    assert!(down2.message.is_none(), "msg={:?}", down2.message);
    assert_eq!(down2.view_top, 30);
    assert_eq!(down2.height, 90);
    let up1 = session.push(&vertical_frame(32, 60, 60)).unwrap();
    assert!(up1.message.is_none());
    assert_eq!(up1.view_top, 0);
    assert_eq!(up1.height, 90);
    let up2 = session.push(&vertical_frame(32, 60, 30)).unwrap();
    assert!(up2.message.is_none());
    assert_eq!(up2.view_top, 0);
    assert_eq!(up2.height, 120);
    let stride = session.result.stride();
    for i in 0..120u32 {
      let row = &session.result.pixels[i as usize * stride..i as usize * stride + 4];
      assert_eq!(row, row_color(30 + i), "row {i}");
    }
  }

  /// 测试用「有横向结构的行内容」：用哈希让每个 (行, 块) 的亮度接近随机，
  /// 不同行的整行指纹区分度高（纯色行用整行均值做指纹区分不出来，不像真实页面）
  fn hashed_row_content(row: u32, x: u32) -> [u8; 4] {
    let block = x / 10;
    let mut v = (row as u64)
      .wrapping_mul(0x9E37_79B9_7F4A_7C15)
      ^ (block as u64).wrapping_mul(0xC2B2_AE3D_27D4_EB4F);
    v ^= v >> 29;
    v = v.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    v ^= v >> 32;
    let v = (v & 0xff) as u8;
    [v, v.wrapping_mul(3), v.wrapping_add(97), 255]
  }

  #[test]
  fn fuzzy_matches_with_scrollbar_in_selection() {
    // 选区里带了滚动条（滑块随滚动变化）：整行像素每帧都不同，精确哈希必然失败，
    // 模糊匹配应能正常对上并继续拼接
    let w = 240u32;
    let h = 60u32;
    let sb = 12u32;
    let make = |scroll: u32| -> Frame {
      let mut pixels = vec![0u8; (w * h * 4) as usize];
      for y in 0..h {
        for x in 0..w {
          let color = if x >= w - sb {
            let thumb = ((scroll / 10) * 9 + y * 3) % 200;
            [thumb as u8, (thumb / 2) as u8, 180, 255]
          } else {
            hashed_row_content(scroll + y, x)
          };
          let idx = ((y * w + x) * 4) as usize;
          pixels[idx..idx + 4].copy_from_slice(&color);
        }
      }
      Frame { width: w, height: h, pixels }
    };
    let bounds = Rect { x: 0, y: 0, width: w, height: h };
    let mut session = ScrollSession::new(bounds, Axis::Vertical);
    session.push(&make(0)).unwrap();
    let down = session.push(&make(30)).unwrap();
    assert!(down.message.is_none(), "msg={:?}", down.message);
    assert_eq!(down.view_top, 30);
    assert_eq!(down.height, 90); // 60 + 30 行新内容
    let up = session.push(&make(0)).unwrap();
    assert!(up.message.is_none(), "msg={:?}", up.message);
    assert_eq!(up.view_top, 0);
    assert_eq!(up.height, 90);
  }

  #[test]
  fn fuzzy_matches_subpixel_scroll() {
    // 平滑滚动：内容整体偏移 0.5px（相邻行混合），逐行像素和结果都不完全相等。
    // 用纵向平滑变化的图案模拟抗锯齿后的真实页面（相邻行只差几级亮度）
    let w = 240u32;
    let h = 60u32;
    let lum = |row: f64, x: u32| -> u8 {
      let block = (x / 10) as f64;
      (128.0 + 80.0 * (0.07 * row + 0.8 * block).sin()).round().clamp(0.0, 255.0) as u8
    };
    let crisp = |scroll: u32| -> Frame {
      let mut pixels = vec![0u8; (w * h * 4) as usize];
      for y in 0..h {
        for x in 0..w {
          let v = lum((scroll + y) as f64, x);
          let idx = ((y * w + x) * 4) as usize;
          pixels[idx..idx + 4].copy_from_slice(&[v, v, v, 255]);
        }
      }
      Frame { width: w, height: h, pixels }
    };
    let half = |scroll: u32| -> Frame {
      let mut pixels = vec![0u8; (w * h * 4) as usize];
      for y in 0..h {
        for x in 0..w {
          let v = lum(scroll as f64 + y as f64 + 0.5, x);
          let idx = ((y * w + x) * 4) as usize;
          pixels[idx..idx + 4].copy_from_slice(&[v, v, v, 255]);
        }
      }
      Frame { width: w, height: h, pixels }
    };
    let bounds = Rect { x: 0, y: 0, width: w, height: h };
    let mut session = ScrollSession::new(bounds, Axis::Vertical);
    session.push(&crisp(0)).unwrap();
    let moved = session.push(&half(20)).unwrap();
    assert!(moved.message.is_none(), "msg={:?}", moved.message);
    assert!((19..=21).contains(&moved.view_top), "view_top={}", moved.view_top);
    assert!(moved.height >= 78 && moved.height <= 82, "height={}", moved.height);
  }

  #[test]
  fn success_after_failure_clears_notice() {
    let bounds = Rect { x: 0, y: 0, width: 32, height: 60 };
    let mut session = ScrollSession::new(bounds, Axis::Vertical);
    session.push(&vertical_frame(32, 60, 0)).unwrap();
    session.push(&vertical_frame(32, 60, 30)).unwrap();
    // 失败一次并像采样线程那样把错误写进 notice（UI 提示会一直挂着）
    let failed = session.push(&vertical_frame(32, 60, 600)).unwrap();
    assert!(failed.message.is_some());
    session.notice = failed.message.clone();
    // 往回滚（即向上滚动）到已拼过的位置：必须匹配成功，且不能再带旧提示
    let up = session.push(&vertical_frame(32, 60, 30)).unwrap();
    assert!(up.message.is_none(), "stale notice leaked: {:?}", up.message);
    assert_eq!(up.view_top, 30);
    assert_eq!(session.result.height, 90);
    let top = session.push(&vertical_frame(32, 60, 0)).unwrap();
    assert!(top.message.is_none(), "stale notice leaked: {:?}", top.message);
    assert_eq!(top.view_top, 0);
    assert_eq!(session.viewport_len(), 60);
  }

  #[test]
  fn fixed_header_footer_detected() {
    let width = 20u32;
    let fh = 100u32;
    let header = 10u32;
    let footer = 10u32;
    let make = |scroll: u32| -> Frame {
      let mut pixels = vec![0u8; width as usize * fh as usize * 4];
      let stride = width as usize * 4;
      for y in 0..fh as usize {
        let color = if y < header as usize {
          [1, 2, 3, 255]
        } else if y >= (fh - footer) as usize {
          [9, 8, 7, 255]
        } else {
          row_color(scroll + (y as u32 - header))
        };
        fill_row(&mut pixels[y * stride..(y + 1) * stride], width, color);
      }
      Frame {
        width,
        height: fh,
        pixels,
      }
    };
    let bounds = Rect { x: 0, y: 0, width, height: fh };
    let mut session = ScrollSession::new(bounds, Axis::Vertical);
    session.push(&make(0)).unwrap();
    session.push(&make(50)).unwrap();
    session.push(&make(100)).unwrap();
    let progress = session.progress();
    assert!(progress.message.is_none());
    assert_eq!(session.fixed_top, header);
    assert_eq!(session.fixed_bottom, footer);
    assert_eq!(session.result.height, header + 180);
    let stride = session.result.stride();
    for y in 0..header {
      let row = &session.result.pixels[y as usize * stride..y as usize * stride + 4];
      assert_eq!(row, [1, 2, 3, 255]);
    }
    for i in 0..180u32 {
      let y = header + i;
      let row = &session.result.pixels[y as usize * stride..y as usize * stride + 4];
      assert_eq!(row, row_color(i), "content row {i}");
    }
  }

  #[test]
  fn tolerates_dynamic_row() {
    let bounds = Rect { x: 0, y: 0, width: 24, height: 80 };
    let mut session = ScrollSession::new(bounds, Axis::Vertical);
    session.push(&vertical_frame(24, 80, 0)).unwrap();
    let mut frame = vertical_frame(24, 80, 30);
    // 一行动态内容变化（光标/进度条），不应导致匹配失败
    fill_row(&mut frame.pixels[20 * 24 * 4..21 * 24 * 4], 24, [200, 10, 10, 255]);
    let progress = session.push(&frame).unwrap();
    assert!(progress.message.is_none());
    assert_eq!(session.result.height, 110);
  }

  #[test]
  fn trim_limits_export_and_preview_is_jpeg() {
    let bounds = Rect { x: 0, y: 0, width: 32, height: 60 };
    let mut session = ScrollSession::new(bounds, Axis::Vertical);
    session.push(&vertical_frame(32, 60, 0)).unwrap();
    session.push(&vertical_frame(32, 60, 25)).unwrap();
    assert_eq!(session.result.height, 85);
    // 裁剪写法与 capture_scroll_trim 保持一致：top 保留到当前视口上沿，bottom 裁到视口下沿
    session.trim_top = 25;
    session.trim_bottom = 85;
    let image = encode_image(
      &session.result,
      session.axis,
      session.trim_top,
      session.trim_bottom,
    )
    .unwrap();
    assert_eq!(image.width, 32);
    assert_eq!(image.height, 60);
    let progress = session.progress();
    assert_eq!(progress.width, 32);
    assert_eq!(progress.height, 85);
    assert_eq!(progress.trim_top, 25);
    assert_eq!(progress.trim_bottom, 85);
    let preview = progress.preview.expect("preview data url");
    assert!(preview.starts_with("data:image/jpeg;base64,"), "preview={}", &preview[..40.min(preview.len())]);
  }

  #[test]
  fn horizontal_stitch_transposes() {
    let w = 80u32;
    let h = 40u32;
    let make = |scroll: u32| -> Frame {
      let mut pixels = vec![0u8; (w * h * 4) as usize];
      for y in 0..h {
        for x in 0..w {
          let color = row_color(scroll + x);
          let idx = ((y * w + x) * 4) as usize;
          pixels[idx..idx + 4].copy_from_slice(&color);
        }
      }
      Frame {
        width: w,
        height: h,
        pixels,
      }
    };
    let bounds = Rect { x: 0, y: 0, width: w, height: h };
    let mut session = ScrollSession::new(bounds, Axis::Horizontal);
    session.push(&make(0)).unwrap();
    session.push(&make(30)).unwrap();
    let progress = session.push(&make(60)).unwrap();
    assert!(progress.message.is_none());
    assert_eq!(progress.axis, "x");
    assert_eq!(progress.width, 140);
    assert_eq!(progress.height, h);
    assert_eq!(session.result.height, 140);
    // 内部结果是转置的：第 r 行就是原图第 r 列
    let stride = session.result.stride();
    for r in 0..140u32 {
      let expected = row_color(r);
      let row = &session.result.pixels[r as usize * stride..r as usize * stride + 4];
      assert_eq!(row, expected, "column {r}");
    }
  }
}
