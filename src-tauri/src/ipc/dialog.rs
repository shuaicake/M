//! 系统对话框。默认目录优先用上次打开的文件夹，其次图片/文档目录。

use std::path::PathBuf;

use serde::Deserialize;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::core::{image_store, kinds, paths, settings};
use crate::error::Result;
use crate::state::AppState;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveFilter {
  pub name: String,
  pub extensions: Vec<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveOptions {
  pub title: Option<String>,
  pub default_path: Option<String>,
  pub filters: Option<Vec<SaveFilter>>,
}

fn to_string(path: Option<PathBuf>) -> Option<String> {
  path.map(|value| paths::to_slash(&value))
}

#[tauri::command]
pub async fn dialog_open_folder(
  app: AppHandle,
  state: State<'_, AppState>,
) -> Result<Option<String>> {
  let current = state.read_settings();
  let mut builder = app.dialog().file().set_title("打开文件夹");
  if let Some(dir) = settings::get_str(&current, "lastFolder") {
    builder = builder.set_directory(dir);
  }
  let picked = builder.blocking_pick_folder();
  let folder = match picked {
    Some(value) => match value.into_path() {
      Ok(path) => path,
      Err(_) => return Ok(None),
    },
    None => return Ok(None),
  };
  let folder_slash = paths::to_slash(&folder);
  let mut recent: Vec<String> = current
    .get("recentFolders")
    .and_then(|value| value.as_array())
    .map(|list| {
      list
        .iter()
        .filter_map(|item| item.as_str().map(str::to_string))
        .filter(|item| item != &folder_slash)
        .collect()
    })
    .unwrap_or_default();
  recent.insert(0, folder_slash.clone());
  recent.truncate(12);
  let _ = state.patch_settings(&serde_json::json!({
    "lastFolder": folder_slash,
    "recentFolders": recent,
  }));
  Ok(to_string(Some(folder)))
}

#[tauri::command]
pub async fn dialog_open_file(app: AppHandle) -> Result<Vec<String>> {
  // 第一项放「支持的文件」：Windows 原生对话框默认选中第一项过滤器，
  // 只放 Markdown 时桌面上只有 .sql 会让用户以为「找不到文件」
  let all: Vec<String> = kinds::viewable_exts();
  let all_refs: Vec<&str> = all.iter().map(String::as_str).collect();
  let picked = app
    .dialog()
    .file()
    .set_title("打开文件")
    .add_filter("支持的文件", &all_refs)
    .add_filter("Markdown", &["md", "markdown", "mdx", "mdown", "mkd", "txt"])
    .add_filter("图片", &["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "avif"])
    .add_filter("视频", &["mp4", "m4v", "webm", "mov", "ogv"])
    .add_filter("所有文件", &["*"])
    .blocking_pick_files();
  let mut out = Vec::new();
  if let Some(list) = picked {
    for item in list {
      if let Ok(path) = item.into_path() {
        out.push(paths::to_slash(&path));
      }
    }
  }
  Ok(out)
}

#[tauri::command]
pub async fn dialog_save_as(app: AppHandle, options: Option<SaveOptions>) -> Result<Option<String>> {
  let options = options.unwrap_or_default();
  let mut builder = app
    .dialog()
    .file()
    .set_title(options.title.clone().unwrap_or_else(|| "保存".to_string()));
  if let Some(default_path) = options.default_path.clone() {
    if !default_path.is_empty() {
      builder = builder.set_file_name(file_name_of(&default_path));
    }
  }
  match options.filters.clone() {
    Some(filters) if !filters.is_empty() => {
      for filter in filters {
        let extensions: Vec<String> = filter.extensions;
        let refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
        builder = builder.add_filter(&filter.name, &refs);
      }
    }
    _ => {
      builder = builder.add_filter("所有文件", &["*"]);
    }
  }
  let picked = builder.blocking_save_file();
  let target = match picked {
    Some(value) => match value.into_path() {
      Ok(path) => path,
      Err(_) => return Ok(None),
    },
    None => return Ok(None),
  };
  Ok(to_string(Some(target)))
}

#[tauri::command]
pub async fn dialog_pick_dir(app: AppHandle, state: State<'_, AppState>) -> Result<Option<String>> {
  let current = state.read_settings();
  let default_path = settings::get_str(&current, "customImageDir")
    .filter(|value| std::path::Path::new(value).exists())
    .or_else(|| settings::get_str(&current, "lastFolder"))
    .unwrap_or_else(|| paths::to_slash(&image_store::pictures_dir()));
  let picked = app
    .dialog()
    .file()
    .set_title("选择图片存放位置")
    .set_directory(default_path)
    .blocking_pick_folder();
  Ok(picked.and_then(|value| value.into_path().ok()).map(|path| paths::to_slash(&path)))
}

fn file_name_of(path: &str) -> String {
  std::path::Path::new(path)
    .file_name()
    .map(|value| value.to_string_lossy().to_string())
    .unwrap_or_else(|| "未命名".to_string())
}
