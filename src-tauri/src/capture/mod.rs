//! 截图、贴图、长截图、录屏。
//!
//! 与旧 Electron 实现的关键差别：
//! - 抓屏直接拿 RGBA 帧（xcap），不再走 `capturePage` + 离屏窗口等绘制完成；
//! - 文字识别走 WinRT（进程内），不再起 PowerShell 子进程；
//! - 覆盖层用逻辑坐标交给系统换算，DPI 缩放由 Windows 负责；
//! - 覆盖层/贴图窗口统一由 Rust 侧创建，前端只负责画。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use image::{ImageFormat, RgbaImage};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::core::{image_store, settings};
use crate::error::{AppError, Result};
use crate::platform::screen;
use crate::state::AppState;

pub mod record;
pub mod scroll;

use record::RecordState;

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct Rect {
  pub x: f64,
  pub y: f64,
  pub width: f64,
  pub height: f64,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct Point {
  pub x: f64,
  pub y: f64,
}

#[derive(Debug, Clone, Copy, Default, Serialize)]
pub struct Size {
  pub width: u32,
  pub height: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayPayload {
  pub id: usize,
  pub dip: Rect,
  pub screen: Point,
  pub scale_factor: f32,
  pub image: String,
  pub image_size: Size,
  pub source_id: String,
}

/// 抓屏那一刻的鼠标指针快照（PNG dataURL + 相对 union 的 DIP 坐标）。
/// 覆盖层的「隐藏/显示截图鼠标」控制的就是它，不碰系统实时光标。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorPayload {
  pub x: f64,
  pub y: f64,
  pub width: f64,
  pub height: f64,
  pub image: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
  pub displays: Vec<DisplayPayload>,
  pub union: Rect,
  pub cursor: Option<CursorPayload>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryItem {
  pub id: String,
  pub at: u64,
  pub width: u32,
  pub height: u32,
  pub thumb: String,
}

/// 历史记录内部条目：除压缩后的结果图外，还保存整屏快照（displays + 选区 + 标注），
/// 这样截图时按 , / . 翻出来的不只是裁好的那一块，而是整屏画面和原来的选区/标注。
#[derive(Clone)]
struct HistoryEntry {
  item: HistoryItem,
  data_url: String,
  snapshot: Option<Value>,
}

/// 贴图窗口四周给「状态光晕」留的透明边距（逻辑像素，必须与 pin.css 的 --pin-pad 一致）。
/// 窗口本身透明，图片区域向内缩进这么多，外圈由 box-shadow 画 PixPin 同款灰/蓝/橙/绿光晕。
const PIN_GLOW_PAD: f64 = 16.0;

#[derive(Clone)]
struct PinEntry {
  window: WebviewWindow,
  data_url: String,
  width: u32,
  height: u32,
  /// 是否处于鼠标穿透（点击/滚轮都落到贴图下方窗口）
  through: bool,
}

/// 本轮冻结帧的原始像素：8 字节头（u32 宽 + u32 高，小端）+ BGRA 像素。
/// 前端通过 `capture_frame_raw` 一次 IPC 直接拿走画进 canvas —— 比走 asset 协议
/// 加载 8MB BMP 再解码快 60~80ms（那 60~80ms 里流式文字还会继续变，用户看到
/// 「文字先出现又退回」）。
#[derive(Clone)]
pub struct RawFrame {
  pub id: u32,
  pub data: Arc<Vec<u8>>,
}

#[derive(Default)]
pub struct CaptureState {
  overlay: Mutex<Option<WebviewWindow>>,
  session: Mutex<Option<Session>>,
  /// 本轮抓到的原始帧（按 display id 存放），供前端快速取图
  pub raw: Mutex<Vec<RawFrame>>,
  /// 截图前的前台窗口句柄：收尾时把焦点还回去
  pub prev_fg: Mutex<Option<isize>>,
  /// 覆盖层窗口要铺满的物理像素矩形 (x, y, w, h)：reveal 时移到这里
  pub win_rect: Mutex<Option<(i32, i32, i32, i32)>>,
  pins: Mutex<HashMap<String, PinEntry>>,
  history: Mutex<Vec<HistoryEntry>>,
  regions: Mutex<Vec<Rect>>,
  seq: Mutex<u32>,
  pub record: RecordState,
  pub scroll: scroll::ScrollState,
  /// 本次截图从按下热键开始的时刻，用来量「热键 → 画面出现」的真实总耗时
  pub started: Mutex<Option<std::time::Instant>>,
  /// 覆盖层此刻应当处于「显示」状态；看门狗只在它为 true 时补显，
  /// 用户关掉/让开覆盖层后立刻停手，不会把已关闭的窗口又顶出来
  pub shown: AtomicBool,
  /// 截图轮次号：每次 capture_start +1，capture_close 也 +1。
  /// 后台兜底线程拿着自己那一轮的号回来时，号对不上就说明用户已经关了
  /// 或开始了新一轮，必须立刻放弃 —— 否则它会把刚关掉的窗口又顶出来
  /// （用户感受就是「关都关不掉」）。
  pub round: AtomicU64,
  /// 覆盖层页面是否已经加载就绪（首次 loading 事件之前为 false）。
  /// 没就绪时不能发 `capture:begin` —— 前端事件监听还没挂上，事件会直接丢。
  pub ready: AtomicBool,
}


/// 把关键诊断写到文件（%APPDATA%\com.miao.m\capture.log），dev 终端日志看不到时也能查。
pub(crate) fn dbg_log(msg: &str) {
  use std::io::Write as _;
  let dir = match std::env::var_os("APPDATA") {
    Some(v) => std::path::PathBuf::from(v).join("com.miao.m"),
    None => return,
  };
  let _ = std::fs::create_dir_all(&dir);
  if let Ok(mut f) = std::fs::OpenOptions::new()
    .create(true)
    .append(true)
    .open(dir.join("capture.log"))
  {
    let _ = writeln!(f, "{:?} {}", std::time::SystemTime::now(), msg);
  }
}

fn next_id(state: &CaptureState, prefix: &str) -> String {
  let mut guard = state.seq.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
  *guard += 1;
  format!("{prefix}-{}", *guard)
}

fn stamp_ms() -> u64 {
  std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|value| value.as_millis() as u64)
    .unwrap_or(0)
}

fn encode(image: &RgbaImage) -> Result<String> {
  let mut buffer = std::io::Cursor::new(Vec::new());
  image
    .write_to(&mut buffer, ImageFormat::Png)
    .map_err(|error| AppError::new(format!("编码截图失败：{error}")))?;
  Ok(format!(
    "data:image/png;base64,{}",
    STANDARD.encode(buffer.into_inner())
  ))
}

fn decode(data_url: &str) -> Result<RgbaImage> {
  let (bytes, _) = image_store::decode_data_url(data_url)?;
  image::load_from_memory(&bytes)
    .map(|image| image.to_rgba8())
    .map_err(|error| AppError::new(format!("图片解码失败：{error}")))
}

/// 冻结帧落盘目录
fn app_frames_dir(app: &AppHandle) -> std::path::PathBuf {
  app
    .state::<AppState>()
    .data_dir
    .join("capture-frames")
}

/// 抓所有显示器并拼成一次冻结帧会话
fn build_session(app: &AppHandle) -> Result<Session> {
  let started = std::time::Instant::now();
  let monitors = screen::monitors()?;
  let session = build_session_from_monitors(app, &monitors)?;
  eprintln!(
    "[capture] 会话构建 {:.1}ms（{} 屏）",
    started.elapsed().as_secs_f64() * 1000.0,
    session.displays.len()
  );
  Ok(session)
}

fn union_rect(monitors: &[screen::MonitorInfo]) -> Rect {
  let mut left = f64::MAX;
  let mut top = f64::MAX;
  let mut right = f64::MIN;
  let mut bottom = f64::MIN;
  for monitor in monitors {
    let scale = if monitor.scale > 0.0 { monitor.scale } else { 1.0 };
    let dip_x = monitor.x as f64 / scale as f64;
    let dip_y = monitor.y as f64 / scale as f64;
    let dip_w = monitor.width as f64 / scale as f64;
    let dip_h = monitor.height as f64 / scale as f64;
    left = left.min(dip_x);
    top = top.min(dip_y);
    right = right.max(dip_x + dip_w);
    bottom = bottom.max(dip_y + dip_h);
  }
  if !left.is_finite() {
    return Rect::default();
  }
  Rect {
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
  }
}

/// 所有显示器的物理像素并集 (x, y, w, h)：覆盖层窗口最终要铺满的物理矩形。
/// 直接按 monitor 的物理坐标算，不经过 DIP 换算，多屏 / 不同缩放都准确。
fn physical_union(monitors: &[screen::MonitorInfo]) -> (i32, i32, i32, i32) {
  let mut left = i32::MAX;
  let mut top = i32::MAX;
  let mut right = i32::MIN;
  let mut bottom = i32::MIN;
  for monitor in monitors {
    if monitor.width == 0 || monitor.height == 0 {
      continue;
    }
    left = left.min(monitor.x);
    top = top.min(monitor.y);
    right = right.max(monitor.x + monitor.width as i32);
    bottom = bottom.max(monitor.y + monitor.height as i32);
  }
  if left >= right || top >= bottom {
    return (0, 0, 1920, 1080);
  }
  (left, top, right - left, bottom - top)
}

/// 抓屏用的显示器列表（带缓存）。
///
/// 每次截图都 `xcap::Monitor::all()` 枚举一遍要 10~30ms，而冻结时刻 = 按下热键的
/// 那一瞬间，这段时间不能花在枚举显示器上。用显示器数量 + 主屏分辨率当签名缓存，
/// 显示设置变了会重新枚举。
fn grab_monitors() -> Result<Vec<screen::MonitorInfo>> {
  use std::sync::{Mutex, OnceLock};
  static CACHE: OnceLock<Mutex<Option<(String, Vec<screen::MonitorInfo>)>>> = OnceLock::new();
  let cache = CACHE.get_or_init(|| Mutex::new(None));
  let sig = display_signature();
  if let Ok(guard) = cache.lock() {
    if let Some((cached_sig, monitors)) = guard.as_ref() {
      if *cached_sig == sig {
        return Ok(monitors.clone());
      }
    }
  }
  let monitors = screen::monitors()?;
  if let Ok(mut guard) = cache.lock() {
    *guard = Some((sig, monitors.clone()));
  }
  Ok(monitors)
}

fn display_signature() -> String {
  #[cfg(windows)]
  {
    use windows::Win32::UI::WindowsAndMessaging::{
      GetSystemMetrics, SM_CMONITORS, SM_CXSCREEN, SM_CYSCREEN,
    };
    unsafe {
      format!(
        "{}:{}:{}",
        GetSystemMetrics(SM_CMONITORS),
        GetSystemMetrics(SM_CXSCREEN),
        GetSystemMetrics(SM_CYSCREEN)
      )
    }
  }
  #[cfg(not(windows))]
  {
    "n".to_string()
  }
}

fn build_session_from_monitors(app: &AppHandle, monitors: &[screen::MonitorInfo]) -> Result<Session> {
  // 抓屏同一时刻抠出系统光标：截图里的「鼠标」就是这一刻的位置和形状，
  // 后面覆盖层和导出图都画这份快照，跟用户之后怎么移动鼠标无关。
  let cursor_patch = crate::platform::cursor::capture_cursor();
  let frames = app_frames_dir(app);
  // 不删目录再建（那是额外的磁盘操作，会推迟冻结时刻）—— 直接覆盖同名文件即可。
  std::fs::create_dir_all(&frames)?;
  let mut grab_cost = 0.0f64;

  let mut displays = Vec::with_capacity(monitors.len());
  let mut raw_frames: Vec<RawFrame> = Vec::with_capacity(monitors.len());
  let mut left = f64::MAX;
  let mut top = f64::MAX;
  let mut right = f64::MIN;
  let mut bottom = f64::MIN;

  for (index, monitor) in monitors.iter().enumerate() {
    let scale = if monitor.scale > 0.0 { monitor.scale } else { 1.0 };
    let dip_x = monitor.x as f64 / scale as f64;
    let dip_y = monitor.y as f64 / scale as f64;
    let dip_w = monitor.width as f64 / scale as f64;
    let dip_h = monitor.height as f64 / scale as f64;
    left = left.min(dip_x);
    top = top.min(dip_y);
    right = right.max(dip_x + dip_w);
    bottom = bottom.max(dip_y + dip_h);
    let frame_path = frames.join(format!("display-{index}.bmp"));
    let tick = std::time::Instant::now();
    // 正常情况窗口已经隐藏好了，第一次就该抓到桌面，**不要**在抓屏前加任何等待
    // （DwmFlush 要等垂直同步，会让「冻结时刻」往后拖）。只有真的抓到覆盖层底色
    // （窗口没藏好、合成没跟上）才 flush + 重试，最多 5 次。
    let mut attempts = 0;
    let pixels = loop {
      attempts += 1;
      // 返回 (RGBA 像素, ok)：ok=false 表示整屏都是覆盖层底色（需要重试）
      let (pixels, ok) = screen::capture_monitor_frame(monitor)?;
      if ok {
        break pixels;
      }
      dbg_log(&format!(
        "抓屏第 {attempts} 次抓到覆盖层底色（黑屏），处理窗口后重试"
      ));
      if attempts >= 5 {
        dbg_log("抓屏重试 5 次仍是黑帧，放弃");
        break pixels;
      }
      // 抓到覆盖层：多半是窗口没藏好（正常流程上一轮结束就已隐藏）
      if let Some(win) = app.get_webview_window("capture") {
        if win.is_visible().unwrap_or(false) {
          crate::platform::win32::hide_now(&win);
        }
      }
      crate::platform::win32::dwm_flush();
      std::thread::sleep(std::time::Duration::from_millis(20));
    };
    grab_cost += tick.elapsed().as_secs_f64() * 1000.0;
    // 8 字节头 + BGRA 原始像素：一次连续内存，前端取图/写盘都只需一次拷贝
    let mut raw = Vec::with_capacity(8 + pixels.len());
    raw.extend_from_slice(&monitor.width.to_le_bytes());
    raw.extend_from_slice(&monitor.height.to_le_bytes());
    raw.extend_from_slice(&pixels);
    let shared = Arc::new(raw);
    // BMP 落盘放后台：前端走 `capture_frame_raw` 拿内存像素，不依赖这个文件；
    // 文件只作为 asset 兜底/刷新路径的备份，不能在冻结关键路径上写 8MB。
    {
      let bmp_path = frame_path.clone();
      let bmp_data = Arc::clone(&shared);
      let width = monitor.width;
      let height = monitor.height;
      std::thread::spawn(move || {
        let _ = screen::write_bmp_frame(&bmp_path, width, height, &bmp_data[8..]);
      });
    }
    raw_frames.push(RawFrame {
      id: index as u32,
      data: shared,
    });
    displays.push(DisplayPayload {
      id: index,
      dip: Rect {
        x: dip_x,
        y: dip_y,
        width: dip_w,
        height: dip_h,
      },
      screen: Point {
        x: dip_x,
        y: dip_y,
      },
      scale_factor: scale,
      // 用文件地址而不是 base64：IPC 只传几 KB 的 JSON，图片由 WebView2 自己加载。
      // 末尾必须带一个每轮唯一的 cache-buster：帧文件是固定路径（display-0.bmp），
      // 每轮先删再写同名文件，但 WebView2 的 HTTP 缓存会命中上一轮的同名 URL ——
      // 表现就是「每次截图都是上一次/启动时的画面」（用户反馈截图时间一直停在启动时）。
      image: format!(
        "{}?v={}",
        crate::core::paths::asset_url(&frame_path),
        stamp_ms()
      ),
      image_size: Size {
        width: monitor.width,
        height: monitor.height,
      },
      source_id: format!("screen:{}:0", monitor.name),
    });
  }

  if displays.is_empty() {
    return Err(AppError::new("没有找到可截图的显示器"));
  }
  let union = Rect {
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
  };
  // 前端按「相对联合区域的偏移」摆放每个屏幕
  for display in &mut displays {
    display.dip.x -= union.x;
    display.dip.y -= union.y;
  }
  dbg_log(&format!("抓屏内部耗时 {:.1}ms", grab_cost));
  // 鼠标快照换算成相对 union 的 DIP 坐标 + PNG dataURL，随 session 交给前端
  let cursor = cursor_patch.as_ref().and_then(|patch| {
    let hit = monitors
      .iter()
      .find(|monitor| {
        patch.x + patch.width as i32 > monitor.x
          && patch.x < monitor.x + monitor.width as i32
          && patch.y + patch.height as i32 > monitor.y
          && patch.y < monitor.y + monitor.height as i32
      })
      .or_else(|| monitors.first())?;
    let scale = if hit.scale > 0.0 { hit.scale as f64 } else { 1.0 };
    let mut rgba = patch.pixels.clone();
    for chunk in rgba.chunks_exact_mut(4) {
      chunk.swap(0, 2);
    }
    let image = RgbaImage::from_raw(patch.width, patch.height, rgba)
      .and_then(|img| encode(&img).ok())?;
    Some(CursorPayload {
      x: patch.x as f64 / scale - union.x,
      y: patch.y as f64 / scale - union.y,
      width: patch.width as f64 / scale,
      height: patch.height as f64 / scale,
      image,
    })
  });
  // 原始像素挂到全局状态，等前端来取（同一轮只有一次 beginSession 会取）
  let state = app.state::<AppState>();
  if let Ok(mut guard) = state.capture.raw.lock() {
    *guard = raw_frames;
  }
  Ok(Session {
    displays,
    union,
    cursor,
  })
}

/// 首次创建覆盖层窗口。
///
/// 应用启动后由 `warm_overlay` 在后台调用一次，提前把窗口和 WebView2 建好。
/// 初始 `visible(false)`，页面 on_page_load(Finished) 把 ready 置位后，
/// 前端挂载后自己调 `beginSession`，画完冻结帧再 `capture_ready` 硬显示。
/// 不再「建窗 → 立刻显示」：WebView2 首帧是白底，闪一下就很难看。
fn ensure_overlay(app: &AppHandle, union: Rect) -> Result<WebviewWindow> {
  use crate::platform::win32::disable_transitions;

  let handle = app.clone();
  let window = WebviewWindowBuilder::new(app, "capture", WebviewUrl::App("pages/capture.html".into()))
    .title("M 截图")
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .visible(false)
    // 关掉 WebView2 的「浏览器加速键」（Ctrl+Q 等）：Ctrl+Q 是截图热键，
    // WebView2 的默认加速键会把 Ctrl+Q 当成它自己的快捷操作（Chromium 里
    // Ctrl+Q 是关闭/退出），窗口刚拿到焦点时就会误触发 Escape/关闭。
    .browser_accelerator_keys(false)
    // 关掉 Chromium 的原生窗口遮挡检测：覆盖层平时停在屏幕外，默认会被判成
    // 「被遮挡」而暂停出帧，移回屏幕时先露出窗口底色（黑屏闪一下）。
    // 关掉后屏外也持续合成，reveal 一帧到位。
    .additional_browser_args(crate::WEBVIEW_BROWSER_ARGS)
    .background_color(tauri::window::Color(10, 11, 14, 255))
    .position(union.x, union.y)
    .inner_size(union.width.max(1.0), union.height.max(1.0))
    .on_page_load(move |_window, payload| {
      if payload.event() != tauri::webview::PageLoadEvent::Finished {
        return;
      }
      // 页面这就就绪了：兜底定时器可以生效，避免前端初始化链卡死时永远不显示。
      let state = handle.state::<AppState>();
      state.capture.ready.store(true, Ordering::SeqCst);
      // 首次加载由前端挂载后的 useEffect 主动 beginSession 取会话（此时 session
      // 已经放进 AppState），这里不需要再发事件。
    })
    .build()
    .map_err(|error| AppError::new(format!("创建截图覆盖层失败：{error}")))?;
  disable_transitions(&window);
  // WebView2 的 IsVisible 必须置 true 一次：wry 按 .visible(false) 创建时
  // 把它设成了 false，Chromium 会把页面定时器节流到 ~1s（前端绘制链路从
  // 77ms 变成 600ms+）。这里置 true 后全程不再设回 false。
  crate::platform::win32::webview_visible(&window);
  Ok(window)
}

/// 应用启动后在后台预热截图覆盖层。
///
/// 第一次截图黑屏的原因：覆盖层是 `visible(false)` 建出来的，WebView2 在隐藏
/// 窗口里**不会合成输出任何帧**；第一次按热键时 `show_now` 显示出来的先是窗口
/// 背景色（#0A0B0E，看着就是黑屏），要等 WebView2 反应一帧才有画面。
/// 这里在启动时就把窗口建好、`alpha=0` 透明地 show 一下（用户看不见，同时设
/// 鼠标穿透，不会挡点击）让 WebView2 真正渲染过，等页面加载完再隐藏。
/// 之后第一次截图走的就是跟后续完全一样的「复用」路径。
///
/// 刻意延迟 1.2s 再建，避免和主窗口首帧抢资源。
pub fn warm_overlay(app: &AppHandle) {
  let state = app.state::<AppState>();
  let exists = app.get_webview_window("capture").is_some();
  if exists {
    return;
  }
  let monitors = match grab_monitors() {
    Ok(monitors) => monitors,
    Err(_) => return,
  };
  // 预热 DXGI 抓屏设备：首次创建 D3D11 device 要 100~150ms，别让它落在第一次
  // 截图的「冻结时刻」上。
  screen::warm_dxgi(&monitors);
  let union = union_rect(&monitors);
  let window = match ensure_overlay(app, union) {
    Ok(window) => window,
    Err(error) => {
      eprintln!("[capture] 预热覆盖层失败：{error}");
      return;
    }
  };
  if let Ok(mut guard) = state.capture.overlay.lock() {
    *guard = Some(window.clone());
  }
  // 停在屏幕外但保持「显示」：WebView2 持续合成出帧（配合启动参数关掉
  // native occlusion 检测），用户看不到，抓屏也抓不到。reveal 时移回屏幕内。
  crate::platform::win32::park_offscreen(&window);
}

/// 前端首屏稳定后调用：预热截图覆盖层（后台线程建窗 + DXGI 抓屏设备预热）。
///
/// 不在应用 setup 里立刻做：预热要在后台建起第二个 WebView2 窗口（建窗必须走
/// 主线程），启动瞬间做会和页面加载、首个文档的编辑器初始化抢主线程，表现就是
/// 「启动加载」和「正在准备编辑器…」一起变慢。改成前端就绪后再触发，热键早于
/// 此时按也没问题 —— capture_start 的首次分支会自己建窗，冻结帧由原生冻结层铺满。
#[tauri::command]
pub fn capture_warm(app: AppHandle) -> bool {
  let handle = app.clone();
  std::thread::spawn(move || warm_overlay(&handle));
  true
}

#[tauri::command]
pub async fn capture_start(app: AppHandle) -> Result<bool> {
  let began = std::time::Instant::now();
  // 显示器信息用缓存：xcap 枚举一遍要 10~30ms，而「冻结时刻」就在按下热键这一
  // 瞬间，不能把时间花在枚举显示器上。（显示设置变了缓存会自动失效重取。）
  let monitors = grab_monitors()?;
  #[cfg(windows)]
  crate::platform::freeze::dismiss();
  dbg_log("capture_start enter");
  let union = union_rect(&monitors);
  let state = app.state::<AppState>();
  // 本轮轮次号：兜底线程、延迟动作都带着它，对不上就说明用户已经关掉或又按了一轮
  let round = state.capture.round.fetch_add(1, Ordering::SeqCst) + 1;
  let win_rect = physical_union(&monitors);
  if let Ok(mut guard) = state.capture.win_rect.lock() {
    *guard = Some(win_rect);
  }

  // 窗口复用：WebView2 冷启动要几百毫秒，每次都销毁重建就是「弹窗感」的根源。
  let existing = state
    .capture
    .overlay
    .lock()
    .ok()
    .and_then(|guard| guard.clone())
    .filter(|_| app.get_webview_window("capture").is_some());

  // 覆盖层还挂在屏幕上、用户还没关（上一轮没 close，或又按了一次热键）：
  // 直接作废这一轮 —— 不要重新抓屏、不要重发 begin。
  // 之前这里每次都会重新抓一遍并 emit capture:begin，前端被触发第二次
  // beginSession → 画面在「上一张」和「最新一张」之间来回换，用户看到的就是抖动。
  // 判据：shown 还是 true 说明上一轮的画面还挂在屏幕上（capture_close 会把它
  // 置 false，同时把窗口变透明）。
  if existing.is_some() && state.capture.shown.load(Ordering::SeqCst) {
    dbg_log("capture_start: 覆盖层已显示，忽略重复触发");
    return Ok(true);
  }
  // 上一轮已经抓完屏、正在等前端画图（前端 30~150ms 内就会 ready）：也别重来。
  // 重新抓会 emit 第二次 begin → 前端重跑 beginSession，画面新旧来回换。
  // 用「session 还在」判断：抓完到 ready 之间 session 是非空的。
  if existing.is_some() && state.capture.session.lock().map(|g| g.is_some()).unwrap_or(false) {
    dbg_log("capture_start: 本轮尚未显示完，忽略重复触发");
    return Ok(true);
  }

  // 新一轮开始前先把状态清掉（session / 兜底开关）。
  // 抓屏在后台线程做，抓完才把新 session 写进 state，前端只在 session 换新时才会
  // beginSession —— 所以旧 session 必须先清掉，否则前端可能拿到上一轮的图。
  // 注意：这里不做任何窗口可见性操作（不 set_alpha、不 hide/show）。
  // 窗口此刻的可见性由下面抓屏线程里的「抓屏瞬间隐藏」+ capture_ready 里的
  // 「一次性变不透明」负责。
  state.capture.shown.store(false, Ordering::SeqCst);
  state.capture.ready.store(false, Ordering::SeqCst);
  if let Ok(mut guard) = state.capture.session.lock() {
    *guard = None;
  }
  if let Ok(mut guard) = state.capture.started.lock() {
    *guard = Some(began);
  }
  // 记下截图前的前台窗口：收尾时把键盘焦点还给它（覆盖层不隐藏、只变透明，
  // 系统不会自动切回原窗口）
  if let Some(prev) = crate::platform::win32::foreground_window() {
    if existing.as_ref().and_then(|w| w.hwnd().ok()).map(|h| h.0 as isize) != Some(prev) {
      if let Ok(mut guard) = state.capture.prev_fg.lock() {
        *guard = Some(prev);
      }
    }
  }

  // ── 冻结屏幕：按下热键这一刻就抓屏 ──────────────────────────────────
  // 业界通用做法（Snipaste 等）：热键触发后**第一件事**就是全屏抓一帧静态图，
  // 后面的 UI 都只在这张静态图上操作 —— 底层画面再怎么变都不影响结果。
  // 所以抓屏必须放在所有窗口操作之前：set_position/set_size/disable_transitions
  // 都要跨线程等主线程，DwmFlush 要等垂直同步，放在前面的话抓到的就是几十~
  // 几百毫秒之后的画面（用户看到「1 秒按的截图显示的是 2 秒的屏幕」）。
  // 上一轮结束时覆盖层已经 hide_now（warm 之后也是隐藏的），抓屏时它不会出现在
  // 帧里，不需要先 hide、不需要 DwmFlush —— 也不要去查 `is_visible()`：那是
  // Tauri 的跨线程调用，会阻塞等主线程，把冻结时刻往前推。
  // 万一状态异常窗口还可见 → 会抓到覆盖层底色，build_session_from_monitors
  // 内部的「黑帧检测 + 重试」会把它藏掉再重抓。
  let freeze_at = std::time::Instant::now();
  let grabbed = build_session_from_monitors(&app, &monitors);
  dbg_log(&format!(
    "抓屏(冻结) 完成 {:.1}ms",
    freeze_at.elapsed().as_secs_f64() * 1000.0
  ));
  match grabbed {
    Ok(session) => {
      if let Ok(mut guard) = state.capture.session.lock() {
        *guard = Some(session);
      }
      // 立刻用原生窗口把冻结帧铺满屏幕（GDI 直写，几毫秒）：从这一帧起屏幕就是
      // 冻结的，不等 WebView 覆盖层那 ~100~150ms 的准备时间，也盖住它上屏头
      // 1~3 帧的黑屏。等 capture_ready 后才撤。
      show_freeze_layer(&state, &monitors);
    }
    Err(error) => {
      eprintln!("[capture] 抓屏失败：{error}");
      // 抓屏失败：有窗口就把它显示出来，别让用户什么都没看到
      if let Some(window) = existing.clone() {
        state.capture.shown.store(true, Ordering::SeqCst);
        state.capture.ready.store(true, Ordering::SeqCst);
        let _ = window.emit_to("capture", "capture:begin", ());
        #[cfg(windows)]
        crate::platform::freeze::dismiss();
        reveal_overlay_handoff(window, win_rect, None);
      }
      return Ok(true);
    }
  }

  // 上一轮长截图可能没收干净（工具条还开着、会话还在）。
  // 放在抓屏之后处理：destroy 窗口要跨线程等主线程，不能挡在冻结时刻前面。
  for label in ["scroll", "scrollmask", "scrollpreview"] {
    if let Some(window) = app.get_webview_window(label) {
      let _ = window.destroy();
    }
  }
  state.capture.scroll.reset();

  // ── 画面已冻结 → 再做窗口准备（以下再慢都不影响画面内容）────────────
  if let Some(window) = existing {
    dbg_log("capture_start: 复用分支");
    crate::platform::win32::disable_transitions(&window);
    // 窗口此刻停在屏幕外（上一轮结束后 park 的），WebView2 一直在出帧。
    // 不要把它移回来：还没画新图。等前端画好新图调 capture_ready 再移回屏幕。
    crate::platform::win32::park_offscreen(&window);
    // 通知前端取会话、加载新图、把 canvas 画好。
    let _ = window.emit_to("capture", "capture:begin", ());
    // 兜底：前端 600ms 还没 ready（卡住/事件丢）就强制显示，别让用户没反馈。
    let fallback = app.clone();
    std::thread::spawn(move || {
      std::thread::sleep(std::time::Duration::from_millis(600));
      let state = fallback.state::<AppState>();
      if state.capture.round.load(Ordering::SeqCst) != round {
        return;
      }
      if state.capture.shown.load(Ordering::SeqCst) {
        return;
      }
      if let Some(window) = fallback.get_webview_window("capture") {
        eprintln!("[capture] 前端 ready 超时，强制显示覆盖层");
        dbg_log("复用兜底: place_overlay");
        state.capture.shown.store(true, Ordering::SeqCst);
        reveal_overlay_handoff(window, win_rect, None);
      }
    });
    return Ok(true);
  }

  // 首次建窗（预热线程还没跑到的情况）：窗口**保持隐藏**，等 capture_ready
  // 里一次性 set_alpha(255) + show_now。
  dbg_log("capture_start: 首次建窗分支");
  let window = ensure_overlay(&app, union)?;
  if let Ok(mut guard) = state.capture.overlay.lock() {
    *guard = Some(window.clone());
  }
  // 兜底：首次页面加载较慢（WebView2 冷启动），若 1.5s 内还没 ready，直接放出来。
  let fallback = app.clone();
  let round_first = round;
  std::thread::spawn(move || {
    std::thread::sleep(std::time::Duration::from_millis(1500));
    let state = fallback.state::<AppState>();
    if state.capture.round.load(Ordering::SeqCst) != round_first {
      return;
    }
    if state.capture.shown.load(Ordering::SeqCst) {
      return;
    }
    if let Some(window) = fallback.get_webview_window("capture") {
      eprintln!("[capture] 首次前端 ready 超时，直接显示覆盖层");
      dbg_log("首次兜底: place_overlay");
      state.capture.shown.store(true, Ordering::SeqCst);
      reveal_overlay_handoff(window, win_rect, None);
    }
  });
  Ok(true)
}

/// 把本轮抓到的原始帧用原生冻结层铺到各显示器上。
fn show_freeze_layer(state: &AppState, monitors: &[screen::MonitorInfo]) {
  #[cfg(windows)]
  {
    let raws: Vec<RawFrame> = state
      .capture
      .raw
      .lock()
      .ok()
      .map(|guard| guard.clone())
      .unwrap_or_default();
    let mut frames = Vec::with_capacity(monitors.len());
    // 鼠标快照默认不画进冻结帧（截图默认不显示鼠标）；「显示截图中的鼠标」
    // 由 WebView 覆盖层按快照补画，冻结层这几百毫秒保持干净画面。
    for (index, monitor) in monitors.iter().enumerate() {
      if monitor.width == 0 || monitor.height == 0 {
        continue;
      }
      if let Some(frame) = raws.iter().find(|frame| frame.id == index as u32) {
        frames.push(crate::platform::freeze::FreezeFrame {
          x: monitor.x,
          y: monitor.y,
          w: monitor.width as i32,
          h: monitor.height as i32,
          data: Arc::clone(&frame.data),
          offset: 8,
        });
      }
    }
    crate::platform::freeze::show(frames);
  }
}

/// 把 WebView 覆盖层从屏外移回屏幕，并完成和原生冻结层的交接：
/// 先把冻结层重新压回最顶层（别让覆盖层上屏头几帧的黑屏露出来），
/// 等 WebView 把画面真正 present 出来（实测 1~3 帧，留 150ms 余量）再撤掉冻结层。
/// 用户看到的始终是同一张冻结画面，没有黑帧/闪动。
fn reveal_overlay_handoff(
  window: WebviewWindow,
  rect: (i32, i32, i32, i32),
  began: Option<std::time::Instant>,
) {
  std::thread::spawn(move || {
    let (x, y, w, h) = rect;
    crate::platform::win32::place_overlay(&window, x, y, w, h);
    #[cfg(windows)]
    {
      crate::platform::freeze::raise();
      std::thread::sleep(std::time::Duration::from_millis(150));
      crate::platform::freeze::dismiss();
    }
    if let Some(began) = began {
      eprintln!(
        "[capture] 热键 → 覆盖层显示 总计 {:.1}ms",
        began.elapsed().as_secs_f64() * 1000.0
      );
    }
  });
}

#[tauri::command]
pub fn capture_session(state: State<'_, AppState>) -> Option<Session> {
  state
    .capture
    .session
    .lock()
    .ok()
    .and_then(|guard| guard.clone())
}

/// 把本轮冻结帧的原始 RGBA 像素原样交给前端（8 字节头 + 像素）。
///
/// 为什么不用 asset 协议加载 BMP：1920x1080 的 BMP 走 `asset.localhost` 加载
/// 要 60~90ms（磁盘读 8MB + CORS + 解码 + 上传纹理），这期间屏幕还是实时的、
/// 流式文字还在继续输出，等窗口出来时文字「退回去了」。原始字节一次 IPC 拿完
/// 直接 putImageData/createImageBitmap，通常只要几毫秒。
/// 返回空数组 = 没有这一帧（前端回退到 asset 加载）。
#[tauri::command]
pub fn capture_frame_raw(state: State<'_, AppState>, id: u32) -> tauri::ipc::Response {
  let data = state
    .capture
    .raw
    .lock()
    .ok()
    .and_then(|guard| guard.iter().find(|frame| frame.id == id).map(|frame| Arc::clone(&frame.data)));
  match data {
    Some(data) => tauri::ipc::Response::new((*data).clone()),
    None => tauri::ipc::Response::new(Vec::new()),
  }
}

/// 当前鼠标的屏幕坐标（物理像素）。
///
/// 覆盖层刚显示时前端拿不到指针位置（还没发生 pointermove），
/// 提示卡/放大镜只能按默认角摆 —— 等鼠标一动才跳到正确位置，看起来就是「抖动」。
/// 有了这个接口，前端在显示前就能把初始位置摆对。
#[tauri::command]
pub fn capture_cursor_pos() -> Option<Point> {
  #[cfg(windows)]
  {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut point = POINT::default();
    if unsafe { GetCursorPos(&mut point) }.is_ok() {
      return Some(Point {
        x: point.x as f64,
        y: point.y as f64,
      });
    }
    None
  }
  #[cfg(not(windows))]
  {
    None
  }
}

#[tauri::command]
pub fn capture_ready(_app: AppHandle, state: State<'_, AppState>) -> Result<bool> {
  // 同一轮里前端可能因为事件重复收到而调用两次 ready（首次挂载的 useEffect +
  // capture:begin）。用 shown 做幂等：已经显示过就什么都不做。
  if state.capture.shown.load(Ordering::SeqCst) {
    eprintln!("[capture] capture_ready 重复调用（已显示），忽略");
    dbg_log("capture_ready 重复（shown=true）");
    return Ok(true);
  }
  eprintln!("[capture] capture_ready 收到（开始显示）");
  dbg_log("capture_ready 收到");
  let window = state
    .capture
    .overlay
    .lock()
    .ok()
    .and_then(|guard| guard.clone());
  // 拿一次 started（热键时刻），显示完成后用它算「热键 → 画面出现」的真实耗时
  let began = state
    .capture
    .started
    .lock()
    .ok()
    .and_then(|mut guard| guard.take());
  let win_rect = state
    .capture
    .win_rect
    .lock()
    .ok()
    .and_then(|guard| *guard)
    .unwrap_or((0, 0, 1920, 1080));
  if let Some(window) = window {
    // 前端把新画面画完了：把覆盖层移回屏幕，并和原生冻结层交接（见函数注释）。
    state.capture.shown.store(true, Ordering::SeqCst);
    state.capture.ready.store(true, Ordering::SeqCst);
    // sync 命令跑在主线程，窗口操作丢后台线程避免重入（见 file 顶部说明）。
    reveal_overlay_handoff(window, win_rect, began);
  }
  Ok(true)
}

#[tauri::command]
pub async fn capture_refresh(app: AppHandle) -> Result<Option<Session>> {
  let session = build_session(&app)?;
  let state = app.state::<AppState>();
  if let Ok(mut guard) = state.capture.session.lock() {
    *guard = Some(session.clone());
  }
  Ok(Some(session))
}

#[tauri::command]
pub fn capture_close(app: AppHandle, state: State<'_, AppState>) -> Result<bool> {
  dbg_log("capture_close 被调用");
  // 作废还在路上的兜底线程，先把状态写掉（这部分很快，留在主线程没问题）。
  #[cfg(windows)]
  crate::platform::freeze::dismiss();
  state.capture.round.fetch_add(1, Ordering::SeqCst);
  state.capture.shown.store(false, Ordering::SeqCst);
  state.capture.ready.store(false, Ordering::SeqCst);
  if let Ok(mut guard) = state.capture.session.lock() {
    *guard = None;
  }
  state.capture.scroll.reset();
  // 窗口操作（hide/destroy）会经 send_user_message 内联回主线程，sync 命令本身
  // 就跑在主线程 —— 放到后台线程避免重入。
  let window = state
    .capture
    .overlay
    .lock()
    .ok()
    .and_then(|guard| guard.clone());
  let prev_fg = state.capture.prev_fg.lock().ok().and_then(|mut guard| guard.take());
  let scroll_windows: Vec<_> = ["scroll", "scrollmask", "scrollpreview"]
    .into_iter()
    .filter_map(|label| app.get_webview_window(label))
    .collect();
  std::thread::spawn(move || {
    if let Some(window) = window {
      // 截图结束：只隐藏窗口（先隐藏，画面还在也没关系——用户已经看不到了）。
      // **不要**再 emit capture:clear 去清前端 canvas：
      //   这个事件是异步 IPC，如果用户马上又按热键，它可能落在下一轮
      //   「已经画好并显示」之后才被前端处理 → 把刚显示的新画面清掉
      //   （用户看到「里面的文字出现又消失」），还把 renderedStampRef 清空
      //   触发轮询重画。窗口隐藏时清 canvas 毫无意义，下一轮 beginSession
      //   本来就会 imagesRef.clear() + 重画。
      // 截图结束：停回屏幕外（保持「显示」让 WebView2 持续出帧，不 hide）。
      crate::platform::win32::park_offscreen(&window);
      // 把键盘焦点还给截图前的窗口（窗口没隐藏，系统不会自动还焦点）
      crate::platform::win32::restore_foreground(prev_fg);
    }
    for scroll in scroll_windows {
      let _ = scroll.destroy();
    }
  });
  Ok(true)
}

#[tauri::command]
pub fn capture_peek(state: State<'_, AppState>) -> Result<bool> {
  dbg_log("capture_peek 被调用");
  state.capture.shown.store(false, Ordering::SeqCst);
  let window = state
    .capture
    .overlay
    .lock()
    .ok()
    .and_then(|guard| guard.clone());
  if let Some(window) = window {
    // 让开覆盖层，露出实时桌面（按住刷新时用）。必须用硬隐藏：
    // 普通 hide() 走 DWM 淡出会闪整屏，长截图抓帧时也可能正好抓到过渡中的画面。
    std::thread::spawn(move || {
      crate::platform::win32::park_offscreen(&window);
    });
  }
  Ok(true)
}

#[tauri::command]
pub fn capture_unpeek(state: State<'_, AppState>) -> Result<bool> {
  state.capture.shown.store(true, Ordering::SeqCst);
  if let Some(window) = state
    .capture
    .overlay
    .lock()
    .ok()
    .and_then(|guard| guard.clone())
  {
    // 与 capture_ready 一样：窗口在屏外一直显示着、新画面已在合成器里，
    // 直接移回屏幕内即可。放到后台线程避免阻塞主线程。
    let win_rect = state.capture.win_rect.lock().ok().and_then(|guard| *guard);
    std::thread::spawn(move || {
      let (x, y, w, h) = win_rect.unwrap_or((0, 0, 0, 0));
      crate::platform::win32::place_overlay(&window, x, y, w, h);
    });
  }
  Ok(true)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavePayload {
  pub data_url: String,
  pub insert: Option<bool>,
}

#[tauri::command]
pub fn capture_save(
  app: AppHandle,
  state: State<'_, AppState>,
  payload: SavePayload,
) -> Result<String> {
  let current = state.read_settings();
  let doc = state.doc_path.lock().ok().and_then(|guard| guard.clone());
  let (target, _) = image_store::persist_image_abs(doc.as_deref(), &payload.data_url, "截图", &current)?;
  let path = crate::core::paths::to_slash(&target);
  if payload.insert.unwrap_or(false) {
    if let Some(window) = app.get_webview_window("main") {
      let _ = window.emit(
        "m:insert-image",
        json!({ "url": path, "alt": "截图" }),
      );
    }
  }
  Ok(path)
}

#[tauri::command]
pub async fn capture_save_as(app: AppHandle, data_url: String) -> Result<String> {
  use tauri_plugin_dialog::DialogExt;
  let picked = app
    .dialog()
    .file()
    .set_title("截图另存为")
    .set_file_name("截图.png")
    .add_filter("PNG 图片", &["png"])
    .blocking_save_file();
  let target = match picked.and_then(|value| value.into_path().ok()) {
    Some(path) => path,
    None => return Ok(String::new()),
  };
  let image = decode(&data_url)?;
  image
    .save(&target)
    .map_err(|error| AppError::new(format!("保存截图失败：{error}")))?;
  Ok(crate::core::paths::to_slash(&target))
}

/// 保存面板的默认目录：设置里的图片目录，否则系统图片目录。
#[tauri::command]
pub fn capture_default_save_dir(state: State<'_, AppState>) -> String {
  let current = state.read_settings();
  if let Some(dir) = settings::get_str(&current, "customImageDir") {
    if std::path::Path::new(&dir).exists() {
      return crate::core::paths::to_slash(std::path::Path::new(&dir));
    }
  }
  crate::core::paths::to_slash(&image_store::pictures_dir())
}

/// 保存面板提交：按文件名与格式写盘。
/// `path` 是完整目标路径（含扩展名），格式由扩展名决定。
#[tauri::command]
pub fn capture_save_to(
  data_url: String,
  path: String,
  quality: Option<u8>,
) -> Result<String> {
  use image::ImageFormat;
  let target = std::path::PathBuf::from(&path);
  if let Some(parent) = target.parent() {
    if !parent.exists() {
      std::fs::create_dir_all(parent)?;
    }
  }
  let image = decode(&data_url)?;
  let ext = target
    .extension()
    .and_then(|value| value.to_str())
    .unwrap_or("png")
    .to_ascii_lowercase();
  let result = match ext.as_str() {
    "jpg" | "jpeg" => {
      let rgb = image::DynamicImage::ImageRgba8(image).to_rgb8();
      let mut out = std::io::Cursor::new(Vec::new());
      let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(
        &mut out,
        quality.unwrap_or(92).clamp(1, 100),
      );
      encoder
        .encode_image(&rgb)
        .map_err(|error| AppError::new(format!("保存截图失败：{error}")))?;
      std::fs::write(&target, out.into_inner())?;
      Ok(())
    }
    "webp" => {
      let mut out = std::io::Cursor::new(Vec::new());
      image::DynamicImage::ImageRgba8(image)
        .write_to(&mut out, ImageFormat::WebP)
        .map_err(|error| AppError::new(format!("保存截图失败：{error}")))?;
      std::fs::write(&target, out.into_inner())?;
      Ok(())
    }
    _ => image
      .save_with_format(&target, ImageFormat::Png)
      .map_err(|error| AppError::new(format!("保存截图失败：{error}"))),
  };
  result?;
  Ok(crate::core::paths::to_slash(&target))
}

#[tauri::command]
pub fn capture_copy(data_url: String) -> Result<bool> {
  let image = decode(&data_url)?;
  let mut clipboard =
    arboard::Clipboard::new().map_err(|error| AppError::new(format!("剪贴板不可用：{error}")))?;
  clipboard
    .set_image(arboard::ImageData {
      width: image.width() as usize,
      height: image.height() as usize,
      bytes: std::borrow::Cow::Owned(image.into_raw()),
    })
    .map_err(|error| AppError::new(format!("复制图片失败：{error}")))?;
  Ok(true)
}

#[tauri::command]
pub fn capture_prepare_copy(
  state: State<'_, AppState>,
  data_url: String,
) -> Result<Value> {
  let current = state.read_settings();
  Ok(json!({
    "dataUrl": data_url,
    "paste": settings::get_bool(&current, "capturePaste", true),
    "sound": settings::get_bool(&current, "captureSounds", true),
  }))
}

#[tauri::command]
pub fn capture_paste() -> Result<bool> {
  crate::platform::input::send_paste()?;
  Ok(true)
}

/// WinRT 的异步操作不是 Send，future 不能跨线程；
/// 放到阻塞线程里自己起一条线程 block_on，既能等待完成又不违反命令的 Send 约束。
fn run_ocr(data_url: String) -> Result<crate::platform::ocr::OcrResult> {
  let (bytes, _) = image_store::decode_data_url(&data_url)?;
  let (tx, rx) = std::sync::mpsc::channel();
  std::thread::spawn(move || {
    let outcome = tauri::async_runtime::block_on(crate::platform::ocr::recognize(&bytes));
    let _ = tx.send(outcome);
  });
  rx.recv().map_err(|_| AppError::new("文字识别失败"))?
}

#[tauri::command]
pub async fn capture_ocr(data_url: String) -> Result<String> {
  tauri::async_runtime::spawn_blocking(move || run_ocr(data_url).map(|result| result.text))
    .await
    .map_err(|error| AppError::new(format!("文字识别失败：{error}")))?
}

#[tauri::command]
pub async fn capture_ocr_detail(data_url: String) -> Result<Value> {
  tauri::async_runtime::spawn_blocking(move || {
    run_ocr(data_url).map(|result| json!({ "text": result.text, "lines": result.lines }))
  })
  .await
  .map_err(|error| AppError::new(format!("文字识别失败：{error}")))?
}

/// 悬停 UI 元素识别的最新请求序号（单调递增），用于丢弃过时遍历。
pub static ELEMENT_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[tauri::command]
pub async fn capture_element(app: AppHandle, point: Point) -> Result<Vec<ElementRect>> {
  // 元素链提取：跳过截图工具自己的覆盖层/遮罩窗口（只按句柄排除，不排除主窗口 M），
  // 找到鼠标下真正的目标窗口，再用 UIA 自顶向下走到最深元素、沿父链收集包围盒。
  // 返回顺序是「最小元素 → 祖先… → 窗口」，前端用它做自动选区
  // （悬停高亮、滚轮切上层/下层、单击选中当前高亮）。
  // UIA 是跨进程 COM 调用（几十毫秒），必须丢到阻塞线程池，不能占主线程。
  let exclude: Vec<usize> = ["capture", "scroll", "scrollmask", "scrollpreview"]
    .iter()
    .filter_map(|label| app.get_webview_window(label))
    .filter_map(|w| w.hwnd().ok().map(|h| h.0 as usize))
    .collect();
  // 请求序号：鼠标快速滑动时会有大量过时请求，只有最新一个号允许真正做 UIA 遍历，
  // 其余在开始前/遍历中途直接放弃，避免请求积压导致 CPU 高、框反应慢半拍。
  let seq = ELEMENT_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
  let chain = tauri::async_runtime::spawn_blocking(move || {
    #[cfg(windows)]
    {
      if ELEMENT_SEQ.load(std::sync::atomic::Ordering::Relaxed) != seq {
        return Vec::new();
      }
      let result = crate::platform::uia::element_chain(point.x as i32, point.y as i32, &exclude, seq)
        .unwrap_or_default();
      // 遍历期间又来了更新请求：本结果已过时，前端也会忽略，直接不返回
      if ELEMENT_SEQ.load(std::sync::atomic::Ordering::Relaxed) != seq {
        return Vec::new();
      }
      result
    }
    #[cfg(not(windows))]
    {
      let _ = point;
      Vec::new()
    }
  })
  .await
  .unwrap_or_default();
  Ok(chain.into_iter().map(ElementRect::from).collect())
}

/// 元素包围盒：给前端的字段名是 w/h（和前端 `element` 的类型一致），
/// 和通用的 `Rect`（width/height）区分开，避免改全局 Rect 影响 dip 等。
#[derive(Debug, Clone, Copy, Serialize)]
pub struct ElementRect {
  pub x: f64,
  pub y: f64,
  pub w: f64,
  pub h: f64,
}

impl From<crate::capture::Rect> for ElementRect {
  fn from(rect: crate::capture::Rect) -> Self {
    Self {
      x: rect.x,
      y: rect.y,
      w: rect.width,
      h: rect.height,
    }
  }
}

#[tauri::command]
pub fn capture_regions(state: State<'_, AppState>) -> Vec<Rect> {
  state
    .capture
    .regions
    .lock()
    .map(|guard| guard.clone())
    .unwrap_or_default()
}

#[tauri::command]
pub fn capture_regions_add(state: State<'_, AppState>, rect: Rect) -> Vec<Rect> {
  if let Ok(mut guard) = state.capture.regions.lock() {
    guard.insert(0, rect);
    guard.truncate(8);
    return guard.clone();
  }
  Vec::new()
}

#[tauri::command]
pub fn capture_insert_text(app: AppHandle, text: String) -> Result<bool> {
  // sync 命令跑在主线程，emit 会走 webview.eval → 主线程同步内联，可能重入
  // WindowsStore，放后台线程发。
  std::thread::spawn(move || {
    if let Some(window) = app.get_webview_window("main") {
      let _ = window.emit("m:insert-text", text);
    }
  });
  Ok(true)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinBounds {
  pub x: Option<f64>,
  pub y: Option<f64>,
  pub width: Option<f64>,
  pub height: Option<f64>,
  pub scale_factor: Option<f64>,
}

/// 必须 async：sync 命令会在主线程上执行，而这里 `WebviewWindowBuilder::build()`
/// 要等 WebView2 创建完成（内部靠泵消息等待）—— 在主线程的消息处理回调里再跑
/// 一层消息泵，会把主线程卡死（长截图工具条、贴图窗口「点了没反应」都是这个原因）。
#[tauri::command]
pub async fn capture_pin(
  app: AppHandle,
  state: State<'_, AppState>,
  data_url: String,
  bounds: Option<PinBounds>,
) -> Result<Option<String>> {
  dbg_log(&format!(
    "capture_pin enter data={}B bounds={:?}",
    data_url.len(),
    bounds.as_ref().map(|b| (b.x, b.y, b.width, b.height, b.scale_factor))
  ));
  let result = create_pin(&app, &state, data_url, bounds);
  match &result {
    Ok(id) => dbg_log(&format!("capture_pin ok {id:?}")),
    Err(error) => dbg_log(&format!("capture_pin err {error}")),
  }
  result
}

fn create_pin(
  app: &AppHandle,
  state: &AppState,
  data_url: String,
  bounds: Option<PinBounds>,
) -> Result<Option<String>> {
  let image = decode(&data_url)?;
  let id = next_id(&state.capture, "pin");
  let scale = bounds
    .as_ref()
    .and_then(|value| value.scale_factor)
    .filter(|value| *value > 0.0)
    .unwrap_or(1.0);
  let width = bounds
    .as_ref()
    .and_then(|value| value.width)
    .unwrap_or(image.width() as f64 / scale)
    .max(24.0);
  let height = bounds
    .as_ref()
    .and_then(|value| value.height)
    .unwrap_or(image.height() as f64 / scale)
    .max(24.0);
  let x = bounds.as_ref().and_then(|value| value.x).unwrap_or(120.0);
  let y = bounds.as_ref().and_then(|value| value.y).unwrap_or(120.0);

  let init_payload = json!({
    "id": id,
    "dataUrl": data_url,
    "width": width,
    "height": height,
    "imageWidth": image.width(),
    "imageHeight": image.height(),
  });
  // 页面首次加载完成后再发，避免事件比前端的监听先到而丢失
  let payload_for_load = init_payload.clone();
  // 先隐藏建窗，等前端把图片画好再 pin_ready 一次性显示：
  // 默认可见时新窗口会走 Windows 的打开过渡（缩放/淡入），看起来像贴图“抖一下/缩放一下”。
  let window = WebviewWindowBuilder::new(app, &id, WebviewUrl::App("pages/pin.html".into()))
    .title("M 贴图")
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .visible(false)
    .position(x - PIN_GLOW_PAD, y - PIN_GLOW_PAD)
    .inner_size(width + PIN_GLOW_PAD * 2.0, height + PIN_GLOW_PAD * 2.0)
    // 必须和主窗口 / 截图覆盖层用同一组 WebView2 启动参数：同一 user data 目录下
    // 若 CoreWebView2EnvironmentOptions 不一致，WebView2 直接报 0x8007139F
    // （ERROR_INVALID_STATE：组或资源的状态不是执行请求操作的正确状态），贴图必失败。
    .additional_browser_args(crate::WEBVIEW_BROWSER_ARGS)
    .on_page_load(move |window, _| {
      let _ = window.emit("pin:init", payload_for_load.clone());
    })
    .build()
    .map_err(|error| AppError::new(format!("创建贴图窗口失败：{error}")))?;

  // 和截图覆盖层同一套处理：禁用 DWM 过渡动画；隐藏状态下也要把 WebView2 标成可见，
  // 否则 Chromium 会把页面定时器节流，图片解码和首帧绘制都会变慢。
  crate::platform::win32::disable_transitions(&window);
  crate::platform::win32::webview_visible(&window);
  // 兜底：前端若因异常没调 pin_ready，最多 1 秒后也要把贴图显示出来
  let fallback_window = window.clone();
  std::thread::spawn(move || {
    std::thread::sleep(std::time::Duration::from_millis(1000));
    if !fallback_window.is_visible().unwrap_or(true) {
      crate::platform::win32::disable_transitions(&fallback_window);
      let _ = fallback_window.show();
      crate::platform::win32::webview_visible(&fallback_window);
    }
  });

  if let Ok(mut guard) = state.capture.pins.lock() {
    guard.insert(
      id.clone(),
      PinEntry {
        window: window.clone(),
        data_url: data_url.clone(),
        width: image.width(),
        height: image.height(),
        through: false,
      },
    );
  }
  Ok(Some(id))
}

#[tauri::command]
pub fn pin_get(state: State<'_, AppState>, id: String) -> Option<Value> {
  let guard = state.capture.pins.lock().ok()?;
  let entry = guard.get(&id)?;
  let scale = entry.window.scale_factor().unwrap_or(1.0);
  let size = entry.window.inner_size().ok()?;
  let pos = entry.window.outer_position().ok();
  Some(json!({
    "dataUrl": entry.data_url,
    // 前端坐标全按「图片本体」算，窗口四周给光晕留的 PIN_GLOW_PAD 在这里扣掉/加回
    "width": (size.width as f64 / scale - PIN_GLOW_PAD * 2.0).max(1.0),
    "height": (size.height as f64 / scale - PIN_GLOW_PAD * 2.0).max(1.0),
    "x": pos.map(|p| p.x as f64 / scale + PIN_GLOW_PAD),
    "y": pos.map(|p| p.y as f64 / scale + PIN_GLOW_PAD),
    "through": entry.through,
  }))
}

/// 贴图缩放 / 拖边调整大小：宽高 + 可选同时挪位置（拖左/上边时锚点保持不动）
#[tauri::command]
pub fn pin_resize(
  state: State<'_, AppState>,
  id: String,
  x: Option<f64>,
  y: Option<f64>,
  width: f64,
  height: f64,
) -> Result<bool> {
  let guard = state
    .capture
    .pins
    .lock()
    .map_err(|_| AppError::new("贴图状态异常"))?;
  let entry = guard.get(&id).ok_or_else(|| AppError::new("贴图已关闭"))?;
  if let (Some(px), Some(py)) = (x, y) {
    entry
      .window
      .set_position(tauri::LogicalPosition::new(
        px - PIN_GLOW_PAD,
        py - PIN_GLOW_PAD,
      ))
      .map_err(|error| AppError::new(format!("移动贴图失败：{error}")))?;
  }
  entry
    .window
    .set_size(tauri::LogicalSize::new(
      width.max(24.0) + PIN_GLOW_PAD * 2.0,
      height.max(24.0) + PIN_GLOW_PAD * 2.0,
    ))
    .map_err(|error| AppError::new(format!("缩放贴图失败：{error}")))?;
  Ok(true)
}

/// 贴图窗口置顶开关（T / 右键菜单）
#[tauri::command]
pub fn pin_set_top(state: State<'_, AppState>, id: String, top: bool) -> Result<bool> {
  let guard = state
    .capture
    .pins
    .lock()
    .map_err(|_| AppError::new("贴图状态异常"))?;
  let entry = guard.get(&id).ok_or_else(|| AppError::new("贴图已关闭"))?;
  entry
    .window
    .set_always_on_top(top)
    .map_err(|error| AppError::new(format!("设置置顶失败：{error}")))?;
  Ok(true)
}

/// 贴图鼠标穿透开关：开启后窗口忽略鼠标（点击/滚轮落到下层窗口），
/// 前端通过轮询全局光标位置临时恢复交互来提供「退出穿透」小工具条。
#[tauri::command]
pub fn pin_set_through(state: State<'_, AppState>, id: String, through: bool) -> Result<bool> {
  let mut guard = state
    .capture
    .pins
    .lock()
    .map_err(|_| AppError::new("贴图状态异常"))?;
  let entry = guard.get_mut(&id).ok_or_else(|| AppError::new("贴图已关闭"))?;
  entry.through = through;
  entry
    .window
    .set_ignore_cursor_events(through)
    .map_err(|error| AppError::new(format!("切换鼠标穿透失败：{error}")))?;
  Ok(true)
}

/// 贴图页面挂载后主动问「我是哪一张」。
///
/// `pin:init` 事件是在 `on_page_load` 里发的，而前端 `useEffect` 的
/// `plugin:event|listen` 是一次异步 IPC —— 事件很可能比监听先到、被直接丢掉，
/// 于是 `id` 一直是 null、`pinGet` 永远不跑，窗口就停在空白。
/// 这个命令以窗口 label（就是贴图 id）反查，不依赖事件时序。
#[tauri::command]
pub fn pin_current(window: WebviewWindow, state: State<'_, AppState>) -> Option<Value> {
  let id = window.label().to_string();
  let guard = state.capture.pins.lock().ok()?;
  let entry = guard.get(&id)?;
  Some(json!({
    "id": id,
    "dataUrl": entry.data_url,
  }))
}

/// 当前贴图窗口的 id（就是它的 label），挂载即可拿到，用于兜底。
#[tauri::command]
pub fn pin_self_id(window: WebviewWindow) -> String {
  window.label().to_string()
}

#[tauri::command]
pub fn pin_close(state: State<'_, AppState>, id: String) -> Result<bool> {
  let entry = state
    .capture
    .pins
    .lock()
    .ok()
    .and_then(|mut guard| guard.remove(&id));
  if let Some(entry) = entry {
    // sync 命令跑在主线程，而主线程上调 close() 会被 tauri-runtime-wry 直接
    // panic（cannot handle WindowMessage::Close on the main thread）→ 0xCFFFFFFF。
    std::thread::spawn(move || {
      let _ = entry.window.close();
    });
  }
  Ok(true)
}

#[tauri::command]
pub fn pin_set_image(
  state: State<'_, AppState>,
  id: String,
  data_url: String,
  w: f64,
  h: f64,
) -> Result<bool> {
  let image = decode(&data_url)?;
  let mut guard = state
    .capture
    .pins
    .lock()
    .map_err(|_| AppError::new("贴图状态异常"))?;
  let entry = guard
    .get_mut(&id)
    .ok_or_else(|| AppError::new("贴图已关闭"))?;
  entry.data_url = data_url;
  entry.width = image.width();
  entry.height = image.height();
  entry
    .window
    .set_size(tauri::LogicalSize::new(
      w.max(24.0) + PIN_GLOW_PAD * 2.0,
      h.max(24.0) + PIN_GLOW_PAD * 2.0,
    ))
    .map_err(|error| AppError::new(format!("更新贴图失败：{error}")))?;
  Ok(true)
}

#[tauri::command]
pub fn pin_move(state: State<'_, AppState>, id: String, x: f64, y: f64) -> Result<bool> {
  let guard = state
    .capture
    .pins
    .lock()
    .map_err(|_| AppError::new("贴图状态异常"))?;
  let entry = guard.get(&id).ok_or_else(|| AppError::new("贴图已关闭"))?;
  entry
    .window
    .set_position(tauri::LogicalPosition::new(
      x - PIN_GLOW_PAD,
      y - PIN_GLOW_PAD,
    ))
    .map_err(|error| AppError::new(format!("移动贴图失败：{error}")))?;
  Ok(true)
}

#[tauri::command]
pub fn pin_zoom(state: State<'_, AppState>, id: String, factor: f64) -> Result<bool> {
  let guard = state
    .capture
    .pins
    .lock()
    .map_err(|_| AppError::new("贴图状态异常"))?;
  let entry = guard.get(&id).ok_or_else(|| AppError::new("贴图已关闭"))?;
  let scale = entry.window.scale_factor().unwrap_or(1.0);
  let factor = factor.clamp(0.1, 8.0);
  let width = (entry.width as f64 * factor / scale).max(24.0) + PIN_GLOW_PAD * 2.0;
  let height = (entry.height as f64 * factor / scale).max(24.0) + PIN_GLOW_PAD * 2.0;
  entry
    .window
    .set_size(tauri::LogicalSize::new(width, height))
    .map_err(|error| AppError::new(format!("缩放贴图失败：{error}")))?;
  Ok(true)
}

/// 贴图页把图片渲染完成后调用：以最终尺寸/位置直接显示窗口（不走系统打开动画）
#[tauri::command]
pub fn pin_ready(state: State<'_, AppState>, id: String) -> Result<bool> {
  let guard = state
    .capture
    .pins
    .lock()
    .map_err(|_| AppError::new("贴图状态异常"))?;
  let entry = guard.get(&id).ok_or_else(|| AppError::new("贴图已关闭"))?;
  crate::platform::win32::disable_transitions(&entry.window);
  entry
    .window
    .show()
    .map_err(|error| AppError::new(format!("显示贴图失败：{error}")))?;
  crate::platform::win32::webview_visible(&entry.window);
  Ok(true)
}

#[tauri::command]
pub fn pin_menu(
  window: WebviewWindow,
  id: String,
  top: bool,
  locked: bool,
  through: bool,
  shadow: bool,
  text_selectable: bool,
) -> Result<bool> {
  // 系统原生右键菜单：可以弹出贴图窗口边界之外，子菜单也不会被小窗口裁掉
  let tag = |action: &str| format!("pinact:{}:{}", id, action);
  let mk = |label: &str, action: &str| -> Result<MenuItem<tauri::Wry>> {
    MenuItem::with_id(&window, tag(action), label, true, None::<&str>)
      .map_err(|error| AppError::new(error.to_string()))
  };
  let sep = || -> Result<PredefinedMenuItem<tauri::Wry>> {
    PredefinedMenuItem::separator(&window).map_err(|error| AppError::new(error.to_string()))
  };

  let copy = mk("复制图像\tCtrl+C", "copy")?;
  let save = mk("保存图像…\tCtrl+S", "save")?;
  let ocr = mk("识别文字并复制", "ocr")?;
  let undo_mark = mk("撤销标注\tCtrl+Z", "undo_mark")?;
  let redo_mark = mk("重做标注\tCtrl+Y", "redo_mark")?;
  let clear_marks = mk("清除文字标注", "clear_marks")?;

  let rot_r = mk("向右旋转 90°\t1", "rotate_right")?;
  let rot_l = mk("向左旋转 90°\t2", "rotate_left")?;
  let flip_h = mk("水平翻转\t3", "flip_h")?;
  let flip_v = mk("垂直翻转\t4", "flip_v")?;
  let rotate_menu = Submenu::with_items(
    &window,
    "旋转与翻转",
    true,
    &[&rot_r, &rot_l, &sep()?, &flip_h, &flip_v],
  )
  .map_err(|error| AppError::new(error.to_string()))?;

  let gray = mk("灰度化\t5", "gray")?;
  let invert = mk("反色\t6", "invert")?;
  let bright_up = mk("亮度 +10%\t7", "bright_up")?;
  let bright_down = mk("亮度 -10%\t8", "bright_down")?;
  let reset_img = mk("重置图像处理\t0", "reset_image")?;
  let fx_menu = Submenu::with_items(
    &window,
    "图像处理",
    true,
    &[&gray, &invert, &sep()?, &bright_up, &bright_down, &sep()?, &reset_img],
  )
  .map_err(|error| AppError::new(error.to_string()))?;

  let op100 = mk("100%", "opacity_100")?;
  let op75 = mk("75%", "opacity_75")?;
  let op50 = mk("50%", "opacity_50")?;
  let op25 = mk("25%", "opacity_25")?;
  let op10 = mk("10%", "opacity_10")?;
  let op_menu = Submenu::with_items(
    &window,
    "不透明度",
    true,
    &[&op100, &op75, &op50, &op25, &op10],
  )
  .map_err(|error| AppError::new(error.to_string()))?;

  let top_item = CheckMenuItem::with_id(&window, tag("toggle_top"), "窗口置顶\tT", true, top, None::<&str>)
    .map_err(|error| AppError::new(error.to_string()))?;
  let lock_item = CheckMenuItem::with_id(&window, tag("toggle_lock"), "锁定\tL", true, locked, None::<&str>)
    .map_err(|error| AppError::new(error.to_string()))?;
  let through_item = CheckMenuItem::with_id(
    &window,
    tag("toggle_through"),
    "鼠标穿透\tU",
    true,
    through,
    None::<&str>,
  )
  .map_err(|error| AppError::new(error.to_string()))?;
  let text_select_item = CheckMenuItem::with_id(
    &window,
    tag("toggle_text_select"),
    "文本可选择\tE",
    true,
    text_selectable,
    None::<&str>,
  )
  .map_err(|error| AppError::new(error.to_string()))?;
  let shadow_item = CheckMenuItem::with_id(
    &window,
    tag("toggle_shadow"),
    "窗口阴影\tY",
    true,
    shadow,
    None::<&str>,
  )
  .map_err(|error| AppError::new(error.to_string()))?;
  let reset_view = mk("重置大小与透明度\t中键", "reset_view")?;
  let close = mk("关闭\tEsc", "close")?;

  let menu = Menu::with_items(
    &window,
    &[
      &text_select_item,
      &sep()?,
      &copy,
      &save,
      &ocr,
      &undo_mark,
      &redo_mark,
      &clear_marks,
      &sep()?,
      &rotate_menu,
      &fx_menu,
      &op_menu,
      &sep()?,
      &top_item,
      &lock_item,
      &shadow_item,
      &through_item,
      &sep()?,
      &reset_view,
      &close,
    ],
  )
  .map_err(|error| AppError::new(error.to_string()))?;
  window
    .popup_menu(&menu)
    .map_err(|error| AppError::new(format!("弹出贴图菜单失败：{error}")))?;
  Ok(true)
}

fn history_dir(state: &AppState, id: &str) -> std::path::PathBuf {
  state.data_dir.join("capture-history").join(id)
}

/// 记录一条截图历史：不仅存结果图，还把当前整屏帧 + 选区 + 标注向量一起存下来。
/// 前端在复制 / 贴图 / 保存成功后调用。
#[tauri::command]
pub fn capture_history_add(
  state: State<'_, AppState>,
  payload: Value,
) -> Result<HistoryItem> {
  let data_url = payload
    .get("dataUrl")
    .and_then(|value| value.as_str())
    .ok_or_else(|| AppError::new("缺少截图数据"))?
    .to_string();
  let image = decode(&data_url)?;
  let settings_value = state.read_settings();
  let limit = settings::get_i64(&settings_value, "captureHistoryLimit")
    .unwrap_or(20)
    .clamp(1, 200) as usize;
  let thumb_image = image::imageops::resize(&image, 240, 135, image::imageops::FilterType::Triangle);
  let thumb = encode(&thumb_image).unwrap_or_default();
  let id = next_id(&state.capture, "shot");
  let item = HistoryItem {
    id: id.clone(),
    at: stamp_ms(),
    width: image.width(),
    height: image.height(),
    thumb,
  };

  // 保存整屏快照的帧文件：从本轮原始帧（raw）直接写 BMP 到历史目录，避免被下一轮覆盖
  let session_info = state
    .capture
    .session
    .lock()
    .ok()
    .and_then(|guard| guard.as_ref().map(|s| (s.union, s.displays.clone())));
  let raw_frames: Vec<(u32, Arc<Vec<u8>>)> = state
    .capture
    .raw
    .lock()
    .map(|guard| guard.iter().map(|frame| (frame.id, Arc::clone(&frame.data))).collect())
    .unwrap_or_default();
  let skip_snapshot = payload
    .get("skipSnapshot")
    .and_then(|value| value.as_bool())
    .unwrap_or(false);
  let mut snapshot: Option<Value> = None;
  if !skip_snapshot {
  if let Some((union, displays)) = session_info {
    let dir = history_dir(&state, &id);
    if std::fs::create_dir_all(&dir).is_ok() {
      let mut displays_json = Vec::new();
      let mut wrote_any = false;
      for display in &displays {
        let raw = raw_frames
          .iter()
          .find(|(frame_id, _)| *frame_id == display.id as u32)
          .map(|(_, data)| data);
        let Some(raw) = raw else { continue };
        if raw.len() < 8 {
          continue;
        }
        let width = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
        let height = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]);
        if width == 0 || height == 0 || raw.len() < 8 + (width as usize * height as usize * 4) {
          continue;
        }
        let path = dir.join(format!("display-{}.bmp", display.id));
        if crate::platform::screen::write_bmp_frame(&path, width, height, &raw[8..]).is_err() {
          continue;
        }
        wrote_any = true;
        displays_json.push(json!({
          "id": display.id,
          "dip": display.dip,
          "screen": display.screen,
          "scaleFactor": display.scale_factor,
          "image": format!(
            "{}?v={}",
            crate::core::paths::asset_url(&path),
            stamp_ms()
          ),
          "imageSize": display.image_size,
          "sourceId": display.source_id,
        }));
      }
      if wrote_any {
        snapshot = Some(json!({
          "union": union,
          "displays": displays_json,
          "rect": payload.get("rect").cloned().unwrap_or(Value::Null),
          "ops": payload.get("ops").cloned().unwrap_or_else(|| json!([])),
          "radius": payload.get("radius").cloned().unwrap_or_else(|| json!(0)),
          "gray": payload.get("gray").cloned().unwrap_or_else(|| json!(false)),
        }));
      } else {
        let _ = std::fs::remove_dir_all(&dir);
      }
    }
  }
  }

  let mut removed: Vec<String> = Vec::new();
  if let Ok(mut guard) = state.capture.history.lock() {
    guard.insert(
      0,
      HistoryEntry {
        item: item.clone(),
        data_url,
        snapshot,
      },
    );
    if guard.len() > limit {
      for entry in guard.drain(limit..) {
        removed.push(entry.item.id);
      }
    }
  }
  for old_id in removed {
    let _ = std::fs::remove_dir_all(history_dir(&state, &old_id));
  }
  Ok(item)
}

#[tauri::command]
pub fn capture_history_snapshot(state: State<'_, AppState>, id: String) -> Option<Value> {
  state
    .capture
    .history
    .lock()
    .ok()
    .and_then(|guard| {
      guard
        .iter()
        .find(|entry| entry.item.id == id)
        .and_then(|entry| entry.snapshot.clone())
    })
}

/// 同 `capture_pin`：建窗命令必须放后台线程，不能卡主线程。
#[tauri::command]
pub async fn capture_history_pin(
  app: AppHandle,
  state: State<'_, AppState>,
  id: String,
) -> Result<Option<String>> {
  let data_url = state
    .capture
    .history
    .lock()
    .ok()
    .and_then(|guard| {
      guard
        .iter()
        .find(|entry| entry.item.id == id)
        .map(|entry| entry.data_url.clone())
    })
    .ok_or_else(|| AppError::new("截图记录已不存在"))?;
  create_pin(&app, &state, data_url, None)
}

/// 取某条历史截图的完整结果图（不产生剪贴板等副作用）
#[tauri::command]
pub fn capture_history_get(state: State<'_, AppState>, id: String) -> Result<String> {
  state
    .capture
    .history
    .lock()
    .ok()
    .and_then(|guard| {
      guard
        .iter()
        .find(|entry| entry.item.id == id)
        .map(|entry| entry.data_url.clone())
    })
    .ok_or_else(|| AppError::new("截图记录已不存在"))
}

#[tauri::command]
pub fn capture_history(state: State<'_, AppState>) -> Vec<HistoryItem> {
  state
    .capture
    .history
    .lock()
    .map(|guard| guard.iter().map(|entry| entry.item.clone()).collect())
    .unwrap_or_default()
}

#[tauri::command]
pub fn capture_history_copy(state: State<'_, AppState>, id: String) -> Result<String> {
  let data_url = state
    .capture
    .history
    .lock()
    .ok()
    .and_then(|guard| {
      guard
        .iter()
        .find(|entry| entry.item.id == id)
        .map(|entry| entry.data_url.clone())
    })
    .ok_or_else(|| AppError::new("截图记录已不存在"))?;
  let image = decode(&data_url)?;
  let mut clipboard =
    arboard::Clipboard::new().map_err(|error| AppError::new(format!("剪贴板不可用：{error}")))?;
  clipboard
    .set_image(arboard::ImageData {
      width: image.width() as usize,
      height: image.height() as usize,
      bytes: std::borrow::Cow::Owned(image.into_raw()),
    })
    .map_err(|error| AppError::new(format!("复制图片失败：{error}")))?;
  Ok(data_url)
}

#[tauri::command]
pub fn capture_history_save(
  state: State<'_, AppState>,
  id: String,
) -> Result<String> {
  let data_url = state
    .capture
    .history
    .lock()
    .ok()
    .and_then(|guard| {
      guard
        .iter()
        .find(|entry| entry.item.id == id)
        .map(|entry| entry.data_url.clone())
    })
    .ok_or_else(|| AppError::new("截图记录已不存在"))?;
  let current = state.read_settings();
  let (target, _) = image_store::persist_image_abs(None, &data_url, "截图", &current)?;
  Ok(crate::core::paths::to_slash(&target))
}

#[tauri::command]
pub fn capture_history_remove(state: State<'_, AppState>, id: String) -> bool {
  if let Ok(mut guard) = state.capture.history.lock() {
    guard.retain(|entry| entry.item.id != id);
  }
  let _ = std::fs::remove_dir_all(history_dir(&state, &id));
  true
}
