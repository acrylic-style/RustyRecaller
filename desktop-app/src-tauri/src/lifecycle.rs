use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};

pub fn install_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open RustyRecaller", true, None::<&str>)?;
    let pause = MenuItem::with_id(app, "pause", "Pause collection", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit RustyRecaller", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &pause, &quit])?;
    let mut tray = TrayIconBuilder::with_id("activity")
        .tooltip("RustyRecaller · Collection stopped")
        .menu(&menu)
        .show_menu_on_left_click(false);
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.on_menu_event(|app, event| match event.id().as_ref() {
        "open" => show(app),
        "pause" => {
            let _ = app.emit("tray-pause", ());
        }
        "quit" => {
            let _ = app.emit("tray-quit", ());
        }
        _ => {}
    })
    .on_tray_icon_event(|tray, event| {
        if matches!(
            event,
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
        ) {
            show(tray.app_handle());
        }
    })
    .build(app)?;
    Ok(())
}

fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn show_collection_state(app: &AppHandle, collecting: bool) {
    if let Some(tray) = app.tray_by_id("activity") {
        let message = if collecting {
            "RustyRecaller · Collecting"
        } else {
            "RustyRecaller · Collection stopped"
        };
        let _ = tray.set_tooltip(Some(message));
    }
}

#[tauri::command]
pub fn quit_app(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
pub fn autostart_enabled() -> Result<bool, String> {
    #[cfg(windows)]
    return startup::enabled().map_err(|error| error.to_string());
    #[cfg(not(windows))]
    Ok(false)
}

#[tauri::command]
pub fn set_autostart(enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    return startup::set(enabled).map_err(|error| error.to_string());
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Err("Automatic startup is supported on Windows.".into())
    }
}

#[cfg(windows)]
mod startup {
    use std::io::{self, ErrorKind};
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};

    const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const NAME: &str = "RustyRecaller";

    pub fn enabled() -> io::Result<bool> {
        let user = RegKey::predef(HKEY_CURRENT_USER);
        match user
            .open_subkey(RUN)
            .and_then(|key| key.get_value::<String, _>(NAME))
        {
            Ok(_) => Ok(true),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }

    pub fn set(enabled: bool) -> io::Result<()> {
        let user = RegKey::predef(HKEY_CURRENT_USER);
        let (key, _) = user.create_subkey(RUN)?;
        if enabled {
            let executable = std::env::current_exe()?;
            let command = format!("\"{}\"", executable.display());
            key.set_value(NAME, &command)
        } else {
            match key.delete_value(NAME) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
                Err(error) => Err(error),
            }
        }
    }
}
