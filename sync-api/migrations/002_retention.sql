CREATE INDEX sync_events_retention ON sync_events (received_at, account_id) WHERE kind = 'add';
