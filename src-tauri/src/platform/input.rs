//! 键鼠注入。截图后「粘贴」需要把 Ctrl+V 送进前台窗口。

use crate::error::{AppError, Result};

/// 发送一次 Ctrl+V。调用前应确保目标窗口已获得焦点。
pub fn send_paste() -> Result<()> {
  #[cfg(windows)]
  {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
      SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP,
      VIRTUAL_KEY, VK_CONTROL, VK_V,
    };

    fn key(vk: VIRTUAL_KEY, flags: KEYBD_EVENT_FLAGS) -> INPUT {
      INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
          ki: KEYBDINPUT {
            wVk: vk,
            wScan: 0,
            dwFlags: flags,
            time: 0,
            dwExtraInfo: 0,
          },
        },
      }
    }

    let inputs = [
      key(VK_CONTROL, KEYBD_EVENT_FLAGS(0)),
      key(VK_V, KEYBD_EVENT_FLAGS(0)),
      key(VK_V, KEYEVENTF_KEYUP),
      key(VK_CONTROL, KEYEVENTF_KEYUP),
    ];
    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent == 0 {
      return Err(AppError::new("模拟粘贴失败"));
    }
    Ok(())
  }
  #[cfg(not(windows))]
  {
    Err(AppError::new("模拟粘贴目前仅支持 Windows"))
  }
}
