//! 录制时的输入回显：点击光圈和按键浮字。
//!
//! 旧实现依赖 `uiohook-napi`（原生模块，还得 asarUnpack）；这里用
//! `GetAsyncKeyState` 轮询就够了 —— 回显只需要「按下瞬间」，不需要事件钩子的
//! 低延迟和全局拦截能力，轮询 12ms 的抖动肉眼看不出。

use std::sync::atomic::{AtomicBool, Ordering};

static RUNNING: AtomicBool = AtomicBool::new(false);

pub fn stop() {
  RUNNING.store(false, Ordering::SeqCst);
}

/// 启动回显轮询。click / keys 分别控制点击光圈与按键浮字。
#[cfg(windows)]
pub fn start(app: tauri::AppHandle, click: bool, keys: bool) {
  use tauri::Emitter;

  RUNNING.store(true, Ordering::SeqCst);
  std::thread::spawn(move || {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

    let mut last_left = false;
    let mut pressed = [false; 256];
    while RUNNING.load(Ordering::SeqCst) {
      if click {
        let state = unsafe { GetAsyncKeyState(VK_LBUTTON.0 as i32) };
        let down = (state as u16 & 0x8000) != 0;
        if down && !last_left {
          let mut point = POINT::default();
          if unsafe { GetCursorPos(&mut point) }.is_ok() {
            let _ = app.emit(
              "record:demo",
              serde_json::json!({ "type": "click", "x": point.x, "y": point.y }),
            );
          }
        }
        last_left = down;
      }
      if keys {
        for vk in 8u16..=254 {
          let state = unsafe { GetAsyncKeyState(vk as i32) };
          let down = (state as u16 & 0x8000) != 0;
          let index = vk as usize;
          if down && !pressed[index] {
            if let Some(name) = key_name(vk) {
              let _ = app.emit(
                "record:demo",
                serde_json::json!({ "type": "key", "parts": [name] }),
              );
            }
          }
          pressed[index] = down;
        }
      }
      // 回显只需要「按下瞬间」，12ms 轮询对 CPU 几乎无感
      std::thread::sleep(std::time::Duration::from_millis(12));
    }
  });
}

#[cfg(not(windows))]
pub fn start(_app: tauri::AppHandle, _click: bool, _keys: bool) {}

/// 虚拟键码 → 可读名称；认不出来的键直接跳过，免得画面冒出一串 VK 码
#[cfg(windows)]
fn key_name(vk: u16) -> Option<String> {
  if (0x41..=0x5A).contains(&vk) {
    return Some(((vk as u8) as char).to_string());
  }
  if (0x30..=0x39).contains(&vk) {
    return Some(((vk as u8) as char).to_string());
  }
  let name = match vk {
    0x08 => "Backspace",
    0x09 => "Tab",
    0x0D => "Enter",
    0x13 => "Pause",
    0x1B => "Esc",
    0x20 => "Space",
    0x21 => "PgUp",
    0x22 => "PgDn",
    0x23 => "End",
    0x24 => "Home",
    0x25 => "Left",
    0x26 => "Up",
    0x27 => "Right",
    0x28 => "Down",
    0x2C => "PrtSc",
    0x2D => "Insert",
    0x2E => "Delete",
    0xA0 | 0xA1 => "Shift",
    0xA2 | 0xA3 => "Ctrl",
    0xA4 | 0xA5 => "Alt",
    0x5B | 0x5C => "Win",
    0xBA => ";",
    0xBB => "=",
    0xBC => ",",
    0xBD => "-",
    0xBE => ".",
    0xBF => "/",
    0xC0 => "`",
    0xDB => "[",
    0xDC => "\\",
    0xDD => "]",
    0xDE => "'",
    0x70..=0x87 => "",
    _ => "",
  };
  if name.is_empty() {
    // F1-F12 单独处理，避免和空串混淆
    if (0x70..=0x87).contains(&vk) {
      return Some(format!("F{}", vk - 0x6F));
    }
    return None;
  }
  Some(name.to_string())
}
