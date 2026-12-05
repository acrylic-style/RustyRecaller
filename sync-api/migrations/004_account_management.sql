ALTER TABLE devices ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE login_challenges
  ADD COLUMN purpose text NOT NULL DEFAULT 'login'
  CHECK (purpose IN ('login', 'change_password', 'delete_account')),
  ADD COLUMN device_token_hash text REFERENCES devices (token_hash) ON DELETE CASCADE;
