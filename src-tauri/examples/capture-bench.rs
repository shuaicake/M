//! 截图链路耗时基准：把「按热键 → 画面出现」拆成几段分别计时。
//! 运行：cargo run --example capture-bench --manifest-path src-tauri/Cargo.toml

use std::time::Instant;
use xcap::Monitor;

fn main() {
  // xcap 依赖 DPI 感知：默认的 unaware 进程在某些路径上会拿到无效句柄
  #[cfg(windows)]
  unsafe {
    use windows::Win32::UI::HiDpi::{
      SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  }

  let monitors = match Monitor::all() {
    Ok(list) => list,
    Err(error) => {
      println!("读取显示器失败：{error}");
      return;
    }
  };
  println!("显示器 {} 个", monitors.len());

  let dir = std::env::temp_dir().join("m-capture-bench");
  let _ = std::fs::create_dir_all(&dir);

  for (index, monitor) in monitors.iter().enumerate() {
    let name = monitor.name().unwrap_or_default();
    println!(
      "\n[{}] {} {}x{} scale={:.2} 位置=({},{})",
      index,
      name,
      monitor.width().unwrap_or(0),
      monitor.height().unwrap_or(0),
      monitor.scale_factor().unwrap_or(1.0),
      monitor.x().unwrap_or(0),
      monitor.y().unwrap_or(0)
    );

    // 抓屏连测三次，避免第一次的冷启动/显存同步掩盖真实耗时
    for round in 0..3 {
      let started = Instant::now();
      let image = match monitor.capture_image() {
        Ok(image) => image,
        Err(error) => {
          println!("  抓屏失败：{error}");
          break;
        }
      };
      println!(
        "  抓屏 #{}     {:>8.1} ms   ({}x{})",
        round + 1,
        started.elapsed().as_secs_f64() * 1000.0,
        image.width(),
        image.height()
      );
      if round < 2 {
        continue;
      }

      // 编码只测一次（用最后一次抓到的帧）
      let started = Instant::now();
      let png = dir.join(format!("default-{index}.png"));
      image.save(&png).expect("save png");
      println!(
        "  PNG 默认    {:>8.1} ms   {} KB",
        started.elapsed().as_secs_f64() * 1000.0,
        png.metadata().map(|m| m.len() / 1024).unwrap_or(0)
      );

      let started = Instant::now();
      let fast = dir.join(format!("fast-{index}.png"));
      {
        use image::codecs::png::{CompressionType, FilterType, PngEncoder};
        use image::ImageEncoder;
        let file = std::fs::File::create(&fast).expect("create");
        let writer = std::io::BufWriter::new(file);
        PngEncoder::new_with_quality(writer, CompressionType::Fast, FilterType::NoFilter)
          .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            image::ExtendedColorType::Rgba8,
          )
          .expect("encode fast png");
      }
      println!(
        "  PNG 快速    {:>8.1} ms   {} KB",
        started.elapsed().as_secs_f64() * 1000.0,
        fast.metadata().map(|m| m.len() / 1024).unwrap_or(0)
      );

      let started = Instant::now();
      let bmp = dir.join(format!("raw-{index}.bmp"));
      image.save(&bmp).expect("save bmp");
      println!(
        "  BMP 无压缩  {:>8.1} ms   {} KB",
        started.elapsed().as_secs_f64() * 1000.0,
        bmp.metadata().map(|m| m.len() / 1024).unwrap_or(0)
      );
    }
  }

  println!("\n产物在 {}", dir.display());
}
