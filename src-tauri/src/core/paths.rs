//! 路径规则。全应用只有这里做「相对/绝对/是否在目录内」的判断，别处一律复用。

use std::path::{Component, Path, PathBuf};

use crate::error::{AppError, Result};

/// 校验渲染层传来的路径：非空、合法、转成绝对路径
pub fn guard(target: &str) -> Result<PathBuf> {
  if target.trim().is_empty() {
    return Err(AppError::new("路径为空"));
  }
  let path = PathBuf::from(target);
  if path.is_absolute() {
    return Ok(normalize(&path));
  }
  let cwd = std::env::current_dir()?;
  Ok(normalize(&cwd.join(path)))
}

/// 去掉 `.`、展开 `..`，不做 IO
pub fn normalize(path: &Path) -> PathBuf {
  let mut out = PathBuf::new();
  for component in path.components() {
    match component {
      Component::CurDir => {}
      Component::ParentDir => {
        if !out.pop() {
          out.push("..");
        }
      }
      other => out.push(other.as_os_str()),
    }
  }
  out
}

/// 统一成正斜杠字符串（写进 Markdown 用，Windows 反斜杠在链接里会被当转义）
pub fn to_slash(path: &Path) -> String {
  path.to_string_lossy().replace('\\', "/")
}

/// 本地文件 → WebView2 可加载的 asset 地址。
///
/// 截图帧、视频都用它：走浏览器自己的资源加载通道，
/// 比把几百 KB ~ 十几 MB 的 base64 塞进 IPC JSON 快一个数量级。
pub fn asset_url(path: &Path) -> String {
  use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
  let normalized = to_slash(path);
  format!(
    "http://asset.localhost/{}",
    utf8_percent_encode(&normalized, NON_ALPHANUMERIC)
  )
}

/// target 是否位于 dir（含子目录）内
pub fn is_inside(dir: &Path, target: &Path) -> bool {
  let dir = normalize(dir);
  let target = normalize(target);
  if dir == target {
    return true;
  }
  // 逐段比较，避免 `C:\a` 与 `C:\ab` 被前缀匹配误判
  let mut left = dir.components();
  let mut right = target.components();
  loop {
    match (left.next(), right.next()) {
      (None, _) => return true,
      (Some(_), None) => return false,
      (Some(a), Some(b)) => {
        if !a.as_os_str().eq_ignore_ascii_case(b.as_os_str()) {
          return false;
        }
      }
    }
  }
}

/// 绝对路径 → 写进 Markdown 的路径：文档目录内给相对路径，目录外给绝对路径；从不复制文件
pub fn path_for_doc(doc_path: &str, absolute: &str) -> Result<String> {
  let doc = guard(doc_path)?;
  let target = guard(absolute)?;
  let doc_dir = doc.parent().map(Path::to_path_buf).unwrap_or(doc);
  if !is_inside(&doc_dir, &target) {
    return Ok(to_slash(&target));
  }
  let rel = pathdiff(&doc_dir, &target);
  Ok(to_slash(&rel))
}

/// 简化版 path.relative：二者都已规范化，且 target 在 base 内
fn pathdiff(base: &Path, target: &Path) -> PathBuf {
  let base_parts: Vec<_> = base.components().collect();
  let target_parts: Vec<_> = target.components().collect();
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

/// 生成不含非法字符的安全文件名片段
pub fn safe_name(input: &str, fallback: &str) -> String {
  let cleaned: String = input
    .chars()
    .map(|c| {
      if c.is_alphanumeric() || c == '.' || c == '-' || c == '_' || c == ' ' {
        c
      } else {
        '-'
      }
    })
    .collect();
  let trimmed = cleaned.trim().trim_matches('-').to_string();
  if trimmed.is_empty() {
    fallback.to_string()
  } else {
    trimmed.chars().take(40).collect()
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn inside_uses_segment_compare() {
    assert!(is_inside(Path::new("C:/a"), Path::new("C:/a/b/c.md")));
    assert!(!is_inside(Path::new("C:/a"), Path::new("C:/ab/c.md")));
    assert!(is_inside(Path::new("C:/a"), Path::new("C:/a")));
  }

  #[test]
  fn relative_is_generated_inside_doc_dir() {
    let rel = path_for_doc("C:/notes/doc.md", "C:/notes/assets/a.png").unwrap();
    assert_eq!(rel, "assets/a.png");
    let abs = path_for_doc("C:/notes/doc.md", "D:/other/a.png").unwrap();
    assert_eq!(abs, "D:/other/a.png");
  }
}
