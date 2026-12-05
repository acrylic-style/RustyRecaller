CREATE TABLE accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  handle text UNIQUE NOT NULL CHECK (handle ~ '^[a-z0-9_]{1,32}$'),
  auth_record text NOT NULL,
  wrapped_key text NOT NULL,
  sequence bigint NOT NULL DEFAULT 0
);

CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
  token_hash text UNIQUE NOT NULL,
  revoked_at timestamptz
);

CREATE TABLE sync_events (
  account_id uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
  event_id uuid NOT NULL,
  sequence bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('add', 'delete', 'expire')),
  ciphertext text,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, event_id),
  UNIQUE (account_id, sequence),
  CHECK ((kind = 'add') = (ciphertext IS NOT NULL))
);

CREATE TABLE sync_operations (
  account_id uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
  operation_id uuid NOT NULL,
  digest text NOT NULL,
  PRIMARY KEY (account_id, operation_id)
);
