import type { AiProviderKeyRow, AiProviderRow } from "../types.js";
import { db, newId, nowIso } from "../db.js";
import { decryptJson, encryptJson, maskSecret } from "../crypto.js";
import { badRequest, notFound } from "../util.js";

export type KeyStatus = "active" | "cooldown" | "invalid" | "disabled";

export interface PublicProviderKey {
  id: string;
  name: string;
  baseUrl: string | null;
  priority: number;
  status: KeyStatus;
  cooldownUntil: string | null;
  lastError: string | null;
  lastErrorStatus: number | null;
  lastUsedAt: string | null;
  lastOkAt: string | null;
  lastProbeAt: string | null;
  requestCount: number;
  successCount: number;
  failureCount: number;
  apiKeyMasked: string;
  createdAt: string;
}

export interface KeyInput {
  name?: string;
  apiKey: string;
  baseUrl?: string | null;
  priority?: number;
}

export interface KeyPatch {
  name?: string;
  apiKey?: string;
  baseUrl?: string | null;
  priority?: number;
  status?: KeyStatus;
}

export const KEY_STATUSES: KeyStatus[] = ["active", "cooldown", "invalid", "disabled"];

export function keyApiKey(row: AiProviderKeyRow): string {
  try {
    const value = decryptJson<string>(row.api_key_enc);
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

export function publicKey(row: AiProviderKeyRow): PublicProviderKey {
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    priority: row.priority,
    status: (KEY_STATUSES.includes(row.status as KeyStatus) ? row.status : "active") as KeyStatus,
    cooldownUntil: row.cooldown_until,
    lastError: row.last_error,
    lastErrorStatus: row.last_error_status,
    lastUsedAt: row.last_used_at,
    lastOkAt: row.last_ok_at,
    lastProbeAt: row.last_probe_at,
    requestCount: row.request_count,
    successCount: row.success_count,
    failureCount: row.failure_count,
    apiKeyMasked: maskSecret(keyApiKey(row)),
    createdAt: row.created_at,
  };
}

export function listKeyRows(providerId: string): AiProviderKeyRow[] {
  return db
    .prepare(
      "SELECT * FROM ai_provider_keys WHERE provider_id = ? ORDER BY priority ASC, created_at ASC, rowid ASC",
    )
    .all(providerId) as AiProviderKeyRow[];
}

export function getKeyRow(providerId: string, keyId: string): AiProviderKeyRow {
  const row = db
    .prepare("SELECT * FROM ai_provider_keys WHERE id = ? AND provider_id = ?")
    .get(keyId, providerId) as AiProviderKeyRow | undefined;
  if (!row) notFound("API Key 不存在");
  return row;
}

export function createKey(providerId: string, userId: string, input: KeyInput): AiProviderKeyRow {
  const apiKey = input.apiKey.trim();
  if (!apiKey) badRequest("请输入 API Key");
  const id = newId("key");
  const now = nowIso();
  const max = db
    .prepare("SELECT COALESCE(MAX(priority), -1) AS value FROM ai_provider_keys WHERE provider_id = ?")
    .get(providerId) as { value: number };
  db.prepare(
    `INSERT INTO ai_provider_keys(id, provider_id, user_id, name, api_key_enc, base_url, priority,
       status, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
  ).run(
    id,
    providerId,
    userId,
    (input.name || "API Key").trim().slice(0, 100),
    encryptJson(apiKey),
    input.baseUrl?.trim() || null,
    Math.round(input.priority ?? max.value + 1),
    now,
    now,
  );
  syncPrimaryLegacyKey(providerId);
  return getKeyRow(providerId, id);
}

export function updateKey(providerId: string, keyId: string, patch: KeyPatch): AiProviderKeyRow {
  const row = getKeyRow(providerId, keyId);
  const apiKey = patch.apiKey?.trim() ? patch.apiKey.trim() : keyApiKey(row);
  if (!apiKey) badRequest("请输入 API Key");
  let status = patch.status ?? (row.status as KeyStatus);
  let cooldownUntil = row.cooldown_until;
  if (patch.status === "active") {
    cooldownUntil = null;
    db.prepare("UPDATE ai_provider_keys SET failure_count = 0 WHERE id = ?").run(keyId);
  } else if (patch.status === "disabled") {
    cooldownUntil = null;
  } else if (patch.status && (!cooldownUntil || cooldownUntil <= nowIso())) {
    cooldownUntil = new Date(Date.now() + 30 * 60_000).toISOString();
  }
  db.prepare(
    `UPDATE ai_provider_keys SET name = ?, api_key_enc = ?, base_url = ?, priority = ?, status = ?,
       cooldown_until = ?, updated_at = ? WHERE id = ? AND provider_id = ?`,
  ).run(
    patch.name?.trim() || row.name,
    encryptJson(apiKey),
    patch.baseUrl === undefined ? row.base_url : patch.baseUrl?.trim() || null,
    patch.priority === undefined ? row.priority : Math.round(patch.priority),
    status,
    cooldownUntil,
    nowIso(),
    keyId,
    providerId,
  );
  syncPrimaryLegacyKey(providerId);
  return getKeyRow(providerId, keyId);
}

export function deleteKey(providerId: string, keyId: string): void {
  getKeyRow(providerId, keyId);
  const count = db
    .prepare("SELECT COUNT(*) AS count FROM ai_provider_keys WHERE provider_id = ?")
    .get(providerId) as { count: number };
  if (count.count <= 1) badRequest("每个模型配置至少保留一个 API Key");
  db.prepare("DELETE FROM ai_provider_keys WHERE id = ? AND provider_id = ?").run(keyId, providerId);
  syncPrimaryLegacyKey(providerId);
}

export function reorderKeys(providerId: string, ids: string[]): void {
  const rows = listKeyRows(providerId);
  const allowed = new Set(rows.map((row) => row.id));
  if (ids.length !== rows.length || ids.some((id) => !allowed.has(id))) {
    badRequest("密钥顺序不完整");
  }
  const update = db.prepare("UPDATE ai_provider_keys SET priority = ?, updated_at = ? WHERE id = ?");
  const now = nowIso();
  db.transaction(() => ids.forEach((id, index) => update.run(index, now, id)))();
}

/** Mirror the highest-priority usable key into the legacy provider column. */
export function syncPrimaryLegacyKey(providerId: string): void {
  const primary = db
    .prepare(
      `SELECT api_key_enc FROM ai_provider_keys WHERE provider_id = ?
       ORDER BY CASE WHEN status = 'disabled' THEN 1 ELSE 0 END, priority ASC, created_at ASC LIMIT 1`,
    )
    .get(providerId) as { api_key_enc: string } | undefined;
  if (!primary) return;
  db.prepare("UPDATE ai_providers SET api_key_enc = ?, updated_at = ? WHERE id = ?").run(
    primary.api_key_enc,
    nowIso(),
    providerId,
  );
}

export function primaryKeyRow(provider: AiProviderRow): AiProviderKeyRow | null {
  const rows = listKeyRows(provider.id);
  return rows.find((row) => row.status !== "disabled") ?? rows[0] ?? null;
}

export function effectiveBaseUrl(provider: AiProviderRow, key: AiProviderKeyRow): string {
  return (key.base_url?.trim() || provider.base_url).trim();
}

export function markKeyUsed(keyId: string): void {
  db.prepare(
    "UPDATE ai_provider_keys SET request_count = request_count + 1, last_used_at = ? WHERE id = ?",
  ).run(nowIso(), keyId);
}

export function markKeySuccess(keyId: string): void {
  const now = nowIso();
  db.prepare(
    `UPDATE ai_provider_keys SET status = 'active', cooldown_until = NULL, last_error = NULL,
       last_error_status = NULL, last_ok_at = ?, success_count = success_count + 1, updated_at = ?
     WHERE id = ?`,
  ).run(now, now, keyId);
}

export function markKeyFailure(
  keyId: string,
  input: { status: KeyStatus; cooldownMs: number; reason: string; statusCode?: number | null },
): void {
  const until = new Date(Date.now() + Math.max(0, input.cooldownMs)).toISOString();
  const now = nowIso();
  db.prepare(
    `UPDATE ai_provider_keys SET status = ?, cooldown_until = ?, last_error = ?,
       last_error_status = ?, failure_count = failure_count + 1, updated_at = ? WHERE id = ?`,
  ).run(input.status, until, input.reason.slice(0, 500), input.statusCode ?? null, now, keyId);
}

export function resetKey(keyId: string): void {
  const now = nowIso();
  db.prepare(
    `UPDATE ai_provider_keys SET status = 'active', cooldown_until = NULL, last_error = NULL,
       last_error_status = NULL, failure_count = 0, updated_at = ? WHERE id = ?`,
  ).run(now, keyId);
}

export function resetProviderKeys(providerId: string): void {
  db.prepare(
    `UPDATE ai_provider_keys SET status = 'active', cooldown_until = NULL, last_error = NULL,
       last_error_status = NULL, failure_count = 0, updated_at = ?
     WHERE provider_id = ? AND status != 'disabled'`,
  ).run(nowIso(), providerId);
}

export function isKeyCooling(row: AiProviderKeyRow): boolean {
  if (row.status === "disabled") return true;
  if (row.status === "active") return false;
  return Boolean(row.cooldown_until && row.cooldown_until > nowIso());
}
