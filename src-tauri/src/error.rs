use std::fmt;

/// 统一的错误类型：所有命令都返回它，前端拿到的是可直接展示的中文文案。
#[derive(Debug)]
pub struct AppError(pub String);

impl AppError {
  pub fn new(message: impl Into<String>) -> Self {
    Self(message.into())
  }
}

impl fmt::Display for AppError {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.write_str(&self.0)
  }
}

impl std::error::Error for AppError {}

impl serde::Serialize for AppError {
  fn serialize<S: serde::Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
    serializer.serialize_str(&self.0)
  }
}

impl From<std::io::Error> for AppError {
  fn from(error: std::io::Error) -> Self {
    Self(match error.kind() {
      std::io::ErrorKind::NotFound => "文件或目录不存在".to_string(),
      std::io::ErrorKind::PermissionDenied => "没有访问权限".to_string(),
      std::io::ErrorKind::AlreadyExists => "同名文件已存在".to_string(),
      _ => error.to_string(),
    })
  }
}

impl From<serde_json::Error> for AppError {
  fn from(error: serde_json::Error) -> Self {
    Self(format!("数据格式错误：{error}"))
  }
}

impl From<String> for AppError {
  fn from(value: String) -> Self {
    Self(value)
  }
}

impl From<tauri::Error> for AppError {
  fn from(value: tauri::Error) -> Self {
    Self(value.to_string())
  }
}

impl From<&str> for AppError {
  fn from(value: &str) -> Self {
    Self(value.to_string())
  }
}

pub type Result<T> = std::result::Result<T, AppError>;
