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
    branch_interval: Option<(String, DateTime<Utc>)>,
}

impl Repository {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            ..Self::default()
        }
    }

    fn name(&self) -> std::borrow::Cow<'_, str> {
        self.path
            .file_name()
            .unwrap_or(self.path.as_os_str())
            .to_string_lossy()
    }

    pub fn close_branch_interval(&mut self, now: DateTime<Utc>) -> Option<Value> {
        let (branch, start) = self.branch_interval.take()?;
        (now > start).then(|| {
            event(
                "git.branch_interval",
                start,
                json!({
                    "repository": self.name(), "branch": branch, "endedAt": now,
                    "detachedHead": branch == "detached HEAD",
                }),
            )
        })
    }

    pub fn poll(&mut self, now: DateTime<Utc>) -> Vec<Value> {
        let head = text(&self.path, &["rev-parse", "--verify", "HEAD"]);
        let Some(branch) = text(&self.path, &["symbolic-ref", "--quiet", "--short", "HEAD"])
            .or_else(|| head.as_ref().map(|_| "detached HEAD".into()))
        else {
            return self.close_branch_interval(now).into_iter().collect();
        };
        let mut events = Vec::new();
        if self
            .branch_interval
            .as_ref()
            .is_none_or(|(current, start)| {
                current != &branch || now.signed_duration_since(*start).num_seconds() >= 30
            })
        {
            events.extend(self.close_branch_interval(now));
            self.branch_interval = Some((branch.clone(), now));
        }
        let repository = self.name();
        match (&self.branch, &self.head, &head) {
            (Some(previous), _, _) if previous != &branch => {
                events.push(event(
                    "git.branch_switched",
                    now,
                    json!({
                        "repository": repository, "previousBranch": previous, "branch": branch,
                    }),
                ));
            }
            (Some(_), Some(previous), Some(head)) if previous != head => {
                if git(&self.path, &["merge-base", "--is-ancestor", previous, head]).is_some() {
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
        self.head = head;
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
        let start = Utc::now();
        assert!(repo.poll(start).is_empty());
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
        let events = repo.poll(start + chrono::Duration::seconds(1));
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0]["payload"]["files"],
            json!([{"relativePath":"demo.txt","added":1,"deleted":0}])
        );
        assert!(!events[0].to_string().contains("private text"));
        run(&["switch", "-c", "feature"]);
        let switched = start + chrono::Duration::seconds(2);
        let events = repo.poll(switched);
        assert_eq!(events[0]["type"], "git.branch_interval");
        assert_eq!(events[0]["occurredAt"], json!(start));
        assert_eq!(events[0]["payload"]["branch"], "main");
        assert_eq!(events[0]["payload"]["endedAt"], json!(switched));
        assert_eq!(events[1]["type"], "git.branch_switched");
        assert_eq!(events[1]["payload"]["branch"], "feature");
        let checkpoint = switched + chrono::Duration::seconds(30);
        let events = repo.poll(checkpoint);
        assert_eq!(events[0]["occurredAt"], json!(switched));
        assert_eq!(events[0]["payload"]["endedAt"], json!(checkpoint));
        run(&["switch", "main"]);
        let returned = checkpoint + chrono::Duration::seconds(1);
        let events = repo.poll(returned);
        assert_eq!(events[0]["occurredAt"], json!(checkpoint));
        assert_eq!(events[0]["payload"]["branch"], "feature");
        assert_eq!(events[1]["payload"]["branch"], "main");
        let stopped = returned + chrono::Duration::seconds(1);
        let closed = repo.close_branch_interval(stopped).unwrap();
        assert_eq!(closed["occurredAt"], json!(returned));
        assert_eq!(closed["payload"]["branch"], "main");
        assert!(repo.close_branch_interval(stopped).is_none());
        std::fs::remove_dir_all(path)
    }
}
