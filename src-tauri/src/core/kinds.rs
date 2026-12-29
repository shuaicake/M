//! 文件类型白名单。与前端 `src/lib/file-kinds.ts` 保持同一份清单。

/// Markdown / 纯文本
pub const MD_EXT: &[&str] = &[".md", ".markdown", ".mdown", ".mkd", ".txt", ".mdx"];

/// 代码 / 配置 / 纯文本：允许出现在文件树与搜索结果里
pub const CODE_EXT: &[&str] = &[
  ".sql", ".sh", ".bash", ".zsh", ".ps1", ".bat", ".cmd", ".java", ".kt", ".kts", ".groovy",
  ".gradle", ".properties", ".xml", ".yml", ".yaml", ".json", ".toml", ".ini", ".conf", ".py",
  ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".vue", ".html", ".htm", ".css", ".scss", ".less",
  ".go", ".rs", ".c", ".h", ".cc", ".cpp", ".hpp", ".hh", ".cs", ".php", ".rb", ".lua", ".log",
  ".csv", ".env",
];

/// 图片：只读图片查看器打开
pub const IMAGE_EXT: &[&str] = &[
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".ico", ".avif",
];

/// 视频：只读视频查看器打开
pub const VIDEO_EXT: &[&str] = &[".mp4", ".m4v", ".webm", ".mov", ".ogv"];

/// 扩展名（小写、带点）；无扩展名返回空串
pub fn ext_of(name: &str) -> String {
  match name.rfind('.') {
    Some(index) if index > 0 => name[index..].to_lowercase(),
    _ => String::new(),
  }
}

fn has(list: &[&str], name: &str) -> bool {
  let ext = ext_of(name);
  !ext.is_empty() && list.contains(&ext.as_str())
}

pub fn is_markdown(name: &str) -> bool {
  has(MD_EXT, name)
}

pub fn is_code(name: &str) -> bool {
  has(CODE_EXT, name)
}

pub fn is_image(name: &str) -> bool {
  has(IMAGE_EXT, name)
}

pub fn is_video(name: &str) -> bool {
  has(VIDEO_EXT, name)
}

pub fn is_dockerfile(name: &str) -> bool {
  let lower = name.to_lowercase();
  lower == "dockerfile"
    || (lower.starts_with("dockerfile.")
      && lower[11..].chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'))
}

/// 是否能在 M 里打开（文本 / 图片 / 视频 / Dockerfile）
pub fn is_openable(name: &str) -> bool {
  is_markdown(name) || is_code(name) || is_image(name) || is_video(name) || is_dockerfile(name)
}

/// 可打开扩展名的全集（给「打开文件」对话框的过滤项用，不带点）
pub fn viewable_exts() -> Vec<String> {
  MD_EXT
    .iter()
    .chain(CODE_EXT.iter())
    .chain(IMAGE_EXT.iter())
    .chain(VIDEO_EXT.iter())
    .map(|ext| ext.trim_start_matches('.').to_string())
    .collect()
}

/// 视频 MIME（旧 m-media 协议遗留，迁到 Tauri asset 协议后暂无调用方）
#[allow(dead_code)]
pub fn video_mime(name: &str) -> &'static str {
  match ext_of(name).as_str() {
    ".mp4" | ".m4v" => "video/mp4",
    ".webm" => "video/webm",
    ".mov" => "video/quicktime",
    ".ogv" => "video/ogg",
    _ => "application/octet-stream",
  }
}

/// 图片 MIME（重新编码时用，当前暂无调用方）
#[allow(dead_code)]
pub fn image_mime(name: &str) -> &'static str {
  match ext_of(name).as_str() {
    ".jpg" | ".jpeg" => "image/jpeg",
    ".gif" => "image/gif",
    ".webp" => "image/webp",
    ".bmp" => "image/bmp",
    ".svg" => "image/svg+xml",
    ".ico" => "image/x-icon",
    ".avif" => "image/avif",
    _ => "image/png",
  }
}
