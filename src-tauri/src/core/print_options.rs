//! 打印参数：WebView2 不支持 Chromium 的 `preferCSSPageSize`，
//! 纸张与页边距必须由宿主显式传给 PrintToPdf。
//!
//! 前端已经把纸张/边距写进导出 HTML 的 `@page`，这里直接把它解析出来，
//! 前端契约（`export.pdf(html, target)`）不用改。

const MM_PER_INCH: f64 = 25.4;

#[derive(Debug, Clone)]
pub struct PrintOptions {
  pub page_width_in: f64,
  pub page_height_in: f64,
  pub margin_top_in: f64,
  pub margin_right_in: f64,
  pub margin_bottom_in: f64,
  pub margin_left_in: f64,
  pub header_footer: bool,
  pub title: String,
}

impl Default for PrintOptions {
  fn default() -> Self {
    Self {
      page_width_in: 210.0 / MM_PER_INCH,
      page_height_in: 297.0 / MM_PER_INCH,
      margin_top_in: 20.0 / MM_PER_INCH,
      margin_right_in: 18.0 / MM_PER_INCH,
      margin_bottom_in: 20.0 / MM_PER_INCH,
      margin_left_in: 18.0 / MM_PER_INCH,
      header_footer: true,
      title: String::new(),
    }
  }
}

/// 取出 `@page { ... }` 的声明块（可能有多条 @page，取第一条带 size 的）
fn page_block(html: &str) -> Option<&str> {
  let mut rest = html;
  while let Some(index) = rest.find("@page") {
    let after = &rest[index + 5..];
    if let Some(open) = after.find('{') {
      if let Some(close) = after[open..].find('}') {
        let block = &after[open + 1..open + close];
        return Some(block);
      }
    }
    rest = after;
  }
  None
}

fn declarations(block: &str) -> Vec<(&str, &str)> {
  block
    .split(';')
    .filter_map(|item| {
      let (key, value) = item.split_once(':')?;
      Some((key.trim(), value.trim()))
    })
    .collect()
}

/// 把 `210mm` / `21cm` / `8.5in` / `595pt` 统一换成英寸
fn to_inch(value: &str) -> Option<f64> {
  let lower = value.trim().to_lowercase();
  let (number, unit) = if let Some(rest) = lower.strip_suffix("mm") {
    (rest, 1.0 / MM_PER_INCH)
  } else if let Some(rest) = lower.strip_suffix("cm") {
    (rest, 10.0 / MM_PER_INCH)
  } else if let Some(rest) = lower.strip_suffix("pt") {
    (rest, 1.0 / 72.0)
  } else if let Some(rest) = lower.strip_suffix("px") {
    (rest, 1.0 / 96.0)
  } else if let Some(rest) = lower.strip_suffix("in") {
    (rest, 1.0)
  } else {
    (lower.as_str(), 1.0 / MM_PER_INCH)
  };
  number.trim().parse::<f64>().ok().map(|n| n * unit)
}

fn paper_size(name: &str) -> Option<(f64, f64)> {
  let (w, h) = match name.trim().to_lowercase().as_str() {
    "a3" => (297.0, 420.0),
    "a4" => (210.0, 297.0),
    "a5" => (148.0, 210.0),
    "letter" => (215.9, 279.4),
    "legal" => (215.9, 355.6),
    _ => return None,
  };
  Some((w / MM_PER_INCH, h / MM_PER_INCH))
}

/// 从导出 HTML 解析打印参数；没有 `@page` 时回落到 A4 + 标准页边距
pub fn from_html(html: &str, title: &str) -> PrintOptions {
  let mut options = PrintOptions {
    title: title.to_string(),
    header_footer: !html.contains("@top-left { content: none"),
    ..PrintOptions::default()
  };
  let block = match page_block(html) {
    Some(value) => value,
    None => return options,
  };
  for (key, value) in declarations(block) {
    match key {
      "size" => {
        let parts: Vec<&str> = value.split_whitespace().collect();
        if parts.len() == 2 {
          if let (Some(w), Some(h)) = (to_inch(parts[0]), to_inch(parts[1])) {
            options.page_width_in = w;
            options.page_height_in = h;
          }
        } else if parts.len() == 1 {
          if let Some((w, h)) = paper_size(parts[0]) {
            options.page_width_in = w;
            options.page_height_in = h;
          }
        }
      }
      "margin" => {
        let parts: Vec<&str> = value.split_whitespace().collect();
        let values: Vec<f64> = parts.iter().filter_map(|item| to_inch(item)).collect();
        match values.len() {
          1 => {
            options.margin_top_in = values[0];
            options.margin_right_in = values[0];
            options.margin_bottom_in = values[0];
            options.margin_left_in = values[0];
          }
          2 => {
            options.margin_top_in = values[0];
            options.margin_bottom_in = values[0];
            options.margin_right_in = values[1];
            options.margin_left_in = values[1];
          }
          3 => {
            options.margin_top_in = values[0];
            options.margin_right_in = values[1];
            options.margin_left_in = values[1];
            options.margin_bottom_in = values[2];
          }
          4 => {
            options.margin_top_in = values[0];
            options.margin_right_in = values[1];
            options.margin_bottom_in = values[2];
            options.margin_left_in = values[3];
          }
          _ => {}
        }
      }
      _ => {}
    }
  }
  options
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn parses_a4_with_margins() {
    let html = "<style>@page { size: 210mm 297mm; margin: 20mm 18mm 20mm 18mm; }</style>";
    let options = from_html(html, "标题");
    assert!((options.page_width_in - 210.0 / 25.4).abs() < 1e-6);
    assert!((options.margin_top_in - 20.0 / 25.4).abs() < 1e-6);
    assert_eq!(options.title, "标题");
  }

  #[test]
  fn falls_back_to_a4() {
    let options = from_html("<html></html>", "");
    assert!((options.page_width_in - 210.0 / 25.4).abs() < 1e-6);
  }
}
