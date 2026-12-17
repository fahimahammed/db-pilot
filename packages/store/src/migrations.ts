/** Append only. Never edit a migration that has been released. */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE servers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, host TEXT NOT NULL, port INTEGER NOT NULL,
    username TEXT NOT NULL, key_path TEXT NOT NULL, host_key TEXT NOT NULL, created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE operations (
    id TEXT PRIMARY KEY, cluster_id TEXT NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
    requested_by TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX one_active_operation ON operations (cluster_id)
    WHERE status IN ('running', 'unknown', 'needs_operator');
  CREATE TABLE operation_steps (
    operation_id TEXT NOT NULL REFERENCES operations (id) ON DELETE CASCADE,
    position INTEGER NOT NULL, key TEXT NOT NULL, status TEXT NOT NULL,
    PRIMARY KEY (operation_id, key)
  ) STRICT;
  CREATE TABLE controller_lease (
    id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, expires_at INTEGER NOT NULL
  ) STRICT;
  `,
  `
  CREATE TABLE servers_v2 (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, host TEXT NOT NULL, port INTEGER NOT NULL,
    username TEXT NOT NULL, key_path TEXT, key_sealed BLOB, host_key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    CHECK ((key_path IS NULL) <> (key_sealed IS NULL))
  ) STRICT;
  INSERT INTO servers_v2 (id, name, host, port, username, key_path, host_key, created_at)
    SELECT id, name, host, port, username, key_path, host_key, created_at FROM servers;
  DROP TABLE servers;
  ALTER TABLE servers_v2 RENAME TO servers;

  -- The data key, wrapped once by the master key and once by the recovery key.
  CREATE TABLE key_slots (
    kind TEXT PRIMARY KEY CHECK (kind IN ('master', 'recovery')), sealed BLOB NOT NULL
  ) STRICT;

  CREATE TABLE users (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    role TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'owner')),
    password_hash TEXT, totp_sealed BLOB, totp_confirmed INTEGER NOT NULL DEFAULT 0,
    totp_last_step INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE backup_codes (
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE, hash TEXT NOT NULL,
    PRIMARY KEY (user_id, hash)
  ) STRICT;
  CREATE TABLE invites (
    user_id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE sessions (
    hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    level TEXT NOT NULL CHECK (level IN ('pending', 'full')), expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX sessions_by_user ON sessions (user_id);
  CREATE TABLE api_tokens (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'owner')),
    created_at TEXT NOT NULL, expires_at INTEGER NOT NULL, last_used_at TEXT
  ) STRICT;
  CREATE INDEX api_tokens_by_user ON api_tokens (user_id);
  CREATE TABLE auth_failures (key TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
  CREATE INDEX auth_failures_by_key ON auth_failures (key, at);

  -- No foreign key: records stay when their user is removed.
  CREATE TABLE audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, actor_id TEXT,
    token_id TEXT, ip TEXT, action TEXT NOT NULL, target TEXT, result TEXT NOT NULL
  ) STRICT;
  CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_events
    BEGIN SELECT RAISE(ABORT, 'audit records cannot be changed'); END;
  CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_events
    BEGIN SELECT RAISE(ABORT, 'audit records cannot be deleted'); END;
  `,
  `
  -- What the operation was asked to do, and secrets that it needs until it succeeds.
  ALTER TABLE operations ADD COLUMN params TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE operations ADD COLUMN secret_sealed BLOB;

  CREATE TABLE clusters (
    id TEXT PRIMARY KEY, name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'deleting', 'deleted')),
    version TEXT NOT NULL, max_connections INTEGER NOT NULL, zone TEXT,
    ca_certificate TEXT NOT NULL, ca_key_sealed BLOB NOT NULL, accounts_sealed BLOB NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX one_cluster_name ON clusters (name) WHERE status <> 'deleted';
  CREATE TABLE nodes (
    id TEXT PRIMARY KEY, cluster_id TEXT NOT NULL REFERENCES clusters (id),
    server_id TEXT NOT NULL UNIQUE REFERENCES servers (id),
    address TEXT NOT NULL, public_address TEXT NOT NULL, hostname TEXT,
    certificate TEXT NOT NULL, key_sealed BLOB NOT NULL, certificate_expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX nodes_by_cluster ON nodes (cluster_id);
  CREATE TABLE db_users (
    cluster_id TEXT NOT NULL REFERENCES clusters (id), username TEXT NOT NULL,
    database TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('read', 'readWrite')),
    state TEXT NOT NULL CHECK (state IN ('saving', 'ready', 'deleting')), created_at TEXT NOT NULL,
    PRIMARY KEY (cluster_id, username)
  ) STRICT;
  CREATE TABLE access_rules (
    id TEXT PRIMARY KEY, cluster_id TEXT NOT NULL REFERENCES clusters (id),
    purpose TEXT NOT NULL CHECK (purpose IN ('database', 'ssh')),
    value TEXT NOT NULL, note TEXT NOT NULL, resolved TEXT NOT NULL, resolved_at TEXT,
    state TEXT NOT NULL CHECK (state IN ('saving', 'ready', 'deleting')), created_at TEXT NOT NULL,
    UNIQUE (cluster_id, purpose, value)
  ) STRICT;
  CREATE TABLE dns_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1), zone TEXT NOT NULL, zone_id TEXT NOT NULL, token_sealed BLOB NOT NULL
  ) STRICT;
  `,
  `
  -- One storage for each database, and one for the controller itself. They stay after a database is deleted.
  CREATE TABLE backup_settings (
    owner_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('r2', 's3')),
    endpoint TEXT NOT NULL, region TEXT NOT NULL, bucket TEXT NOT NULL, prefix TEXT NOT NULL,
    access_key_id TEXT NOT NULL UNIQUE, secrets_sealed BLOB NOT NULL,
    retention_days INTEGER NOT NULL, start_minute INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('saving', 'ready')), protected INTEGER NOT NULL DEFAULT 0,
    UNIQUE (endpoint, bucket)
  ) STRICT;
  -- What PBM does not know about a backup. The list of backups itself is in the storage.
  CREATE TABLE backups (
    cluster_id TEXT NOT NULL, name TEXT NOT NULL, label TEXT NOT NULL, keep INTEGER NOT NULL,
    requested_by TEXT NOT NULL, PRIMARY KEY (cluster_id, name)
  ) STRICT;
  CREATE TABLE restores (
    id TEXT PRIMARY KEY, source_id TEXT NOT NULL, target_id TEXT NOT NULL, wanted TEXT NOT NULL,
    drill INTEGER NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, report TEXT
  ) STRICT;
  CREATE INDEX restores_by_source ON restores (source_id);
  `,
  `
  -- Where the server stands, in the words of a person. Members in one place can fail together.
  ALTER TABLE servers ADD COLUMN location TEXT NOT NULL DEFAULT '';
  -- A number is also the name (n2) and the id in the replica set. It is never used again.
  ALTER TABLE nodes ADD COLUMN number INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE nodes ADD COLUMN state TEXT NOT NULL DEFAULT 'member' CHECK (state IN ('joining', 'member', 'removed'));
  UPDATE nodes SET state = 'joining' WHERE cluster_id IN (SELECT id FROM clusters WHERE status = 'creating');
  CREATE UNIQUE INDEX one_node_number ON nodes (cluster_id, number);
  CREATE TABLE elections (
    cluster_id TEXT NOT NULL REFERENCES clusters (id), term INTEGER NOT NULL, primary_name TEXT NOT NULL,
    at INTEGER NOT NULL, seen_at INTEGER NOT NULL, PRIMARY KEY (cluster_id, term)
  ) STRICT;
  `,
  `
  -- One row each. Secrets are sealed by the key ring.
  CREATE TABLE mail_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1), host TEXT NOT NULL, port INTEGER NOT NULL,
    security TEXT NOT NULL CHECK (security IN ('tls', 'starttls')), username TEXT NOT NULL, password_sealed BLOB,
    sender TEXT NOT NULL, recipients TEXT NOT NULL, last_error TEXT
  ) STRICT;
  CREATE TABLE heartbeat_settings (id INTEGER PRIMARY KEY CHECK (id = 1), url_sealed BLOB NOT NULL, host TEXT NOT NULL) STRICT;
  -- A problem stays open while it is seen. An event is closed when it is saved. Emails are sent from here.
  CREATE TABLE alerts (
    id INTEGER PRIMARY KEY, key TEXT NOT NULL, cluster_id TEXT, kind TEXT NOT NULL CHECK (kind IN ('problem', 'event')),
    text TEXT NOT NULL, opened_at INTEGER NOT NULL, closed_at INTEGER, sent_at INTEGER, closed_sent_at INTEGER
  ) STRICT;
  CREATE UNIQUE INDEX one_open_alert ON alerts (key) WHERE closed_at IS NULL;
  CREATE UNIQUE INDEX one_event ON alerts (key) WHERE kind = 'event';
  CREATE TABLE maintenance (
    cluster_id TEXT PRIMARY KEY REFERENCES clusters (id), weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
    hour INTEGER NOT NULL CHECK (hour BETWEEN 0 AND 23), auto INTEGER NOT NULL, allow_downtime INTEGER NOT NULL,
    not_before INTEGER, last_run_at INTEGER
  ) STRICT;
  CREATE TABLE operation_events (
    operation_id TEXT NOT NULL REFERENCES operations (id) ON DELETE CASCADE, at INTEGER NOT NULL, message TEXT NOT NULL
  ) STRICT;
  CREATE INDEX events_by_operation ON operation_events (operation_id);
  `,
];
