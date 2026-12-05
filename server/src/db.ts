import { contentFingerprint } from "./services/document-meta.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { config, dbPath } from "./config.js";

const here = path.dirname(fileURLToPath(import.meta.url));

const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");

const schemaCandidates = [
  path.join(here, "schema.sql"),
  path.join(here, "..", "src", "schema.sql"),
  path.join(process.cwd(), "src", "schema.sql"),
];
const schemaFile = schemaCandidates.find((candidate) => fs.existsSync(candidate));
if (!schemaFile) {
  throw new Error(`schema.sql not found in: ${schemaCandidates.join(", ")}`);
}
db.exec(fs.readFileSync(schemaFile, "utf8"));

function ensureColumn(table: string, column: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((item) => item.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

ensureColumn("users", "active", "INTEGER NOT NULL DEFAULT 1");
ensureColumn("ai_providers", "priority", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("ai_providers", "enabled", "INTEGER NOT NULL DEFAULT 1");
ensureColumn("ai_providers", "status", "TEXT NOT NULL DEFAULT 'active'");
ensureColumn("ai_providers", "cooldown_until", "TEXT");
ensureColumn("ai_providers", "failure_count", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("ai_providers", "last_error", "TEXT");
ensureColumn("ai_providers", "last_used_at", "TEXT");
ensureColumn("chat_messages", "route", "TEXT");
ensureColumn("chat_messages", "tool_events", "TEXT");

// Existing single-key providers become the first key of a key pool. The legacy
// api_key_enc column stays populated for older deployments and is kept in sync
// by the key management service.
{
  const migrateKeys = db.prepare(
    `INSERT INTO ai_provider_keys(id, provider_id, user_id, name, api_key_enc, base_url,
       priority, status, created_at, updated_at)
     VALUES(?, ?, ?, '默认密钥', ?, NULL, 0, 'active', ?, ?)`,
  );
  const providers = db
    .prepare("SELECT id, user_id, api_key_enc, created_at, updated_at FROM ai_providers")
    .all() as Array<{ id: string; user_id: string; api_key_enc: string; created_at: string; updated_at: string }>;
  for (const provider of providers) {
    const exists = db.prepare("SELECT 1 FROM ai_provider_keys WHERE provider_id = ? LIMIT 1").get(provider.id);
    if (!exists) {
      migrateKeys.run(
        `key_${randomUUID().replace(/-/g, "")}`,
        provider.id,
        provider.user_id,
        provider.api_key_enc,
        provider.created_at,
        provider.updated_at,
      );
    }
  }
}

db.exec("CREATE INDEX IF NOT EXISTS idx_documents_fingerprint ON documents(user_id, file_hash) WHERE deleted_at IS NULL");
if (!db.prepare("SELECT 1 FROM app_settings WHERE key = 'fingerprint_v1'").get()) {
  const update = db.prepare("UPDATE documents SET file_hash = ? WHERE id = ?");
  db.transaction(() => {
    let lastId = "";
    while (true) {
      const rows = db.prepare("SELECT id, content FROM documents WHERE id > ? ORDER BY id LIMIT 500").all(lastId) as Array<{ id: string; content: string | null }>;
      if (!rows.length) break;
      for (const row of rows) update.run(contentFingerprint(row.content), row.id);
      lastId = rows[rows.length - 1].id;
    }
    db.prepare("INSERT INTO app_settings(key,value) VALUES('fingerprint_v1','1')").run();
  })();
}
// Before the fallback chain existed, the newest provider was the default.
// Preserve that behavior once, then let the user reorder the chain explicitly.
if (!db.prepare("SELECT 1 FROM app_settings WHERE key = 'ai_priority_v1'").get()) {
  const users = db.prepare("SELECT DISTINCT user_id FROM ai_providers").all() as Array<{ user_id: string }>;
  const updatePriority = db.prepare("UPDATE ai_providers SET priority = ? WHERE id = ?");
  db.transaction(() => {
    for (const user of users) {
      const providers = db
        .prepare("SELECT id FROM ai_providers WHERE user_id = ? ORDER BY created_at DESC, rowid DESC")
        .all(user.user_id) as Array<{ id: string }>;
      providers.forEach((provider, index) => updatePriority.run(index, provider.id));
    }
    db.prepare("INSERT INTO app_settings(key,value) VALUES('ai_priority_v1','1')").run();
  })();
}

// Existing installations retain their users and never become eligible for bootstrap.
db.prepare("INSERT OR IGNORE INTO app_settings(key,value) SELECT 'admin_initialized','1' WHERE EXISTS (SELECT 1 FROM users)").run();
export { db };

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

/** Run a set of statements in a single transaction. */
export function tx<T>(fn: () => T): T {
  return db.transaction(fn)();
}

export function getSetting(key: string): string | null {
  const row = db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  db.prepare(
    "INSERT INTO app_settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

export const paths = {
  dataDir: config.dataDir,
  dbPath,
};
