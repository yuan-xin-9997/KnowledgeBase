import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let tempDir: string;
let db: typeof import("../../db.js").db;
let ai: typeof import("../ai.js");
let keys: typeof import("../ai-keys.js");
let gateway: typeof import("../ai-gateway.js");
let tools: typeof import("../ai-tools.js");
let agent: typeof import("../chat-agent.js");
let providerA: ReturnType<typeof ai.createProvider>;
let providerB: ReturnType<typeof ai.createProvider>;
let keyA1: string;
let keyA2: string;

const sse = (text: string) =>
  new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });

const failure = (status: number, message: string) =>
  new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "content-type": "application/json" },
  });

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterAll(() => {
  db?.close();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("AI key pool and provider fallback", () => {
  it("rotates to the next key on quota exhaustion without changing the model", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-ai-"));
    process.env.DATA_DIR = tempDir;
    db = (await import("../../db.js")).db;
    ai = await import("../ai.js");
    keys = await import("../ai-keys.js");
    gateway = await import("../ai-gateway.js");
    const now = new Date().toISOString();
    db.prepare("INSERT INTO users(id,email,username,password_hash,display_name,role,created_at) VALUES(?,?,?,?,?,?,?)")
      .run("ai-user", "ai@test.local", "ai", "x", "AI", "admin", now);
    providerA = ai.createProvider("ai-user", {
      name: "Provider A",
      protocol: "openai",
      baseUrl: "https://a.test/v1",
      apiKey: "key-a-1",
      model: "deepseek-v4.1-flash",
    });
    keyA1 = keys.listKeyRows(providerA.id)[0].id;
    keyA2 = keys.createKey(providerA.id, "ai-user", { name: "second", apiKey: "key-a-2" }).id;
    providerB = ai.createProvider("ai-user", {
      name: "Provider B",
      protocol: "openai",
      baseUrl: "https://b.test/v1",
      apiKey: "key-b-1",
      model: "deepseek-chat",
    });

    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, options: { headers: Record<string, string> }) => {
      urls.push(options.headers.authorization);
      if (options.headers.authorization === "Bearer key-a-1") return failure(402, "insufficient balance");
      return sse("来自第二个密钥");
    }));

    const result = await gateway.runGatewayTurn({
      userId: "ai-user",
      preferredProviderId: providerA.id,
      messages: [{ role: "user", content: "hi" }],
      onDelta: () => {},
    });
    expect(result.text).toBe("来自第二个密钥");
    expect(result.route.keyId).toBe(keyA2);
    expect(result.route.model).toBe("deepseek-v4.1-flash");
    expect(keys.getKeyRow(providerA.id, keyA1).status).toBe("cooldown");
    expect(keys.getKeyRow(providerA.id, keyA2).status).toBe("active");
    expect(urls).toEqual(["Bearer key-a-1", "Bearer key-a-2"]);
    expect(result.switches.some((event) => event.scope === "key")).toBe(true);
  });

  it("falls back to the next provider and applies the model mapping", async () => {
    gateway.createMapping("ai-user", {
      fromProviderId: providerA.id,
      fromModel: "deepseek-v4.1-flash",
      toProviderId: providerB.id,
      toModel: "deepseek-chat",
    });
    // Both A keys now fail auth; B answers.
    vi.stubGlobal("fetch", vi.fn(async (url: string, options: { headers: Record<string, string> }) => {
      if (options.headers.authorization.startsWith("Bearer key-a")) return failure(401, "invalid key");
      return sse("来自 Provider B");
    }));
    const result = await gateway.runGatewayTurn({
      userId: "ai-user",
      preferredProviderId: providerA.id,
      messages: [{ role: "user", content: "hi" }],
      onDelta: () => {},
    });
    expect(result.text).toBe("来自 Provider B");
    expect(result.route.providerId).toBe(providerB.id);
    expect(result.route.model).toBe("deepseek-chat");
    expect(result.route.switched).toBe(true);
    expect(["cooldown", "invalid"]).toContain(keys.getKeyRow(providerA.id, keyA1).status);
    expect(keys.getKeyRow(providerA.id, keyA2).status).toBe("invalid");
    const logs = gateway.listRouteLogs("ai-user", 20);
    expect(logs.some((log) => log.toProviderName === providerB.name && log.status === "switched")).toBe(true);
  });

  it("retries a single 429 before cooling the key", async () => {
    keys.resetKey(keyA1);
    keys.resetKey(keyA2);
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1;
      if (calls === 1) return failure(429, "rate limit");
      return sse("重试成功");
    }));
    const result = await gateway.runGatewayTurn({
      userId: "ai-user",
      preferredProviderId: providerA.id,
      messages: [{ role: "user", content: "hi" }],
      onDelta: () => {},
    });
    expect(result.text).toBe("重试成功");
    expect(result.route.keyId).toBe(keyA1);
    expect(result.switches.some((event) => event.scope === "retry")).toBe(true);
    expect(keys.getKeyRow(providerA.id, keyA1).status).toBe("active");
  });

  it("probes cooled keys and restores them to the pool", async () => {
    gateway.resetAllProviderStatus("ai-user");
    db.prepare("UPDATE ai_provider_keys SET status = 'cooldown', cooldown_until = ? WHERE id = ?").run(
      new Date(Date.now() - 1000).toISOString(),
      keyA1,
    );
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }), {
        headers: { "content-type": "application/json" },
      }),
    ));
    const recovered = await gateway.probeCoolingTargets();
    expect(recovered).toBeGreaterThanOrEqual(1);
    expect(keys.getKeyRow(providerA.id, keyA1).status).toBe("active");
  });

  it("reports a fallback when the selected provider is disabled", async () => {
    db.prepare("UPDATE ai_providers SET enabled = 0 WHERE id = ?").run(providerA.id);
    vi.stubGlobal("fetch", vi.fn(async () => sse("来自 Provider B")));
    const result = await gateway.runGatewayTurn({
      userId: "ai-user",
      preferredProviderId: providerA.id,
      messages: [{ role: "user", content: "hi" }],
      onDelta: () => {},
    });
    expect(result.route.providerId).toBe(providerB.id);
    expect(result.route.switched).toBe(true);
    expect(result.switches.some((event) => event.scope === "selection")).toBe(true);
    db.prepare("UPDATE ai_providers SET enabled = 1 WHERE id = ?").run(providerA.id);
  });

  it("does not fail over after text has already streamed", async () => {
    keys.resetKey(keyA1);
    keys.resetKey(keyA2);
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "半句" } }] })}\n\n` +
            `data: ${JSON.stringify({ error: { message: "upstream crashed" } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return sse("不应出现");
    }));
    await expect(
      gateway.runGatewayTurn({
        userId: "ai-user",
        preferredProviderId: providerA.id,
        messages: [{ role: "user", content: "hi" }],
        onDelta: () => {},
      }),
    ).rejects.toBeInstanceOf(ai.AiError);
    expect(calls).toBe(1);
  });

  it("opens the provider circuit breaker after repeated service failures", async () => {
    gateway.resetAllProviderStatus("ai-user");
    const providerC = ai.createProvider("ai-user", {
      name: "Provider C",
      protocol: "openai",
      baseUrl: "https://c.test/v1",
      apiKey: "key-c-1",
      model: "deepseek-chat",
    });
    const keyC = keys.listKeyRows(providerC.id)[0].id;
    vi.stubGlobal("fetch", vi.fn(async () => failure(503, "service unavailable")));
    for (let index = 0; index < 3; index += 1) {
      keys.resetKey(keyC);
      await expect(
        gateway.runGatewayTurn({
          userId: "ai-user",
          preferredProviderId: providerC.id,
          messages: [{ role: "user", content: "hi" }],
          onDelta: () => {},
        }),
      ).rejects.toBeInstanceOf(ai.AiError);
    }
    const row = db.prepare("SELECT status, failure_count FROM ai_providers WHERE id = ?").get(providerC.id) as {
      status: string;
      failure_count: number;
    };
    expect(row.failure_count).toBeGreaterThanOrEqual(3);
    expect(row.status).toBe("cooldown");
  });
});

describe("chat tool calling", () => {
  it("retries without tool definitions when a model rejects tools", async () => {
    const toolModule = await import("../ai-tools.js");
    gateway.resetAllProviderStatus("ai-user");
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1;
      if (calls === 1) return failure(400, "tools are not supported by this model");
      return sse("纯文本回答");
    }));
    const result = await gateway.runGatewayTurn({
      userId: "ai-user",
      preferredProviderId: providerA.id,
      messages: [{ role: "user", content: "hi" }],
      tools: toolModule.AI_CHAT_TOOL_SPECS,
      onDelta: () => {},
    });
    expect(result.text).toBe("纯文本回答");
    expect(calls).toBe(2);
  });

  it("executes a read-only tool and shows the call before the answer", async () => {
    tools = await import("../ai-tools.js");
    agent = await import("../chat-agent.js");
    gateway.resetAllProviderStatus("ai-user");
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "call_list", function: { name: "list_sources", arguments: "{}" } },
                  ],
                },
              },
            ],
          })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return sse("你的知识库目前没有来源。");
    }));
    const toolCalls: string[] = [];
    const result = await agent.runChatAgent({
      userId: "ai-user",
      sessionId: "chat-1",
      providerId: providerA.id,
      systemPrompt: "系统提示",
      history: [],
      content: "列出我的来源",
      onDelta: () => {},
      onToolCall: (call) => toolCalls.push(call.name),
    });
    expect(toolCalls).toEqual(["list_sources"]);
    expect(result.toolEvents).toHaveLength(1);
    expect(result.toolEvents[0].ok).toBe(true);
    expect(result.text).toContain("没有来源");
  });

  it("converts Anthropic tool_use and tool_result blocks across a tool round", async () => {
    const providerD = ai.createProvider("ai-user", {
      name: "Provider D",
      protocol: "anthropic",
      baseUrl: "https://d.test",
      apiKey: "key-d-1",
      model: "claude-test",
    });
    const bodies: Array<Record<string, unknown>> = [];
    let call = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, options: { body: string }) => {
      call += 1;
      bodies.push(JSON.parse(options.body) as Record<string, unknown>);
      if (call === 1) {
        return new Response(
          [
            `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "list_sources" } })}`,
            `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } })}`,
            `data: ${JSON.stringify({ type: "message_stop" })}`,
          ].join("\n\n") + "\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(
        `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "工具已执行。" } })}\n\n` +
          `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    }));
    const result = await agent.runChatAgent({
      userId: "ai-user",
      sessionId: "chat-anthropic",
      providerId: providerD.id,
      systemPrompt: "系统提示",
      history: [],
      content: "列出我的来源",
      onDelta: () => {},
    });
    expect(result.text).toContain("工具已执行");
    expect(result.toolEvents[0].name).toBe("list_sources");
    const second = bodies[1] as { messages: Array<{ role: string; content: unknown }> };
    const assistant = second.messages.find((message) => message.role === "assistant") as {
      content: Array<Record<string, unknown>>;
    };
    expect(assistant.content.some((block) => block.type === "tool_use" && block.id === "toolu_1")).toBe(true);
    const last = second.messages[second.messages.length - 1];
    expect(last.role).toBe("user");
    expect(JSON.stringify(last.content)).toContain("tool_result");
    expect(JSON.stringify(last.content)).toContain("toolu_1");
  });

  it("refuses write tools without explicit confirmation and redacts secrets", async () => {
    const refused = await tools.executeAiTool("ai-user", {
      id: "call_sync",
      name: "start_source_sync",
      arguments: JSON.stringify({ sourceId: "src_missing" }),
    });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("确认");
    const redacted = tools.redactToolValue({
      password: "secret",
      config: { token: "abc", path: "/tmp" },
    }) as Record<string, unknown>;
    expect(redacted.password).toBe("••••••");
    expect((redacted.config as Record<string, unknown>).token).toBe("••••••");
    expect((redacted.config as Record<string, unknown>).path).toBe("/tmp");
  });
});
