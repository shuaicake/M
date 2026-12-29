//! 文件树与全文搜索。纯 IO，不依赖 tauri，可单测。

use std::cmp::Ordering;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::core::kinds;
use crate::core::paths;

/// 与前端 `FileNode` 对齐
#[derive(Debug, Clone, Serialize)]
pub struct FileNode {
  pub name: String,
  pub path: String,
  #[serde(rename = "type")]
  pub kind: &'static str,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub children: Option<Vec<FileNode>>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub ext: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub openable: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub mtime: Option<f64>,
  /// 子级尚未展开（前端按需拉取）
  #[serde(skip_serializing_if = "Option::is_none")]
  pub shallow: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchHit {
  pub line: usize,
  pub text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchFileResult {
  pub path: String,
  pub name: String,
  pub hits: Vec<SearchHit>,
}

/// 文件树里跳过的大目录
const IGNORED_DIRS: &[&str] = &[
  "node_modules", ".git", ".svn", ".hg", ".idea", ".vscode", "dist", "out", "build", ".next",
  ".cache", "__pycache__", ".obsidian", ".trash", ".ds_store",
];

/// 隐藏项：以 `.` 开头的一律不展示（`.m` 除外，它是文档自己的元数据目录）
fn hidden(name: &str) -> bool {
  name.starts_with('.') && name != ".m"
}

fn ignored_dir(name: &str) -> bool {
  IGNORED_DIRS.iter().any(|item| item.eq_ignore_ascii_case(name))
}

/// 自然序比较：`第2章` 排在 `第10章` 前面
fn natural_cmp(a: &str, b: &str) -> Ordering {
  let left: Vec<char> = a.chars().flat_map(char::to_lowercase).collect();
  let right: Vec<char> = b.chars().flat_map(char::to_lowercase).collect();
  let (mut i, mut j) = (0usize, 0usize);
  while i < left.len() && j < right.len() {
    let (ci, cj) = (left[i], right[j]);
    if ci.is_ascii_digit() && cj.is_ascii_digit() {
      let start_i = i;
      let start_j = j;
      while i < left.len() && left[i].is_ascii_digit() {
        i += 1;
      }
      while j < right.len() && right[j].is_ascii_digit() {
        j += 1;
      }
      let ni: String = left[start_i..i].iter().collect();
      let nj: String = right[start_j..j].iter().collect();
      let (vi, vj) = (
        ni.trim_start_matches('0').parse::<u128>().unwrap_or(0),
        nj.trim_start_matches('0').parse::<u128>().unwrap_or(0),
      );
      match vi.cmp(&vj) {
        Ordering::Equal => continue,
        other => return other,
      }
    }
    match ci.cmp(&cj) {
      Ordering::Equal => {
        i += 1;
        j += 1;
      }
      other => return other,
    }
  }
  left.len().cmp(&right.len())
}

fn sort_entries(entries: &mut [(PathBuf, bool, String)]) {
  entries.sort_by(|a, b| match (a.1, b.1) {
    (true, false) => Ordering::Less,
    (false, true) => Ordering::Greater,
    _ => natural_cmp(&a.2, &b.2),
  });
}

fn list_dir(dir: &Path) -> Vec<(PathBuf, bool, String)> {
  let mut out = Vec::new();
  let entries = match std::fs::read_dir(dir) {
    Ok(entries) => entries,
    Err(_) => return out,
  };
  for entry in entries.flatten() {
    let name = entry.file_name().to_string_lossy().to_string();
    if hidden(&name) {
      continue;
    }
    let file_type = match entry.file_type() {
      Ok(value) => value,
      Err(_) => continue,
    };
    if file_type.is_dir() {
      if ignored_dir(&name) {
        continue;
      }
      out.push((entry.path(), true, name));
    } else if file_type.is_file() {
      out.push((entry.path(), false, name));
    }
  }
  sort_entries(&mut out);
  out
}

/// 读目录树，超过 max_depth 的目录标 `shallow` 交给前端按需展开
pub fn read_tree(dir: &Path, depth: usize, max_depth: usize) -> FileNode {
  let name = dir
    .file_name()
    .map(|value| value.to_string_lossy().to_string())
    .unwrap_or_else(|| dir.to_string_lossy().to_string());
  let mut node = FileNode {
    name,
    path: paths::to_slash(dir),
    kind: "dir",
    children: Some(Vec::new()),
    ext: None,
    openable: None,
    mtime: None,
    shallow: None,
  };
  if depth >= max_depth {
    node.shallow = Some(true);
    return node;
  }
  let mut children = Vec::new();
  for (path, is_dir, entry_name) in list_dir(dir) {
    if is_dir {
      if depth + 1 >= max_depth {
        children.push(FileNode {
          name: entry_name,
          path: paths::to_slash(&path),
          kind: "dir",
          children: Some(Vec::new()),
          ext: None,
          openable: None,
          mtime: None,
          shallow: Some(true),
        });
      } else {
        children.push(read_tree(&path, depth + 1, max_depth));
      }
    } else {
      let ext = kinds::ext_of(&entry_name);
      children.push(FileNode {
        name: entry_name.clone(),
        path: paths::to_slash(&path),
        kind: "file",
        children: None,
        ext: if ext.is_empty() { None } else { Some(ext) },
        openable: Some(kinds::is_openable(&entry_name)),
        mtime: Some(0.0),
        shallow: None,
      });
    }
  }
  node.children = Some(children);
  node
}

/// 递归收集可搜索的文本文件（图片 / 视频是二进制，读了只是白耗 IO）
pub fn walk_files(root: &Path, limit: usize) -> Vec<PathBuf> {
  let mut out = Vec::new();
  let mut stack = vec![root.to_path_buf()];
  while let Some(dir) = stack.pop() {
    if out.len() >= limit {
      break;
    }
    for (path, is_dir, name) in list_dir(&dir) {
      if out.len() >= limit {
        break;
      }
      if is_dir {
        stack.push(path);
      } else if !kinds::is_image(&name) && !kinds::is_video(&name) && kinds::is_openable(&name) {
        out.push(path);
      }
    }
  }
  out
}

/// 全文搜索：逐文件逐行匹配，命中行前后各截一段上下文
pub fn search(root: &Path, query: &str) -> Vec<SearchFileResult> {
  let keyword = query.trim().to_lowercase();
  if keyword.is_empty() {
    return Vec::new();
  }
  let mut results = Vec::new();
  for file in walk_files(root, 4000) {
    if results.len() >= 60 {
      break;
    }
    let content = match std::fs::read_to_string(&file) {
      Ok(text) => text,
      Err(_) => continue,
    };
    if !content.to_lowercase().contains(&keyword) {
      continue;
    }
    let mut hits = Vec::new();
    for (index, line) in content.lines().enumerate() {
      let lower = line.to_lowercase();
      if let Some(byte_index) = lower.find(&keyword) {
        hits.push(SearchHit {
          line: index + 1,
          text: slice_around(line, byte_index, keyword.len()),
        });
        if hits.len() >= 5 {
          break;
        }
      }
    }
    if hits.is_empty() {
      continue;
    }
    results.push(SearchFileResult {
      path: paths::to_slash(&file),
      name: file
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default(),
      hits,
    });
  }
  results
}

/// 命中位置前 60 字符、后 110 字符；按字符切，避免切坏 UTF-8
fn slice_around(line: &str, byte_index: usize, _len: usize) -> String {
  let chars: Vec<char> = line.chars().collect();
  let matched_char = line[..byte_index].chars().count();
  let start = matched_char.saturating_sub(60);
  let end = (matched_char + 110).min(chars.len());
  chars[start..end].iter().collect()
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn natural_order_handles_numbers() {
    assert_eq!(natural_cmp("第2章.md", "第10章.md"), Ordering::Less);
    assert_eq!(natural_cmp("a.md", "B.md"), Ordering::Less);
  }
}
