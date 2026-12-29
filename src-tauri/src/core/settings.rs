//! 设置：一份 JSON 文档，字段与前端 `src/types.ts` 的 `Settings` 一一对应。
//!
//! 这里刻意用 `serde_json::Value` 而不是结构体：设置项会随产品迭代增删，
//! 结构体反序列化遇到未知字段会丢数据，而前端 `settings.set` 传的就是局部 patch。
//! 语义与旧 Electron 版一致 —— 浅合并（`{...current, ...patch}`）。

use std::path::Path;

use serde_json::{json, Value};

use crate::error::Result;

pub fn defaults() -> Value {
  json!({
    "theme": "system",
    "lastFolder": null,
    "recentFolders": [],
    "recentFiles": [],
    "sidebarOpen": true,
    "sidebarWidth": 268,
    "sidebarTab": "files",
    "editorMode": "wysiwyg",
    "focusMode": false,
    "fontSize": 17,
    "imageDirMode": "assets",
    "customImageDir": null,
    "imagePathMode": "relative",
    "windowBounds": null,
    "openFolderMode": "ask",
    "keymapPreset": "m",
    "keybindings": {},
    "captureShortcut": "CommandOrControl+Q",
    "captureHistoryLimit": 20,
    "capturePaste": true,
    "captureHdpi": true,
    "captureSounds": true,
    "captureToolMore": [],
    "captureDecor": {
      "shadow": false,
      "shadowColor": "#f3f0e8",
      "border": false,
      "borderColor": "#ffffff",
      "strength": 13,
      "remember": false
    },
    "welcomed": false,
    "launchAtLogin": false,
    "silentStart": false,
    "recordMode": "normal",
    "recordFps": 30,
    "recordClickHighlight": false,
    "recordKeyEcho": false
  })
}

/// 浅合并：patch 里出现的顶层键整体替换
pub fn merge(base: &Value, patch: &Value) -> Value {
  let mut next = match base.as_object() {
    Some(map) => map.clone(),
    None => serde_json::Map::new(),
  };
  if let Some(patch_map) = patch.as_object() {
    for (key, value) in patch_map {
      next.insert(key.clone(), value.clone());
    }
  }
  Value::Object(next)
}

/// 读磁盘设置：文件缺失或损坏时回落到默认值
pub fn load(path: &Path) -> Value {
  let base = defaults();
  let raw = match std::fs::read_to_string(path) {
    Ok(text) => text,
    Err(_) => return base,
  };
  match serde_json::from_str::<Value>(&raw) {
    Ok(value) => merge(&base, &value),
    Err(_) => base,
  }
}

/// 原子写：先写 `.tmp` 再 rename，避免半截文件把设置读崩
pub fn save_atomic(path: &Path, value: &Value) -> Result<()> {
  if let Some(dir) = path.parent() {
    std::fs::create_dir_all(dir)?;
  }
  let text = serde_json::to_string_pretty(value)?;
  let tmp = path.with_extension("json.tmp");
  std::fs::write(&tmp, text)?;
  if let Err(error) = std::fs::rename(&tmp, path) {
    let _ = std::fs::remove_file(&tmp);
    return Err(error.into());
  }
  Ok(())
}

/// 取值助手：读设置里的字符串
pub fn get_str(settings: &Value, key: &str) -> Option<String> {
  settings.get(key).and_then(Value::as_str).map(str::to_string)
}

/// 取值助手：读设置里的布尔值（缺失时用 fallback）
pub fn get_bool(settings: &Value, key: &str, fallback: bool) -> bool {
  settings.get(key).and_then(Value::as_bool).unwrap_or(fallback)
}

/// 取值助手：读设置里的整数
pub fn get_i64(settings: &Value, key: &str) -> Option<i64> {
  settings.get(key).and_then(Value::as_i64)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn merge_only_replaces_present_keys() {
    let base = defaults();
    let next = merge(&base, &json!({ "fontSize": 20 }));
    assert_eq!(next["fontSize"], json!(20));
    assert_eq!(next["theme"], json!("system"));
  }
}
