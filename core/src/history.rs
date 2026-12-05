use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension, Result};
use serde::{Deserialize, Serialize};
pub type StorageResult<T> = rusqlite::Result<T>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Change {
    Add {
        event_id: String,
        ciphertext: String,
    },
    Delete {
        event_id: String,
    },
    Expire {
        event_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    pub operation_id: String,
    #[serde(flatten)]
    pub change: Change,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub changes: Vec<Change>,
    pub next_cursor: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSummary {
    pub id: String,
    pub ciphertext: String,
}

pub struct History(Connection);

impl History {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let connection = Connection::open(path)?;
        connection.execute_batch(
            "CREATE TABLE IF NOT EXISTS events (
                event_id TEXT PRIMARY KEY,
                ciphertext TEXT
            );
            CREATE TABLE IF NOT EXISTS outbox (
                sequence INTEGER PRIMARY KEY,
                operation_id TEXT UNIQUE NOT NULL,
                event_id TEXT NOT NULL,
                ciphertext TEXT
            );
            CREATE TABLE IF NOT EXISTS sync_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                cursor TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS collection_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                ciphertext TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS summaries (
                id TEXT PRIMARY KEY,
                ciphertext TEXT NOT NULL
            );",
        )?;
        Ok(Self(connection))
    }

    pub fn collection_settings(&self) -> Result<Option<String>> {
        self.0
            .query_row(
                "SELECT ciphertext FROM collection_settings WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .optional()
    }

    pub fn set_collection_settings(&mut self, ciphertext: &str) -> Result<()> {
        self.0.execute(
            "INSERT INTO collection_settings (id, ciphertext) VALUES (1, ?1)
             ON CONFLICT(id) DO UPDATE SET ciphertext = excluded.ciphertext",
            [ciphertext],
        )?;
        Ok(())
    }

    pub fn summaries(&self) -> Result<Vec<StoredSummary>> {
        let mut query = self
            .0
            .prepare("SELECT id, ciphertext FROM summaries ORDER BY rowid DESC")?;
        let rows = query.query_map([], |row| {
            Ok(StoredSummary {
                id: row.get(0)?,
                ciphertext: row.get(1)?,
            })
        })?;
        rows.collect()
    }

    pub fn save_summary(&mut self, summary: &StoredSummary) -> Result<()> {
        self.0.execute(
            "INSERT INTO summaries (id, ciphertext) VALUES (?1, ?2)",
            params![summary.id, summary.ciphertext],
        )?;
        Ok(())
    }

    pub fn delete_summary(&mut self, id: &str) -> Result<()> {
        self.0
            .execute("DELETE FROM summaries WHERE id = ?1", [id])?;
        Ok(())
    }

    pub fn enqueue(&mut self, operation: &Operation) -> Result<()> {
        self.enqueue_batch(std::slice::from_ref(operation))
    }

    pub fn enqueue_batch(&mut self, operations: &[Operation]) -> Result<()> {
        let transaction = self.0.transaction()?;
        for operation in operations {
            let (event_id, ciphertext) = match &operation.change {
                Change::Add {
                    event_id,
                    ciphertext,
                } => (event_id, Some(ciphertext.as_str())),
                Change::Delete { event_id } => (event_id, None),
                Change::Expire { .. } => return Err(rusqlite::Error::InvalidQuery),
            };
            apply_change(&transaction, &operation.change)?;
            transaction.execute(
                "INSERT INTO outbox (operation_id, event_id, ciphertext) VALUES (?1, ?2, ?3)",
                params![operation.operation_id, event_id, ciphertext],
            )?;
        }
        transaction.commit()
    }

    pub fn pending(&self, limit: u32) -> Result<Vec<Operation>> {
        let mut query = self.0.prepare(
            "SELECT operation_id, event_id, ciphertext FROM outbox ORDER BY sequence LIMIT ?1",
        )?;
        let rows = query.query_map([limit], |row| {
            let event_id = row.get(1)?;
            let change = match row.get(2)? {
                Some(ciphertext) => Change::Add {
                    event_id,
                    ciphertext,
                },
                None => Change::Delete { event_id },
            };
            Ok(Operation {
                operation_id: row.get(0)?,
                change,
            })
        })?;
        rows.collect()
    }

    pub fn acknowledge(&mut self, operation_ids: &[String]) -> Result<()> {
        let transaction = self.0.transaction()?;
        {
            let mut delete = transaction.prepare("DELETE FROM outbox WHERE operation_id = ?1")?;
            for id in operation_ids {
                delete.execute([id])?;
            }
        }
        transaction.commit()
    }

    pub fn cursor(&self) -> Result<Option<String>> {
        self.0
            .query_row("SELECT cursor FROM sync_state WHERE id = 1", [], |row| {
                row.get(0)
            })
            .optional()
    }

    pub fn apply(&mut self, page: &Page) -> Result<()> {
        let transaction = self.0.transaction()?;
        for change in &page.changes {
            apply_change(&transaction, change)?;
            if let Change::Delete { event_id } | Change::Expire { event_id } = change {
                // An old queued add must never resurrect a retired event on the server.
                transaction.execute(
                    "DELETE FROM outbox WHERE event_id = ?1 AND ciphertext IS NOT NULL",
                    [event_id],
                )?;
            }
        }
        transaction.execute(
            "INSERT INTO sync_state (id, cursor) VALUES (1, ?1)
             ON CONFLICT(id) DO UPDATE SET cursor = excluded.cursor",
            [&page.next_cursor],
        )?;
        transaction.commit()
    }

    pub fn events(&self) -> Result<Vec<Change>> {
        let mut query = self
            .0
            .prepare("SELECT event_id, ciphertext FROM events WHERE ciphertext IS NOT NULL")?;
        let rows = query.query_map([], |row| {
            Ok(Change::Add {
                event_id: row.get(0)?,
                ciphertext: row.get(1)?,
            })
        })?;
        rows.collect()
    }
}

fn apply_change(connection: &Connection, change: &Change) -> Result<()> {
    match change {
        Change::Add {
            event_id,
            ciphertext,
        } => {
            connection.execute(
                "INSERT INTO events (event_id, ciphertext) VALUES (?1, ?2)
                 ON CONFLICT(event_id) DO NOTHING",
                params![event_id, ciphertext],
            )?;
        }
        Change::Delete { event_id } => {
            connection.execute(
                "INSERT INTO events (event_id, ciphertext) VALUES (?1, NULL)
                 ON CONFLICT(event_id) DO UPDATE SET ciphertext = NULL",
                [event_id],
            )?;
        }
        Change::Expire { .. } => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_summaries_stay_out_of_the_sync_queue() -> Result<()> {
        let mut history = History::open(":memory:")?;
        history.save_summary(&StoredSummary {
            id: "summary".into(),
            ciphertext: "encrypted".into(),
        })?;
        let summaries = history.summaries()?;
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].ciphertext, "encrypted");
        assert!(history.pending(200)?.is_empty());
        history.delete_summary("summary")?;
        assert!(history.summaries()?.is_empty());
        Ok(())
    }

    #[test]
    fn saves_collection_settings_without_creating_sync_work() -> Result<()> {
        let mut history = History::open(":memory:")?;
        assert_eq!(history.collection_settings()?, None);
        history.set_collection_settings("first")?;
        history.set_collection_settings("second")?;
        assert_eq!(history.collection_settings()?.as_deref(), Some("second"));
        assert!(history.pending(200)?.is_empty());
        Ok(())
    }

    #[test]
    fn failed_outbox_insert_rolls_back_the_local_change() -> Result<()> {
        let mut history = History::open(":memory:")?;
        let initial = Change::Add {
            event_id: "first".into(),
            ciphertext: "encrypted".into(),
        };
        history.enqueue(&Operation {
            operation_id: "same".into(),
            change: initial.clone(),
        })?;
        let second = Operation {
            operation_id: "same".into(),
            change: Change::Delete {
                event_id: "first".into(),
            },
        };
        assert!(history.enqueue(&second).is_err());
        assert_eq!(history.events()?, vec![initial]);
        assert_eq!(history.pending(10)?.len(), 1);
        Ok(())
    }

    #[test]
    fn expiry_preserves_local_history_and_explicit_delete_prevents_resurrection() -> Result<()> {
        let mut history = History::open(":memory:")?;
        let event_id = "event".to_string();
        let change = Change::Add {
            event_id: event_id.clone(),
            ciphertext: "encrypted".into(),
        };
        let operation = Operation {
            operation_id: "operation".into(),
            change: change.clone(),
        };
        history.enqueue(&operation)?;
        assert_eq!(history.pending(200)?, vec![operation]);
        history.apply(&Page {
            changes: vec![Change::Expire {
                event_id: event_id.clone(),
            }],
            next_cursor: "expired".into(),
        })?;
        assert!(history.pending(200)?.is_empty());
        assert_eq!(history.events()?, vec![change.clone()]);
        history.apply(&Page {
            changes: vec![Change::Delete { event_id }, change],
            next_cursor: "deleted".into(),
        })?;
        assert!(history.events()?.is_empty());
        assert_eq!(history.cursor()?.as_deref(), Some("deleted"));
        Ok(())
    }
}
