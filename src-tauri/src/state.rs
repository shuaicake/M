//! 应用级共享状态。所有可变数据集中在这里，命令层只做参数校验与转发。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use notify::RecommendedWatcher;
use serde_json::Value;

use crate::core::settings;
use crate::error::Result;

pub struct AppState {
  /// 应用数据目录（%APPDATA%\com.miao.m）
  pub data_dir: PathBuf,
  /// 设置缓存 + 写盘串行化
  settings: Mutex<Value>,
  settings_write: Mutex<()>,
  /// 每个窗口的目录监听器（window label → watcher）
  pub watchers: Mutex<HashMap<String, RecommendedWatcher>>,
  /// 启动参数里待打开的文件，前端挂载后取走
  pub launch_file: Mutex<Option<String>>,
  /// 渲染层是否握着「原生选区表达不了」的精确选区（右键菜单据此决定是否给「复制」）
  pub copy_state: Mutex<HashMap<String, bool>>,
  /// 当前文档路径：截图落地时决定图片目录
  pub doc_path: Mutex<Option<String>>,
  /// 截图窗口自己画菜单时让开系统菜单的一次性标记
  pub skip_context_menu: Mutex<u64>,
  /// 等待 PDF 渲染完成的唤醒通道（导出窗口渲染好后回调）
  pub pdf_waiters: Mutex<HashMap<u64, std::sync::mpsc::Sender<()>>>,
  /// 待渲染的导出任务：viewer 窗口加载后主动来取，不依赖事件时序
  pub pdf_pending: Mutex<HashMap<u64, String>>,
  pub pdf_seq: Mutex<u64>,
  /// 截图 / 贴图 / 历史 / 常用区域
  pub capture: crate::capture::CaptureState,
}

impl AppState {
  pub fn new(data_dir: PathBuf) -> Self {
    let settings_path = data_dir.join("settings.json");
    let settings = if settings_path.exists() {
      settings::load(&settings_path)
    } else {
      // 从旧 Electron 版用户目录迁移一次配置，避免改名后设置丢失
      migrate_legacy(&data_dir).unwrap_or_else(settings::defaults)
    };
    Self {
      data_dir,
      settings: Mutex::new(settings),
      settings_write: Mutex::new(()),
      watchers: Mutex::new(HashMap::new()),
      launch_file: Mutex::new(None),
      copy_state: Mutex::new(HashMap::new()),
      doc_path: Mutex::new(None),
      skip_context_menu: Mutex::new(0),
      pdf_waiters: Mutex::new(HashMap::new()),
      pdf_pending: Mutex::new(HashMap::new()),
      pdf_seq: Mutex::new(0),
      capture: crate::capture::CaptureState::default(),
    }
  }

  pub fn settings_path(&self) -> PathBuf {
    self.data_dir.join("settings.json")
  }

  pub fn read_settings(&self) -> Value {
    match self.settings.lock() {
      Ok(value) => value.clone(),
      Err(poisoned) => poisoned.into_inner().clone(),
    }
  }

  /// 浅合并 patch 并原子落盘，返回合并后的完整设置
  pub fn patch_settings(&self, patch: &Value) -> Result<Value> {
    let _write = self
      .settings_write
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner());
    let current = self.read_settings();
    let next = settings::merge(&current, patch);
    settings::save_atomic(&self.settings_path(), &next)?;
    if let Ok(mut guard) = self.settings.lock() {
      *guard = next.clone();
    }
    Ok(next)
  }
}

/// 旧版 Electron 的 userData 目录是 `%APPDATA%\M`（productName），改名后这里迁移一次
fn migrate_legacy(data_dir: &Path) -> Option<Value> {
  let appdata = data_dir.parent()?;
  let mut candidates: Vec<PathBuf> = ["M", "页间", "织言 M"]
    .iter()
    .map(|name| appdata.join(name).join("settings.json"))
    .filter(|path| path.exists())
    .collect();
  candidates.sort_by_key(|path| {
    std::fs::metadata(path)
      .and_then(|meta| meta.modified())
      .ok()
      .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
      .map(|value| value.as_millis())
      .unwrap_or(0)
  });
  let source = candidates.pop()?;
  let raw = std::fs::read_to_string(source).ok()?;
  let parsed: Value = serde_json::from_str(&raw).ok()?;
  let merged = settings::merge(&settings::defaults(), &parsed);
  let _ = std::fs::create_dir_all(data_dir);
  let _ = settings::save_atomic(&data_dir.join("settings.json"), &merged);
  Some(merged)
}
