use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RepositoryContext {
    repository: String,
    branch: Option<String>,
    #[serde(default)]
    detached_head: bool,
}

struct Observation {
    source: Uuid,
    window: usize,
    context: RepositoryContext,
    start: DateTime<Utc>,
    last_seen: DateTime<Utc>,
}

#[derive(Default)]
pub struct ActiveRepository(Option<Observation>);

impl ActiveRepository {
    pub fn update(
        &mut self,
        source: Uuid,
        window: Option<usize>,
        context: Option<RepositoryContext>,
        now: DateTime<Utc>,
    ) -> Option<Value> {
        if let Some((window, context)) = window
            .zip(context)
            .filter(|(_, context)| !context.repository.trim().is_empty())
        {
            if let Some(current) = &mut self.0 {
                if current.source == source
                    && current.window == window
                    && current.context == context
                {
                    current.last_seen = now;
                    return None;
                }
            }
            let event = self.close(now);
            self.0 = Some(Observation {
                source,
                window,
                context,
                start: now,
                last_seen: now,
            });
            event
        } else if self
            .0
            .as_ref()
            .is_some_and(|current| current.source == source)
        {
            self.close(now)
        } else {
            None
        }
    }

    pub fn tick(&mut self, window: Option<usize>, now: DateTime<Utc>) -> Option<Value> {
        let current = self.0.as_mut()?;
        let expires = current.last_seen + chrono::TimeDelta::seconds(12);
        if window != Some(current.window) || now >= expires {
            return self.close(now.min(expires));
        }
        if now - current.start >= chrono::TimeDelta::seconds(30) {
            return Self::event(current, now);
        }
        None
    }

    pub fn close(&mut self, now: DateTime<Utc>) -> Option<Value> {
        Self::event(&mut self.0.take()?, now)
    }

    fn event(current: &mut Observation, now: DateTime<Utc>) -> Option<Value> {
        if now <= current.start {
            return None;
        }
        let start = std::mem::replace(&mut current.start, now);
        Some(json!({
            "schemaVersion": 1,
            "eventId": Uuid::new_v4(),
            "type": "ide.repository_interval",
            "occurredAt": start,
            "payload": {
                "repository": current.context.repository,
                "branch": current.context.branch,
                "detachedHead": current.context.detached_head,
                "workTarget": "Local",
                "endedAt": now,
            },
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeDelta;

    fn context(repository: &str, branch: &str) -> Option<RepositoryContext> {
        Some(RepositoryContext {
            repository: repository.into(),
            branch: Some(branch.into()),
            detached_head: false,
        })
    }

    #[test]
    fn records_switches_and_ignores_background_updates() {
        let start = Utc::now();
        let at = |seconds| start + TimeDelta::seconds(seconds);
        let mut tracker = ActiveRepository::default();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        assert!(tracker
            .update(first, Some(1), context("Alpha", "main"), start)
            .is_none());
        assert!(tracker.update(second, None, None, at(1)).is_none());
        let branch = tracker
            .update(first, Some(1), context("Alpha", "feature"), at(2))
            .unwrap();
        assert_eq!(branch["payload"]["branch"], "main");
        let switched = tracker.tick(Some(2), at(3)).unwrap();
        assert_eq!(switched["payload"]["repository"], "Alpha");
        assert_eq!(switched["payload"]["branch"], "feature");
        assert_eq!(switched["payload"]["endedAt"], json!(at(3)));
        assert!(tracker
            .update(second, Some(2), context("Beta", "main"), at(4))
            .is_none());
        assert_eq!(
            tracker.close(at(5)).unwrap()["payload"]["repository"],
            "Beta"
        );
    }

    #[test]
    fn checkpoints_live_observations_and_expires_stale_ones() {
        let start = Utc::now();
        let at = |seconds| start + TimeDelta::seconds(seconds);
        let mut tracker = ActiveRepository::default();
        let source = Uuid::new_v4();
        for seconds in (0..=30).step_by(5) {
            assert!(tracker
                .update(source, Some(1), context("Alpha", "main"), at(seconds))
                .is_none());
        }
        let checkpoint = tracker.tick(Some(1), at(30)).unwrap();
        assert_eq!(checkpoint["occurredAt"], json!(start));
        assert_eq!(checkpoint["payload"]["endedAt"], json!(at(30)));
        let stale = tracker.tick(Some(1), at(50)).unwrap();
        assert_eq!(stale["occurredAt"], json!(at(30)));
        assert_eq!(stale["payload"]["endedAt"], json!(at(42)));
        assert!(tracker.tick(Some(1), at(51)).is_none());
    }
}
