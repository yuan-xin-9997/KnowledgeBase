import { sourceFolders } from "../services/folders.js";
import { markdownImages, sourceDocumentPath } from "../services/document-images.js";
import {
  listCachedDocumentAssets,
  removeDocumentImages,
  resolveCachedAssetPath,
} from "../services/image-cache.js";
import { documentPathInfo } from "../services/document-meta.js";
import { getSourceRow, sourceConfig } from "../services/sources.js";
import { parseLocalConfig } from "../connectors/local.js";
import { createClient, parseSmbConfig } from "../connectors/smb.js";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../db.js";
import { requireUser } from "../auth.js";
import { parseQuery, sendError, searchDate } from "../util.js";
import { removeFromIndex, searchDocuments } from "../services/search.js";
import { contentTypeForText, isTextualContentType, TEXT_SAMPLE_BYTES } from "../services/text-response.js";
import type { DocumentAssetRow, DocumentRow } from "../types.js";

const listSchema = z.object({
  q: z.string().trim().max(500).optional(),
  mode: z.enum(["all", "title", "content", "attachment"]).optional(),
  sourceId: z.string().optional(),
  folder: z.string().max(4096).optional(),
  deduplicate: z.enum(["true", "false"]).transform(value => value === "true").optional(),
  kind: z.string().optional(),
  format: z.string().max(30).optional(),
  tag: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  sort: z.enum(["relevance", "newest", "oldest"]).optional(),
  page: z.coerce.number().int().min(1).max(100000).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});

function readTextSample(filePath: string, size: number, buffer?: Buffer): Buffer | undefined {
  if (buffer) return buffer.subarray(0, TEXT_SAMPLE_BYTES);
  if (size === 0) return Buffer.alloc(0);
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const sample = Buffer.alloc(Math.min(size, TEXT_SAMPLE_BYTES));
      const read = fs.readSync(fd, sample, 0, sample.length, 0);
      return sample.subarray(0, read);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function tagsOf(documentId: string): string[] {
  return (
    db
      .prepare("SELECT tag FROM document_tags WHERE document_id = ? ORDER BY tag")
      .all(documentId) as Array<{ tag: string }>
  ).map((row) => row.tag);
}

export default async function documentRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/documents/formats", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const { sourceId } = parseQuery(z.object({ sourceId: z.string().optional() }), request);
    const rows = db.prepare(`SELECT DISTINCT kb_format(mime_type, external_id, url, content_format, kind) AS format
      FROM documents WHERE user_id = ? AND deleted_at IS NULL ${sourceId ? "AND source_id = ?" : ""} ORDER BY format`)
      .all(user.id, ...(sourceId ? [sourceId] : [])) as Array<{ format: string }>;
    return { formats: rows.map(row => row.format) };
  });
  app.get("/api/documents", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const query = parseQuery(listSchema, request);
      const result = searchDocuments({
        userId: user.id,
        query: query.q,
        mode: query.mode,
        sourceId: query.sourceId,
        folder: query.folder,
        deduplicate: query.deduplicate,
        kind: query.kind,
        format: query.format,
        tag: query.tag,
        from: searchDate(query.from),
        to: searchDate(query.to, true),
        sort: query.sort,
        page: query.page,
        pageSize: query.pageSize,
      });
      reply.send(result);
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.get("/api/documents/folders", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const query = parseQuery(z.object({ sourceId: z.string(), parent: z.string().max(4096).optional(), reveal: z.string().max(4096).optional(), offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(500).default(200) }), request);
    return sourceFolders(user.id, query.sourceId, query.parent, query.offset, query.limit, query.reveal);
  });

  app.get("/api/documents/:id/image", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const { id } = request.params as { id: string };
      const { src } = parseQuery(z.object({ src: z.string().min(1).max(4096) }), request);
      const row = db.prepare("SELECT * FROM documents WHERE id = ? AND user_id = ? AND deleted_at IS NULL").get(id, user.id) as DocumentRow | undefined;
      if (!row) return reply.code(404).send({ error: "文档不存在" });
      const source = getSourceRow(user.id, row.source_id);
      const reference = decodeURIComponent(src.split(/[?#]/)[0]).replace(/\\/g, "/");
      if (/^[a-z][a-z0-9+.-]*:|^\/\/|\x00/i.test(reference)) return reply.code(400).send({ error: "无效图片路径" });
      const documentPath = sourceDocumentPath(row.external_id, source.type === "smb" ? parseSmbConfig(sourceConfig(source)).basePath : "");
      const relative = path.posix.normalize(reference.startsWith("/") ? reference.slice(1) : path.posix.join(path.posix.dirname(documentPath), reference));
      if (relative === ".." || relative.startsWith("../")) return reply.code(403).send({ error: "图片超出来源目录" });
      const mime = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.bmp': 'image/bmp' } as Record<string, string>)[path.posix.extname(relative).toLowerCase()];
      if (!mime) return reply.code(400).send({ error: "不支持的图片类型" });
      let buffer: Buffer;
      if (source.type === "local") {
        const root = await fs.promises.realpath(parseLocalConfig(sourceConfig(source)).path);
        const target = await fs.promises.realpath(path.resolve(root, relative));
        const inside = path.relative(root, target);
        if (path.isAbsolute(inside) || inside === ".." || inside.startsWith(".." + path.sep)) return reply.code(403).send({ error: "图片超出来源目录" });
        if ((await fs.promises.stat(target)).size > 20 * 1024 * 1024) return reply.code(413).send({ error: "图片超过20MB" });
        buffer = await fs.promises.readFile(target);
      } else if (source.type === "smb") {
        const settings = parseSmbConfig(sourceConfig(source));
        const client = createClient({ ...settings, maxFileSizeMb: 20 });
        try { buffer = await client.readFile(path.posix.join(settings.basePath.replace(/\\/g, "/"), relative).replace(/\//g, "\\")); }
        finally { client.disconnect(); }
      } else return reply.code(404).send({ error: "来源不支持本地图片" });
      return reply.header("Content-Type", mime).header("X-Content-Type-Options", "nosniff").header("Content-Security-Policy", "sandbox").header("Cache-Control", "private, max-age=300").send(buffer);
    } catch { return reply.code(404).send({ error: "图片当前不可访问" }); }
  });

  app.get("/api/documents/picker", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const query = parseQuery(
        z.object({
          q: z.string().trim().max(300).optional(),
          sourceId: z.string().optional(),
          limit: z.coerce.number().int().min(1).max(100).optional(),
        }),
        request,
      );
      const result = searchDocuments({
        userId: user.id,
        query: query.q,
        sourceId: query.sourceId,
        pageSize: query.limit ?? 30,
      });
      reply.send({
        items: result.items.map((item) => ({
          id: item.id,
          title: item.title,
          kind: item.kind,
          sourceId: item.sourceId,
          sourceName: item.sourceName,
          date: item.publishedAt || item.sourceCreatedAt,
        })),
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.get("/api/documents/:id", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const { id } = request.params as { id: string };
    const row = db
      .prepare(
        `SELECT d.*, s.name AS source_name, s.type AS source_type
         FROM documents d JOIN sources s ON s.id = d.source_id
         WHERE d.id = ? AND d.user_id = ?`,
      )
      .get(id, user.id) as (DocumentRow & { source_name: string; source_type: string }) | undefined;
    if (!row || row.deleted_at) {
      reply.code(404).send({ error: "文档不存在" });
      return;
    }
    let metadata: unknown = null;
    try {
      metadata = row.metadata ? JSON.parse(row.metadata) : null;
    } catch {
      metadata = null;
    }
    let basePath = "";
    if (row.source_type === "smb") {
      try { basePath = parseSmbConfig(sourceConfig(getSourceRow(user.id, row.source_id))).basePath; }
      catch { /* An unavailable source still renders its indexed location. */ }
    }
    const location = documentPathInfo(row.metadata, row.external_id, row.kind, row.title, basePath);
    reply.send({
      document: {
        id: row.id,
        sourceId: row.source_id,
        sourceName: row.source_name,
        sourceType: row.source_type,
        externalId: row.external_id,
        kind: row.kind,
        title: row.title,
        description: row.description,
        author: row.author,
        url: row.url,
        mimeType: row.mime_type,
        size: row.size,
        content: row.content_format === "markdown" && row.content ? markdownImages(row.content) : row.content,
        contentFormat: row.content_format,
        language: row.language,
        publishedAt: row.published_at,
        sourceCreatedAt: row.source_created_at,
        sourceUpdatedAt: row.source_updated_at,
        filePath: row.file_path,
        folder: location.folder,
        relativePath: location.relativePath,
        metadata,
        tags: tagsOf(row.id),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        assets: listCachedDocumentAssets(row.id),
        duplicates: row.file_hash ? db.prepare(`SELECT d.id, d.title, s.name AS sourceName FROM documents d JOIN sources s ON s.id = d.source_id WHERE d.user_id = ? AND d.file_hash = ? AND d.id != ? AND d.deleted_at IS NULL LIMIT 30`).all(user.id, row.file_hash, row.id) : [],
        fileAvailable: Boolean(row.file_path && fs.existsSync(row.file_path)) || row.source_type === "smb",
      },
    });
  });

  app.get("/api/documents/:id/assets/:assetId", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    try {
      const { id, assetId } = request.params as { id: string; assetId: string };
      const row = db
        .prepare(
          `SELECT a.* FROM document_assets a
           JOIN documents d ON d.id = a.document_id
           WHERE a.id = ? AND a.document_id = ? AND a.user_id = ? AND d.user_id = ?
             AND d.deleted_at IS NULL AND a.status = 'cached'`,
        )
        .get(assetId, id, user.id, user.id) as DocumentAssetRow | undefined;
      const mimeByExtension: Record<string, string> = {
        jpg: "image/jpeg",
        png: "image/png",
        gif: "image/gif",
        webp: "image/webp",
      };
      const extension = row?.file_name?.split(".").pop()?.toLowerCase() ?? "";
      if (!row || !row.file_name || !row.mime_type || mimeByExtension[extension] !== row.mime_type) {
        return reply.code(404).send({ error: "图片缓存不存在" });
      }
      const filePath = resolveCachedAssetPath(config.dataDir, user.id, row.source_id, row.file_name);
      if (!filePath) return reply.code(404).send({ error: "图片缓存不存在" });
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(filePath);
      } catch {
        return reply.code(404).send({ error: "图片缓存不存在" });
      }
      if (!stat.isFile()) return reply.code(404).send({ error: "图片缓存不存在" });
      const etag = row.sha256 ? `"${row.sha256}"` : null;
      if (etag) {
        reply.header("ETag", etag);
        const previous = request.headers["if-none-match"];
        if (typeof previous === "string" && previous.split(",").some((value) => value.trim() === etag)) {
          return reply.code(304).send();
        }
      }
      return reply
        .header("Content-Type", row.mime_type)
        .header("Content-Length", stat.size)
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "sandbox")
        .header("Cache-Control", "private, no-cache")
        .send(fs.createReadStream(filePath));
    } catch {
      return reply.code(404).send({ error: "图片缓存不存在" });
    }
  });

  app.get("/api/documents/:id/file", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const { id } = request.params as { id: string };
    const row = db
      .prepare("SELECT * FROM documents WHERE id = ? AND user_id = ? AND deleted_at IS NULL")
      .get(id, user.id) as DocumentRow | undefined;
    if (!row) {
      reply.code(404).send({ error: "文档不存在" });
      return;
    }
    let buffer: Buffer | undefined;
    let size: number;
    let filePath = row.file_path;
    try {
      const stat = filePath ? fs.statSync(filePath) : null;
      if (!stat?.isFile()) throw new Error("missing");
      size = stat.size;
    } catch {
      const source = getSourceRow(user.id, row.source_id);
      if (source.type !== "smb") return reply.code(404).send({ error: "原始文件当前不可访问" });
      const settings = parseSmbConfig(sourceConfig(source));
      const base = settings.basePath.replace(/\\/g, "/");
      const relative = sourceDocumentPath(row.external_id, base);
      if (/^[a-z][a-z0-9+.-]*:|^\/|\x00/i.test(relative) || relative.split("/").includes("..")) {
        return reply.code(403).send({ error: "文件超出来源目录" });
      }
      if (row.size && row.size > settings.maxFileSizeMb * 1024 * 1024) return reply.code(413).send({ error: "原文件超过来源的读取大小上限" });
      const client = createClient(settings);
      try {
        buffer = await client.readFile(path.posix.join(base, relative).replace(/\//g, "\\"));
      } catch {
        return reply.code(502).send({ error: "无法从 SMB 读取原文件，请检查来源连接与文件权限" });
      } finally { client.disconnect(); }
      size = buffer.length;
      filePath = row.external_id;
    }
    const cacheRelative = path.relative(path.resolve(config.dataDir, "attachments"), path.resolve(filePath!));
    const cached = cacheRelative !== "" && !path.isAbsolute(cacheRelative) && !cacheRelative.startsWith("..");
    const extension = path.extname(filePath!);
    const title = row.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() || "附件";
    const fileName = cached ? `${title}${title.toLowerCase().endsWith(extension.toLowerCase()) ? "" : extension}` : path.basename(filePath!);
    const mimeType = row.mime_type || "application/octet-stream";
    const contentType = contentTypeForText(
      mimeType,
      isTextualContentType(mimeType) ? readTextSample(filePath!, size, buffer) : undefined,
    );
    const range = request.headers.range;
    reply.header("Accept-Ranges", "bytes");
    reply.header("Content-Type", contentType);
    reply.header("X-Content-Type-Options", "nosniff");
    // PDF viewers need their built-in viewer; active document formats stay isolated.
    if (contentType.split(";")[0].trim().toLowerCase() !== "application/pdf") reply.header("Content-Security-Policy", "sandbox");
    reply.header(
      "Content-Disposition",
      `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    );
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match) {
        const suffix = !match[1] && match[2] ? Number(match[2]) : null;
          const start = suffix !== null ? Math.max(0, size - suffix) : Number(match[1] || 0);
          const end = suffix !== null ? size - 1 : Math.min(Number(match[2] || size - 1), size - 1);
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || size === 0 || (suffix !== null && suffix <= 0) || start >= size || end < start) {
            reply.code(416).header("Content-Range", `bytes */${size}`).send();
          return;
        }
        reply.code(206);
        reply.header("Content-Range", `bytes ${start}-${end}/${size}`);
        reply.header("Content-Length", end - start + 1);
        return reply.send(buffer ? buffer.subarray(start, end + 1) : fs.createReadStream(filePath!, { start, end }));
      }
    }
    reply.header("Content-Length", size);
    return reply.send(buffer ?? fs.createReadStream(filePath!));
  });

  app.delete("/api/documents/:id", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const { id } = request.params as { id: string };
    const row = db
      .prepare("SELECT id, source_id FROM documents WHERE id = ? AND user_id = ?")
      .get(id, user.id) as { id: string; source_id: string } | undefined;
    if (!row) {
      reply.code(404).send({ error: "文档不存在" });
      return;
    }
    const result = db
      .prepare("UPDATE documents SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .run(new Date().toISOString(), new Date().toISOString(), id, user.id);
    if (result.changes === 0) {
      reply.code(404).send({ error: "文档不存在" });
      return;
    }
    removeFromIndex(id);
    try {
      await removeDocumentImages(config.dataDir, user.id, row.source_id, id);
    } catch {
      console.warn("清理文档图片缓存失败");
    }
    reply.send({ ok: true });
  });
}
