import type { AiModelMappingRow, AiProviderKeyRow, AiProviderRow, AiRouteLogRow } from "../types.js";
import { db, newId, nowIso } from "../db.js";
import {
  AiError,
  completeTurn,
  runModelTurn,
  type ModelMessage,
  type ModelTarget,
  type ModelToolCall,
  type ModelToolSpec,
} from "./ai.js";
import {
  effectiveBaseUrl,
  isKeyCooling,
  keyApiKey,
  listKeyRows,
  markKeyFailure,
  markKeySuccess,
  markKeyUsed,
  resetProviderKeys,
  syncPrimaryLegacyKey,
} from "./ai-keys.js";
import { badRequest, notFound } from "../util.js";
import { maskSecret } from "../crypto.js";

const PROVIDER_FAILURE_THRESHOLD = 3;
const PROVIDER_COOLDOWN_MS = 5 * 60_000;
const KEY_INVALID_COOLDOWN_MS = 30 * 60_000;
const KEY_QUOTA_COOLDOWN_MS = 60 * 60_000;
const KEY_RATE_COOLDOWN_MS = 2 * 60_000;
const KEY_PROVIDER_COOLDOWN_MS = 60_000;
const RATE_RETRY_DELAY_MS = 1_200;

export interface RouteInfo {
  providerId: string;
  providerName: string;
  model: string;
  keyId: string;
  keyName: string;
  keyPrefix: string;
  protocol: "openai" | "anthropic";
  switched: boolean;
  note: string | null;
}

export interface RouteEndpoint {
  providerId: string;
  providerName: string;
  keyId: string;
  keyPrefix: string;
  model: string;
}

export interface SwitchEvent {
  scope: "selection" | "key" | "provider" | "retry";
  reason: string;
  from: RouteEndpoint | null;
  to: RouteEndpoint | null;
  at: string;
}

export interface GatewayOptions {
  userId: string;
  preferredProviderId?: string | null;
  sessionId?: string;
  system?: string;
  messages: ModelMessage[];
  tools?: ModelToolSpec[];
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
  onRoute?: (route: RouteInfo) => void;
  onSwitch?: (event: SwitchEvent) => void;
}

export interface GatewayResult {
  text: string;
  toolCalls: ModelToolCall[];
  route: RouteInfo;
  switches: SwitchEvent[];
}

interface Attempt {
  provider: AiProviderRow;
  key: AiProviderKeyRow;
  model: string;
  modelMapped: boolean;
}

interface RawCandidate {
  provider: AiProviderRow;
  key: AiProviderKeyRow;
}

function keyPrefix(row: AiProviderKeyRow): string {
  return maskSecret(keyApiKey(row));
}

function endpointOf(attempt: Attempt): RouteEndpoint {
  return {
    providerId: attempt.provider.id,
    providerName: attempt.provider.name,
    keyId: attempt.key.id,
    keyPrefix: keyPrefix(attempt.key),
    model: attempt.model,
  };
}

function routeOf(attempt: Attempt, switched: boolean, note: string | null): RouteInfo {
  return {
    providerId: attempt.provider.id,
    providerName: attempt.provider.name,
    model: attempt.model,
    keyId: attempt.key.id,
    keyName: attempt.key.name,
    keyPrefix: keyPrefix(attempt.key),
    protocol: attempt.provider.protocol,
    switched,
    note,
  };
}

/** Model family used as a capability heuristic when no explicit mapping exists. */
export function modelFamily(model: string): string {
  const normalized = model.trim().toLowerCase();
  const token = normalized.split(/[-/:@\s]/)[0] ?? "";
  return token;
}

function pickModel(
  userId: string,
  sourceProviderId: string,
  sourceModel: string,
  provider: AiProviderRow,
): { model: string; mapped: boolean } {
  if (provider.id === sourceProviderId) return { model: sourceModel, mapped: false };
  const mapping = db
    .prepare(
      `SELECT * FROM ai_model_mappings
       WHERE user_id = ? AND from_provider_id = ? AND from_model = ? AND to_provider_id = ?`,
    )
    .get(userId, sourceProviderId, sourceModel, provider.id) as AiModelMappingRow | undefined;
  if (mapping) return { model: mapping.to_model, mapped: true };
  const sourceFamily = modelFamily(sourceModel);
  const targetFamily = modelFamily(provider.model);
  if (sourceFamily && sourceFamily === targetFamily) return { model: provider.model, mapped: true };
  return { model: provider.model, mapped: false };
}

function providerCooling(provider: AiProviderRow): boolean {
  if (provider.status !== "cooldown" || !provider.cooldown_until) return false;
  return provider.cooldown_until > nowIso();
}

function keyAvailable(key: AiProviderKeyRow): boolean {
  return !isKeyCooling(key);
}

function rawCandidates(userId: string, preferredProviderId?: string | null): {
  raw: RawCandidate[];
  preferred: AiProviderRow | null;
} {
  const providers = db
    .prepare(
      "SELECT * FROM ai_providers WHERE user_id = ? ORDER BY priority ASC, created_at ASC, rowid ASC",
    )
    .all(userId) as AiProviderRow[];
  if (!providers.length) return { raw: [], preferred: null };
  const preferred = preferredProviderId
    ? providers.find((provider) => provider.id === preferredProviderId) ?? null
    : null;
  const enabled = providers.filter((provider) => provider.enabled !== 0);
  const ordered = preferred && preferred.enabled !== 0
    ? [preferred, ...enabled.filter((provider) => provider.id !== preferred.id)]
    : enabled;
  const raw: RawCandidate[] = [];
  for (const provider of ordered) {
    for (const key of listKeyRows(provider.id)) {
      if (key.status !== "disabled") raw.push({ provider, key });
    }
  }
  return { raw, preferred };
}

interface Resolution {
  attempts: Attempt[];
  raw: RawCandidate[];
  preferred: AiProviderRow | null;
  sourceProviderId: string;
  sourceModel: string;
}

function buildAttempts(userId: string, preferredProviderId?: string | null): Resolution {
  const { raw, preferred } = rawCandidates(userId, preferredProviderId);
  if (!raw.length) {
    if (preferred) {
      throw new AiError(`所选模型「${preferred.name}」已停用，且没有其他可用模型，请在设置中启用或添加模型`, 400);
    }
    throw new AiError("尚未配置可用的 AI 模型，请先在设置中添加模型配置", 400);
  }
  const sourceProviderId = preferred?.id ?? raw[0].provider.id;
  const sourceModel = preferred?.model ?? raw[0].provider.model;
  const attempts: Attempt[] = [];
  for (const candidate of raw) {
    if (providerCooling(candidate.provider)) continue;
    if (!keyAvailable(candidate.key)) continue;
    const picked = pickModel(userId, sourceProviderId, sourceModel, candidate.provider);
    attempts.push({ ...candidate, model: picked.model, modelMapped: picked.mapped });
  }
  return { attempts, raw, preferred, sourceProviderId, sourceModel };
}

function classified(
  error: unknown,
): "abort" | "auth" | "quota" | "rate" | "provider" | "request" {
  if (error instanceof AiError && error.aborted) return "abort";
  const status = error instanceof AiError ? error.status : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const quota = /quota|balance|insufficient|credit|billing|payment|余额不足|额度不足|欠费|配额|充值|资金不足/i.test(
    message,
  );
  if (status === 401) return "auth";
  if (status === 402) return "quota";
  if (status === 403) return quota ? "quota" : "auth";
  // A 429 usually means rate limiting; only explicit quota wording means the key is exhausted.
  if (status === 429) return quota ? "quota" : "rate";
  if (status === 400 || status === 413 || status === 422) return "request";
  if (status === 408 || status === 404 || (status !== undefined && status >= 500)) return "provider";
  if (status === undefined) {
    if (quota) return "quota";
    if (/无效|未授权|无权限|invalid.*key|unauthorized|forbidden/i.test(message)) return "auth";
    return "provider";
  }
  return "request";
}

function markProviderFailure(provider: AiProviderRow, message: string): void {
  const failures = provider.failure_count + 1;
  const now = nowIso();
  if (failures >= PROVIDER_FAILURE_THRESHOLD) {
    db.prepare(
      `UPDATE ai_providers SET failure_count = ?, status = 'cooldown', cooldown_until = ?,
         last_error = ?, updated_at = ? WHERE id = ?`,
    ).run(
      failures,
      new Date(Date.now() + PROVIDER_COOLDOWN_MS).toISOString(),
      message.slice(0, 500),
      now,
      provider.id,
    );
  } else {
    db.prepare(
      "UPDATE ai_providers SET failure_count = ?, last_error = ?, updated_at = ? WHERE id = ?",
    ).run(failures, message.slice(0, 500), now, provider.id);
  }
}

function markProviderSuccess(provider: AiProviderRow): void {
  db.prepare(
    `UPDATE ai_providers SET status = 'active', cooldown_until = NULL, failure_count = 0,
       last_error = NULL, last_used_at = ?, updated_at = ? WHERE id = ?`,
  ).run(nowIso(), nowIso(), provider.id);
}

export function logRoute(input: {
  userId: string;
  sessionId?: string | null;
  scope: string;
  reason: string;
  from: RouteEndpoint | null;
  to: RouteEndpoint | null;
  status: string;
  detail?: string | null;
}): void {
  try {
    db.prepare(
      `INSERT INTO ai_route_logs(id, user_id, session_id, scope, reason, from_provider_id,
         from_provider_name, from_key_id, from_key_prefix, from_model, to_provider_id,
         to_provider_name, to_key_id, to_key_prefix, to_model, status, detail, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId("route"),
      input.userId,
      input.sessionId || null,
      input.scope,
      input.reason,
      input.from?.providerId || null,
      input.from?.providerName || null,
      input.from?.keyId || null,
      input.from?.keyPrefix || null,
      input.from?.model || null,
      input.to?.providerId || null,
      input.to?.providerName || null,
      input.to?.keyId || null,
      input.to?.keyPrefix || null,
      input.to?.model || null,
      input.status,
      input.detail?.slice(0, 1000) || null,
      nowIso(),
    );
  } catch {
    // Routing logs must never break a conversation.
  }
}

function endpointValue(value: Attempt | RouteEndpoint | null): RouteEndpoint | null {
  if (!value) return null;
  return "provider" in value ? endpointOf(value) : value;
}

function switchEvent(
  scope: SwitchEvent["scope"],
  reason: string,
  from: Attempt | RouteEndpoint | null,
  to: Attempt | RouteEndpoint | null,
): SwitchEvent {
  return {
    scope,
    reason,
    from: endpointValue(from),
    to: endpointValue(to),
    at: nowIso(),
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new AiError("请求已取消", undefined, true));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AiError("请求已取消", undefined, true));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Run one model turn through the configured fallback chain. Key-level and
 * provider-level failover happen transparently as long as no text has been
 * streamed to the caller yet.
 */
export async function runGatewayTurn(options: GatewayOptions): Promise<GatewayResult> {
  const { attempts, raw, preferred, sourceProviderId } = buildAttempts(
    options.userId,
    options.preferredProviderId,
  );
  if (!attempts.length) {
    const names = [...new Set(raw.map((item) => item.provider.name))].join("、");
    throw new AiError(`所有模型与密钥均处于冷却或失效状态（${names || "未配置"}），请稍后重试或先恢复密钥`, 503);
  }
  const switches: SwitchEvent[] = [];
  const notify = (event: SwitchEvent): void => {
    switches.push(event);
    options.onSwitch?.(event);
    logRoute({
      userId: options.userId,
      sessionId: options.sessionId,
      scope: event.scope,
      reason: event.reason,
      from: event.from,
      to: event.to,
      status: "switched",
    });
  };
  const firstRaw = raw[0];
  const firstAttempt = attempts[0];
  if (preferred && preferred.enabled === 0) {
    notify(
      switchEvent(
        "selection",
        `所选模型「${preferred.name}」已停用，已自动回退到回退链上的可用模型`,
        {
          providerId: preferred.id,
          providerName: preferred.name,
          keyId: "",
          keyPrefix: "",
          model: preferred.model,
        },
        firstAttempt,
      ),
    );
  } else if (firstAttempt.key.id !== firstRaw.key.id || firstAttempt.provider.id !== firstRaw.provider.id) {
    notify(
      switchEvent(
        "selection",
        "优先级最高的模型或密钥处于冷却/失效状态，已自动选择下一个可用项",
        { provider: firstRaw.provider, key: firstRaw.key, model: firstRaw.provider.model, modelMapped: false },
        firstAttempt,
      ),
    );
  }

  let previous: Attempt | null = null;
  let lastError: unknown = null;
  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index];
    if (index > 0 && previous) {
      const reason =
        lastError instanceof Error ? lastError.message : "上一个模型或密钥不可用";
      notify(
        switchEvent(
          attempt.provider.id !== previous.provider.id ? "provider" : "key",
          reason.slice(0, 300),
          previous,
          attempt,
        ),
      );
    }
    if (options.signal?.aborted) throw new AiError("请求已取消", undefined, true);

    const target: ModelTarget = {
      protocol: attempt.provider.protocol,
      baseUrl: effectiveBaseUrl(attempt.provider, attempt.key),
      apiKey: keyApiKey(attempt.key),
      model: attempt.model,
    };
    if (!target.apiKey) {
      lastError = new AiError("该密钥无法解密，请重新填写", 401);
      markKeyFailure(attempt.key.id, {
        status: "invalid",
        cooldownMs: KEY_INVALID_COOLDOWN_MS,
        reason: "密钥无法解密",
        statusCode: 401,
      });
      previous = attempt;
      continue;
    }

    markKeyUsed(attempt.key.id);
    let emitted = false;
    let routeSent = false;
    const sendRoute = (): void => {
      if (routeSent) return;
      routeSent = true;
      const note = attempt.modelMapped
        ? "已按模型等价映射切换"
        : attempt.provider.id !== sourceProviderId
          ? "没有等价模型映射，使用该提供商的最佳可用模型"
          : null;
      options.onRoute?.(
        routeOf(attempt, switches.length > 0, note),
      );
    };
    const onDelta = (delta: string): void => {
      if (!delta) return;
      emitted = true;
      sendRoute();
      options.onDelta?.(delta);
    };

    let rateRetried = false;
    while (true) {
      try {
        const result = await runModelTurn({
          target,
          system: options.system,
          messages: options.messages,
          tools: options.tools,
          maxTokens: options.maxTokens ?? attempt.provider.max_tokens,
          temperature: options.temperature ?? attempt.provider.temperature,
          sessionId: options.sessionId,
          timeoutMs: options.timeoutMs,
          signal: options.signal,
          onDelta,
        });
        sendRoute();
        markKeySuccess(attempt.key.id);
        markProviderSuccess(attempt.provider);
        const note = attempt.modelMapped
          ? "已按模型等价映射切换"
          : attempt.provider.id !== sourceProviderId
            ? "没有等价模型映射，使用该提供商的最佳可用模型"
            : null;
        return {
          ...result,
          route: routeOf(attempt, switches.length > 0, note),
          switches,
        };
      } catch (error) {
        lastError = error;
        if (error instanceof AiError && error.aborted) throw error;
        if (options.signal?.aborted) throw new AiError("请求已取消", undefined, true);
        const kind = classified(error);
        const message = error instanceof Error ? error.message : "模型调用失败";
        const status = error instanceof AiError ? error.status : undefined;

        if (emitted) {
          // The user already saw part of the answer; switching would duplicate it.
          markKeyFailure(attempt.key.id, {
            status: "cooldown",
            cooldownMs: KEY_PROVIDER_COOLDOWN_MS,
            reason: message,
            statusCode: status,
          });
          markProviderFailure(attempt.provider, message);
          throw error instanceof AiError
            ? error
            : new AiError(`模型回答中断：${message}`);
        }

        if (kind === "rate" && !rateRetried) {
          rateRetried = true;
          notify(switchEvent("retry", `触发限流，等待 1 秒后重试同一密钥：${message.slice(0, 200)}`, attempt, attempt));
          await sleep(RATE_RETRY_DELAY_MS, options.signal);
          continue;
        }

        if (kind === "auth") {
          markKeyFailure(attempt.key.id, {
            status: "invalid",
            cooldownMs: KEY_INVALID_COOLDOWN_MS,
            reason: message,
            statusCode: status ?? 401,
          });
        } else if (kind === "quota") {
          markKeyFailure(attempt.key.id, {
            status: "cooldown",
            cooldownMs: KEY_QUOTA_COOLDOWN_MS,
            reason: message,
            statusCode: status ?? 402,
          });
        } else if (kind === "rate") {
          markKeyFailure(attempt.key.id, {
            status: "cooldown",
            cooldownMs: KEY_RATE_COOLDOWN_MS,
            reason: message,
            statusCode: status ?? 429,
          });
        } else if (kind === "provider") {
          markKeyFailure(attempt.key.id, {
            status: "cooldown",
            cooldownMs: KEY_PROVIDER_COOLDOWN_MS,
            reason: message,
            statusCode: status ?? null,
          });
          markProviderFailure(attempt.provider, message);
        } else if (kind === "request") {
          throw error instanceof AiError ? error : new AiError(message, status);
        }
        break;
      }
    }
    previous = attempt;
  }

  const detail = lastError instanceof Error ? lastError.message : "没有可用的模型";
  logRoute({
    userId: options.userId,
    sessionId: options.sessionId,
    scope: "exhausted",
    reason: "所有模型与密钥均不可用",
    from: previous ? endpointOf(previous) : null,
    to: null,
    status: "failed",
    detail,
  });
  throw new AiError(`所有模型与密钥均不可用：${detail}`, 503);
}

/** Test one key with a minimal non-streaming request; updates cooldown state. */
export async function testProviderKey(
  provider: AiProviderRow,
  key: AiProviderKeyRow,
): Promise<{ ok: boolean; message: string }> {
  const started = Date.now();
  const target: ModelTarget = {
    protocol: provider.protocol,
    baseUrl: effectiveBaseUrl(provider, key),
    apiKey: keyApiKey(key),
    model: provider.model,
  };
  try {
    const result = await completeTurn({
      target,
      messages: [{ role: "user", content: "只回复 OK，不需要推理或解释。" }],
      maxTokens: 1024,
      temperature: 0,
      sessionId: `kb-test-${key.id}`,
      timeoutMs: 60_000,
    });
    markKeySuccess(key.id);
    markProviderSuccess(provider);
    const elapsed = Date.now() - started;
    return {
      ok: true,
      message: `连接成功（${result.text.slice(0, 40) || "模型已响应"}，${elapsed}ms）`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "连接测试失败";
    const status = error instanceof AiError ? error.status : undefined;
    const kind = classified(error);
    markKeyFailure(key.id, {
      status: kind === "auth" ? "invalid" : "cooldown",
      cooldownMs: kind === "auth" ? KEY_INVALID_COOLDOWN_MS : KEY_PROVIDER_COOLDOWN_MS,
      reason: message,
      statusCode: status ?? null,
    });
    return { ok: false, message };
  }
}

export function testProvider(
  provider: AiProviderRow,
): Promise<{ ok: boolean; message: string; keys: Array<{ id: string; name: string; ok: boolean; message: string }> }> {
  const keys = listKeyRows(provider.id).filter((key) => key.status !== "disabled");
  if (!keys.length) {
    return Promise.resolve({ ok: false, message: "该模型配置没有可用的 API Key", keys: [] });
  }
  return Promise.all(
    keys.map(async (key) => ({ id: key.id, name: key.name, ...(await testProviderKey(provider, key)) })),
  ).then((results) => {
    const ok = results.some((result) => result.ok);
    const message = ok
      ? `${results.filter((result) => result.ok).length}/${results.length} 个密钥连接成功`
      : "所有密钥连接失败";
    return { ok, message, keys: results };
  });
}

/** Reset all cooled-down keys and providers for a user (manual recovery). */
export function resetAllProviderStatus(userId: string): void {
  const providers = db.prepare("SELECT * FROM ai_providers WHERE user_id = ?").all(userId) as AiProviderRow[];
  for (const provider of providers) {
    resetProviderKeys(provider.id);
    db.prepare(
      `UPDATE ai_providers SET status = 'active', cooldown_until = NULL, last_error = NULL,
         failure_count = 0, updated_at = ? WHERE id = ?`,
    ).run(nowIso(), provider.id);
  }
}

export interface PublicMapping {
  id: string;
  fromProviderId: string;
  fromModel: string;
  toProviderId: string;
  toModel: string;
  fromProviderName: string;
  toProviderName: string;
  createdAt: string;
}

export function listMappings(userId: string): PublicMapping[] {
  const rows = db
    .prepare(
      `SELECT m.*, fp.name AS from_provider_name, tp.name AS to_provider_name
       FROM ai_model_mappings m
       JOIN ai_providers fp ON fp.id = m.from_provider_id
       JOIN ai_providers tp ON tp.id = m.to_provider_id
       WHERE m.user_id = ? ORDER BY m.created_at`,
    )
    .all(userId) as Array<
    AiModelMappingRow & { from_provider_name: string; to_provider_name: string }
  >;
  return rows.map((row) => ({
    id: row.id,
    fromProviderId: row.from_provider_id,
    fromModel: row.from_model,
    toProviderId: row.to_provider_id,
    toModel: row.to_model,
    fromProviderName: row.from_provider_name,
    toProviderName: row.to_provider_name,
    createdAt: row.created_at,
  }));
}

export function createMapping(
  userId: string,
  input: { fromProviderId: string; fromModel: string; toProviderId: string; toModel: string },
): AiModelMappingRow {
  if (input.fromProviderId === input.toProviderId) badRequest("源提供商与目标提供商不能相同");
  const owns = db
    .prepare("SELECT COUNT(*) AS count FROM ai_providers WHERE user_id = ? AND id IN (?, ?)")
    .get(userId, input.fromProviderId, input.toProviderId) as { count: number };
  if (owns.count !== 2) notFound("模型配置不存在");
  const fromModel = input.fromModel.trim();
  const toModel = input.toModel.trim();
  if (!fromModel || !toModel) badRequest("模型名称不能为空");
  const id = newId("map");
  try {
    db.prepare(
      `INSERT INTO ai_model_mappings(id, user_id, from_provider_id, from_model, to_provider_id, to_model, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, userId, input.fromProviderId, fromModel, input.toProviderId, toModel, nowIso());
  } catch {
    badRequest("该模型映射已存在");
  }
  return db.prepare("SELECT * FROM ai_model_mappings WHERE id = ?").get(id) as AiModelMappingRow;
}

export function deleteMapping(userId: string, id: string): void {
  const result = db
    .prepare("DELETE FROM ai_model_mappings WHERE id = ? AND user_id = ?")
    .run(id, userId);
  if (!result.changes) notFound("模型映射不存在");
}

export interface PublicRouteLog {
  id: string;
  sessionId: string | null;
  scope: string;
  reason: string;
  fromProviderName: string | null;
  fromKeyPrefix: string | null;
  fromModel: string | null;
  toProviderName: string | null;
  toKeyPrefix: string | null;
  toModel: string | null;
  status: string;
  detail: string | null;
  createdAt: string;
}

export function listRouteLogs(userId: string, limit = 50): PublicRouteLog[] {
  const size = Math.max(1, Math.min(200, Math.round(limit)));
  const rows = db
    .prepare("SELECT * FROM ai_route_logs WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .all(userId, size) as AiRouteLogRow[];
  return rows.map((row) => ({
    id: row.id,
    sessionId: row.session_id,
    scope: row.scope,
    reason: row.reason,
    fromProviderName: row.from_provider_name,
    fromKeyPrefix: row.from_key_prefix,
    fromModel: row.from_model,
    toProviderName: row.to_provider_name,
    toKeyPrefix: row.to_key_prefix,
    toModel: row.to_model,
    status: row.status,
    detail: row.detail,
    createdAt: row.created_at,
  }));
}

/** Periodically probe cooling keys so recovered quota/auth returns to the top of the chain. */
export function startAiHealthProbe(intervalMs = 10 * 60_000): () => void {
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    void probeCoolingTargets().catch(() => undefined);
  }, intervalMs);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

export async function probeCoolingTargets(): Promise<number> {
  const now = nowIso();
  const rows = db
    .prepare(
      `SELECT k.*, p.protocol, p.base_url AS provider_base_url, p.model AS provider_model,
              p.max_tokens, p.temperature, p.name AS provider_name
       FROM ai_provider_keys k JOIN ai_providers p ON p.id = k.provider_id
       WHERE k.status IN ('cooldown', 'invalid')
         AND (k.cooldown_until IS NULL OR k.cooldown_until <= ?)
         AND p.enabled = 1
       ORDER BY k.last_probe_at ASC NULLS FIRST LIMIT 5`,
    )
    .all(now) as Array<
    AiProviderKeyRow & {
      protocol: "openai" | "anthropic";
      provider_base_url: string;
      provider_model: string;
      max_tokens: number;
      temperature: number;
      provider_name: string;
    }
  >;
  let recovered = 0;
  for (const row of rows) {
    db.prepare("UPDATE ai_provider_keys SET last_probe_at = ?, updated_at = ? WHERE id = ?").run(
      now,
      now,
      row.id,
    );
    const provider = db
      .prepare("SELECT * FROM ai_providers WHERE id = ?")
      .get(row.provider_id) as AiProviderRow;
    const result = await testProviderKey(provider, row).catch(() => ({ ok: false, message: "probe failed" }));
    if (result.ok) {
      recovered += 1;
      db.prepare(
        "UPDATE ai_providers SET status = 'active', cooldown_until = NULL, failure_count = 0, last_error = NULL, updated_at = ? WHERE id = ?",
      ).run(now, provider.id);
      syncPrimaryLegacyKey(provider.id);
    } else {
      // Keep it cooling and retry later instead of hammering on every request.
      markKeyFailure(row.id, {
        status: "cooldown",
        cooldownMs: 30 * 60_000,
        reason: result.message,
        statusCode: null,
      });
    }
  }
  return recovered;
}
