use std::sync::Mutex;

#[cfg(windows)]
use std::{
    io::{BufRead, BufReader, Write},
    os::windows::process::CommandExt,
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver},
    thread::{self, JoinHandle},
};

use serde_json::Value;
use tauri::{AppHandle, State};

#[derive(Default)]
pub struct Collector(Mutex<CollectorState>);

#[derive(Default)]
struct CollectorState {
    #[cfg(windows)]
    process: Option<Sidecar>,
    buffered: Vec<Value>,
}

#[cfg(windows)]
struct Sidecar {
    child: Child,
    reader: JoinHandle<()>,
    events: Receiver<Value>,
}

#[cfg(windows)]
impl Sidecar {
    fn start(
        afk_minutes: u16,
        title_apps: Vec<String>,
        title_mode: String,
        collect_git: bool,
        screenshot_apps: Option<Vec<String>>,
        screenshot_all_apps: Option<bool>,
    ) -> Result<Self, String> {
        let path = std::env::current_exe()
            .map_err(|error| error.to_string())?
            .with_file_name("rusty-recaller-agent.exe");
        let mut child = Command::new(path)
            .creation_flags(0x08000000) // CREATE_NO_WINDOW
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("Unable to start collector: {error}"))?;
        let message = serde_json::json!({
            "kind": "start", "afkMinutes": afk_minutes, "titleApps": title_apps, "titleMode": title_mode, "collectGit": collect_git, "screenshotApps": screenshot_apps.unwrap_or_default(),
            "screenshotAllApps": screenshot_all_apps.unwrap_or(false),
        });
        let stdin = child.stdin.as_mut().expect("piped stdin");
        if let Err(error) = writeln!(stdin, "{message}").and_then(|_| stdin.flush()) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error.to_string());
        }
        let stdout = child.stdout.take().expect("piped stdout");
        let (send, events) = mpsc::channel();
        let reader = thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let Ok(event) = serde_json::from_str(&line) else {
                    continue;
                };
                if send.send(event).is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            child,
            reader,
            events,
        })
    }

    fn stop(mut self) -> Result<Vec<Value>, String> {
        drop(self.child.stdin.take());
        let result = self.child.wait();
        let _ = self.reader.join();
        result.map_err(|error| error.to_string())?;
        Ok(self.events.try_iter().collect())
    }
}

#[tauri::command]
pub fn start_collection(
    app: AppHandle,
    collector: State<'_, Collector>,
    afk_minutes: u16,
    title_apps: Vec<String>,
    title_mode: String,
    collect_git: bool,
    screenshot_apps: Option<Vec<String>>,
    screenshot_all_apps: Option<bool>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut state = collector.0.lock().map_err(|error| error.to_string())?;
        if state.process.is_none() {
            state.process = Some(Sidecar::start(
                afk_minutes,
                title_apps,
                title_mode,
                collect_git,
                screenshot_apps,
                screenshot_all_apps,
            )?);
        }
        crate::lifecycle::show_collection_state(&app, true);
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (
            app,
            collector,
            afk_minutes,
            title_apps,
            title_mode,
            collect_git,
            screenshot_apps,
            screenshot_all_apps,
        );
        Err("Foreground collection is supported on Windows.".into())
    }
}

#[tauri::command]
pub fn drain_collection(collector: State<'_, Collector>) -> Result<Vec<Value>, String> {
    let mut state = collector.0.lock().map_err(|error| error.to_string())?;
    #[cfg(windows)]
    if let Some(process) = &state.process {
        let events: Vec<_> = process.events.try_iter().collect();
        state.buffered.extend(events);
    }
    Ok(std::mem::take(&mut state.buffered))
}

#[tauri::command]
pub fn stop_collection(app: AppHandle, collector: State<'_, Collector>) -> Result<(), String> {
    let mut state = collector.0.lock().map_err(|error| error.to_string())?;
    #[cfg(windows)]
    if let Some(process) = state.process.take() {
        state.buffered.extend(process.stop()?);
    }
    #[cfg(not(windows))]
    state.buffered.clear();
    crate::lifecycle::show_collection_state(&app, false);
    Ok(())
}
