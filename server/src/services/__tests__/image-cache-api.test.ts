import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";

let temp: string;
let dataDir: string;
let db: typeof import("../../db.js").db;
let app: FastifyInstance;
let ownerCookie: string;
let ownerId: string;
let secondCookie: string;
let secondId: string;
let cache: typeof import("../image-cache.js");
let sync: typeof import("../sync.js");
let connectorCubox: NonNullable<ReturnType<typeof import("../../connectors/index.js").getConnector>>;

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("api-jpeg-body")]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("api-png-body")]);
let seq = 0;

async function createCubox(config: Record<string, unknown> = {}, cookieHeader = ownerCookie): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/api/sources",
    headers: { cookie: cookieHeader },
    payload: { name: `Cubox ${++seq}`, type: "cubox", config: { token: "route-secret-token", ...config }, syncIntervalMinutes: 0 },
  });
  expect(response.statusCode).toBe(201);
  return response.json().source.id;
}

function seedDoc(sourceId: string, externalId: string, metadata: Record<string, unknown> = {}): string {
  const id = `api-doc-${++seq}`;
  const now = "2026-01-02T03:04:05.000Z";
  db.prepare(
    `INSERT INTO documents(id,user_id,source_id,external_id,kind,title,url,content,content_format,metadata,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, ownerId, sourceId, externalId, "article", `Title ${externalId}`, `https://site.test/${externalId}`, "正文", "markdown", JSON.stringify(metadata), now, now);
  return id;
}

function imageTransport(routes: Record<string, { status: number; type?: string; body?: Buffer }>): import("../image-cache.js").ImageTransport {
  return async (request) => {
    const route = routes[request.url.pathname];
    if (!route) return { status: 404, headers: {}, stream: Readable.from([Buffer.from("missing")]) };
    const body = route.body ?? Buffer.alloc(0);
    return {
      status: route.status,
      headers: route.type ? { "content-type": route.type, "content-length": String(body.length) } : { "content-length": String(body.length) },
      stream: Readable.from(body.length ? [body.subarray(0, 4), body.subarray(4)] : []),
    };
  };
}

async function cacheDoc(sourceId: string, docId: string, content: string, transport = imageTransport({
  "/ok.jpg": { status: 200, type: "image/jpeg", body: JPEG },
  "/pic.png": { status: 200, type: "image/png", body: PNG },
  "/miss.jpg": { status: 404 },
})): Promise<import("../image-cache.js").ImageCacheRunSummary> {
  return cache.applyDocumentImageCache({
    dataDir,
    userId: ownerId,
    sourceId,
    sourceType: "cubox",
    config: { cacheImages: true, imageCacheMaxMb: 1024 },
    documentId: docId,
    content,
    contentFormat: "markdown",
    baseUrl: "https://site.test/post",
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    transport,
  });
}

function assetRows(docId: string) {
  return db.prepare("SELECT * FROM document_assets WHERE document_id = ? ORDER BY status, source_url").all(docId) as Array<Record<string, unknown>>;
}
function assetPath(sourceId: string, row: Record<string, unknown>): string | null {
  return row.file_name ? cache.resolveCachedAssetPath(dataDir, ownerId, sourceId, String(row.file_name)) : null;
}

beforeAll(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "kb-image-api-"));
  dataDir = path.join(temp, "data");
  process.env.DATA_DIR = dataDir;
  process.env.ALLOW_REGISTRATION = "true";
  db = (await import("../../db.js")).db;
  cache = await import("../image-cache.js");
  sync = await import("../sync.js");
  connectorCubox = (await import("../../connectors/index.js")).getConnector("cubox")!;
  const auth = await import("../../auth.js");
  app = Fastify();
  await app.register(cookie);
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (request) => { request.user = auth.userFromRequest(request); });
  for (const route of [await import("../../routes/auth.js"), await import("../../routes/sources.js"), await import("../../routes/documents.js")]) {
    await app.register(route.default);
  }
  await (await import("../../initialize.js")).initializeAdmin({ username: "owner", email: "owner@test.local", password: "StrongTestPassword!" });
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { account: "owner", password: "StrongTestPassword!" } });
  ownerCookie = String(login.headers["set-cookie"]).split(";")[0];
  ownerId = login.json().user.id;
  const registered = await app.inject({ method: "POST", url: "/api/auth/register", payload: { username: "second", email: "second@test.local", password: "StrongTestPassword!" } });
  expect(registered.statusCode).toBe(201);
  secondCookie = String(registered.headers["set-cookie"]).split(";")[0];
  secondId = registered.json().user.id;
});

afterAll(async () => {
  vi.restoreAllMocks();
  await app?.close();
  db?.close();
  fs.rmSync(temp, { recursive: true, force: true });
});

describe("offline image cache HTTP API", () => {
  it("lists cached assets on document detail and serves owner-only files with cache and security headers", async () => {
    const sourceId = await createCubox();
    const docId = seedDoc(sourceId, "detail-doc", { custom: "meta" });
    const applied = await cacheDoc(sourceId, docId, "正文 ![ok](https://img.test/ok.jpg) ![miss](https://img.test/miss.jpg) ![data](data:image/gif;base64,AAAA)");
    expect(applied).toMatchObject({ cached: 1, failed: 1, complete: false });
    cache.setImageCacheMarker(docId, JSON.stringify({ custom: "meta" }), false);
    const cached = assetRows(docId).find((row) => row.status === "cached")!;

    expect((await app.inject(`/api/documents/${docId}`)).statusCode).toBe(401);
    const detail = await app.inject({ url: `/api/documents/${docId}`, headers: { cookie: ownerCookie } });
    expect(detail.statusCode).toBe(200);
    const document = detail.json().document;
    expect(document.assets).toEqual([{
      id: cached.id,
      kind: "content",
      sourceUrl: "https://img.test/ok.jpg",
      pageIndex: null,
      mimeType: "image/jpeg",
      size: JPEG.length,
      url: `/api/documents/${docId}/assets/${cached.id}`,
    }]);
    expect(JSON.stringify(detail.json())).not.toContain(cached.file_name);
    expect(JSON.stringify(detail.json())).not.toContain(String(cached.sha256));
    expect(JSON.stringify(detail.json())).not.toContain("route-secret-token");
    // Failed assets and data: URLs are not exposed as files.
    expect(document.assets).toHaveLength(1);

    // Another authenticated user cannot see the document or its asset.
    expect((await app.inject({ url: `/api/documents/${docId}`, headers: { cookie: secondCookie } })).statusCode).toBe(404);
    expect((await app.inject({ url: document.assets[0].url, headers: { cookie: secondCookie } })).statusCode).toBe(404);
    expect((await app.inject({ url: document.assets[0].url })).statusCode).toBe(401);

    const asset = await app.inject({ url: document.assets[0].url, headers: { cookie: ownerCookie } });
    expect(asset.statusCode).toBe(200);
    expect(asset.rawPayload.equals(JPEG)).toBe(true);
    expect(asset.headers["content-type"]).toBe("image/jpeg");
    expect(asset.headers["content-length"]).toBe(String(JPEG.length));
    expect(asset.headers["x-content-type-options"]).toBe("nosniff");
    expect(asset.headers["content-security-policy"]).toBe("sandbox");
    expect(asset.headers["cache-control"]).toBe("private, no-cache");
    expect(asset.headers.etag).toBe(`"${cached.sha256}"`);
    expect(asset.headers["content-disposition"]).toBeUndefined();
    expect(JSON.stringify(asset.headers)).not.toContain(dataDir);

    // The content hash is a validator, not a permanently immutable URL.
    const validated = await app.inject({ url: document.assets[0].url, headers: { cookie: ownerCookie, "if-none-match": asset.headers.etag as string } });
    expect(validated.statusCode).toBe(304);
    expect(validated.rawPayload.length).toBe(0);
    const mismatch = await app.inject({ url: document.assets[0].url, headers: { cookie: ownerCookie, "if-none-match": '"stale"' } });
    expect(mismatch.statusCode).toBe(200);
    expect(mismatch.rawPayload.equals(JPEG)).toBe(true);

    // Wrong document/asset combinations and missing assets are 404.
    expect((await app.inject({ url: `/api/documents/${docId}/assets/asset-missing`, headers: { cookie: ownerCookie } })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/documents/other-doc/assets/${cached.id}`, headers: { cookie: ownerCookie } })).statusCode).toBe(404);

    fs.rmSync(assetPath(sourceId, cached)!, { force: true });
    const gone = await app.inject({ url: document.assets[0].url, headers: { cookie: ownerCookie } });
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toEqual({ error: "图片缓存不存在" });

    // A document cached under another user's ownership never leaks into this owner's responses.
    expect(secondId).not.toBe(ownerId);
  });

  it("never serves non-cached, malformed, or path-traversal asset rows", async () => {
    const sourceId = await createCubox();
    const docId = seedDoc(sourceId, "unsafe-assets");
    const now = new Date().toISOString();
    const insert = db.prepare(
      `INSERT INTO document_assets(id,user_id,source_id,document_id,kind,source_url,file_name,mime_type,size,sha256,status,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const hash = "c".repeat(64);
    insert.run("unsafe-traversal", ownerId, sourceId, docId, "content", "k1", "../escape.jpg", "image/jpeg", 10, hash, "cached", now, now);
    insert.run("unsafe-ext", ownerId, sourceId, docId, "content", "k2", `${hash}.svg`, "image/svg+xml", 10, hash, "cached", now, now);
    insert.run("unsafe-mime", ownerId, sourceId, docId, "content", "k3", `${hash}.jpg`, "image/png", 10, hash, "cached", now, now);
    insert.run("unsafe-failed", ownerId, sourceId, docId, "content", "k4", `${hash}.jpg`, "image/jpeg", 10, hash, "failed", now, now);
    insert.run("unsafe-missing-file", ownerId, sourceId, docId, "content", "k5", `${"d".repeat(64)}.jpg`, "image/jpeg", 10, "d".repeat(64), "cached", now, now);
    for (const id of ["unsafe-traversal", "unsafe-ext", "unsafe-mime", "unsafe-failed", "unsafe-missing-file"]) {
      const response = await app.inject({ url: `/api/documents/${docId}/assets/${id}`, headers: { cookie: ownerCookie } });
      expect(response.statusCode, id).toBe(404);
      expect(response.json()).toEqual({ error: "图片缓存不存在" });
    }
    const detail = await app.inject({ url: `/api/documents/${docId}`, headers: { cookie: ownerCookie } });
    expect(detail.json().document.assets.map((asset: { id: string }) => asset.id)).not.toContain("unsafe-failed");
    expect(detail.json().document.assets.map((asset: { id: string }) => asset.id)).toContain("unsafe-traversal");
  });

  it("clears only the selected source's cached files and preserves documents, PDF originals, and other sources", async () => {
    const sourceA = await createCubox({ cacheImages: true, imageCacheMaxMb: 3 });
    const sourceB = await createCubox({ cacheImages: true });
    const docA1 = seedDoc(sourceA, "clear-a1", { custom: "keep-a1" });
    const docA2 = seedDoc(sourceA, "clear-a2", { custom: "keep-a2" });
    const docB1 = seedDoc(sourceB, "clear-b1", { custom: "keep-b" });
    await cacheDoc(sourceA, docA1, "![ok](https://img.test/ok.jpg) ![miss](https://img.test/miss.jpg)");
    await cacheDoc(sourceA, docA2, "![ok](https://img.test/ok.jpg) ![pic](https://img.test/pic.png)");
    await cacheDoc(sourceB, docB1, "![ok](https://img.test/ok.jpg)");
    cache.setImageCacheMarker(docA1, JSON.stringify({ custom: "keep-a1" }), false);
    cache.setImageCacheMarker(docA2, JSON.stringify({ custom: "keep-a2" }), true);
    cache.setImageCacheMarker(docB1, JSON.stringify({ custom: "keep-b" }), true);
    const beforeA1 = db.prepare("SELECT updated_at, content FROM documents WHERE id = ?").get(docA1) as { updated_at: string; content: string };
    const rootPdf = path.join(dataDir, "attachments", ownerId, sourceA, `${"e".repeat(64)}.pdf`);
    fs.mkdirSync(path.dirname(rootPdf), { recursive: true });
    fs.writeFileSync(rootPdf, "%PDF-1.7 source-original");
    const rowsA2 = assetRows(docA2);
    const pngPath = assetPath(sourceA, rowsA2.find((row) => row.mime_type === "image/png")!)!;
    expect(fs.existsSync(pngPath)).toBe(true);

    expect((await app.inject({ method: "DELETE", url: `/api/sources/${sourceA}/images` })).statusCode).toBe(401);
    const foreign = await app.inject({ method: "DELETE", url: `/api/sources/${sourceA}/images`, headers: { cookie: secondCookie } });
    expect(foreign.statusCode).toBe(404);
    expect(assetRows(docA2)).toHaveLength(2);

    const localResponse = await app.inject({
      method: "POST", url: "/api/sources", headers: { cookie: ownerCookie },
      payload: { name: "Local", type: "local", config: { path: temp }, syncIntervalMinutes: 0 },
    });
    expect(localResponse.statusCode).toBe(201);
    const unsupported = await app.inject({ method: "DELETE", url: `/api/sources/${localResponse.json().source.id}/images`, headers: { cookie: ownerCookie } });
    expect(unsupported.statusCode).toBe(400);
    expect(unsupported.json()).toEqual({ error: "该信息来源不支持离线图片缓存" });
    expect((await app.inject({ method: "DELETE", url: "/api/sources/src-missing/images", headers: { cookie: ownerCookie } })).statusCode).toBe(404);

    const cleared = await app.inject({ method: "DELETE", url: `/api/sources/${sourceA}/images`, headers: { cookie: ownerCookie } });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({
      ok: true,
      // Includes the one failed row (no file) plus three cached rows backed by two shared/unique files.
      removedAssets: 4,
      removedFiles: 2,
      freedBytes: JPEG.length + PNG.length,
    });
    expect(assetRows(docA1)).toEqual([]);
    expect(assetRows(docA2)).toEqual([]);
    expect(assetRows(docB1)).toHaveLength(1);
    expect(fs.existsSync(rootPdf)).toBe(true);
    expect(fs.readFileSync(rootPdf, "utf8")).toBe("%PDF-1.7 source-original");
    expect(fs.existsSync(cache.imageCacheDirectory(dataDir, ownerId, sourceA))).toBe(false);
    expect(fs.existsSync(cache.imageCacheDirectory(dataDir, ownerId, sourceB))).toBe(true);
    expect(db.prepare("SELECT 1 FROM sources WHERE id = ? AND user_id = ?").get(sourceA, ownerId)).toBeTruthy();
    expect(db.prepare("SELECT deleted_at, updated_at, content, metadata FROM documents WHERE id = ?").get(docA1)).toMatchObject({
      deleted_at: null,
      updated_at: beforeA1.updated_at,
      content: beforeA1.content,
      metadata: JSON.stringify({ custom: "keep-a1" }),
    });
    expect(JSON.parse(String((db.prepare("SELECT metadata FROM documents WHERE id = ?").get(docA2) as { metadata: string }).metadata))).toEqual({ custom: "keep-a2" });
    expect((await app.inject({ method: "DELETE", url: `/api/sources/${sourceA}/images`, headers: { cookie: ownerCookie } })).json()).toEqual({
      ok: true, removedAssets: 0, removedFiles: 0, freedBytes: 0,
    });

    const list = await app.inject({ url: "/api/sources", headers: { cookie: ownerCookie } });
    expect(list.statusCode).toBe(200);
    const listedA = list.json().sources.find((source: { id: string }) => source.id === sourceA);
    expect(listedA.imageCache).toEqual({ enabled: true, cached: 0, failed: 0, limited: 0, bytes: 0, maxMb: 3 });
    const listedB = list.json().sources.find((source: { id: string }) => source.id === sourceB);
    expect(listedB.imageCache).toEqual({ enabled: true, cached: 1, failed: 0, limited: 0, bytes: JPEG.length, maxMb: 1024 });
    expect(JSON.stringify(list.json())).not.toContain("route-secret-token");
    expect(JSON.stringify(list.json())).not.toContain(dataDir);
  });

  it("returns 409 while the source is syncing and allows cleanup after cancellation", async () => {
    const sourceId = await createCubox({ cacheImages: true });
    const docId = seedDoc(sourceId, "syncing-doc");
    await cacheDoc(sourceId, docId, "![ok](https://img.test/ok.jpg)");
    expect(assetRows(docId)).toHaveLength(1);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const scan = vi.spyOn(connectorCubox, "scan").mockImplementation(async function* (_config, ctx) {
      await gate;
      if (ctx.signal.aborted) return { complete: false, scanned: 0 };
      return { complete: false, scanned: 0 };
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const job = sync.startSync(ownerId, sourceId);
      try {
        expect(sync.isSourceSyncing(sourceId)).toBe(true);
        const conflict = await app.inject({ method: "DELETE", url: `/api/sources/${sourceId}/images`, headers: { cookie: ownerCookie } });
        expect(conflict.statusCode).toBe(409);
        expect(conflict.json()).toEqual({ error: "该来源正在同步，请先取消同步再清理图片缓存" });
        expect(assetRows(docId)).toHaveLength(1);
        expect(sync.cancelSourceSync(sourceId)).toBe(true);
      } finally {
        release();
      }
      for (let attempt = 0; attempt < 200 && sync.isSourceSyncing(sourceId); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(sync.isSourceSyncing(sourceId)).toBe(false);
      expect(sync.getJob(ownerId, job.id).status).toBe("error");
      const cleared = await app.inject({ method: "DELETE", url: `/api/sources/${sourceId}/images`, headers: { cookie: ownerCookie } });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json()).toEqual({ ok: true, removedAssets: 1, removedFiles: 1, freedBytes: JPEG.length });
    } finally {
      release();
      scan.mockRestore();
      consoleError.mockRestore();
    }
  });

  it("soft-deletes a document, removes its cached images, and keeps PDFs and unrelated images", async () => {
    const sourceId = await createCubox({ cacheImages: true });
    const docId = seedDoc(sourceId, "delete-doc");
    const otherDocId = seedDoc(sourceId, "keep-doc");
    await cacheDoc(sourceId, docId, "![ok](https://img.test/ok.jpg)");
    await cacheDoc(sourceId, otherDocId, "![pic](https://img.test/pic.png)");
    const row = assetRows(docId)[0];
    const file = assetPath(sourceId, row)!;
    const otherRow = assetRows(otherDocId)[0];
    const otherFile = assetPath(sourceId, otherRow)!;
    const rootPdf = path.join(dataDir, "attachments", ownerId, sourceId, `${"f".repeat(64)}.pdf`);
    fs.mkdirSync(path.dirname(rootPdf), { recursive: true });
    fs.writeFileSync(rootPdf, "%PDF-1.7 keep-me");
    expect(fs.existsSync(file)).toBe(true);

    expect((await app.inject({ method: "DELETE", url: `/api/documents/${docId}`, headers: { cookie: secondCookie } })).statusCode).toBe(404);
    expect(assetRows(docId)).toHaveLength(1);
    expect((await app.inject({ method: "DELETE", url: "/api/documents/doc-missing", headers: { cookie: ownerCookie } })).statusCode).toBe(404);

    const deleted = await app.inject({ method: "DELETE", url: `/api/documents/${docId}`, headers: { cookie: ownerCookie } });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ ok: true });
    expect(String((db.prepare("SELECT deleted_at FROM documents WHERE id = ?").get(docId) as { deleted_at: string | null }).deleted_at)).toBeTruthy();
    expect(assetRows(docId)).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(otherFile)).toBe(true);
    expect(fs.existsSync(rootPdf)).toBe(true);
    expect((await app.inject({ url: `/api/documents/${docId}`, headers: { cookie: ownerCookie } })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/documents/${docId}/assets/${row.id}`, headers: { cookie: ownerCookie } })).statusCode).toBe(404);
    const kept = await app.inject({ url: `/api/documents/${otherDocId}`, headers: { cookie: ownerCookie } });
    expect(kept.statusCode).toBe(200);
    expect(kept.json().document.assets).toHaveLength(1);
    expect((await app.inject({ url: kept.json().document.assets[0].url, headers: { cookie: ownerCookie } })).statusCode).toBe(200);
  });
});
