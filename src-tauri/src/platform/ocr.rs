//! 文字识别：直接调 Windows.Media.Ocr，不再起 PowerShell 子进程。
//!
//! 旧实现每次识别都要 `powershell.exe -File ocr.ps1`，冷启动 300ms 起、
//! 还会闪一个隐藏窗口；WinRT 调用是进程内的，快且没有副作用。

use serde::Serialize;

use crate::error::Result;

#[derive(Debug, Clone, Serialize)]
pub struct OcrWord {
  pub text: String,
  pub x: f64,
  pub y: f64,
  pub w: f64,
  pub h: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct OcrLine {
  pub text: String,
  pub x: f64,
  pub y: f64,
  pub w: f64,
  pub h: f64,
  /// 逐词包围盒：前端划选按词精确定位字符，比整行等比估算准得多
  pub words: Vec<OcrWord>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OcrResult {
  pub text: String,
  pub lines: Vec<OcrLine>,
}

/// 识别 PNG/JPEG 字节里的文字。坐标是图片像素坐标。
pub async fn recognize(bytes: &[u8]) -> Result<OcrResult> {
  #[cfg(windows)]
  {
    // WinRT OCR 对小字号（12px 左右的终端/UI 文本）识别很差，会漏字、截断行尾。
    // 先放大 2~3 倍再喂给它，坐标最后除回原图尺寸。
    let (prepared, sx, sy) = match upscale_for_ocr(bytes) {
      Some(value) => value,
      None => (bytes.to_vec(), 1.0, 1.0),
    };
    let stamp = std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .map(|value| value.as_millis())
      .unwrap_or(0);
    let temp = std::env::temp_dir().join(format!("m-ocr-{stamp}.png"));
    std::fs::write(&temp, &prepared)?;
    let outcome = windows_impl(&temp, sx, sy).await;
    let _ = std::fs::remove_file(&temp);
    outcome
  }
  #[cfg(not(windows))]
  {
    let _ = bytes;
    Err(crate::error::AppError::new("文字识别目前仅支持 Windows"))
  }
}

fn is_cjk(c: char) -> bool {
  matches!(
    c as u32,
    0x3400..=0x4DBF
      | 0x4E00..=0x9FFF
      | 0xF900..=0xFAFF
      | 0x20000..=0x2FA1F
      | 0x3040..=0x30FF
      | 0xAC00..=0xD7AF
  )
}

fn is_cjk_punct(c: char) -> bool {
  matches!(c as u32, 0x3000..=0x303F | 0xFF00..=0xFFEF | 0xFE30..=0xFE4F)
    || matches!(c, '·' | '—' | '…' | '“' | '”' | '‘' | '’')
}

/// WinRT 中文 OCR 会在每个汉字/中文标点之间塞空格（"这 是 纯 数 学"），
/// 直接复制出来完全没法用。去掉中文之间的空格，保留中英文、数字之间原有的空格。
fn clean_ocr_text(raw: &str) -> String {
  let chars: Vec<char> = raw.chars().collect();
  let mut out = String::with_capacity(raw.len());
  let mut prev: Option<char> = None;
  let mut i = 0;
  while i < chars.len() {
    let c = chars[i];
    if c == ' ' || c == '\u{3000}' || c == '\t' {
      let mut j = i;
      while j < chars.len() && (chars[j] == ' ' || chars[j] == '\u{3000}' || chars[j] == '\t') {
        j += 1;
      }
      let next = chars.get(j).copied();
      let drop = match (prev, next) {
        (Some(p), Some(n)) => is_cjk_punct(p) || is_cjk_punct(n) || (is_cjk(p) && is_cjk(n)),
        _ => true,
      };
      if !drop && prev != Some(' ') {
        out.push(' ');
        prev = Some(' ');
      }
      i = j;
      continue;
    }
    out.push(c);
    prev = Some(c);
    i += 1;
  }
  out.trim().to_string()
}

/// 小图放大后交给 WinRT OCR：返回（PNG 字节, x 缩放比, y 缩放比）
#[cfg(windows)]
fn upscale_for_ocr(bytes: &[u8]) -> Option<(Vec<u8>, f64, f64)> {
  let img = image::load_from_memory(bytes).ok()?;
  let (w, h) = (img.width(), img.height());
  let max_dim = w.max(h);
  if max_dim == 0 || max_dim > 1600 {
    return None;
  }
  let scale: f64 = if max_dim <= 900 {
    3.0
  } else if max_dim <= 1600 {
    2.0
  } else {
    return None;
  };
  // 等比缩放并限制最大边 2600，不能横纵各自 clamp，否则比例会变形
  let effective = scale.min(2600.0 / max_dim as f64);
  if effective <= 1.0 {
    return None;
  }
  let nw = ((w as f64 * effective).round() as u32).max(1);
  let nh = ((h as f64 * effective).round() as u32).max(1);
  if nw == w && nh == h {
    return None;
  }
  let resized = img.resize_exact(nw, nh, image::imageops::FilterType::Lanczos3);
  let mut cursor = std::io::Cursor::new(Vec::new());
  resized.write_to(&mut cursor, image::ImageFormat::Png).ok()?;
  Some((cursor.into_inner(), nw as f64 / w as f64, nh as f64 / h as f64))
}

#[cfg(windows)]
async fn windows_impl(
  temp: &std::path::Path,
  sx: f64,
  sy: f64,
) -> Result<OcrResult> {
  use windows::core::HSTRING;
  use windows::Graphics::Imaging::BitmapDecoder;
  use windows::Media::Ocr::OcrEngine;
  use windows::Storage::{FileAccessMode, StorageFile};

  use crate::error::AppError;

  let path = HSTRING::from(temp.to_string_lossy().to_string());
  let file = StorageFile::GetFileFromPathAsync(&path)
    .map_err(|error| AppError::new(format!("读取图片失败：{error}")))?
    .await
    .map_err(|error| AppError::new(format!("读取图片失败：{error}")))?;
  let stream = file.OpenAsync(FileAccessMode::Read)
    .map_err(|error| AppError::new(format!("打开图片失败：{error}")))?
    .await
    .map_err(|error| AppError::new(format!("打开图片失败：{error}")))?;
  let decoder = BitmapDecoder::CreateAsync(&stream)
    .map_err(|error| AppError::new(format!("解析图片失败：{error}")))?
    .await
    .map_err(|error| AppError::new(format!("解析图片失败：{error}")))?;
  let bitmap = decoder.GetSoftwareBitmapAsync()
    .map_err(|error| AppError::new(format!("转换图像失败：{error}")))?
    .await
    .map_err(|error| AppError::new(format!("转换图像失败：{error}")))?;
  let engine = OcrEngine::TryCreateFromUserProfileLanguages()
    .map_err(|error| AppError::new(format!("系统文字识别不可用：{error}")))?;
  let result = engine.RecognizeAsync(&bitmap)
    .map_err(|error| AppError::new(format!("识别失败：{error}")))?
    .await
    .map_err(|error| AppError::new(format!("识别失败：{error}")))?;

  let mut lines = Vec::new();
  let mut all = String::new();
  let sx = if sx > 0.0 { sx } else { 1.0 };
  let sy = if sy > 0.0 { sy } else { 1.0 };
  if let Ok(collection) = result.Lines() {
    for line in collection {
      let raw_text = line.Text().map(|value| value.to_string()).unwrap_or_default();
      let text = clean_ocr_text(&raw_text);
      let (mut left, mut top, mut right, mut bottom) = (f64::MAX, f64::MAX, 0.0f64, 0.0f64);
      let mut line_words = Vec::new();
      if let Ok(words) = line.Words() {
        for word in words {
          if let Ok(rect) = word.BoundingRect() {
            let wx = rect.X as f64;
            let wy = rect.Y as f64;
            let ww = rect.Width as f64;
            let wh = rect.Height as f64;
            left = left.min(wx);
            top = top.min(wy);
            right = right.max(wx + ww);
            bottom = bottom.max(wy + wh);
            let wt = word.Text().map(|value| value.to_string()).unwrap_or_default();
            if !wt.is_empty() {
              line_words.push(OcrWord {
                text: wt,
                x: wx,
                y: wy,
                w: ww.max(1.0),
                h: wh.max(1.0),
              });
            }
          }
        }
      }
      if left == f64::MAX {
        continue;
      }
      if !all.is_empty() {
        all.push('\n');
      }
      all.push_str(&text);
      let words: Vec<OcrWord> = line_words
        .into_iter()
        .map(|word| OcrWord {
          text: word.text,
          x: word.x / sx,
          y: word.y / sy,
          w: (word.w / sx).max(1.0),
          h: (word.h / sy).max(1.0),
        })
        .collect();
      lines.push(OcrLine {
        text,
        x: left / sx,
        y: top / sy,
        w: ((right - left) / sx).max(1.0),
        h: ((bottom - top) / sy).max(1.0),
        words,
      });
    }
  }
  Ok(OcrResult { text: all, lines })
}
