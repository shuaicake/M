//! 平台能力层：所有 Win32 / WebView2 / 抓屏调用都收在这里，上面各层只调这里的函数。

pub mod screen;
pub mod cursor;

#[cfg(windows)]
pub mod input;

#[cfg(windows)]
pub mod keyhook;

#[cfg(windows)]
pub mod ocr;

#[cfg(windows)]
pub mod uia;

#[cfg(windows)]
pub mod win32;

#[cfg(windows)]
pub mod freeze;

#[cfg(windows)]
pub mod webview2;
