PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'user',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  config_enc TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  sync_interval_minutes INTEGER NOT NULL DEFAULT 360,
  last_sync_at TEXT,
  last_sync_status TEXT,
  last_sync_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sources_user ON sources(user_id);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'file',
  title TEXT NOT NULL,
  description TEXT,
  author TEXT,
  url TEXT,
  mime_type TEXT,
  size INTEGER,
  content TEXT,
  content_format TEXT NOT NULL DEFAULT 'text',
  language TEXT,
  published_at TEXT,
  source_created_at TEXT,
  source_updated_at TEXT,
  file_path TEXT,
  file_hash TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  UNIQUE(source_id, external_id)
);
CREATE INDEX IF NOT EXISTS idx_documents_user ON documents(user_id);
CREATE INDEX IF NOT EXISTS idx_documents_source ON documents(source_id);
CREATE INDEX IF NOT EXISTS idx_documents_dates ON documents(source_created_at, published_at);
CREATE INDEX IF NOT EXISTS idx_documents_kind ON documents(kind);

CREATE TABLE IF NOT EXISTS document_tags (
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (document_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_document_tags_tag ON document_tags(tag);

CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
  doc_id UNINDEXED,
  title,
  body,
  tags,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS sync_jobs (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  stats TEXT,
  error TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sync_jobs_source ON sync_jobs(source_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_providers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key_enc TEXT NOT NULL,
  model TEXT NOT NULL,
  temperature REAL NOT NULL DEFAULT 0.3,
  max_tokens INTEGER NOT NULL DEFAULT 4096,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_providers_user ON ai_providers(user_id);

CREATE TABLE IF NOT EXISTS chat_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '新会话',
  provider_id TEXT,
  scope TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_user ON chat_sessions(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  citations TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, created_at);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_credentials (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  scopes TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_credentials_user ON api_credentials(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS oauth_access_tokens (
  id TEXT PRIMARY KEY,
  credential_id TEXT NOT NULL REFERENCES api_credentials(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_access_tokens_credential ON oauth_access_tokens(credential_id);

CREATE TABLE IF NOT EXISTS idempotency_records (
  credential_id TEXT NOT NULL REFERENCES api_credentials(id) ON DELETE CASCADE,
  route TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (credential_id, route, idempotency_key)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  credential_id TEXT,
  channel TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS folder_cache_state (source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS folder_counts (
 source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
 path TEXT NOT NULL, parent TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(source_id,path)
);
CREATE INDEX IF NOT EXISTS idx_folder_parent ON folder_counts(source_id,parent);
CREATE TRIGGER IF NOT EXISTS folders_insert AFTER INSERT ON documents BEGIN
 INSERT INTO folder_cache_state VALUES(NEW.source_id) ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER IF NOT EXISTS folders_update AFTER UPDATE ON documents BEGIN
 INSERT INTO folder_cache_state VALUES(NEW.source_id) ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER IF NOT EXISTS folders_delete AFTER DELETE ON documents BEGIN
 INSERT INTO folder_cache_state SELECT OLD.source_id WHERE EXISTS(SELECT 1 FROM sources WHERE id=OLD.source_id) ON CONFLICT DO NOTHING;
END;
CREATE TABLE IF NOT EXISTS sync_items (
 job_id TEXT NOT NULL REFERENCES sync_jobs(id) ON DELETE CASCADE,
 external_id TEXT NOT NULL, title TEXT NOT NULL, action TEXT NOT NULL, error TEXT,
 PRIMARY KEY(job_id, external_id)
);

CREATE TABLE IF NOT EXISTS folder_cache_ready (source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE);

CREATE TABLE IF NOT EXISTS ai_provider_keys (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES ai_providers(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  api_key_enc TEXT NOT NULL,
  base_url TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  cooldown_until TEXT,
  last_error TEXT,
  last_error_status INTEGER,
  last_used_at TEXT,
  last_ok_at TEXT,
  last_probe_at TEXT,
  request_count INTEGER NOT NULL DEFAULT 0,
  success_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_provider_keys_provider ON ai_provider_keys(provider_id, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_ai_provider_keys_user ON ai_provider_keys(user_id);

CREATE TABLE IF NOT EXISTS ai_model_mappings (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_provider_id TEXT NOT NULL,
  from_model TEXT NOT NULL,
  to_provider_id TEXT NOT NULL,
  to_model TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(user_id, from_provider_id, from_model, to_provider_id)
);
CREATE INDEX IF NOT EXISTS idx_ai_model_mappings_user ON ai_model_mappings(user_id);

CREATE TABLE IF NOT EXISTS ai_route_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT,
  scope TEXT NOT NULL,
  reason TEXT NOT NULL,
  from_provider_id TEXT,
  from_provider_name TEXT,
  from_key_id TEXT,
  from_key_prefix TEXT,
  from_model TEXT,
  to_provider_id TEXT,
  to_provider_name TEXT,
  to_key_id TEXT,
  to_key_prefix TEXT,
  to_model TEXT,
  status TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_route_logs_user ON ai_route_logs(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS document_assets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  source_url TEXT NOT NULL,
  page_index INTEGER,
  file_name TEXT,
  mime_type TEXT,
  size INTEGER,
  sha256 TEXT,
  status TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(document_id, kind, source_url)
);
CREATE INDEX IF NOT EXISTS idx_document_assets_source_status ON document_assets(source_id, status);
CREATE INDEX IF NOT EXISTS idx_document_assets_document ON document_assets(document_id, kind);
CREATE INDEX IF NOT EXISTS idx_document_assets_file ON document_assets(source_id, file_name);
