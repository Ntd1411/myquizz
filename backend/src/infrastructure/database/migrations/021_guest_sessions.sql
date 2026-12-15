CREATE TABLE IF NOT EXISTS guest_sessions (
  guest_id uuid PRIMARY KEY,
  token_hash varchar(64) NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz DEFAULT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS guest_sessions_expires_idx ON guest_sessions (expires_at);
