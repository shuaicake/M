//! 抓「按下热键那一刻」的鼠标指针快照。
//!
//! 截图工具（PixPin 等）的「显示/隐藏鼠标」控制的是**截图里的鼠标** —— 也就是
//! 抓屏瞬间光标的形状和位置。Desktop Duplication / BitBlt 都抓不到系统光标，
//! 所以这里在抓屏的同一时刻用 GetCursorInfo + GetIconInfo 把光标位图抠出来，
//! 交给上层画进冻结帧 / 覆盖层 / 导出图。
//!
//! 输出统一是「BGRA + 直通 alpha」，屏幕位置是虚拟桌面物理像素。

/// 鼠标快照：位图左上角在虚拟桌面里的物理像素坐标 + BGRA 像素（宽高按位图本身）。
#[derive(Clone)]
pub struct CursorPatch {
  pub x: i32,
  pub y: i32,
  pub width: u32,
  pub height: u32,
  pub pixels: Vec<u8>,
}

/// 把鼠标快照按 alpha 混合进一帧 BGRA 像素（frame 为该帧在虚拟桌面里的左上角）。
/// 截图默认不显示鼠标（冻结层不叠快照），保留给需要把光标烧进帧的调用方。
#[allow(dead_code)]
pub fn blend_into_frame(
  frame: &mut [u8],
  width: usize,
  height: usize,
  origin_x: i32,
  origin_y: i32,
  patch: &CursorPatch,
) {
  let pw = patch.width as usize;
  let ph = patch.height as usize;
  if pw == 0 || ph == 0 || patch.pixels.len() < pw * ph * 4 {
    return;
  }
  for py in 0..ph {
    let fy = patch.y - origin_y + py as i32;
    if fy < 0 || fy >= height as i32 {
      continue;
    }
    for px in 0..pw {
      let fx = patch.x - origin_x + px as i32;
      if fx < 0 || fx >= width as i32 {
        continue;
      }
      let s = (py * pw + px) * 4;
      let a = patch.pixels[s + 3] as u32;
      if a == 0 {
        continue;
      }
      let d = (fy as usize * width + fx as usize) * 4;
      if d + 4 > frame.len() {
        continue;
      }
      if a == 255 {
        frame[d..d + 4].copy_from_slice(&patch.pixels[s..s + 4]);
        continue;
      }
      let inv = 255 - a;
      for k in 0..3 {
        frame[d + k] =
          ((patch.pixels[s + k] as u32 * a + frame[d + k] as u32 * inv) / 255) as u8;
      }
      frame[d + 3] = 255;
    }
  }
}

#[cfg(windows)]
mod win {
  use super::CursorPatch;
  use windows::Win32::Graphics::Gdi::{
    DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER,
    BI_RGB, DIB_RGB_COLORS, HBITMAP, HGDIOBJ,
  };
  use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorInfo, GetIconInfo, CURSORINFO, CURSOR_SHOWING, ICONINFO,
  };

  unsafe fn bitmap_size(bmp: HBITMAP) -> Option<(i32, i32)> {
    let mut bm = BITMAP::default();
    let got = GetObjectW(
      HGDIOBJ(bmp.0),
      std::mem::size_of::<BITMAP>() as i32,
      Some(&mut bm as *mut _ as *mut core::ffi::c_void),
    );
    if got == 0 || bm.bmWidth <= 0 || bm.bmHeight <= 0 {
      return None;
    }
    Some((bm.bmWidth, bm.bmHeight))
  }

  /// 32bpp 颜色位图 → BGRA（自顶向下）。只有 32bpp 光标（Aero 之后基本全是）走这里。
  unsafe fn read_color_bgra(bmp: HBITMAP, w: i32, h: i32) -> Option<Vec<u8>> {
    let dc = GetDC(None);
    if dc.0.is_null() {
      return None;
    }
    let mut bmi = BITMAPINFO {
      bmiHeader: BITMAPINFOHEADER {
        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: w,
        biHeight: -h,
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB.0,
        ..Default::default()
      },
      ..Default::default()
    };
    let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
    let lines = GetDIBits(
      dc,
      bmp,
      0,
      h as u32,
      Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
      &mut bmi,
      DIB_RGB_COLORS,
    );
    let _ = ReleaseDC(None, dc);
    if lines == 0 {
      return None;
    }
    Some(buf)
  }

  /// 1bpp 掩码位图 → 每像素一个 bool（true = 1/白）。
  unsafe fn read_mask_bits(bmp: HBITMAP, w: i32, rows: i32) -> Option<Vec<bool>> {
    let dc = GetDC(None);
    if dc.0.is_null() {
      return None;
    }
    // 1bpp DIB 需要 2 项调色板：packed 结构体给够空间，避免 GetDIBits 写越界
    #[repr(C)]
    struct BmiMono {
      header: BITMAPINFOHEADER,
      colors: [[u8; 4]; 2],
    }
    let mut bmi = BmiMono {
      header: BITMAPINFOHEADER {
        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: w,
        biHeight: -rows,
        biPlanes: 1,
        biBitCount: 1,
        biCompression: BI_RGB.0,
        ..Default::default()
      },
      colors: [[0; 4]; 2],
    };
    let stride = ((w as usize + 31) / 32) * 4;
    let mut buf = vec![0u8; stride * rows as usize];
    let lines = GetDIBits(
      dc,
      bmp,
      0,
      rows as u32,
      Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
      &mut bmi as *mut BmiMono as *mut BITMAPINFO,
      DIB_RGB_COLORS,
    );
    let _ = ReleaseDC(None, dc);
    if lines == 0 {
      return None;
    }
    let mut out = Vec::with_capacity((w as usize) * (rows as usize));
    for y in 0..rows as usize {
      for x in 0..w as usize {
        let byte = buf[y * stride + x / 8];
        out.push(((byte >> (7 - (x % 8))) & 1) == 1);
      }
    }
    Some(out)
  }

  pub fn capture() -> Option<CursorPatch> {
    unsafe {
      let mut ci = CURSORINFO {
        cbSize: std::mem::size_of::<CURSORINFO>() as u32,
        ..Default::default()
      };
      if GetCursorInfo(&mut ci).is_err() {
        return None;
      }
      // 光标此刻被刻意隐藏（或不在本桌面）就没有「截图当时的鼠标」
      if ci.flags != CURSOR_SHOWING || ci.hCursor.0.is_null() {
        return None;
      }
      snapshot_from_cursor(ci.hCursor, ci.ptScreenPos.x, ci.ptScreenPos.y)
    }
  }

  pub(super) fn snapshot_from_cursor(
    hcursor: windows::Win32::UI::WindowsAndMessaging::HCURSOR,
    cx: i32,
    cy: i32,
  ) -> Option<CursorPatch> {
    unsafe {
      let mut info = ICONINFO::default();
      if GetIconInfo(
        windows::Win32::UI::WindowsAndMessaging::HICON(hcursor.0),
        &mut info,
      )
      .is_err()
      {
        return None;
      }
      let result = compose(&info, cx, cy);
      if !info.hbmMask.is_invalid() {
        let _ = DeleteObject(HGDIOBJ(info.hbmMask.0));
      }
      if !info.hbmColor.is_invalid() {
        let _ = DeleteObject(HGDIOBJ(info.hbmColor.0));
      }
      result
    }
  }

  unsafe fn compose(info: &ICONINFO, cx: i32, cy: i32) -> Option<CursorPatch> {
    let has_color = !info.hbmColor.is_invalid();
    let (w, h) = if has_color {
      bitmap_size(info.hbmColor)?
    } else {
      let (mw, mh) = bitmap_size(info.hbmMask)?;
      (mw, mh / 2)
    };
    if w <= 0 || h <= 0 || w > 512 || h > 512 {
      return None;
    }
    let wu = w as usize;
    let hu = h as usize;
    let mut pixels = vec![0u8; wu * hu * 4];
    if has_color {
      let color = read_color_bgra(info.hbmColor, w, h)?;
      if color.len() < wu * hu * 4 {
        return None;
      }
      let mask = if !info.hbmMask.is_invalid() {
        read_mask_bits(info.hbmMask, w, h)
      } else {
        None
      };
      // 有些光标位图没有 alpha 通道（全 0），这时靠 AND 掩码判透明
      let has_alpha = color.chunks_exact(4).any(|pixel| pixel[3] != 0);
      for i in 0..wu * hu {
        let src = &color[i * 4..i * 4 + 4];
        let masked = mask.as_ref().map(|bits| bits.get(i).copied().unwrap_or(false)).unwrap_or(false);
        if has_alpha {
          pixels[i * 4..i * 4 + 4].copy_from_slice(src);
        } else if !masked {
          pixels[i * 4] = src[0];
          pixels[i * 4 + 1] = src[1];
          pixels[i * 4 + 2] = src[2];
          pixels[i * 4 + 3] = 255;
        }
      }
    } else {
      // 单色光标：掩码上半是 AND，下半是 XOR
      let mask = read_mask_bits(info.hbmMask, w, h * 2)?;
      for y in 0..hu {
        for x in 0..wu {
          let and = mask[y * wu + x];
          let xor = mask[(hu + y) * wu + x];
          if and && !xor {
            continue; // 透明
          }
          let value: u8 = if !and {
            if xor {
              255
            } else {
              0
            }
          } else {
            128
          };
          let i = (y * wu + x) * 4;
          pixels[i] = value;
          pixels[i + 1] = value;
          pixels[i + 2] = value;
          pixels[i + 3] = 255;
        }
      }
    }
    Some(CursorPatch {
      x: cx - info.xHotspot as i32,
      y: cy - info.yHotspot as i32,
      width: w as u32,
      height: h as u32,
      pixels,
    })
  }
}

#[cfg(windows)]
pub fn capture_cursor() -> Option<CursorPatch> {
  win::capture()
}

#[cfg(not(windows))]
pub fn capture_cursor() -> Option<CursorPatch> {
  None
}
