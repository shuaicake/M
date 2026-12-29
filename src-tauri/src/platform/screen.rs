//! 显示器枚举与抓屏。坐标一律是「物理像素」，逻辑像素（CSS px）换算只在边框裁剪处做一次。

use serde::Serialize;
use xcap::Monitor;

use crate::error::{AppError, Result};

/// DXGI Desktop Duplication 抓屏。
///
/// GDI BitBlt 从屏幕 DC 抓全屏要等 DWM 把合成结果回读进内存 —— 实测 1080p 要
/// 22~28ms，而「冻结时刻」就是按下热键那一瞬间，这几十毫秒内屏幕上的字还在变。
/// Desktop Duplication 直接从 D3D11 取最新帧，快得多。
/// 每块屏幕缓存一套 D3D 设备 / duplication / staging texture（创建开销大）。
#[cfg(windows)]
mod dxgi_capture {
  use super::*;
  use std::sync::{Mutex, OnceLock};
  use windows::core::Interface;
  use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
  use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
    D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING, ID3D11Device,
    ID3D11DeviceContext, ID3D11Texture2D,
  };
  use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIFactory1, IDXGIOutput1, IDXGIOutputDuplication, IDXGIResource,
    DXGI_OUTDUPL_FRAME_INFO,
  };

  struct Held {
    key: String,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    dupl: IDXGIOutputDuplication,
    width: usize,
    height: usize,
    staging: Option<ID3D11Texture2D>,
    last: Vec<u8>,
  }

  // COM 接口只在加锁期间被单线程使用，这里只是为了能放进 static Mutex。
  unsafe impl Send for Held {}

  static CACHE: OnceLock<Mutex<Vec<Held>>> = OnceLock::new();

  fn key_of(monitor: &MonitorInfo) -> String {
    format!(
      "{}:{}:{}x{}",
      monitor.x, monitor.y, monitor.width, monitor.height
    )
  }

  unsafe fn create(monitor: &MonitorInfo) -> Option<Held> {
    let factory: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
    let mut i = 0u32;
    while let Ok(adapter) = factory.EnumAdapters1(i) {
      let mut j = 0u32;
      while let Ok(output) = adapter.EnumOutputs(j) {
        if let Ok(desc) = output.GetDesc() {
          let r = desc.DesktopCoordinates;
          if r.left == monitor.x
            && r.top == monitor.y
            && (r.right - r.left) == monitor.width as i32
            && (r.bottom - r.top) == monitor.height as i32
          {
            let mut device: Option<ID3D11Device> = None;
            let mut context: Option<ID3D11DeviceContext> = None;
            D3D11CreateDevice(
              &adapter,
              D3D_DRIVER_TYPE_UNKNOWN,
              windows::Win32::Foundation::HMODULE::default(),
              D3D11_CREATE_DEVICE_BGRA_SUPPORT,
              None,
              D3D11_SDK_VERSION,
              Some(&mut device),
              None,
              Some(&mut context),
            )
            .ok()?;
            let device = device?;
            let context = context?;
            let output1: IDXGIOutput1 = output.cast().ok()?;
            let dupl: IDXGIOutputDuplication = output1.DuplicateOutput(&device).ok()?;
            return Some(Held {
              key: key_of(monitor),
              device,
              context,
              dupl,
              width: monitor.width as usize,
              height: monitor.height as usize,
              staging: None,
              last: Vec::new(),
            });
          }
        }
        j += 1;
      }
      i += 1;
    }
    None
  }

  /// 取当前帧的 BGRA 像素（自顶向下）。拿不到返回 None（调用方回退 GDI）。
  pub fn grab(monitor: &MonitorInfo) -> Option<Vec<u8>> {
    let cache = CACHE.get_or_init(|| Mutex::new(Vec::new()));
    let mut list = cache.lock().ok()?;
    let key = key_of(monitor);
    let held = match list.iter().position(|h| h.key == key) {
      Some(index) => &mut list[index],
      None => {
        let created = unsafe { create(monitor) }?;
        list.push(created);
        list.last_mut()?
      }
    };

    unsafe {
      let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
      let mut resource: Option<IDXGIResource> = None;
      let acquired = held
        .dupl
        .AcquireNextFrame(0, &mut frame_info, &mut resource);
      if acquired.is_ok() {
        if let Some(resource) = resource {
          if let Ok(texture) = resource.cast::<ID3D11Texture2D>() {
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            texture.GetDesc(&mut desc);
            let w = desc.Width as usize;
            let h = desc.Height as usize;
            if held.staging.is_none() || held.width != w || held.height != h {
              let mut staging_desc = desc;
              staging_desc.Usage = D3D11_USAGE_STAGING;
              staging_desc.BindFlags = 0;
              staging_desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
              staging_desc.MiscFlags = 0;
              staging_desc.MipLevels = 1;
              staging_desc.ArraySize = 1;
              let mut staging: Option<ID3D11Texture2D> = None;
              let _ = held
                .device
                .CreateTexture2D(&staging_desc, None, Some(&mut staging));
              held.staging = staging;
            }
            if let Some(staging) = &held.staging {
              held.context.CopyResource(staging, &texture);
              let mut mapped =
                windows::Win32::Graphics::Direct3D11::D3D11_MAPPED_SUBRESOURCE::default();
              if held
                .context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .is_ok()
              {
                let row_pitch = mapped.RowPitch as usize;
                let src = mapped.pData as *const u8;
                let mut pixels = vec![0u8; w * h * 4];
                for y in 0..h {
                  std::ptr::copy_nonoverlapping(
                    src.add(y * row_pitch),
                    pixels.as_mut_ptr().add(y * w * 4),
                    w * 4,
                  );
                }
                held.context.Unmap(staging, 0);
                held.last = pixels;
              }
            }
          }
          let _ = held.dupl.ReleaseFrame();
        }
      }
      // timeout（屏幕没变化，没有新帧）→ 用上一帧；还从没拿到过 → None 走 GDI
      if held.last.is_empty() {
        None
      } else {
        Some(held.last.clone())
      }
    }
  }
}

/// 显示器信息。x/y/width/height 都是物理像素，与 Win32 的虚拟桌面坐标一致。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
  pub name: String,
  pub x: i32,
  pub y: i32,
  pub width: u32,
  pub height: u32,
  pub scale: f32,
  pub primary: bool,
}

pub fn monitors() -> Result<Vec<MonitorInfo>> {
  let monitors = Monitor::all().map_err(|error| AppError::new(format!("读取显示器失败：{error}")))?;
  let mut out = Vec::with_capacity(monitors.len());
  for monitor in monitors {
    out.push(MonitorInfo {
      name: monitor.name().unwrap_or_else(|_| "显示器".into()),
      x: monitor.x().unwrap_or(0),
      y: monitor.y().unwrap_or(0),
      width: monitor.width().unwrap_or(0),
      height: monitor.height().unwrap_or(0),
      scale: monitor.scale_factor().unwrap_or(1.0),
      primary: monitor.is_primary().unwrap_or(false),
    });
  }
  if out.is_empty() {
    return Err(AppError::new("没有找到可用的显示器"));
  }
  Ok(out)
}


/// 抓这块显示器的当前画面，返回 **BGRA** 像素（DXGI/GDI 原生顺序，自顶向下）
/// 和「是否正常桌面」。前端收到后用 Uint32 一次换好 R/B 再画进 canvas
/// （V8 里几毫秒，调试版 Rust 逐像素循环反而要 30ms）。
///
/// 这里**不写盘、不编码**：冻结时刻就在按下热键那一瞬间，写 8MB BMP 要 3~4ms、
/// 转格式也要时间，都不能压在这条关键路径上。像素通过 `capture_frame_raw`
/// 直接原样交给前端画进 canvas；落盘 BMP 放到后台线程（只给兜底/刷新用）。
/// 返回的 bool：`true` = 抓到正常桌面；`false` = 整屏几乎都是覆盖层底色
/// （窗口没藏好 / DWM 还没把它从合成结果里移除，调用方需要重试）。
#[cfg(windows)]
pub fn capture_monitor_frame(monitor: &MonitorInfo) -> Result<(Vec<u8>, bool)> {
  use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC,
    SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ, SRCCOPY,
  };

  let width = monitor.width as i32;
  let height = monitor.height as i32;
  if width <= 0 || height <= 0 {
    return Err(AppError::new("显示器尺寸无效"));
  }

  // 优先走 DXGI Desktop Duplication（快）—— 冻结时刻就在按下热键那一瞬间
  let t_dxgi = std::time::Instant::now();
  if let Some(pixels) = dxgi_capture::grab(monitor) {
    let expected = (width as usize) * (height as usize) * 4;
    if pixels.len() == expected {
      let d_grab = t_dxgi.elapsed();
      // 全零帧 = DXGI 设备刚建好/丢失后拿到的空帧（实测进程重启后第一次抓屏会拿到
      // 全黑），当作「抓到了覆盖层」交给调用方重试/回退 GDI
      let ok = !frame_is_blank_pixels(&pixels, width as usize, height as usize);
      crate::capture::dbg_log(&format!(
        "grab(dxgi): acquire={:.1}",
        d_grab.as_secs_f64() * 1000.0
      ));
      return Ok((pixels, ok));
    }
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
    let info = BITMAPINFO {
      bmiHeader: BITMAPINFOHEADER {
        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: width,
        biHeight: -height, // 负高度 = 自顶向下
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB.0,
        ..Default::default()
      },
      ..Default::default()
    };
    // 用 DIB section 当目标位图：像素缓冲就在普通内存里，BitBlt 直接写进去
    let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
    let bitmap = match CreateDIBSection(Some(screen), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
      Ok(bitmap) if !bitmap.0.is_null() && !bits.is_null() => bitmap,
      _ => {
        let _ = DeleteDC(memory);
        ReleaseDC(None, screen);
        return Err(AppError::new("创建位图失败"));
      }
    };
    let old = SelectObject(memory, HGDIOBJ(bitmap.0));

    let t_blit = std::time::Instant::now();
    let blit = BitBlt(
      memory,
      0,
      0,
      width,
      height,
      Some(screen),
      monitor.x,
      monitor.y,
      SRCCOPY,
    );
    let d_blit = t_blit.elapsed();

    if blit.is_err() {
      SelectObject(memory, old);
      let _ = DeleteObject(HGDIOBJ(bitmap.0));
      let _ = DeleteDC(memory);
      ReleaseDC(None, screen);
      return Err(AppError::new("截取屏幕失败，请确认桌面已解锁"));
    }

    // 像素直接读 DIB section 的内存（BGRA 自顶向下），拷出来后立刻释放 GDI 资源
    let pixel_len = (width as usize) * (height as usize) * 4;
    let src = std::slice::from_raw_parts(bits as *const u8, pixel_len);
    let ok = !frame_is_blank_pixels(src, width as usize, height as usize);
    let pixels = src.to_vec();

    SelectObject(memory, old);
    let _ = DeleteObject(HGDIOBJ(bitmap.0));
    let _ = DeleteDC(memory);
    ReleaseDC(None, screen);

    crate::capture::dbg_log(&format!(
      "grab: blit={:.1}",
      d_blit.as_secs_f64() * 1000.0
    ));
    Ok((pixels, ok))
  }
}

#[cfg(not(windows))]
pub fn capture_monitor_frame(monitor: &MonitorInfo) -> Result<(Vec<u8>, bool)> {
  let image = Monitor::all()
    .map_err(|error| AppError::new(format!("读取显示器失败：{error}")))?
    .into_iter()
    .find(|item| item.name().map(|value| value == monitor.name).unwrap_or(false))
    .ok_or_else(|| AppError::new("显示器已断开"))?
    .capture_image()
    .map_err(|error| AppError::new(format!("截取屏幕失败：{error}")))?;
  let rgba = image.into_rgba8();
  // 统一约定：返回 BGRA（与 Windows 路径一致；前端按 BGRA 换通道）
  let mut bgra = rgba.into_raw();
  for chunk in bgra.chunks_exact_mut(4) {
    chunk.swap(0, 2);
  }
  Ok((bgra, true))
}

/// 把 BGRA 像素落盘成 32 位 BMP（后台线程调用，不在冻结关键路径上）。
#[cfg(windows)]
pub fn write_bmp_frame(
  path: &std::path::Path,
  width: u32,
  height: u32,
  bgra: &[u8],
) -> Result<()> {
  write_bmp(path, width, height, bgra)
}

#[cfg(not(windows))]
pub fn write_bmp_frame(
  path: &std::path::Path,
  width: u32,
  height: u32,
  bgra: &[u8],
) -> Result<()> {
  let mut rgba = bgra.to_vec();
  for chunk in rgba.chunks_exact_mut(4) {
    chunk.swap(0, 2);
  }
  image::save_buffer(path, &rgba, width, height, image::ColorType::Rgba8)
    .map_err(|error| AppError::new(format!("写入截图帧失败：{error}")))
}

/// 判断刚抓到的像素是不是「抓到了覆盖层自己」。
///
/// 覆盖层的底色是 rgb(10,11,14)。抓屏时如果 DWM 还没把覆盖层从合成结果里移除，
/// 抓到的就是这一整片底色（黑屏）。这里按网格采样统计底色占比，占比高就说明
/// 这一帧不能用，需要等 DWM 合成后重抓。
/// 直接在内存里看，不读盘 —— 这一步在「冻结时刻」的关键路径上。
/// 预热 DXGI 抓屏设备。
///
/// 第一次创建 D3D11 device / duplication 要 100~150ms（实测 146ms），不能让它
/// 发生在第一次截图里（会把那一张的冻结时刻往后推 150ms）。应用启动后的空闲
/// 时间先调用一次，之后每次抓屏只要几毫秒。
#[cfg(windows)]
pub fn warm_dxgi(monitors: &[MonitorInfo]) {
  for monitor in monitors {
    let _ = dxgi_capture::grab(monitor);
  }
}

#[cfg(not(windows))]
pub fn warm_dxgi(_monitors: &[MonitorInfo]) {}

#[cfg(windows)]
fn frame_is_blank_pixels(pixels: &[u8], width: usize, height: usize) -> bool {
  if width == 0 || height == 0 || pixels.len() < width * height * 4 {
    return false;
  }
  let step = 16usize;
  let mut total = 0usize;
  let mut blank = 0usize;
  let mut y = 0usize;
  while y < height {
    let mut x = 0usize;
    while x < width {
      let index = (y * width + x) * 4;
      total += 1;
      // BGRA，和 BMP 里的字节顺序一致
      if pixels[index + 2] == 10 && pixels[index + 1] == 11 && pixels[index] == 14 {
        blank += 1;
      } else if pixels[index] == 0 && pixels[index + 1] == 0 && pixels[index + 2] == 0 {
        // 全零像素 = DXGI 空帧（设备刚建好/丢失），同样不能用
        blank += 1;
      }
      x += step;
    }
    y += step;
  }
  total > 0 && blank * 2 > total
}

/// 写 32 位自顶向下 BMP：54 字节文件头 + 原始 BGRA 像素
#[cfg(windows)]
fn write_bmp(path: &std::path::Path, width: u32, height: u32, pixels: &[u8]) -> Result<()> {
  use std::io::Write;

  let pixel_size = pixels.len() as u32;
  let file_size = 14 + 40 + pixel_size;
  let mut header = [0u8; 54];
  header[0] = b'B';
  header[1] = b'M';
  header[2..6].copy_from_slice(&file_size.to_le_bytes());
  header[10..14].copy_from_slice(&54u32.to_le_bytes());
  header[14..18].copy_from_slice(&40u32.to_le_bytes());
  header[18..22].copy_from_slice(&(width as i32).to_le_bytes());
  header[22..26].copy_from_slice(&(-(height as i32)).to_le_bytes());
  header[26..28].copy_from_slice(&1u16.to_le_bytes());
  header[28..30].copy_from_slice(&32u16.to_le_bytes());
  header[30..34].copy_from_slice(&0u32.to_le_bytes());
  header[34..38].copy_from_slice(&pixel_size.to_le_bytes());

  let file = std::fs::File::create(path)
    .map_err(|error| AppError::new(format!("写入截图帧失败：{error}")))?;
  let mut writer = std::io::BufWriter::with_capacity(1 << 20, file);
  writer
    .write_all(&header)
    .and_then(|_| writer.write_all(pixels))
    .map_err(|error| AppError::new(format!("写入截图帧失败：{error}")))
}

