#[cfg(any(windows, test))]
mod active_repository;
#[cfg(any(windows, test))]
mod git;
#[cfg(windows)]
mod ide;
#[cfg(windows)]
mod screenshot;
#[cfg(windows)]
mod windows;

#[cfg(any(windows, test))]
use chrono::{DateTime, Utc};
#[cfg(any(windows, test))]
use serde::Serialize;

#[cfg(any(windows, test))]
#[derive(Debug, PartialEq, Eq, Serialize)]
struct Window {
    #[serde(skip)]
    handle: usize,
    app: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
}

#[cfg(any(windows, test))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Payload {
    #[serde(flatten)]
    window: Window,
    ended_at: DateTime<Utc>,
}

#[cfg(any(windows, test))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Interval {
    schema_version: u32,
    event_id: String,
    #[serde(rename = "type")]
    kind: &'static str,
    occurred_at: DateTime<Utc>,
    payload: Payload,
}

#[cfg(any(windows, test))]
#[derive(Default)]
struct Collector {
    active: Option<(Window, DateTime<Utc>)>,
}

#[cfg(any(windows, test))]
impl Collector {
    fn observe(&mut self, window: Option<Window>, now: DateTime<Utc>) -> Option<Interval> {
        if self.active.as_ref().map(|(window, _)| window) == window.as_ref() {
            return None;
        }
        let next = window.map(|window| (window, now));
        let (window, start) = std::mem::replace(&mut self.active, next)?;
        Some(Interval {
            schema_version: 1,
            event_id: uuid::Uuid::new_v4().to_string(),
            kind: "window.active",
            occurred_at: start,
            payload: Payload {
                window,
                ended_at: now.max(start),
            },
        })
    }
}

#[cfg(windows)]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
enum TitleMode {
    AllowList,
    All,
    Off,
}

#[cfg(windows)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::collections::{HashMap, HashSet};
    use std::io::{self, BufRead, Write};
    use std::path::PathBuf;
    use std::sync::mpsc::{self, RecvTimeoutError};
    use std::time::{Duration, Instant};

    #[derive(serde::Deserialize)]
    #[serde(
        tag = "kind",
        rename_all = "camelCase",
        rename_all_fields = "camelCase"
    )]
    enum Command {
        Start {
            afk_minutes: u16,
            title_apps: Vec<String>,
            title_mode: TitleMode,
            collect_git: bool,
            #[serde(default)]
            screenshot_apps: Vec<String>,
            #[serde(default)]
            screenshot_all_apps: bool,
        },
        Stop,
    }

    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            let Ok(command) = serde_json::from_str::<Command>(&line) else {
                continue;
            };
            if send.send(command).is_err() {
                return;
            }
        }
    });

    let mut collector = Collector::default();
    let mut config = None;
    let mut presence = None;
    let mut active_repository = active_repository::ActiveRepository::default();
    let mut repositories = HashMap::<PathBuf, git::Repository>::new();
    let mut workspaces = HashMap::<uuid::Uuid, (Instant, HashSet<PathBuf>)>::new();
    let mut git_enabled = false;
    let mut screenshot_apps = Vec::<String>::new();
    let mut screenshot_all_apps = false;
    let mut next_screenshot = Instant::now();
    let mut capture: Option<mpsc::Receiver<Option<serde_json::Value>>> = None;
    let mut ide = None;
    let mut next_git_poll = Instant::now();
    let mut stdout = io::stdout().lock();
    loop {
        let status = match receive.recv_timeout(Duration::from_millis(250)) {
            Ok(Command::Start {
                afk_minutes,
                title_apps,
                title_mode,
                collect_git,
                screenshot_apps: allowed_screenshots,
                screenshot_all_apps: capture_all_apps,
            }) => {
                git_enabled = collect_git;
                screenshot_apps = allowed_screenshots;
                screenshot_all_apps = capture_all_apps;
                capture = None;
                next_screenshot = Instant::now();
                write_repository_interval(&mut stdout, active_repository.close(Utc::now()))?;
                close_git_intervals(&mut stdout, repositories.values_mut(), Utc::now())?;
                repositories.clear();
                workspaces.clear();
                next_git_poll = Instant::now();
                ide = ide::IdePipe::open();
                config = Some((
                    u32::from(afk_minutes.clamp(1, 1440)) * 60_000,
                    title_apps,
                    title_mode,
                ));
                continue;
            }
            Ok(Command::Stop) => {
                config = None;
                capture = None;
                write_repository_interval(&mut stdout, active_repository.close(Utc::now()))?;
                close_git_intervals(&mut stdout, repositories.values_mut(), Utc::now())?;
                repositories.clear();
                workspaces.clear();
                ide = None;
                None
            }
            Err(RecvTimeoutError::Timeout) => config
                .as_ref()
                .and_then(|(idle, _, _)| windows::is_afk(*idle)),
            Err(RecvTimeoutError::Disconnected) => {
                if let Some(event) = collector.observe(None, Utc::now()) {
                    serde_json::to_writer(&mut stdout, &event)?;
                    writeln!(stdout)?;
                }
                record_presence(&mut stdout, &mut presence, None, Utc::now())?;
                write_repository_interval(&mut stdout, active_repository.close(Utc::now()))?;
                close_git_intervals(&mut stdout, repositories.values_mut(), Utc::now())?;
                return Ok(());
            }
        };
        let now = Utc::now();
        record_presence(&mut stdout, &mut presence, status, now)?;
        let active = status == Some(false);
        let window = config
            .as_ref()
            .filter(|_| active)
            .and_then(|(_, titles, mode)| windows::foreground(titles, mode));
        if let Some(receive) = &capture {
            match receive.try_recv() {
                Ok(result) => {
                    capture = None;
                    if let Some(image) = result.filter(|_| active) {
                        serde_json::to_writer(&mut stdout, &image)?;
                        writeln!(stdout)?;
                        stdout.flush()?;
                    }
                }
                Err(mpsc::TryRecvError::Disconnected) => capture = None,
                Err(mpsc::TryRecvError::Empty) => {}
            }
        }
        if capture.is_none() && Instant::now() >= next_screenshot {
            if let Some(window) = window.as_ref().filter(|window| {
                screenshot_all_apps
                    || screenshot_apps
                        .iter()
                        .any(|app| app.eq_ignore_ascii_case(&window.app))
            }) {
                next_screenshot = Instant::now() + Duration::from_secs(60);
                capture = Some(screenshot::begin(window.handle, window.app.clone(), now));
            }
        }
        let foreground = window
            .as_ref()
            .filter(|window| {
                ["Code.exe", "Code - Insiders.exe", "Code - Exploration.exe"]
                    .iter()
                    .any(|app| window.app.eq_ignore_ascii_case(app))
            })
            .map(|window| window.handle);
        write_repository_interval(&mut stdout, active_repository.tick(foreground, now))?;
        if let Some(event) = collector.observe(window, now) {
            serde_json::to_writer(&mut stdout, &event)?;
            writeln!(stdout)?;
            stdout.flush()?;
        }
        if let Some(mut update) = ide.as_mut().and_then(ide::IdePipe::poll) {
            if git_enabled {
                if let Some(source) = update.source_id {
                    let focused_window = foreground.filter(|_| update.focused);
                    write_repository_interval(
                        &mut stdout,
                        active_repository.update(
                            source,
                            focused_window,
                            update.active_repository.take(),
                            now,
                        ),
                    )?;
                    if update.folders.is_empty() {
                        workspaces.remove(&source);
                    } else {
                        let roots = update
                            .folders
                            .iter()
                            .filter_map(|folder| git::workspace_root(folder))
                            .collect();
                        workspaces.insert(source, (Instant::now(), roots));
                    }
                }
            }
            if let Some(event) = active.then(|| update.file_event(git_enabled)).flatten() {
                serde_json::to_writer(&mut stdout, &event)?;
                writeln!(stdout)?;
                stdout.flush()?;
            }
        }
        if !active {
            close_git_intervals(&mut stdout, repositories.values_mut(), now)?;
            next_git_poll = Instant::now();
        }
        if active && Instant::now() >= next_git_poll {
            next_git_poll = Instant::now() + Duration::from_secs(5);
            workspaces.retain(|_, (seen, _)| seen.elapsed() < Duration::from_secs(15));
            let roots: HashSet<_> = workspaces
                .values()
                .flat_map(|(_, roots)| roots)
                .cloned()
                .collect();
            close_git_intervals(
                &mut stdout,
                repositories
                    .iter_mut()
                    .filter(|(path, _)| !roots.contains(*path))
                    .map(|(_, repo)| repo),
                now,
            )?;
            repositories.retain(|path, _| roots.contains(path));
            for root in roots {
                repositories
                    .entry(root.clone())
                    .or_insert_with(|| git::Repository::new(root));
            }
            for repository in repositories.values_mut() {
                for event in repository.poll(Utc::now()) {
                    serde_json::to_writer(&mut stdout, &event)?;
                    writeln!(stdout)?;
                }
            }
            stdout.flush()?;
        }
    }
}

#[cfg(windows)]
fn write_repository_interval(
    mut output: impl std::io::Write,
    event: Option<serde_json::Value>,
) -> std::io::Result<()> {
    if let Some(event) = event {
        serde_json::to_writer(&mut output, &event)?;
        writeln!(output)?;
        output.flush()?;
    }
    Ok(())
}

#[cfg(windows)]
fn close_git_intervals<'a>(
    mut output: impl std::io::Write,
    repositories: impl Iterator<Item = &'a mut git::Repository>,
    now: DateTime<Utc>,
) -> std::io::Result<()> {
    for event in repositories.filter_map(|repo| repo.close_branch_interval(now)) {
        serde_json::to_writer(&mut output, &event)?;
        writeln!(output)?;
        output.flush()?;
    }
    Ok(())
}

#[cfg(windows)]
fn record_presence(
    mut output: impl std::io::Write,
    presence: &mut Option<(bool, DateTime<Utc>)>,
    status: Option<bool>,
    now: DateTime<Utc>,
) -> std::io::Result<()> {
    if presence.as_ref().map(|(afk, _)| *afk) == status {
        return Ok(());
    }
    if let Some((afk, start)) = std::mem::replace(presence, status.map(|afk| (afk, now))) {
        serde_json::to_writer(
            &mut output,
            &serde_json::json!({
                "schemaVersion": 1,
                "eventId": uuid::Uuid::new_v4().to_string(),
                "type": "presence.interval",
                "occurredAt": start,
                "payload": { "afk": afk, "endedAt": now.max(start) },
            }),
        )?;
        writeln!(output)?;
        output.flush()?;
    }
    Ok(())
}

#[cfg(not(windows))]
fn main() {
    eprintln!("Foreground window collection is currently available on Windows.");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closes_intervals_on_title_change_and_stop() {
        let mut collector = Collector::default();
        let first = Utc::now();
        let second = first + chrono::Duration::seconds(2);
        let window = |title: &str| {
            Some(Window {
                handle: 1,
                app: "editor.exe".into(),
                title: Some(title.into()),
            })
        };
        assert!(collector.observe(window("one"), first).is_none());
        assert!(collector.observe(window("one"), second).is_none());
        let interval = collector.observe(window("two"), second).unwrap();
        assert_eq!(interval.occurred_at, first);
        assert_eq!(interval.payload.ended_at, second);
        assert_eq!(interval.payload.window.title.as_deref(), Some("one"));
        assert!(collector.observe(None, second).is_some());
        assert!(collector.observe(None, second).is_none());
    }
}
