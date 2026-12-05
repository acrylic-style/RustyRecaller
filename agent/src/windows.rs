use std::{mem::size_of, path::Path, ptr::null_mut};

use windows_sys::Win32::{
    Foundation::CloseHandle,
    System::{
        StationsAndDesktops::{
            CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_READOBJECTS,
            UOI_NAME,
        },
        SystemInformation::GetTickCount,
        Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION},
    },
    UI::{
        Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
        WindowsAndMessaging::{GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId},
    },
};

use crate::{TitleMode, Window};

pub fn foreground(
    idle_limit: u32,
    title_apps: &[String],
    title_mode: &TitleMode,
) -> Option<Window> {
    // Inspect the input desktop instead of recording windows from a lock screen or secure desktop.
    if !is_default_input_desktop() {
        return None;
    }
    let mut input = LASTINPUTINFO {
        cbSize: size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    if unsafe { GetLastInputInfo(&mut input) } == 0
        || unsafe { GetTickCount() }.wrapping_sub(input.dwTime) >= idle_limit
    {
        return None;
    }
    let window = unsafe { GetForegroundWindow() };
    if window.is_null() {
        return None;
    }
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(window, &mut pid) };
    let app = process_name(pid)?;
    let collect_title = match title_mode {
        TitleMode::All => true,
        TitleMode::Off => false,
        TitleMode::AllowList => title_apps
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(&app)),
    };
    let title = if collect_title {
        let mut buffer = [0u16; 1024];
        let len = unsafe { GetWindowTextW(window, buffer.as_mut_ptr(), buffer.len() as i32) };
        (len > 0).then(|| String::from_utf16_lossy(&buffer[..len as usize]))
    } else {
        None
    };
    Some(Window {
        handle: window as usize,
        app,
        title,
    })
}

fn is_default_input_desktop() -> bool {
    let desktop = unsafe { OpenInputDesktop(0, 0, DESKTOP_READOBJECTS) };
    if desktop.is_null() {
        return false;
    }
    let mut name = [0u16; 128];
    let mut required = 0;
    let ok = unsafe {
        GetUserObjectInformationW(
            desktop,
            UOI_NAME,
            name.as_mut_ptr().cast(),
            size_of::<[u16; 128]>() as u32,
            &mut required,
        )
    };
    unsafe { CloseDesktop(desktop) };
    let end = name
        .iter()
        .position(|&character| character == 0)
        .unwrap_or(name.len());
    ok != 0 && String::from_utf16_lossy(&name[..end]).eq_ignore_ascii_case("default")
}

fn process_name(pid: u32) -> Option<String> {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process == null_mut() {
        return None;
    }
    let mut path = [0u16; 32768];
    let mut length = path.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut length) };
    unsafe { CloseHandle(process) };
    if ok == 0 {
        return None;
    }
    let path = String::from_utf16_lossy(&path[..length as usize]);
    Path::new(&path).file_name()?.to_str().map(str::to_owned)
}
