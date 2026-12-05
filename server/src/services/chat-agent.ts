import type { ModelMessage, ModelToolCall } from "./ai.js";
import { AiError } from "./ai.js";
import {
  AI_CHAT_SYSTEM_PROMPT,
  AI_CHAT_TOOL_SPECS,
  executeAiTool,
  parseToolArguments,
  redactToolValue,
  toolResultSummary,
  type ChatToolCall,
  type ChatToolEvent,
} from "./ai-tools.js";
import {
  runGatewayTurn,
  type RouteInfo,
  type SwitchEvent,
} from "./ai-gateway.js";

const MAX_TOOL_ROUNDS = 3;
const MAX_TOOL_RESULT_CHARS = 16_000;

export interface ChatAgentOptions {
  userId: string;
  sessionId: string;
  providerId: string | null;
  systemPrompt: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  content: string;
  signal?: AbortSignal;
  onDelta: (text: string) => void;
  onRoute?: (route: RouteInfo) => void;
  onSwitch?: (event: SwitchEvent) => void;
  onToolCall?: (call: { id: string; name: string; arguments: unknown }) => void;
  onToolResult?: (event: ChatToolEvent) => void;
}

export interface ChatAgentResult {
  text: string;
  route: RouteInfo;
  switches: SwitchEvent[];
  toolEvents: ChatToolEvent[];
}

function serializeToolResult(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (!text) text = "{}";
  return text.length > MAX_TOOL_RESULT_CHARS
    ? `${text.slice(0, MAX_TOOL_RESULT_CHARS)}…（结果过长已截断）`
    : text;
}

/**
 * Run a chat turn with function calling. Tool calls and their results are
 * echoed through callbacks so the UI can show every step, and the final text
 * is streamed as it arrives.
 */
export async function runChatAgent(options: ChatAgentOptions): Promise<ChatAgentResult> {
  const messages: ModelMessage[] = [
    ...options.history.map((turn) => ({ role: turn.role, content: turn.content })),
    { role: "user" as const, content: options.content },
  ];
  const system = `${options.systemPrompt}\n\n${AI_CHAT_SYSTEM_PROMPT}`;
  const toolEvents: ChatToolEvent[] = [];
  const switches: SwitchEvent[] = [];
  let route: RouteInfo | null = null;
  let text = "";

  const call = async (tools: typeof AI_CHAT_TOOL_SPECS | undefined) =>
    runGatewayTurn({
      userId: options.userId,
      preferredProviderId: options.providerId,
      sessionId: options.sessionId,
      system,
      messages,
      tools,
      maxTokens: undefined,
      temperature: undefined,
      signal: options.signal,
      onDelta: (delta) => {
        text += delta;
        options.onDelta(delta);
      },
      onRoute: (next) => {
        route = next;
        options.onRoute?.(next);
      },
      onSwitch: (event) => {
        switches.push(event);
        options.onSwitch?.(event);
      },
    });

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    if (options.signal?.aborted) throw new AiError("请求已取消", undefined, true);
    const result = await call(round < MAX_TOOL_ROUNDS ? AI_CHAT_TOOL_SPECS : undefined);
    route = result.route;
    if (!result.toolCalls.length) {
      if (!text.trim()) throw new AiError("模型没有返回内容，请检查模型配置或稍后重试");
      return { text, route, switches, toolEvents };
    }
    messages.push({
      role: "assistant",
      content: result.text,
      toolCalls: result.toolCalls,
    });
    for (const [index, toolCall] of result.toolCalls.entries()) {
      if (options.signal?.aborted) throw new AiError("请求已取消", undefined, true);
      const normalized: ChatToolCall = {
        id: toolCall.id || `call_${round}_${index}`,
        name: toolCall.name,
        arguments: toolCall.arguments || "{}",
      };
      const args = redactToolValue(parseToolArguments(normalized.arguments));
      options.onToolCall?.({ ...normalized, arguments: args });
      const started = Date.now();
      const outcome = await executeAiTool(options.userId, normalized);
      const event: ChatToolEvent = {
        id: normalized.id,
        name: normalized.name,
        arguments: args,
        ok: outcome.ok,
        summary: outcome.ok
          ? toolResultSummary(outcome.result)
          : outcome.error || "工具执行失败",
        durationMs: Date.now() - started,
        at: new Date().toISOString(),
      };
      toolEvents.push(event);
      options.onToolResult?.(event);
      messages.push({
        role: "tool",
        toolCallId: normalized.id,
        name: normalized.name,
        content: serializeToolResult(outcome.ok ? outcome.result : { error: outcome.error }),
      });
    }
  }
  throw new AiError("工具调用次数过多，模型未能给出最终回答，请换一种问法或稍后重试");
}

/** Keep the imported type used by callers that build tool messages. */
export type { ModelToolCall };
