-- document-browser catalog schema.
--
-- Metadata only: the bucket stays the single source of truth and no document
-- contents, page text or extracted copies are stored here. Every object-shaped
-- value is derived from the S3 listing so a resync can always repair a row.
--
-- D1 enables foreign keys by default; the Worker also guards every read with the
-- exclusion rules so an object hidden by policy cannot be enumerated or fetched.

CREATE TABLE correspondents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE document_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL UNIQUE,
  parent_id INTEGER REFERENCES tags(id) ON DELETE SET NULL,
  color TEXT,
  description TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX tags_parent_idx ON tags(parent_id);

CREATE TABLE documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket TEXT NOT NULL,
  object_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  filename_norm TEXT NOT NULL,
  object_key_norm TEXT NOT NULL,
  folder TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL,
  extension TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  etag TEXT NOT NULL,
  s3_last_modified TEXT,
  doc_date TEXT,
  correspondent_id INTEGER REFERENCES correspondents(id) ON DELETE SET NULL,
  document_type_id INTEGER REFERENCES document_types(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'catalogued' CHECK (status IN ('catalogued', 'missing')),
  reviewed_at TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  updated_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (bucket, object_key)
);

CREATE INDEX documents_obj_key_norm_idx ON documents(object_key_norm);
CREATE INDEX documents_filename_norm_idx ON documents(filename_norm);
CREATE INDEX documents_s3_modified_idx ON documents(s3_last_modified);
CREATE INDEX documents_doc_date_idx ON documents(doc_date);
CREATE INDEX documents_size_idx ON documents(size_bytes);
CREATE INDEX documents_folder_idx ON documents(folder);
CREATE INDEX documents_correspondent_idx ON documents(correspondent_id);
CREATE INDEX documents_type_idx ON documents(document_type_id);
CREATE INDEX documents_status_idx ON documents(status, id);

CREATE TABLE document_tags (
  document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (document_id, tag_id)
);

CREATE INDEX document_tags_tag_idx ON document_tags(tag_id, document_id);

CREATE TABLE notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  body_norm TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX notes_document_idx ON notes(document_id);

CREATE TABLE saved_searches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  filter_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Sensitive prefixes. Defaults match the archive's known internals: repository
-- metadata and a private-keys prefix. Patterns are matched case-insensitively
-- against the normalized object key.
CREATE TABLE exclusion_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('prefix', 'segment', 'suffix')),
  pattern TEXT NOT NULL,
  pattern_norm TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (kind, pattern_norm)
);

INSERT INTO exclusion_rules (kind, pattern, pattern_norm, note) VALUES
  ('segment', '.git', '.git', 'Version-control metadata from uploaded folders'),
  ('prefix', 'keys/', 'keys/', 'Private keys and certificates');

CREATE TABLE sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'completed', 'failed')),
  cursor TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  objects_seen INTEGER NOT NULL DEFAULT 0,
  objects_excluded INTEGER NOT NULL DEFAULT 0,
  objects_inserted INTEGER NOT NULL DEFAULT 0,
  objects_updated INTEGER NOT NULL DEFAULT 0,
  objects_missing INTEGER NOT NULL DEFAULT 0,
  pages_completed INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  finished_at TEXT,
  error TEXT,
  db_size_bytes INTEGER
);

INSERT INTO sync_state (id) VALUES (1);
