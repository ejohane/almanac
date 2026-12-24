-- Raw material. Sessions are evidence, artifacts are kept whole, corrections are the owner's fixes.
CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('session','artifact','correction')),
  title TEXT NOT NULL,
  written_by TEXT NOT NULL CHECK (written_by IN ('owner','agent','other','mixed')),
  agent TEXT NOT NULL,              -- which agent the material came through
  description TEXT NOT NULL DEFAULT '',
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- artifacts
  filename TEXT,
  mime TEXT,
  size INTEGER,
  sha256 TEXT,
  origin_url TEXT,
  blob_key TEXT,                    -- the untouched original
  text_key TEXT,                    -- searchable text companion
  preview_key TEXT,                 -- small JPEG for images
  text_state TEXT NOT NULL DEFAULT 'ready' CHECK (text_state IN ('ready','waiting','failed')),
  text_note TEXT,
  text_attempts INTEGER NOT NULL DEFAULT 0,
  text_after TEXT,
  -- corrections
  entry_id TEXT,
  -- dream cycle progress: a turn number for sessions, a character offset for artifacts
  dream_state TEXT NOT NULL DEFAULT 'waiting' CHECK (dream_state IN ('waiting','done','failed')),
  dreamed_to INTEGER NOT NULL DEFAULT 0,
  dream_attempts INTEGER NOT NULL DEFAULT 0,
  dream_error TEXT,
  forgotten_at TEXT
);
CREATE INDEX sources_recent ON sources (updated_at);
CREATE INDEX sources_dream ON sources (dream_state, updated_at);
CREATE INDEX sources_text ON sources (text_state);
CREATE INDEX sources_sha ON sources (sha256);
CREATE INDEX sources_entry ON sources (entry_id);

CREATE TABLE turns (
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  speaker TEXT NOT NULL CHECK (speaker IN ('owner','agent')),
  text TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (source_id, seq)
);

-- The distilled layer. owner_text is the owner's own words and is never changed by the dream cycle.
CREATE TABLE entries (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  title_key TEXT NOT NULL,
  category TEXT NOT NULL,
  summary TEXT NOT NULL,
  body TEXT NOT NULL,
  owner_text TEXT,
  owner_text_at TEXT,
  owner_text_agent TEXT,
  aliases TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
  merged_into TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX entries_title ON entries (title_key);
CREATE INDEX entries_recent ON entries (status, updated_at);

CREATE TABLE entry_revisions (
  entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  body TEXT NOT NULL,
  owner_text TEXT,
  changed_by TEXT NOT NULL CHECK (changed_by IN ('dream','owner')),
  run_id TEXT,
  reason TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (entry_id, revision)
);
CREATE TABLE entry_sources (
  entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  PRIMARY KEY (entry_id, source_id)
);
CREATE INDEX entry_sources_source ON entry_sources (source_id);
CREATE TABLE entry_links (
  from_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  to_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  relation TEXT NOT NULL,
  PRIMARY KEY (from_id, to_id)
);
CREATE INDEX entry_links_to ON entry_links (to_id);

-- Searchable pieces of every document. The embedding is kept here only until the vector index has caught up.
CREATE TABLE passages (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  doc_id TEXT NOT NULL,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('entry','session','artifact','correction')),
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  indexed_at TEXT,
  embedding BLOB
);
CREATE INDEX passages_doc ON passages (doc_id);
CREATE INDEX passages_unindexed ON passages (indexed_at) WHERE indexed_at IS NULL;
CREATE INDEX passages_fresh ON passages (indexed_at) WHERE embedding IS NOT NULL;
-- Passages that are gone but may still be in the vector index.
CREATE TABLE dropped_passages (id TEXT PRIMARY KEY);
CREATE VIRTUAL TABLE passages_fts USING fts5(title, text, content='passages', content_rowid='n', tokenize='porter unicode61');
CREATE TRIGGER passages_ai AFTER INSERT ON passages BEGIN
  INSERT INTO passages_fts(rowid, title, text) VALUES (new.n, new.title, new.text);
END;
CREATE TRIGGER passages_ad AFTER DELETE ON passages BEGIN
  INSERT INTO passages_fts(passages_fts, rowid, title, text) VALUES ('delete', old.n, old.title, old.text);
  INSERT OR IGNORE INTO dropped_passages (id) VALUES (old.id);
END;

CREATE TABLE dream_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  sources INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  retired INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  error TEXT
);
CREATE TABLE model_calls (
  at TEXT NOT NULL,
  purpose TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd REAL NOT NULL
);
CREATE INDEX model_calls_at ON model_calls (at);

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- One-purpose links (upload, download, owner setup). Only a hash of each link's token is stored.
CREATE TABLE tickets (
  token_hash TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  data TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
-- Access tokens for agents that cannot do an OAuth sign-in. Only hashes are stored.
CREATE TABLE access_tokens (
  token_hash TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE TABLE login_failures (client TEXT NOT NULL, at TEXT NOT NULL);
CREATE INDEX login_failures_client ON login_failures (client, at);
