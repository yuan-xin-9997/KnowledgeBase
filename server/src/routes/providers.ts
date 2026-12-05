import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth.js";
import { parseBody, sendError } from "../util.js";
import {
  createProvider,
  deleteProvider,
  getProviderRow,
  listProviders,
  publicProvider,
  reorderProviders,
  resetProviderStatus,
  updateProvider,
} from "../services/ai.js";
import {
  createKey,
  deleteKey,
  getKeyRow,
  listKeyRows,
  publicKey,
  reorderKeys,
  resetKey,
  updateKey,
} from "../services/ai-keys.js";
import {
  createMapping,
  deleteMapping,
  listMappings,
  listRouteLogs,
  resetAllProviderStatus,
  testProvider,
  testProviderKey,
} from "../services/ai-gateway.js";

const baseUrlSchema = z
  .string()
  .trim()
  .min(1, "请输入 Base URL")
  .max(500, "Base URL 过长")
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }, "Base URL 必须是 http:// 或 https:// 开头的有效地址");

const optionalBaseUrl = z
  .string()
  .trim()
  .max(500, "Base URL 过长")
  .nullable()
  .optional()
  .refine((value) => {
    if (value === null || value === undefined || value === "") return true;
    try {
      const parsed = new URL(value);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }, "Base URL 必须是 http:// 或 https:// 开头的有效地址");

const apiKeySchema = z.string().trim().min(1, "请输入 API Key").max(2000);

const createSchema = z.object({
  name: z.string().trim().min(1, "请输入配置名称").max(100, "配置名称过长"),
  protocol: z.enum(["openai", "anthropic"], { message: "协议必须是 openai 或 anthropic" }),
  baseUrl: baseUrlSchema,
  apiKey: apiKeySchema,
  model: z.string().trim().min(1, "请输入模型名称").max(200, "模型名称过长"),
  temperature: z.number().min(0, "温度不能小于 0").max(2, "温度不能大于 2").optional(),
  maxTokens: z.number().int().min(1, "最大 Token 数至少为 1").max(32768, "最大 Token 数不能超过 32768").optional(),
});

const patchSchema = z.object({
  name: z.string().trim().min(1, "配置名称不能为空").max(100, "配置名称过长").optional(),
  protocol: z.enum(["openai", "anthropic"], { message: "协议必须是 openai 或 anthropic" }).optional(),
  baseUrl: baseUrlSchema.optional(),
  // An empty string means "keep the stored key".
  apiKey: z.string().trim().max(2000).optional(),
  model: z.string().trim().min(1, "模型名称不能为空").max(200, "模型名称过长").optional(),
  temperature: z.number().min(0, "温度不能小于 0").max(2, "温度不能大于 2").optional(),
  maxTokens: z.number().int().min(1, "最大 Token 数至少为 1").max(32768, "最大 Token 数不能超过 32768").optional(),
  priority: z.number().int().min(0).max(10000).optional(),
  enabled: z.boolean().optional(),
});

const keyCreateSchema = z.object({
  name: z.string().trim().max(100).optional(),
  apiKey: apiKeySchema,
  baseUrl: optionalBaseUrl,
  priority: z.number().int().min(0).max(10000).optional(),
});

const keyPatchSchema = z.object({
  name: z.string().trim().max(100).optional(),
  apiKey: z.string().trim().max(2000).optional(),
  baseUrl: optionalBaseUrl,
  priority: z.number().int().min(0).max(10000).optional(),
  status: z.enum(["active", "cooldown", "invalid", "disabled"]).optional(),
});

const reorderSchema = z.object({
  ids: z.array(z.string().trim().min(1)).min(1).max(200),
});

const mappingSchema = z.object({
  fromProviderId: z.string().trim().min(1),
  fromModel: z.string().trim().min(1).max(200),
  toProviderId: z.string().trim().min(1),
  toModel: z.string().trim().min(1).max(200),
});

export default async function providerRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/providers", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const providers = listProviders(user.id);
      reply.send({
        providers: providers.map(publicProvider),
        mappings: listMappings(user.id),
        routeLogs: listRouteLogs(user.id, 20),
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.post("/api/providers", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const body = parseBody(createSchema, request);
      const row = createProvider(user.id, body);
      reply.code(201).send({ provider: publicProvider(row) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.post("/api/providers/reorder", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      reorderProviders(user.id, parseBody(reorderSchema, request).ids);
      reply.send({ providers: listProviders(user.id).map(publicProvider) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.post("/api/providers/reset", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      resetAllProviderStatus(user.id);
      reply.send({ providers: listProviders(user.id).map(publicProvider) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.get("/api/providers/mappings", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      reply.send({ mappings: listMappings(user.id) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.post("/api/providers/mappings", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const row = createMapping(user.id, parseBody(mappingSchema, request));
      reply.code(201).send({ mapping: row, mappings: listMappings(user.id) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.delete("/api/providers/mappings/:mappingId", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      deleteMapping(user.id, (request.params as { mappingId: string }).mappingId);
      reply.send({ ok: true, mappings: listMappings(user.id) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.get("/api/providers/route-logs", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const limit = Number((request.query as { limit?: string } | undefined)?.limit ?? 50);
      reply.send({ logs: listRouteLogs(user.id, Number.isFinite(limit) ? limit : 50) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.patch("/api/providers/:id", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const { id } = request.params as { id: string };
      const body = parseBody(patchSchema, request);
      const row = updateProvider(user.id, id, body);
      reply.send({ provider: publicProvider(row) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.delete("/api/providers/:id", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const { id } = request.params as { id: string };
      deleteProvider(user.id, id);
      reply.send({ ok: true });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.post("/api/providers/:id/reset", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const { id } = request.params as { id: string };
      resetProviderStatus(user.id, id);
      reply.send({ provider: publicProvider(getProviderRow(user.id, id)) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.post("/api/providers/:id/test", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const { id } = request.params as { id: string };
      const provider = getProviderRow(user.id, id);
      reply.send(await testProvider(provider));
    } catch (error) {
      // A failed connection test is not a server error.
      reply.send({
        ok: false,
        message: error instanceof Error ? error.message : "连接测试失败",
        keys: [],
      });
    }
  });

  app.post("/api/providers/:id/keys", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const { id } = request.params as { id: string };
      const provider = getProviderRow(user.id, id);
      const body = parseBody(keyCreateSchema, request);
      const row = createKey(provider.id, user.id, body);
      reply.code(201).send({ key: publicKey(row), provider: publicProvider(getProviderRow(user.id, id)) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.post("/api/providers/:id/keys/reorder", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const { id } = request.params as { id: string };
      const provider = getProviderRow(user.id, id);
      reorderKeys(provider.id, parseBody(reorderSchema, request).ids);
      reply.send({ keys: listKeyRows(provider.id).map(publicKey) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.patch("/api/providers/:id/keys/:keyId", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const { id, keyId } = request.params as { id: string; keyId: string };
      const provider = getProviderRow(user.id, id);
      const row = updateKey(provider.id, keyId, parseBody(keyPatchSchema, request));
      reply.send({ key: publicKey(row), provider: publicProvider(getProviderRow(user.id, id)) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.delete("/api/providers/:id/keys/:keyId", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const { id, keyId } = request.params as { id: string; keyId: string };
      const provider = getProviderRow(user.id, id);
      deleteKey(provider.id, keyId);
      reply.send({ ok: true, provider: publicProvider(getProviderRow(user.id, id)) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.post("/api/providers/:id/keys/:keyId/reset", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const { id, keyId } = request.params as { id: string; keyId: string };
      const provider = getProviderRow(user.id, id);
      getKeyRow(provider.id, keyId);
      resetKey(keyId);
      reply.send({ provider: publicProvider(getProviderRow(user.id, id)) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.post("/api/providers/:id/keys/:keyId/test", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const { id, keyId } = request.params as { id: string; keyId: string };
      const provider = getProviderRow(user.id, id);
      const key = getKeyRow(provider.id, keyId);
      reply.send(await testProviderKey(provider, key));
    } catch (error) {
      reply.send({
        ok: false,
        message: error instanceof Error ? error.message : "连接测试失败",
      });
    }
  });

  app.post("/api/providers/:id/keys/:keyId/enabled", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const { id, keyId } = request.params as { id: string; keyId: string };
      const provider = getProviderRow(user.id, id);
      const key = getKeyRow(provider.id, keyId);
      const enabled = Boolean((request.body as { enabled?: boolean } | null)?.enabled);
      updateKey(provider.id, keyId, { status: enabled ? "active" : "disabled" });
      if (enabled && key.status === "disabled") resetKey(keyId);
      reply.send({ provider: publicProvider(getProviderRow(user.id, id)) });
    } catch (error) {
      sendError(reply, error);
    }
  });
}
