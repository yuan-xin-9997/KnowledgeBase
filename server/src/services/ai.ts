import type { AiProviderKeyRow, AiProviderRow } from "../types.js";
import { db, newId, nowIso } from "../db.js";
import { decryptJson, encryptJson, maskSecret } from "../crypto.js";
import { badRequest, notFound } from "../util.js";
import {
  createKey,
  effectiveBaseUrl,
  keyApiKey,
  listKeyRows,
  primaryKeyRow,
  publicKey,
  syncPrimaryLegacyKey,
  type PublicProviderKey,
} from "./ai-keys.js";

export type AiProtocol = "openai" | "anthropic";

export interface PublicProvider {
  id: string;
  name: string;
  protocol: AiProtocol;
  baseUrl: string;
  model: string;
  temperature: number;
  maxTokens: number;
  enabled: boolean;
  priority: number;
  status: string;
  cooldownUntil: string | null;
  lastError: string | null;
  lastUsedAt: string | null;
  apiKeyMasked: string;
  keys: PublicProviderKey[];
  usage: { requests: number; successes: number; failures: number };
  createdAt: string;
}

export interface ProviderInput {
  name: string;
  protocol: AiProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  priority?: number;
  enabled?: boolean;
}

export interface ProviderPatch {
  name?: string;
  protocol?: AiProtocol;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  priority?: number;
  enabled?: boolean;
}

export interface ChatTurn {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface Citation {
  excerpt?: string;
  index: number;
  documentId: string;
  title: string;
  sourceName: string;
  url: string | null;
}

/** Failure raised by the AI client. `aborted` means the caller cancelled the request. */
export class AiError extends Error {
  status?: number;
  aborted: boolean;

  constructor(message: string, status?: number, aborted = false) {
    super(message);
    this.name = "AiError";
    this.status = status;
    this.aborted = aborted;
  }
}

/* -------------------------------------------------------------------------- */
/* Provider storage                                                            */
/* -------------------------------------------------------------------------- */

export function providerApiKey(row: AiProviderRow): string {
  try {
    const value = decryptJson<string>(row.api_key_enc);
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

export function publicProvider(row: AiProviderRow): PublicProvider {
  const keys = listKeyRows(row.id);
  const usage = keys.reduce(
    (total, key) => ({
      requests: total.requests + key.request_count,
      successes: total.successes + key.success_count,
      failures: total.failures + key.failure_count,
    }),
    { requests: 0, successes: 0, failures: 0 },
  );
  const primary = keys.find((key) => key.status !== "disabled") ?? keys[0];
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol,
    baseUrl: row.base_url,
    model: row.model,
    temperature: row.temperature,
    maxTokens: row.max_tokens,
    enabled: row.enabled !== 0,
    priority: row.priority,
    status: row.status,
    cooldownUntil: row.cooldown_until,
    lastError: row.last_error,
    lastUsedAt: row.last_used_at,
    apiKeyMasked: primary ? maskSecret(keyApiKey(primary)) : maskSecret(providerApiKey(row)),
    keys: keys.map(publicKey),
    usage,
    createdAt: row.created_at,
  };
}

export function getProviderRow(userId: string, id: string): AiProviderRow {
  const row = db
    .prepare("SELECT * FROM ai_providers WHERE id = ? AND user_id = ?")
    .get(id, userId) as AiProviderRow | undefined;
  if (!row) notFound("模型配置不存在");
  return row;
}

export function getLatestProvider(userId: string): AiProviderRow | null {
  const row = db
    .prepare(
      "SELECT * FROM ai_providers WHERE user_id = ? AND enabled = 1 ORDER BY priority ASC, created_at ASC, rowid ASC LIMIT 1",
    )
    .get(userId) as AiProviderRow | undefined;
  return row ?? null;
}

export function listProviders(userId: string): AiProviderRow[] {
  return db
    .prepare(
      "SELECT * FROM ai_providers WHERE user_id = ? ORDER BY priority ASC, created_at ASC, rowid ASC",
    )
    .all(userId) as AiProviderRow[];
}

export function createProvider(userId: string, input: ProviderInput): AiProviderRow {
  const id = newId("prov");
  const now = nowIso();
  const max = db
    .prepare("SELECT COALESCE(MAX(priority), -1) AS value FROM ai_providers WHERE user_id = ?")
    .get(userId) as { value: number };
  db.prepare(
    `INSERT INTO ai_providers(id, user_id, name, protocol, base_url, api_key_enc, model,
       temperature, max_tokens, priority, enabled, status, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
  ).run(
    id,
    userId,
    input.name.trim(),
    input.protocol,
    input.baseUrl.trim(),
    encryptJson(input.apiKey),
    input.model.trim(),
    clampNumber(input.temperature ?? 0.3, 0, 2),
    Math.round(clampNumber(input.maxTokens ?? 4096, 1, 32768)),
    Math.round(input.priority ?? max.value + 1),
    input.enabled === false ? 0 : 1,
    now,
    now,
  );
  createKey(id, userId, { name: "默认密钥", apiKey: input.apiKey });
  return getProviderRow(userId, id);
}

export function updateProvider(
  userId: string,
  id: string,
  patch: ProviderPatch,
): AiProviderRow {
  const row = getProviderRow(userId, id);
  db.prepare(
    `UPDATE ai_providers SET name = ?, protocol = ?, base_url = ?, model = ?,
       temperature = ?, max_tokens = ?, priority = ?, enabled = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
  ).run(
    patch.name?.trim() || row.name,
    patch.protocol ?? row.protocol,
    patch.baseUrl?.trim() || row.base_url,
    patch.model?.trim() || row.model,
    patch.temperature === undefined ? row.temperature : clampNumber(patch.temperature, 0, 2),
    patch.maxTokens === undefined
      ? row.max_tokens
      : Math.round(clampNumber(patch.maxTokens, 1, 32768)),
    patch.priority === undefined ? row.priority : Math.round(patch.priority),
    patch.enabled === undefined ? row.enabled : patch.enabled ? 1 : 0,
    nowIso(),
    id,
    userId,
  );
  if (patch.apiKey && patch.apiKey.trim()) {
    const primary = primaryKeyRow(getProviderRow(userId, id));
    if (primary) {
      db.prepare("UPDATE ai_provider_keys SET api_key_enc = ?, updated_at = ? WHERE id = ?").run(
        encryptJson(patch.apiKey.trim()),
        nowIso(),
        primary.id,
      );
    } else {
      createKey(id, userId, { name: "默认密钥", apiKey: patch.apiKey.trim() });
    }
    syncPrimaryLegacyKey(id);
  }
  return getProviderRow(userId, id);
}

export function deleteProvider(userId: string, id: string): void {
  getProviderRow(userId, id);
  const run = db.transaction(() => {
    // Detach sessions so they fall back to the user's first provider in the chain.
    db.prepare("UPDATE chat_sessions SET provider_id = NULL WHERE provider_id = ? AND user_id = ?").run(
      id,
      userId,
    );
    db.prepare(
      "DELETE FROM ai_model_mappings WHERE user_id = ? AND (from_provider_id = ? OR to_provider_id = ?)",
    ).run(userId, id, id);
    db.prepare("DELETE FROM ai_providers WHERE id = ? AND user_id = ?").run(id, userId);
  });
  run();
}

export function reorderProviders(userId: string, ids: string[]): void {
  const rows = listProviders(userId);
  const allowed = new Set(rows.map((row) => row.id));
  if (ids.length !== rows.length || ids.some((id) => !allowed.has(id))) {
    badRequest("模型配置顺序不完整");
  }
  const update = db.prepare("UPDATE ai_providers SET priority = ?, updated_at = ? WHERE id = ? AND user_id = ?");
  const now = nowIso();
  db.transaction(() => ids.forEach((id, index) => update.run(index, now, id, userId)))();
}

export function resetProviderStatus(userId: string, id: string): void {
  getProviderRow(userId, id);
  db.prepare(
    `UPDATE ai_providers SET status = 'active', cooldown_until = NULL, last_error = NULL,
       failure_count = 0, updated_at = ? WHERE id = ? AND user_id = ?`,
  ).run(nowIso(), id, userId);
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/* -------------------------------------------------------------------------- */
/* Endpoint resolution / protocol adaptation                                   */
/* -------------------------------------------------------------------------- */

export interface ModelTarget {
  protocol: AiProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface ModelToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ModelToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCalls?: ModelToolCall[];
  toolCallId?: string;
  name?: string;
}

function trimBase(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

export function resolveOpenAiEndpoint(baseUrl: string): string {
  const base = trimBase(baseUrl);
  if (/\/chat\/completions$/i.test(base)) return base;
  if (/^https:\/\/api\.openai\.com$/i.test(base)) return `${base}/v1/chat/completions`;
  return `${base}/chat/completions`;
}

export function resolveAnthropicEndpoint(baseUrl: string): string {
  const base = trimBase(baseUrl);
  if (/\/messages$/i.test(base)) return base;
  // DeepSeek / MiniMax / 智谱 compatible endpoints look like https://host/anthropic
  if (/\/anthropic$/i.test(base)) return `${base}/v1/messages`;
  if (/^https:\/\/api\.anthropic\.com$/i.test(base)) return `${base}/v1/messages`;
  if (/\/v1$/i.test(base)) return `${base}/messages`;
  return `${base}/v1/messages`;
}

interface ProtocolRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

interface BuildOptions {
  target: ModelTarget;
  system?: string;
  messages: ModelMessage[];
  tools?: ModelToolSpec[];
  maxTokens: number;
  temperature: number;
  stream: boolean;
  sessionId?: string;
}

/**
 * OpenCode Go requires every request to carry a stable client session id.
 * Its gateway is otherwise OpenAI/Anthropic compatible, so keep the special
 * case here instead of exposing transport headers in the provider settings.
 */
export function isOpenCodeGo(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return url.hostname === "opencode.ai" && /(^|\/)go(\/|$)/i.test(url.pathname);
  } catch {
    return false;
  }
}

function nonEmpty(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function buildOpenAiMessages(
  system: string,
  turns: ModelMessage[],
): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  const systemParts: string[] = [];
  if (system.trim()) systemParts.push(system.trim());
  for (const turn of turns) {
    if (turn.role === "system") {
      if (turn.content.trim()) systemParts.push(turn.content.trim());
    }
  }
  if (systemParts.length) messages.push({ role: "system", content: systemParts.join("\n\n") });
  for (const turn of turns) {
    if (turn.role === "system") continue;
    const content = nonEmpty(turn.content);
    if (turn.role === "tool") {
      messages.push({
        role: "tool",
        tool_call_id: turn.toolCallId || "",
        content: content || "（工具没有返回内容）",
      });
      continue;
    }
    if (turn.role === "assistant" && turn.toolCalls?.length) {
      messages.push({
        role: "assistant",
        content: content || null,
        tool_calls: turn.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments || "{}" },
        })),
      });
      continue;
    }
    if (!content) continue;
    messages.push({ role: turn.role, content });
  }
  if (!messages.some((message) => message.role !== "system")) {
    messages.push({ role: "user", content: "你好" });
  }
  return messages;
}

interface AnthropicBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string;
}

interface AnthropicTurn {
  role: "user" | "assistant";
  content: AnthropicBlock[];
}

function parseToolArguments(value: string): unknown {
  try {
    return JSON.parse(value || "{}") as unknown;
  } catch {
    return {};
  }
}

function buildAnthropicMessages(turns: ModelMessage[]): {
  system: string;
  messages: AnthropicTurn[];
} {
  const systemParts: string[] = [];
  const messages: AnthropicTurn[] = [];
  const push = (role: "user" | "assistant", blocks: AnthropicBlock[]): void => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  for (const turn of turns) {
    const content = nonEmpty(turn.content);
    if (turn.role === "system") {
      if (content) systemParts.push(content);
      continue;
    }
    if (turn.role === "tool") {
      push("user", [
        {
          type: "tool_result",
          tool_use_id: turn.toolCallId || "",
          content: content || "（工具没有返回内容）",
        },
      ]);
      continue;
    }
    if (turn.role === "assistant") {
      const blocks: AnthropicBlock[] = [];
      if (content) blocks.push({ type: "text", text: content });
      for (const call of turn.toolCalls ?? []) {
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: parseToolArguments(call.arguments),
        });
      }
      push("assistant", blocks);
      continue;
    }
    if (content) push("user", [{ type: "text", text: content }]);
  }
  if (messages.length === 0) messages.push({ role: "user", content: [{ type: "text", text: "你好" }] });
  if (messages[0].role !== "user") messages.unshift({ role: "user", content: [{ type: "text", text: "继续。" }] });
  return { system: systemParts.join("\n\n"), messages };
}

function gatewayHeaders(target: ModelTarget, sessionId?: string): Record<string, string> {
  if (!isOpenCodeGo(target.baseUrl)) return {};
  return {
    "x-opencode-session": sessionId?.trim() || `kb-${target.model}`,
    "user-agent": "zhiyu-knowledgebase/1.0",
  };
}

function buildProtocolRequest(options: BuildOptions): ProtocolRequest {
  const target = options.target;
  if (!target.apiKey.trim()) throw new AiError("该模型配置缺少 API Key，请重新填写", 400);
  const temperature = clampNumber(options.temperature, 0, 2);
  const maxTokens = Math.round(clampNumber(options.maxTokens, 1, 32768));
  const extraHeaders = gatewayHeaders(target, options.sessionId);
  const tools = options.tools ?? [];

  if (target.protocol === "anthropic") {
    const converted = buildAnthropicMessages([
      ...(options.system ? [{ role: "system" as const, content: options.system }] : []),
      ...options.messages,
    ]);
    const body: Record<string, unknown> = {
      model: target.model,
      messages: converted.messages,
      max_tokens: maxTokens,
      temperature: Math.min(temperature, 1),
      stream: options.stream,
    };
    if (converted.system) body.system = converted.system;
    if (tools.length) {
      body.tools = tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }));
    }
    return {
      url: resolveAnthropicEndpoint(target.baseUrl),
      headers: {
        "content-type": "application/json",
        "x-api-key": target.apiKey,
        "anthropic-version": "2023-06-01",
        ...extraHeaders,
      },
      body,
    };
  }

  const body: Record<string, unknown> = {
    model: target.model,
    messages: buildOpenAiMessages(options.system ?? "", options.messages),
    temperature,
    max_tokens: maxTokens,
    stream: options.stream,
  };
  if (tools.length) {
    body.tools = tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
    body.tool_choice = "auto";
  }
  return {
    url: resolveOpenAiEndpoint(target.baseUrl),
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${target.apiKey}`,
      ...extraHeaders,
    },
    body,
  };
}

/* -------------------------------------------------------------------------- */
/* HTTP + SSE plumbing                                                         */
/* -------------------------------------------------------------------------- */

function collapse(text: string, max = 200): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function extractDetail(payload: unknown): string {
  if (!payload) return "";
  if (typeof payload === "string") return collapse(payload);
  if (typeof payload !== "object") return "";
  const record = payload as Record<string, unknown>;
  const error = record.error;
  if (typeof error === "string") return collapse(error);
  if (error && typeof error === "object") {
    const nested = error as Record<string, unknown>;
    if (typeof nested.message === "string") return collapse(nested.message);
    if (typeof nested.type === "string") return collapse(nested.type);
  }
  for (const key of ["message", "msg", "detail", "error_msg", "status_msg"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return collapse(value);
  }
  const base = record.base_resp;
  if (base && typeof base === "object") {
    const baseRecord = base as Record<string, unknown>;
    if (typeof baseRecord.status_msg === "string" && baseRecord.status_msg.trim()) {
      return collapse(baseRecord.status_msg);
    }
  }
  return "";
}

function friendlyStatus(status: number): string {
  if (status === 400) return "模型拒绝了请求（参数不受支持）";
  if (status === 401) return "API Key 无效或已过期";
  if (status === 402) return "模型账户余额不足，请充值后重试";
  if (status === 403) return "API Key 没有访问该模型的权限";
  if (status === 404) return "接口地址不存在，请检查 Base URL";
  if (status === 413) return "请求内容过长，请缩短对话或减少资料";
  if (status === 429) return "请求过于频繁，请稍后再试";
  if (status >= 500) return `模型服务异常（HTTP ${status}）`;
  return `模型请求失败（HTTP ${status}）`;
}

async function upstreamError(response: Response): Promise<AiError> {
  let detail = "";
  try {
    const text = await response.text();
    detail = extractDetail(safeParseJson(text)) || collapse(text);
  } catch {
    // Ignore body read failures; the status code is enough.
  }
  const message = detail ? `${friendlyStatus(response.status)}：${detail}` : friendlyStatus(response.status);
  return new AiError(message, response.status);
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    ((error as { name?: string }).name === "AbortError" ||
      (error as { code?: string }).code === "ABORT_ERR")
  );
}

interface TimeoutSignal {
  signal: AbortSignal;
  timedOut: () => boolean;
  cleanup: () => void;
}

function createTimeoutSignal(timeoutMs: number, external?: AbortSignal): TimeoutSignal {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, timeoutMs));
  const forward = (): void => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", forward, { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", forward);
    },
  };
}

function normalizeError(error: unknown, timedOut: boolean, timeoutMs: number): AiError {
  if (error instanceof AiError) return error;
  if (timedOut) {
    return new AiError(`模型响应超时（${Math.round(timeoutMs / 1000)} 秒），请稍后重试或检查接口地址`);
  }
  if (isAbortError(error)) return new AiError("请求已取消", undefined, true);
  if (error instanceof TypeError) {
    return new AiError("无法连接到模型服务，请检查 Base URL 与网络连接");
  }
  return new AiError(error instanceof Error ? error.message : "模型调用失败");
}

export interface SseFrame {
  event: string | null;
  data: string;
}

function findFrameSeparator(buffer: string): { index: number; length: number } | null {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (lf < 0 && crlf < 0) return null;
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { index: crlf, length: 4 };
  return { index: lf, length: 2 };
}

function parseSseFrame(raw: string): SseFrame | null {
  let event: string | null = null;
  const data: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  if (data.length === 0) return null;
  return { event, data: data.join("\n") };
}

/** Parse SSE frames from a byte stream, keeping half lines buffered across chunks. */
async function* readSseFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let finished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      while (true) {
        const separator = findFrameSeparator(buffer);
        if (!separator) break;
        const raw = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator.length);
        const frame = parseSseFrame(raw);
        if (frame) yield frame;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const frame = parseSseFrame(buffer);
      if (frame) yield frame;
    }
  } finally {
    if (!finished) {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const part of content) {
    if (typeof part === "string") text += part;
    else if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
      text += (part as { text: string }).text;
    }
  }
  return text;
}

interface CompletionResult {
  text: string;
  toolCalls: ModelToolCall[];
}

function openAiToolCalls(message: Record<string, unknown>): ModelToolCall[] {
  const calls = message.tool_calls;
  if (!Array.isArray(calls)) return [];
  const result: ModelToolCall[] = [];
  for (const [index, raw] of calls.entries()) {
    if (!raw || typeof raw !== "object") continue;
    const call = raw as Record<string, unknown>;
    const fn = call.function as Record<string, unknown> | undefined;
    const name = typeof fn?.name === "string" ? fn.name : "";
    if (!name) continue;
    result.push({
      id: typeof call.id === "string" && call.id ? call.id : `call_${index}`,
      name,
      arguments: typeof fn?.arguments === "string" ? fn.arguments : JSON.stringify(fn?.arguments ?? {}),
    });
  }
  return result;
}

function extractCompletion(payload: unknown, protocol: AiProtocol): CompletionResult {
  if (!payload || typeof payload !== "object") return { text: "", toolCalls: [] };
  const record = payload as Record<string, unknown>;
  if (protocol === "anthropic") {
    const blocks = Array.isArray(record.content) ? (record.content as Array<Record<string, unknown>>) : [];
    let text = "";
    const toolCalls: ModelToolCall[] = [];
    for (const block of blocks) {
      if (block.type === "text" && typeof block.text === "string") text += block.text;
      if (block.type === "tool_use" && typeof block.name === "string") {
        toolCalls.push({
          id: typeof block.id === "string" ? block.id : `call_${toolCalls.length}`,
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        });
      }
    }
    if (!text) text = textFromContent(record.content);
    return { text, toolCalls };
  }
  const choices = record.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const choice = choices[0] as Record<string, unknown>;
    const message = choice.message as Record<string, unknown> | undefined;
    if (message) {
      return {
        text: textFromContent(message.content) || textFromContent(choice.text),
        toolCalls: openAiToolCalls(message),
      };
    }
    return { text: textFromContent(choice.text), toolCalls: [] };
  }
  // Some compatible gateways return Anthropic-shaped payloads on the OpenAI path.
  return { text: textFromContent(record.content), toolCalls: [] };
}

function streamError(payload: Record<string, unknown>): AiError {
  const detail =
    extractDetail(payload.error) ||
    extractDetail(payload) ||
    "模型服务返回了错误";
  return new AiError(detail);
}

interface OpenAIChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    message?: { content?: unknown; tool_calls?: unknown };
    text?: string | null;
    finish_reason?: string | null;
  }>;
  error?: unknown;
}

interface AnthropicChunk {
  type?: string;
  index?: number;
  delta?: { type?: string; text?: string | null; partial_json?: string | null; stop_reason?: string | null };
  content_block?: { type?: string; text?: string | null; id?: string; name?: string };
  error?: unknown;
}

export interface ToolDelta {
  index: number;
  id?: string;
  name?: string;
  arguments?: string;
}

interface DeltaResult {
  delta?: string;
  done?: boolean;
  toolDeltas?: ToolDelta[];
}

function parseOpenAiChunk(frame: SseFrame): DeltaResult {
  const raw = frame.data.trim();
  if (!raw) return {};
  if (raw === "[DONE]") return { done: true };
  const parsed = safeParseJson(raw);
  if (!parsed || typeof parsed !== "object") return {};
  const chunk = parsed as OpenAIChunk;
  if (chunk.error) throw streamError(chunk as Record<string, unknown>);
  const choice = chunk.choices?.[0];
  if (!choice) return {};
  if (choice.finish_reason) {
    // The stream still needs its terminating [DONE] frame; keep reading.
  }
  const delta = choice.delta?.content ?? choice.text ?? choice.message?.content;
  const text = typeof delta === "string" ? delta : textFromContent(delta);
  const toolDeltas = choice.delta?.tool_calls ?? [];
  if (toolDeltas.length) {
    return {
      delta: text || undefined,
      toolDeltas: toolDeltas.map((toolCall, index) => ({
        index: toolCall.index ?? index,
        id: toolCall.id,
        name: toolCall.function?.name,
        arguments: toolCall.function?.arguments,
      })),
    };
  }
  return text ? { delta: text } : {};
}

function parseAnthropicChunk(frame: SseFrame): DeltaResult {
  const raw = frame.data.trim();
  if (!raw) return {};
  const parsed = safeParseJson(raw);
  if (!parsed || typeof parsed !== "object") return {};
  const chunk = parsed as AnthropicChunk;
  const type = chunk.type ?? frame.event;
  if (type === "error") throw streamError(chunk as Record<string, unknown>);
  if (type === "message_stop") return { done: true };
  if (type === "content_block_start") {
    const block = chunk.content_block;
    if (block?.type === "tool_use") {
      return {
        toolDeltas: [
          {
            index: chunk.index ?? 0,
            id: block.id,
            name: block.name,
            arguments: "",
          },
        ],
      };
    }
    const text = block?.text;
    return typeof text === "string" && text ? { delta: text } : {};
  }
  if (type === "content_block_delta") {
    if (chunk.delta?.type === "input_json_delta") {
      return {
        toolDeltas: [
          {
            index: chunk.index ?? 0,
            arguments: chunk.delta.partial_json ?? "",
          },
        ],
      };
    }
    const text = chunk.delta?.text;
    return typeof text === "string" && text ? { delta: text } : {};
  }
  return {};
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                  */
/* -------------------------------------------------------------------------- */

export interface StreamChatOptions {
  provider: AiProviderRow;
  system?: string;
  messages: ChatTurn[];
  maxTokens?: number;
  temperature?: number;
  /** Stable conversation id, forwarded to gateways that require session routing. */
  sessionId?: string;
  /** Defaults to 120s. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onDelta: (delta: string) => void;
}

function legacyTarget(provider: AiProviderRow): ModelTarget {
  const key = primaryKeyRow(provider);
  return {
    protocol: provider.protocol,
    baseUrl: key ? effectiveBaseUrl(provider, key) : provider.base_url,
    apiKey: key ? keyApiKey(key) : providerApiKey(provider),
    model: provider.model,
  };
}

function asModelMessages(turns: ChatTurn[]): ModelMessage[] {
  return turns.map((turn) => ({ role: turn.role, content: turn.content }));
}

export interface ModelTurnOptions {
  target: ModelTarget;
  system?: string;
  messages: ModelMessage[];
  tools?: ModelToolSpec[];
  maxTokens?: number;
  temperature?: number;
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
}

export interface ModelTurnResult {
  text: string;
  toolCalls: ModelToolCall[];
}

function accumulateToolDelta(calls: Map<number, ModelToolCall>, delta: ToolDelta): void {
  const current = calls.get(delta.index) ?? { id: "", name: "", arguments: "" };
  if (delta.id) current.id = delta.id;
  if (delta.name) current.name = delta.name;
  if (delta.arguments) current.arguments += delta.arguments;
  calls.set(delta.index, current);
}

/**
 * Run one model turn, streaming text deltas. Returns the accumulated text and
 * any tool calls the model requested. Throws AiError with a readable message.
 */
export async function runModelTurn(options: ModelTurnOptions): Promise<ModelTurnResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const timeout = createTimeoutSignal(timeoutMs, options.signal);
  try {
    const prepared = buildProtocolRequest({
      target: options.target,
      system: options.system,
      messages: options.messages,
      tools: options.tools,
      maxTokens: options.maxTokens ?? 4096,
      temperature: options.temperature ?? 0.3,
      stream: true,
      sessionId: options.sessionId,
    });
    const response = await fetch(prepared.url, {
      method: "POST",
      headers: prepared.headers,
      body: JSON.stringify(prepared.body),
      signal: timeout.signal,
    });
    if (!response.ok) throw await upstreamError(response);

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("application/json")) {
      // Gateway ignored stream:true and returned a regular completion.
      const text = await response.text();
      const payload = safeParseJson(text);
      if (payload && typeof payload === "object" && (payload as Record<string, unknown>).error) {
        throw streamError(payload as Record<string, unknown>);
      }
      const completion = extractCompletion(payload, options.target.protocol);
      if (completion.text.trim()) options.onDelta?.(completion.text);
      if (!completion.text.trim() && !completion.toolCalls.length) {
        throw new AiError("模型没有返回可用的回答内容");
      }
      return completion;
    }
    if (!response.body) throw new AiError("模型服务返回了空响应");

    let text = "";
    const calls = new Map<number, ModelToolCall>();
    for await (const frame of readSseFrames(response.body)) {
      if (timeout.signal.aborted) break;
      const result =
        options.target.protocol === "anthropic"
          ? parseAnthropicChunk(frame)
          : parseOpenAiChunk(frame);
      if (result.done) break;
      if (result.delta) {
        text += result.delta;
        options.onDelta?.(result.delta);
      }
      for (const toolDelta of result.toolDeltas ?? []) accumulateToolDelta(calls, toolDelta);
    }
    const toolCalls: ModelToolCall[] = [];
    for (const [index, call] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      if (!call.name) continue;
      toolCalls.push({
        id: call.id || `call_${index}`,
        name: call.name,
        arguments: call.arguments || "{}",
      });
    }
    if (!text.trim() && !toolCalls.length) throw new AiError("模型没有返回可用的回答内容");
    return { text, toolCalls };
  } catch (error) {
    if (options.signal?.aborted) throw new AiError("请求已取消", undefined, true);
    const normalized = normalizeError(error, timeout.timedOut(), timeoutMs);
    // Some compatible models reject function definitions even though the rest of
    // the API works. Fall back to a plain answer instead of failing the chat.
    if (
      options.tools?.length &&
      (normalized.status === 400 || normalized.status === 422) &&
      /tool|function|unsupported|not support|不支持/i.test(normalized.message)
    ) {
      return runModelTurn({ ...options, tools: undefined });
    }
    throw normalized;
  } finally {
    timeout.cleanup();
  }
}

export interface CompleteOptions {
  provider: AiProviderRow;
  system?: string;
  messages: ChatTurn[];
  maxTokens?: number;
  temperature?: number;
  sessionId?: string;
  timeoutMs?: number;
}

export async function completeTurn(options: {
  target: ModelTarget;
  system?: string;
  messages: ModelMessage[];
  maxTokens?: number;
  temperature?: number;
  sessionId?: string;
  timeoutMs?: number;
}): Promise<ModelTurnResult> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const timeout = createTimeoutSignal(timeoutMs);
  try {
    const prepared = buildProtocolRequest({
      target: options.target,
      system: options.system,
      messages: options.messages,
      maxTokens: options.maxTokens ?? 4096,
      temperature: options.temperature ?? 0.3,
      stream: false,
      sessionId: options.sessionId,
    });
    const response = await fetch(prepared.url, {
      method: "POST",
      headers: prepared.headers,
      body: JSON.stringify(prepared.body),
      signal: timeout.signal,
    });
    if (!response.ok) throw await upstreamError(response);
    const text = await response.text();
    const payload = safeParseJson(text);
    if (payload && typeof payload === "object" && (payload as Record<string, unknown>).error) {
      throw streamError(payload as Record<string, unknown>);
    }
    const completion = extractCompletion(payload, options.target.protocol);
    if (!completion.text.trim() && !completion.toolCalls.length) throw new AiError("模型没有返回内容");
    return completion;
  } catch (error) {
    throw normalizeError(error, timeout.timedOut(), timeoutMs);
  } finally {
    timeout.cleanup();
  }
}

/** Stream an assistant reply using the provider's primary key. */
export async function streamChat(options: StreamChatOptions): Promise<string> {
  const result = await runModelTurn({
    target: legacyTarget(options.provider),
    system: options.system,
    messages: asModelMessages(options.messages),
    maxTokens: options.maxTokens ?? options.provider.max_tokens,
    temperature: options.temperature ?? options.provider.temperature,
    sessionId: options.sessionId,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    onDelta: options.onDelta,
  });
  return result.text;
}

/** Non-streaming completion using the provider's primary key. */
export async function completeOnce(options: CompleteOptions): Promise<string> {
  const result = await completeTurn({
    target: legacyTarget(options.provider),
    system: options.system,
    messages: asModelMessages(options.messages),
    maxTokens: options.maxTokens ?? options.provider.max_tokens,
    temperature: options.temperature ?? options.provider.temperature,
    sessionId: options.sessionId,
    timeoutMs: options.timeoutMs,
  });
  return result.text.trim();
}

export interface TestProviderResult {
  ok: boolean;
  message: string;
}

export async function testProviderConnection(row: AiProviderRow): Promise<TestProviderResult> {
  const started = Date.now();
  try {
    const text = await completeOnce({
      provider: row,
      messages: [{ role: "user", content: "只回复 OK，不需要推理或解释。" }],
      // Reasoning models may spend a small output budget before emitting visible text.
      maxTokens: 2048,
      temperature: 0,
      sessionId: `kb-test-${row.id}`,
      timeoutMs: 60_000,
    });
    const elapsed = Date.now() - started;
    const preview = collapse(text, 60);
    return {
      ok: true,
      message: `连接成功（${row.model}，${elapsed}ms）：${preview || "模型已响应"}`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "连接测试失败";
    return { ok: false, message };
  }
}

/** Keep at most `limit` history turns and a rough character budget. */
export function trimHistory(turns: ChatTurn[], limit = 10, maxChars = 20_000): ChatTurn[] {
  const kept = turns.slice(-Math.max(1, limit));
  let total = 0;
  const result: ChatTurn[] = [];
  for (let i = kept.length - 1; i >= 0; i -= 1) {
    const turn = kept[i];
    const text = turn.content.replace(/\u0000/g, "").trim().slice(0, 6000);
    if (!text) continue;
    if (total + text.length > maxChars && result.length > 0) break;
    result.unshift({ role: turn.role, content: text });
    total += text.length;
  }
  return result;
}
