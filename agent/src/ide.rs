use std::{
    path::{Component, Path, PathBuf},
    ptr::null_mut,
    time::Instant,
};

use serde::Deserialize;
use serde_json::{json, Value};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_NO_DATA, ERROR_PIPE_CONNECTED, HANDLE,
        INVALID_HANDLE_VALUE,
    },
    Security::{
        Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW, SECURITY_ATTRIBUTES,
    },
    Storage::FileSystem::{ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX},
    System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_NOWAIT,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE,
    },
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceUpdate {
    pub source_id: Option<uuid::Uuid>,
    #[serde(default)]
    pub folders: Vec<PathBuf>,
    #[serde(default)]
    pub focused: bool,
    pub active_repository: Option<crate::active_repository::RepositoryContext>,
    relative_path: Option<String>,
    workspace: Option<String>,
    work_target: Option<String>,
    repository: Option<String>,
    branch: Option<String>,
    detached_head: Option<bool>,
}

pub struct IdePipe {
    handle: HANDLE,
    connected: Option<Instant>,
    buffer: Vec<u8>,
}

impl IdePipe {
    pub fn open() -> Option<Self> {
        let wide = |text: &str| text.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
        let user = std::env::var("USERNAME").ok()?;
        let suffix: String = user.bytes().map(|byte| format!("{byte:02x}")).collect();
        let name = wide(&format!(r"\\.\pipe\RustyRecaller-IDE-v1-{suffix}"));
        let sddl = wide("D:P(A;;GA;;;OW)");
        let mut descriptor = null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut descriptor,
                null_mut(),
            )
        } == 0
        {
            return None;
        }
        let attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        let handle = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                64,
                4096,
                0,
                &attributes,
            )
        };
        unsafe { LocalFree(descriptor) };
        (handle != INVALID_HANDLE_VALUE).then(|| Self {
            handle,
            connected: None,
            buffer: Vec::new(),
        })
    }

    pub fn poll(&mut self) -> Option<WorkspaceUpdate> {
        if self.connected.is_none() {
            let connected = unsafe {
                ConnectNamedPipe(self.handle, null_mut()) != 0
                    || GetLastError() == ERROR_PIPE_CONNECTED
            };
            if !connected {
                return None;
            }
            self.connected = Some(Instant::now());
        }
        if self
            .connected
            .is_some_and(|since| since.elapsed().as_secs() >= 2)
        {
            self.disconnect();
            return None;
        }
        let mut chunk = [0u8; 65536];
        let mut length = 0;
        let read = unsafe {
            ReadFile(
                self.handle,
                chunk.as_mut_ptr(),
                chunk.len() as u32,
                &mut length,
                null_mut(),
            )
        };
        if read == 0 {
            if unsafe { GetLastError() } != ERROR_NO_DATA {
                self.disconnect();
            }
            return None;
        }
        self.buffer.extend_from_slice(&chunk[..length as usize]);
        let event = if self.buffer.len() > 65536 {
            None
        } else if let Some(bytes) = self.buffer.strip_suffix(b"\n") {
            serde_json::from_slice(bytes).ok()
        } else {
            return None;
        };
        let mut written = 0;
        let reply = b"repository-interval\n";
        unsafe {
            WriteFile(
                self.handle,
                reply.as_ptr(),
                reply.len() as u32,
                &mut written,
                null_mut(),
            )
        };
        self.disconnect();
        event
    }

    fn disconnect(&mut self) {
        unsafe { DisconnectNamedPipe(self.handle) };
        self.connected = None;
        self.buffer.clear();
    }
}

impl Drop for IdePipe {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.handle) };
    }
}

impl WorkspaceUpdate {
    pub fn file_event(&self, collect_git: bool) -> Option<Value> {
        let relative_path = self.relative_path.as_ref()?;
        if relative_path.is_empty()
            || relative_path.contains(['\\', ':', '\0'])
            || !Path::new(relative_path)
                .components()
                .all(|part| matches!(part, Component::Normal(_)))
        {
            return None;
        }
        Some(json!({
            "type": "ide.file_activated",
            "schemaVersion": 1,
            "eventId": uuid::Uuid::new_v4().to_string(),
            "occurredAt": chrono::Utc::now(),
            "payload": {
                "relativePath": relative_path,
                "workspace": self.workspace,
                "workTarget": self.work_target,
                "repository": if collect_git { self.repository.as_deref() } else { None },
                "branch": if collect_git { self.branch.as_deref() } else { None },
                "detachedHead": collect_git && self.detached_head == Some(true),
            },
        }))
    }
}
