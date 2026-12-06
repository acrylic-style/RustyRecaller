use std::{
    ptr::null_mut,
    sync::mpsc::{self, Receiver},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use windows_sys::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, SelectObject, BITMAPINFO,
        BI_RGB, DIB_RGB_COLORS,
    },
    Storage::Xps::PrintWindow,
    UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowRect, IsIconic},
};

pub fn begin(handle: usize, app: String, now: DateTime<Utc>) -> Receiver<Option<Value>> {
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let image = capture(handle as HWND);
        let _ = send.send(image.map(|bmp| {
            json!({
                "type": "local.screenshot",
                "eventId": uuid::Uuid::new_v4(),
                "occurredAt": now,
                "payload": { "app": app, "bmp": STANDARD.encode(bmp) },
            })
        }));
    });
    receive
}

fn capture(window: HWND) -> Option<Vec<u8>> {
    unsafe {
        let mut rect: RECT = std::mem::zeroed();
        if GetForegroundWindow() != window
            || IsIconic(window) != 0
            || GetWindowRect(window, &mut rect) == 0
        {
            return None;
        }
        let width = rect.right.checked_sub(rect.left)?;
        let height = rect.bottom.checked_sub(rect.top)?;
        if width <= 0 || height <= 0 || i64::from(width) * i64::from(height) > 16_000_000 {
            return None;
        }
        let dc = CreateCompatibleDC(null_mut());
        if dc.is_null() {
            return None;
        }
        let mut info: BITMAPINFO = std::mem::zeroed();
        info.bmiHeader.biSize = std::mem::size_of_val(&info.bmiHeader) as u32;
        info.bmiHeader.biWidth = width;
        info.bmiHeader.biHeight = -height;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        let mut pixels = null_mut();
        let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut pixels, null_mut(), 0);
        let image = if bitmap.is_null() {
            None
        } else {
            let previous = SelectObject(dc, bitmap);
            let result = if !previous.is_null()
                && !pixels.is_null()
                && PrintWindow(window, dc, 2) != 0
                && GetForegroundWindow() == window
            {
                let pixels = std::slice::from_raw_parts(
                    pixels.cast::<u8>(),
                    width as usize * height as usize * 4,
                );
                bmp(pixels, width as usize, height as usize)
            } else {
                None
            };
            if !previous.is_null() {
                SelectObject(dc, previous);
            }
            DeleteObject(bitmap);
            result
        };
        DeleteDC(dc);
        image
    }
}

fn bmp(pixels: &[u8], width: usize, height: usize) -> Option<Vec<u8>> {
    let longest = width.max(height);
    let scale = longest.min(1920);
    let out_width = (width * scale / longest).max(1);
    let out_height = (height * scale / longest).max(1);
    let stride = (out_width * 3 + 3) & !3;
    let size = 54 + out_height * stride;
    let mut image = vec![0; size];
    image[..2].copy_from_slice(b"BM");
    for (offset, value) in [
        (2, size),
        (10, 54),
        (14, 40),
        (18, out_width),
        (22, out_height),
    ] {
        image[offset..offset + 4].copy_from_slice(&(value as u32).to_le_bytes());
    }
    image[26] = 1;
    image[28] = 24;
    let mut rendered = false;
    for y in 0..out_height {
        for x in 0..out_width {
            let source =
                ((out_height - y - 1) * height / out_height * width + x * width / out_width) * 4;
            let dest = 54 + y * stride + x * 3;
            let pixel = &pixels[source..source + 3];
            rendered |= pixel != [0, 0, 0];
            image[dest..dest + 3].copy_from_slice(pixel);
        }
    }
    rendered.then_some(image)
}
