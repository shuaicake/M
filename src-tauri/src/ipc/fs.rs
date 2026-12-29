//! 文件系统命令。所有路径都过 `core::paths::guard`，越权/非法路径在这里被挡掉。

use std::time::{Duration, Instant, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use notify::Watcher;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

use crate::core::{image_store, kinds, paths, tree};
use crate::error::{AppError, Result};
use crate::state::AppState;

fn mtime_millis(meta: &std::fs::Metadata) -> f64 {
  meta
    .modified()
    .ok()
    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
    .map(|value| value.as_millis() as f64)
    .unwrap_or(0.0)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePayload {
  pub path: String,
  pub content: String,
  pub mtime: f64,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub image: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub video: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatPayload {
  pub size: u64,
  pub mtime: f64,
  pub is_dir: bool,
}

#[tauri::command]
pub fn fs_read_tree(
  state: State<'_, AppState>,
  root: String,
  max_depth: Option<u32>,
  remember: Option<bool>,
) -> Result<tree::FileNode> {
  let dir = paths::guard(&root)?;
  let depth = max_depth
    .filter(|value| *value > 0)
    .map(|value| value.min(64) as usize)
    .unwrap_or(2);
  let node = tree::read_tree(&dir, 0, depth);
  if remember.unwrap_or(false) {
    let current = state.read_settings();
    let mut recent: Vec<String> = current
      .get("recentFolders")
      .and_then(|value| value.as_array())
      .map(|list| {
        list
          .iter()
          .filter_map(|item| item.as_str().map(str::to_string))
          .filter(|item| item != &node.path)
          .collect()
      })
      .unwrap_or_default();
    recent.insert(0, node.path.clone());
    recent.truncate(12);
    let _ = state.patch_settings(&serde_json::json!({
      "lastFolder": node.path,
      "recentFolders": recent,
    }));
  }
  Ok(node)
}

#[tauri::command]
pub fn fs_read_file(file: String) -> Result<FilePayload> {
  let target = paths::guard(&file)?;
  let meta = std::fs::metadata(&target)?;
  if !meta.is_file() {
    return Err(AppError::new("文件不存在"));
  }
  let name = target
    .file_name()
    .map(|value| value.to_string_lossy().to_string())
    .unwrap_or_default();
  // 图片/视频不读成文本：交给查看器，只回 stat（视频走 asset 协议流式读取）
  if kinds::is_image(&name) {
    return Ok(FilePayload {
      path: paths::to_slash(&target),
      content: String::new(),
      mtime: mtime_millis(&meta),
      image: Some(true),
      video: None,
    });
  }
  if kinds::is_video(&name) {
    return Ok(FilePayload {
      path: paths::to_slash(&target),
      content: String::new(),
      mtime: mtime_millis(&meta),
      image: None,
      video: Some(true),
    });
  }
  let content = std::fs::read_to_string(&target)?;
  Ok(FilePayload {
    path: paths::to_slash(&target),
    content,
    mtime: mtime_millis(&meta),
    image: None,
    video: None,
  })
}

#[tauri::command]
pub fn fs_image_info(file: String) -> Result<StatPayload> {
  let target = paths::guard(&file)?;
  let name = target
    .file_name()
    .map(|value| value.to_string_lossy().to_string())
    .unwrap_or_default();
  if !kinds::is_image(&name) {
    return Err(AppError::new("不是支持的图片文件"));
  }
  let meta = std::fs::metadata(&target)?;
  Ok(StatPayload {
    size: meta.len(),
    mtime: mtime_millis(&meta),
    is_dir: false,
  })
}

#[tauri::command]
pub fn fs_video_info(file: String) -> Result<StatPayload> {
  let target = paths::guard(&file)?;
  let name = target
    .file_name()
    .map(|value| value.to_string_lossy().to_string())
    .unwrap_or_default();
  if !kinds::is_video(&name) {
    return Err(AppError::new("不是支持的视频文件"));
  }
  let meta = std::fs::metadata(&target)?;
  Ok(StatPayload {
    size: meta.len(),
    mtime: mtime_millis(&meta),
    is_dir: false,
  })
}

#[tauri::command]
pub fn fs_write_file(file: String, content: String) -> Result<StatPayload> {
  let target = paths::guard(&file)?;
  if let Some(dir) = target.parent() {
    std::fs::create_dir_all(dir)?;
  }
  std::fs::write(&target, content)?;
  let meta = std::fs::metadata(&target)?;
  Ok(StatPayload {
    size: meta.len(),
    mtime: mtime_millis(&meta),
    is_dir: false,
  })
}

#[tauri::command]
pub fn fs_create_file(file: String, content: Option<String>) -> Result<String> {
  let target = paths::guard(&file)?;
  if let Some(dir) = target.parent() {
    std::fs::create_dir_all(dir)?;
  }
  if target.exists() {
    return Err(AppError::new("同名文件已存在"));
  }
  std::fs::write(&target, content.unwrap_or_default())?;
  Ok(paths::to_slash(&target))
}

#[tauri::command]
pub fn fs_create_folder(dir: String) -> Result<String> {
  let target = paths::guard(&dir)?;
  std::fs::create_dir_all(&target)?;
  Ok(paths::to_slash(&target))
}

#[tauri::command]
pub fn fs_rename(from: String, to: String) -> Result<String> {
  let source = paths::guard(&from)?;
  let target = paths::guard(&to)?;
  if let Some(dir) = target.parent() {
    std::fs::create_dir_all(dir)?;
  }
  std::fs::rename(&source, &target)?;
  Ok(paths::to_slash(&target))
}

#[tauri::command]
pub fn fs_remove(target: String) -> Result<bool> {
  let path = paths::guard(&target)?;
  recycle(&path)?;
  Ok(true)
}

/// 删除到回收站，而不是永久删除
fn recycle(path: &std::path::Path) -> Result<()> {
  #[cfg(windows)]
  {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::{
      SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT,
      FO_DELETE, SHFILEOPSTRUCTW,
    };

    let mut from: Vec<u16> = path.as_os_str().encode_wide().collect();
    from.push(0);
    from.push(0);
    let mut operation = SHFILEOPSTRUCTW {
      wFunc: FO_DELETE as u32,
      pFrom: PCWSTR(from.as_ptr()),
      fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI).0 as u16,
      ..Default::default()
    };
    let code = unsafe { SHFileOperationW(&mut operation) };
    if code != 0 {
      return Err(AppError::new("删除失败：文件可能正被其他程序占用"));
    }
    Ok(())
  }
  #[cfg(not(windows))]
  {
    if path.is_dir() {
      std::fs::remove_dir_all(path)?;
    } else {
      std::fs::remove_file(path)?;
    }
    Ok(())
  }
}

#[tauri::command]
pub fn fs_exists(target: String) -> bool {
  paths::guard(&target).map(|path| path.exists()).unwrap_or(false)
}

#[tauri::command]
pub fn fs_stat(target: String) -> Result<StatPayload> {
  let path = paths::guard(&target)?;
  let meta = std::fs::metadata(&path)?;
  Ok(StatPayload {
    size: meta.len(),
    mtime: mtime_millis(&meta),
    is_dir: meta.is_dir(),
  })
}

#[tauri::command]
pub async fn fs_show_in_folder(app: AppHandle, target: String) -> Result<bool> {
  let path = paths::guard(&target)?;
  app
    .opener()
    .reveal_item_in_dir(&path)
    .map_err(|error| AppError::new(format!("打开所在文件夹失败：{error}")))?;
  Ok(true)
}

#[tauri::command]
pub async fn fs_open_path(app: AppHandle, target: String) -> Result<bool> {
  let path = paths::guard(&target)?;
  app
    .opener()
    .open_path(path.to_string_lossy().to_string(), None::<&str>)
    .map_err(|error| AppError::new(format!("打开文件失败：{error}")))?;
  Ok(true)
}

#[tauri::command]
pub fn fs_save_image(
  state: State<'_, AppState>,
  doc_path: Option<String>,
  data_url: String,
  name: String,
) -> Result<String> {
  let settings = state.read_settings();
  image_store::persist_image(doc_path.as_deref(), &data_url, &name, &settings)
}

#[tauri::command]
pub fn fs_read_base64(target: String) -> Result<String> {
  let path = paths::guard(&target)?;
  let bytes = std::fs::read(path)?;
  Ok(STANDARD.encode(bytes))
}

#[tauri::command]
pub fn fs_search(root: String, query: String) -> Result<Vec<tree::SearchFileResult>> {
  let dir = paths::guard(&root)?;
  Ok(tree::search(&dir, &query))
}

#[tauri::command]
pub fn fs_watch(
  app: AppHandle,
  state: State<'_, AppState>,
  window: WebviewWindow,
  root: Option<String>,
) -> Result<bool> {
  let label = window.label().to_string();
  if let Ok(mut guard) = state.watchers.lock() {
    // 移除后 drop 即可停止监听
    if let Some(old) = guard.remove(&label) {
      drop(old);
    }
  }
  let dir = match root {
    Some(value) if !value.trim().is_empty() => paths::guard(&value)?,
    _ => return Ok(false),
  };
  let root_slash = paths::to_slash(&dir);
  let last = std::sync::Arc::new(std::sync::Mutex::new(
    Instant::now() - Duration::from_secs(5),
  ));
  let mut watcher = notify::recommended_watcher(
    move |result: std::result::Result<notify::Event, notify::Error>| {
      let event = match result {
        Ok(value) => value,
        Err(_) => return,
      };
      let name = match event.paths.first() {
        Some(path) => path.to_string_lossy().to_string(),
        None => return,
      };
      if name.contains("node_modules") || name.contains(".git") {
        return;
      }
      let allowed = match last.lock() {
        Ok(mut guard) => {
          if guard.elapsed() < Duration::from_millis(180) {
            false
          } else {
            *guard = Instant::now();
            true
          }
        }
        Err(_) => false,
      };
      if !allowed {
        return;
      }
      let _ = app.emit(
        "fs:changed",
        serde_json::json!({ "root": root_slash, "name": name.replace('\\', "/") }),
      );
    },
  )
  .map_err(|error| AppError::new(format!("监听目录失败：{error}")))?;
  watcher
    .watch(&dir, notify::RecursiveMode::Recursive)
    .map_err(|error| AppError::new(format!("监听目录失败：{error}")))?;
  if let Ok(mut guard) = state.watchers.lock() {
    guard.insert(label, watcher);
  }
  Ok(true)
}

#[tauri::command]
pub fn file_is_inside(dir: String, target: String) -> Result<bool> {
  let base = paths::guard(&dir)?;
  let path = paths::guard(&target)?;
  Ok(paths::is_inside(&base, &path))
}

#[tauri::command]
pub fn file_path_for_doc(doc_path: String, absolute: String) -> Result<String> {
  paths::path_for_doc(&doc_path, &absolute)
}
