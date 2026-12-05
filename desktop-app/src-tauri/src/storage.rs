use std::{
    fs::{self, File, OpenOptions},
    io::{self, ErrorKind},
    path::PathBuf,
    sync::Mutex,
};

use rusty_recaller_core::history::{
    Change, History, Operation, Page, StorageResult, StoredSummary,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub server: String,
    pub handle: String,
    pub device_id: String,
    pub token: String,
    pub history_key: String,
    pub secret_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ai_key: Option<AiKey>,
}

#[derive(Serialize, Deserialize)]
struct AiKey {
    origin: String,
    key: String,
}

pub struct Storage {
    _instance_lock: File,
    root: PathBuf,
    state: Mutex<LocalState>,
}

enum LocalState {
    SignedOut,
    Active(History),
    Removing,
}

impl Storage {
    pub fn new(app: &AppHandle) -> tauri::Result<Self> {
        let app_dir = app.path().app_local_data_dir()?;
        fs::create_dir_all(&app_dir)?;
        let instance_lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(app_dir.join("instance.lock"))?;
        instance_lock.try_lock().map_err(io::Error::other)?;
        let root = app_dir.join("session");
        let state = if root.join("logout-pending").exists() {
            LocalState::Removing
        } else {
            LocalState::SignedOut
        };
        Ok(Self {
            _instance_lock: instance_lock,
            root,
            state: Mutex::new(state),
        })
    }

    fn open_history(&self) -> Result<History, String> {
        fs::create_dir_all(&self.root).map_err(message)?;
        History::open(self.root.join("history.sqlite")).map_err(message)
    }

    fn history<T>(&self, run: impl FnOnce(&mut History) -> StorageResult<T>) -> Result<T, String> {
        let mut state = self.state.lock().map_err(message)?;
        match &mut *state {
            LocalState::Active(history) => run(history).map_err(message),
            _ => Err("No active history session.".into()),
        }
    }

    fn finish_logout(&self) -> Result<(), String> {
        credentials::remove()?;
        // Keep the marker outside the directory being removed so interrupted cleanup is retried.
        remove_directory(&self.root.join("data"))?;
        for name in [
            "history.sqlite",
            "history.sqlite-journal",
            "history.sqlite-wal",
            "history.sqlite-shm",
        ] {
            remove_file(&self.root.join(name))?;
        }
        remove_file(&self.root.join("logout-pending"))
    }
}

fn message(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn remove_directory(path: &std::path::Path) -> Result<(), String> {
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(message(error)),
    }
}

fn remove_file(path: &std::path::Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(message(error)),
    }
}

#[cfg(windows)]
mod credentials {
    use super::{message, Session};

    fn entry() -> Result<keyring::Entry, String> {
        keyring::Entry::new("dev.rustyrecaller.desktop", "session").map_err(message)
    }

    pub fn save(session: &Session) -> Result<(), String> {
        let encoded = serde_json::to_string(session).map_err(message)?;
        entry()?.set_password(&encoded).map_err(message)
    }

    pub fn load() -> Result<Option<Session>, String> {
        match entry()?.get_password() {
            Ok(encoded) => serde_json::from_str(&encoded).map(Some).map_err(message),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(message(error)),
        }
    }

    pub fn remove() -> Result<(), String> {
        match entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(message(error)),
        }
    }
}

#[cfg(not(windows))]
mod credentials {
    use super::Session;

    pub fn save(_: &Session) -> Result<(), String> {
        Err("Credential storage is supported on Windows.".into())
    }

    pub fn load() -> Result<Option<Session>, String> {
        Ok(None)
    }

    pub fn remove() -> Result<(), String> {
        Ok(())
    }
}

#[tauri::command]
pub fn restore_session(storage: State<'_, Storage>) -> Result<Option<Session>, String> {
    let mut state = storage.state.lock().map_err(message)?;
    if matches!(*state, LocalState::Removing) {
        storage.finish_logout()?;
        *state = LocalState::SignedOut;
    }
    let mut session = credentials::load()?;
    if let Some(session) = session.as_mut() {
        session.ai_key = None;
    }
    if session.is_some() && matches!(*state, LocalState::SignedOut) {
        *state = LocalState::Active(storage.open_history()?);
    }
    Ok(session)
}

#[tauri::command]
pub fn save_session(storage: State<'_, Storage>, session: Session) -> Result<(), String> {
    let mut state = storage.state.lock().map_err(message)?;
    if !matches!(*state, LocalState::SignedOut) || credentials::load()?.is_some() {
        return Err("Sign out before opening another session.".into());
    }
    let history = storage.open_history()?;
    credentials::save(&session)?;
    *state = LocalState::Active(history);
    Ok(())
}

#[tauri::command]
pub fn logout(storage: State<'_, Storage>) -> Result<(), String> {
    let mut state = storage.state.lock().map_err(message)?;
    fs::create_dir_all(&storage.root).map_err(message)?;
    File::create(storage.root.join("logout-pending"))
        .and_then(|file| file.sync_all())
        .map_err(message)?;
    *state = LocalState::Removing;
    storage.finish_logout()?;
    *state = LocalState::SignedOut;
    Ok(())
}

#[tauri::command]
pub fn save_ai_key(storage: State<'_, Storage>, origin: String, key: String) -> Result<(), String> {
    if key.is_empty() || key.len() > 512 || origin.len() > 512 {
        return Err("Invalid AI provider credentials.".into());
    }
    let state = storage.state.lock().map_err(message)?;
    if !matches!(*state, LocalState::Active(_)) {
        return Err("No active history session.".into());
    }
    let mut session = credentials::load()?.ok_or("No active credentials.")?;
    session.ai_key = Some(AiKey { origin, key });
    credentials::save(&session)
}

#[tauri::command]
pub fn load_ai_key(storage: State<'_, Storage>, origin: String) -> Result<Option<String>, String> {
    let state = storage.state.lock().map_err(message)?;
    if !matches!(*state, LocalState::Active(_)) {
        return Err("No active history session.".into());
    }
    Ok(credentials::load()?
        .and_then(|session| session.ai_key)
        .filter(|entry| entry.origin == origin)
        .map(|entry| entry.key))
}

#[tauri::command]
pub fn collection_settings(storage: State<'_, Storage>) -> Result<Option<String>, String> {
    storage.history(|history| history.collection_settings())
}

#[tauri::command]
pub fn set_collection_settings(
    storage: State<'_, Storage>,
    ciphertext: String,
) -> Result<(), String> {
    if ciphertext.is_empty()
        || ciphertext.len() > 65_536
        || !ciphertext
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err("Invalid encrypted collection settings.".into());
    }
    storage.history(|history| history.set_collection_settings(&ciphertext))
}

#[tauri::command]
pub fn saved_summaries(storage: State<'_, Storage>) -> Result<Vec<StoredSummary>, String> {
    storage.history(|history| history.summaries())
}

#[tauri::command]
pub fn save_summary(storage: State<'_, Storage>, summary: StoredSummary) -> Result<(), String> {
    if summary.id.len() != 36
        || summary.ciphertext.is_empty()
        || summary.ciphertext.len() > 512 * 1024
        || !summary
            .ciphertext
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err("Invalid encrypted summary.".into());
    }
    storage.history(|history| history.save_summary(&summary))
}

#[tauri::command]
pub fn delete_summary(storage: State<'_, Storage>, id: String) -> Result<(), String> {
    storage.history(|history| history.delete_summary(&id))
}

#[tauri::command]
pub fn enqueue(storage: State<'_, Storage>, operation: Operation) -> Result<(), String> {
    storage.history(|history| history.enqueue(&operation))
}

#[tauri::command]
pub fn delete_events(
    storage: State<'_, Storage>,
    operations: Vec<Operation>,
) -> Result<(), String> {
    if operations
        .iter()
        .any(|operation| !matches!(&operation.change, Change::Delete { .. }))
    {
        return Err("Expected deletion operations.".into());
    }
    storage.history(|history| history.enqueue_batch(&operations))
}

#[tauri::command]
pub fn pending(storage: State<'_, Storage>, limit: u32) -> Result<Vec<Operation>, String> {
    storage.history(|history| history.pending(limit.min(200)))
}

#[tauri::command]
pub fn acknowledge(storage: State<'_, Storage>, operation_ids: Vec<String>) -> Result<(), String> {
    storage.history(|history| history.acknowledge(&operation_ids))
}

#[tauri::command]
pub fn cursor(storage: State<'_, Storage>) -> Result<Option<String>, String> {
    storage.history(|history| history.cursor())
}

#[tauri::command]
pub fn apply_page(storage: State<'_, Storage>, page: Page) -> Result<(), String> {
    storage.history(|history| history.apply(&page))
}

#[tauri::command]
pub fn history_events(storage: State<'_, Storage>) -> Result<Vec<Change>, String> {
    storage.history(|history| history.events())
}
