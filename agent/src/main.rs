#[cfg(any(windows, test))]
mod git;
#[cfg(windows)]
mod ide;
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
    let mut repositories = HashMap::<PathBuf, git::Repository>::new();
    let mut workspaces = HashMap::<uuid::Uuid, (Instant, HashSet<PathBuf>)>::new();
    let mut git_enabled = false;
    let mut ide = None;
    let mut next_git_poll = Instant::now();
    let mut stdout = io::stdout().lock();
    loop {
        let window = match receive.recv_timeout(Duration::from_millis(250)) {
            Ok(Command::Start {
                afk_minutes,
                title_apps,
                title_mode,
                collect_git,
            }) => {
                git_enabled = collect_git;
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
                repositories.clear();
                workspaces.clear();
                ide = None;
                None
            }
            Err(RecvTimeoutError::Timeout) => config
                .as_ref()
                .and_then(|(idle, titles, mode)| windows::foreground(*idle, titles, mode)),
            Err(RecvTimeoutError::Disconnected) => {
                if let Some(event) = collector.observe(None, Utc::now()) {
                    serde_json::to_writer(&mut stdout, &event)?;
                    writeln!(stdout)?;
                }
                return Ok(());
            }
        };
        let active = window.is_some();
        if let Some(event) = collector.observe(window, Utc::now()) {
            serde_json::to_writer(&mut stdout, &event)?;
            writeln!(stdout)?;
            stdout.flush()?;
        }
        if let Some(update) = ide.as_mut().and_then(ide::IdePipe::poll) {
            if git_enabled {
                if let Some(source) = update.source_id {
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
            if let Some(event) = active.then(|| update.file_event()).flatten() {
                serde_json::to_writer(&mut stdout, &event)?;
                writeln!(stdout)?;
                stdout.flush()?;
            }
        }
        if active && Instant::now() >= next_git_poll {
            next_git_poll = Instant::now() + Duration::from_secs(5);
            workspaces.retain(|_, (seen, _)| seen.elapsed() < Duration::from_secs(15));
            let roots: HashSet<_> = workspaces
                .values()
                .flat_map(|(_, roots)| roots)
                .cloned()
                .collect();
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
