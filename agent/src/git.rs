use std::{
    path::{Path, PathBuf},
    process::Command,
};

use chrono::{DateTime, Utc};
use serde_json::{json, Value};

#[derive(Default)]
pub struct Repository {
    path: PathBuf,
    branch: Option<String>,
    head: Option<String>,
}

impl Repository {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            ..Self::default()
        }
    }

    pub fn poll(&mut self, now: DateTime<Utc>) -> Vec<Value> {
        let Some(head) = text(&self.path, &["rev-parse", "--verify", "HEAD"]) else {
            return Vec::new();
        };
        let branch = text(&self.path, &["symbolic-ref", "--quiet", "--short", "HEAD"])
            .unwrap_or_else(|| "detached HEAD".into());
        let mut events = Vec::new();
        let repository = self
            .path
            .file_name()
            .unwrap_or(self.path.as_os_str())
            .to_string_lossy();
        match (&self.branch, &self.head) {
            (Some(previous), _) if previous != &branch => {
                events.push(event(
                    "git.branch_switched",
                    now,
                    json!({
                        "repository": repository, "previousBranch": previous, "branch": branch,
                    }),
                ));
            }
            (Some(_), Some(previous)) if previous != &head => {
                if git(
                    &self.path,
                    &["merge-base", "--is-ancestor", previous, &head],
                )
                .is_some()
                {
                    let range = format!("{previous}..{head}");
                    let Some(commits) = text(
                        &self.path,
                        &["rev-list", "--first-parent", "--reverse", &range],
                    ) else {
                        return events;
                    };
                    for commit in commits.lines() {
                        if let Some((time, files)) = commit_summary(&self.path, commit) {
                            events.push(event("git.commit", time, json!({
                                "repository": repository, "branch": branch, "commit": commit, "files": files,
                            })));
                        }
                    }
                }
            }
            _ => {}
        }
        self.branch = Some(branch);
        self.head = Some(head);
        events
    }
}

pub fn workspace_root(folder: &Path) -> Option<PathBuf> {
    if !folder.is_absolute() || !folder.is_dir() {
        return None;
    }
    let root = PathBuf::from(text(folder, &["rev-parse", "--show-toplevel"])?);
    root.is_absolute().then_some(root)
}

fn event(kind: &str, time: DateTime<Utc>, payload: Value) -> Value {
    json!({
        "type": kind, "schemaVersion": 1, "eventId": uuid::Uuid::new_v4().to_string(),
        "occurredAt": time, "payload": payload,
    })
}

fn git(path: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let mut command = Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let output = command
        .arg("--no-pager")
        .arg("-C")
        .arg(path)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(args)
        .output()
        .ok()?;
    output.status.success().then_some(output.stdout)
}

fn text(path: &Path, args: &[&str]) -> Option<String> {
    Some(String::from_utf8(git(path, args)?).ok()?.trim().to_owned())
}

fn commit_summary(path: &Path, commit: &str) -> Option<(DateTime<Utc>, Vec<Value>)> {
    let time = text(path, &["show", "-s", "--format=%cI", commit])?
        .parse()
        .ok()?;
    let counts = git(
        path,
        &[
            "diff-tree",
            "--root",
            "--first-parent",
            "-m",
            "-r",
            "--no-commit-id",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--numstat",
            "-z",
            commit,
        ],
    )?;
    let files = counts
        .split(|&byte| byte == 0)
        .filter_map(|record| {
            let mut fields = record.splitn(3, |&byte| byte == b'\t');
            let added = std::str::from_utf8(fields.next()?)
                .ok()?
                .parse::<u64>()
                .ok();
            let deleted = std::str::from_utf8(fields.next()?)
                .ok()?
                .parse::<u64>()
                .ok();
            let relative_path = String::from_utf8_lossy(fields.next()?);
            Some(json!({ "relativePath": relative_path, "added": added, "deleted": deleted }))
        })
        .collect();
    Some((time, files))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_commit_counts_without_capturing_file_contents() -> std::io::Result<()> {
        let path = std::env::temp_dir().join(format!("rustyrecaller-git-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path).unwrap();
        let run = |args: &[&str]| assert!(git(&path, args).is_some(), "{args:?}");
        run(&["init", "-b", "main"]);
        run(&[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.test",
            "commit",
            "--allow-empty",
            "-m",
            "initial",
        ]);
        let nested = path.join("src");
        std::fs::create_dir(&nested).unwrap();
        assert_eq!(
            workspace_root(&nested).unwrap().canonicalize()?,
            path.canonicalize()?
        );
        let mut repo = Repository::new(path.clone());
        assert!(repo.poll(Utc::now()).is_empty());
        std::fs::write(path.join("demo.txt"), "private text\n").unwrap();
        run(&["add", "demo.txt"]);
        run(&[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.test",
            "commit",
            "-m",
            "second",
        ]);
        let events = repo.poll(Utc::now());
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0]["payload"]["files"],
            json!([{"relativePath":"demo.txt","added":1,"deleted":0}])
        );
        assert!(!events[0].to_string().contains("private text"));
        run(&["switch", "-c", "feature"]);
        assert_eq!(repo.poll(Utc::now())[0]["payload"]["branch"], "feature");
        std::fs::remove_dir_all(path)
    }
}
