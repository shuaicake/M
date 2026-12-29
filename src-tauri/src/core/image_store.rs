//! 图片落盘：把 data URL 存到文档的图片目录，返回可直接写进 Markdown 的地址。

use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::Value;

use crate::core::{paths, settings};
use crate::error::{AppError, Result};

/// 拆 `data:image/png;base64,...`
pub fn decode_data_url(data_url: &str) -> Result<(Vec<u8>, String)> {
  let trimmed = data_url.trim();
  let rest = match trimmed.strip_prefix("data:") {
    Some(value) => value,
    None => return Err(AppError::new("不是有效的图片数据")),
  };
  let comma = rest.find(',').ok_or_else(|| AppError::new("图片数据已损坏"))?;
  let meta = &rest[..comma];
  let payload = &rest[comma + 1..];
  let ext = meta
    .strip_prefix("image/")
    .and_then(|value| value.split(';').next())
    .unwrap_or("png")
    .to_lowercase();
  let ext = if ext == "jpeg" { "jpg".to_string() } else { ext };
  let bytes = if meta.contains("base64") {
    STANDARD
      .decode(payload.trim())
      .map_err(|_| AppError::new("图片数据解码失败"))?
  } else {
    payload.as_bytes().to_vec()
  };
  if bytes.is_empty() {
    return Err(AppError::new("图片内容为空"));
  }
  Ok((bytes, ext))
}

/// 系统图片目录：%USERPROFILE%\Pictures
pub fn pictures_dir() -> PathBuf {
  match std::env::var_os("USERPROFILE") {
    Some(home) => PathBuf::from(home).join("Pictures"),
    None => std::env::temp_dir(),
  }
}

/// 系统视频目录：%USERPROFILE%\Videos
pub fn videos_dir() -> PathBuf {
  match std::env::var_os("USERPROFILE") {
    Some(home) => PathBuf::from(home).join("Videos"),
    None => std::env::temp_dir(),
  }
}

fn target_dir(doc_dir: &Path, settings: &Value) -> PathBuf {
  let mode = settings::get_str(settings, "imageDirMode").unwrap_or_else(|| "assets".into());
  match mode.as_str() {
    "same" => doc_dir.to_path_buf(),
    "custom" => match settings::get_str(settings, "customImageDir") {
      Some(dir) if !dir.trim().is_empty() => PathBuf::from(dir),
      _ => doc_dir.join("assets"),
    },
    _ => doc_dir.join("assets"),
  }
}

/// 写入图片并返回 Markdown 里的地址：文档目录内相对、目录外绝对，从不复制已有文件
pub fn persist_image(
  doc_path: Option<&str>,
  data_url: &str,
  suggested: &str,
  settings: &Value,
) -> Result<String> {
  let (target, doc_dir) = persist_image_abs(doc_path, data_url, suggested, settings)?;
  let mode = settings::get_str(settings, "imagePathMode").unwrap_or_else(|| "relative".into());
  if mode == "absolute" {
    return Ok(paths::to_slash(&target));
  }
  Ok(paths::to_slash(&relative_to(&doc_dir, &target)))
}

/// 写入图片并返回绝对路径（截图落盘、贴图另存为都要绝对路径）
pub fn persist_image_abs(
  doc_path: Option<&str>,
  data_url: &str,
  suggested: &str,
  settings: &Value,
) -> Result<(PathBuf, PathBuf)> {
  let (bytes, ext) = decode_data_url(data_url)?;
  let doc_dir = match doc_path {
    Some(path) if !path.trim().is_empty() => {
      let doc = paths::guard(path)?;
      doc.parent().map(Path::to_path_buf).unwrap_or(doc)
    }
    _ => pictures_dir(),
  };
  let dir = target_dir(&doc_dir, settings);
  std::fs::create_dir_all(&dir)?;
  let safe = paths::safe_name(suggested, "image");
  let stamp = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|value| value.as_millis())
    .unwrap_or(0);
  let target = dir.join(format!("{stamp}-{safe}.{ext}"));
  std::fs::write(&target, bytes)?;
  Ok((target, doc_dir))
}

fn relative_to(base: &Path, target: &Path) -> PathBuf {
  if !paths::is_inside(base, target) {
    return target.to_path_buf();
  }
  let base_norm = paths::normalize(base);
  let target_norm = paths::normalize(target);
  let base_parts: Vec<_> = base_norm.components().collect();
  let target_parts: Vec<_> = target_norm.components().collect();
  let mut shared = 0;
  while shared < base_parts.len()
    && shared < target_parts.len()
    && base_parts[shared]
      .as_os_str()
      .eq_ignore_ascii_case(target_parts[shared].as_os_str())
  {
    shared += 1;
  }
  let mut out = PathBuf::new();
  for _ in shared..base_parts.len() {
    out.push("..");
  }
  for part in &target_parts[shared..] {
    out.push(part.as_os_str());
  }
  if out.as_os_str().is_empty() {
    out.push(".");
  }
  out
}
