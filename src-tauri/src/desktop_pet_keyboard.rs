//! Receive activity notifications only. The raw input payload is never requested.
use std::ptr::{null, null_mut};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use winapi::shared::windef::HWND;
use winapi::um::winuser::{
    CreateWindowExW, DestroyWindow, DispatchMessageW, GetMessageW, PostMessageW,
    RegisterRawInputDevices, HWND_MESSAGE, MSG, RAWINPUTDEVICE, RIDEV_INPUTSINK, RIDEV_REMOVE,
    WM_CLOSE, WM_INPUT,
};

pub struct KeyboardActivity {
    window: isize,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl KeyboardActivity {
    pub fn start(pulse: impl Fn() + Send + 'static) -> Result<Self, String> {
        let (started, ready) = mpsc::sync_channel(1);
        let thread = std::thread::Builder::new()
            .name("desktop-pet-activity".into())
            .spawn(move || unsafe {
                let class: Vec<u16> = "STATIC".encode_utf16().chain(Some(0)).collect();
                let hwnd = CreateWindowExW(
                    0,
                    class.as_ptr(),
                    null(),
                    0,
                    0,
                    0,
                    0,
                    0,
                    HWND_MESSAGE,
                    null_mut(),
                    null_mut(),
                    null_mut(),
                );
                if hwnd.is_null() {
                    return;
                }
                // Only the keyboard HID collection is registered. No hooks or key codes are needed.
                let keyboard = RAWINPUTDEVICE {
                    usUsagePage: 1,
                    usUsage: 6,
                    dwFlags: RIDEV_INPUTSINK,
                    hwndTarget: hwnd,
                };
                if RegisterRawInputDevices(
                    &keyboard,
                    1,
                    std::mem::size_of::<RAWINPUTDEVICE>() as u32,
                ) == 0
                    || started.send(hwnd as isize).is_err()
                {
                    DestroyWindow(hwnd);
                    return;
                }
                let mut msg: MSG = std::mem::zeroed();
                let mut previous = None::<Instant>;
                while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
                    if msg.hwnd == hwnd && msg.message == WM_CLOSE {
                        break;
                    }
                    if msg.hwnd == hwnd && msg.message == WM_INPUT {
                        let now = Instant::now();
                        if previous.is_none_or(|last| {
                            now.duration_since(last) >= Duration::from_millis(85)
                        }) {
                            previous = Some(now);
                            pulse();
                        }
                    }
                    DispatchMessageW(&msg);
                }
                let remove = RAWINPUTDEVICE {
                    dwFlags: RIDEV_REMOVE,
                    hwndTarget: null_mut(),
                    ..keyboard
                };
                RegisterRawInputDevices(&remove, 1, std::mem::size_of::<RAWINPUTDEVICE>() as u32);
                DestroyWindow(hwnd);
            })
            .map_err(|e| e.to_string())?;
        ready
            .recv()
            .map(|window| Self {
                window,
                thread: Some(thread),
            })
            .map_err(|_| "系统键盘互动暂不可用".into())
    }
}

impl Drop for KeyboardActivity {
    fn drop(&mut self) {
        if unsafe { PostMessageW(self.window as HWND, WM_CLOSE, 0, 0) } != 0 {
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use winapi::um::winuser::IsWindow;

    #[test]
    fn keyboard_notifications_pulse_without_reading_input_and_stop_on_drop() {
        let (send, receive) = mpsc::channel();
        let listener = KeyboardActivity::start(move || {
            let _ = send.send(());
        })
        .unwrap();
        let hwnd = listener.window as HWND;
        // Post to our private window only. No system keystroke is synthesized.
        assert_ne!(unsafe { PostMessageW(hwnd, WM_INPUT, 1, 0) }, 0);
        receive.recv_timeout(Duration::from_secs(2)).unwrap();
        drop(listener);
        assert_eq!(unsafe { IsWindow(hwnd) }, 0);
    }
}
