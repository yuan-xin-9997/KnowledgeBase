import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { LoadedImageCandidate } from "../../connectors/types.js";
import type { ImageTransport } from "../image-cache.js";

let temp: string;
let dataDir: string;
let db: typeof import("../../db.js").db;
let sync: typeof import("../sync.js");
let sources: typeof import("../sources.js");
let cache: typeof import("../image-cache.js");
const USER_ID = "sync-image-user";

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("sync-image-jpeg")]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("sync-image-png")]);

interface TestItem {
  externalId: string;
  title: string;
  sourceUpdatedAt: string;
  content: string;
  contentFormat?: "text" | "markdown" | "html";
  url?: string;
  images?: LoadedImageCandidate[];
  loadError?: Error;
}
let scanItems: TestItem[] = [];
let scanComplete = true;
let loadCounts: Record<string, number> = {};
let onLoad: ((item: TestItem) => void) | null = null;

interface FakeResponse {
  status: number;
  headers: Record<string, string>;
  body?: Buffer;
  stream?: Readable;
}
type RouteHandler = (request: { url: URL; signal: AbortSignal }) => FakeResponse | Promise<FakeResponse>;
let routes: Map<string, RouteHandler>;
let transportCalls: string[];
let activeTransport: ImageTransport;

const imageResponse = (body: Buffer, type = "image/jpeg"): FakeResponse => ({
  status: 200,
  headers: { "content-type": type, "content-length": String(body.length) },
  body,
});

function uniqueImage(pathName: string, base: Buffer = JPEG, type = "image/jpeg"): FakeResponse {
  return imageResponse(Buffer.concat([base, Buffer.from(`:${pathName}`)]), type);
}

function resetTransport(): void {
  transportCalls = [];
  routes = new Map();
  routes.set("/a.jpg", () => uniqueImage("/a.jpg"));
  routes.set("/ok.jpg", () => uniqueImage("/ok.jpg"));
  routes.set("/flaky.jpg", () => ({ status: 404, headers: {}, body: Buffer.from("missing") }));
  routes.set("/off-new.jpg", () => uniqueImage("/off-new.jpg"));
  activeTransport = async (request) => {
    transportCalls.push(request.url.pathname);
    const handler = routes.get(request.url.pathname);
    const response = handler ? await handler({ url: request.url, signal: request.signal }) : { status: 404, headers: {}, body: Buffer.from("missing") };
    return {
      status: response.status,
      headers: response.headers,
      stream: response.stream ?? Readable.from(response.body ? [response.body.subarray(0, 5), response.body.subarray(5)] : []),
    };
  };
}

async function runSync() {
  const jobId = `job-${crypto.randomUUID()}`;
  db.prepare("INSERT INTO sync_jobs(id, source_id, user_id, status, created_at) VALUES(?,?,?,'queued',?)").run(jobId, currentSourceId, USER_ID, new Date().toISOString());
  return sync.runJob(USER_ID, currentSourceId, jobId, {
    imageLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    imageTransport: activeTransport,
    imageTimeoutMs: 5000,
  });
}
let currentSourceId = "";

function createSource(config: Record<string, unknown>): string {
  const row = sources.createSource(USER_ID, {
    name: "Cubox image sync test",
    type: "cubox",
    config: { token: "sync-image-source-secret", ...config },
    syncIntervalMinutes: 0,
  });
  return row.id;
}

function docRow(externalId: string) {
  return db.prepare("SELECT * FROM documents WHERE source_id = ? AND external_id = ?").get(currentSourceId, externalId) as Record<string, unknown>;
}
function assetsOf(externalId: string) {
  const doc = docRow(externalId);
  return db.prepare("SELECT * FROM document_assets WHERE document_id = ? ORDER BY source_url").all(doc.id) as Array<Record<string, unknown>>;
}
function assetFile(row: Record<string, unknown>): string | null {
  if (!row.file_name) return null;
  return cache.resolveCachedAssetPath(dataDir, USER_ID, currentSourceId, String(row.file_name));
}

beforeAll(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "kb-sync-image-"));
  dataDir = path.join(temp, "data");
  process.env.DATA_DIR = dataDir;
  db = (await import("../../db.js")).db;
  cache = await import("../image-cache.js");
  sources = await import("../sources.js");
  sync = await import("../sync.js");
  db.prepare("INSERT INTO users(id,email,username,password_hash,created_at,role) VALUES(?,?,?,?,?,'admin')").run(USER_ID, "sync-image@test.local", "syncimage", "x", new Date().toISOString());
  resetTransport();
  const cubox = (await import("../../connectors/index.js")).getConnector("cubox")!;
  vi.spyOn(cubox, "scan").mockImplementation(async function* (_config, ctx) {
    for (const item of scanItems) {
      if (ctx.signal.aborted) return { complete: false, scanned: 0 };
      yield {
        externalId: item.externalId,
        title: item.title,
        kind: "article" as const,
        url: item.url ?? `https://site.test/${item.externalId}`,
        sourceUpdatedAt: item.sourceUpdatedAt,
        load: async () => {
          loadCounts[item.externalId] = (loadCounts[item.externalId] ?? 0) + 1;
          onLoad?.(item);
          if (item.loadError) throw item.loadError;
          return {
            content: item.content,
            contentFormat: item.contentFormat ?? "markdown" as const,
            ...(item.images ? { images: item.images } : {}),
          };
        },
      };
    }
    return { complete: scanComplete, scanned: scanItems.length };
  });
});

afterAll(() => {
  vi.restoreAllMocks();
  sync?.stopScheduler();
  db?.close();
  fs.rmSync(temp, { recursive: true, force: true });
});

describe("sync integration with opt-in offline image cache", () => {
  it("defaults off, backfills unchanged documents, retains old images while off, and cleans up on delete", async () => {
    resetTransport();
    scanItems = [{ externalId: "life-a", title: "生命周期 A", sourceUpdatedAt: "2026-01-01T00:00:00.000Z", content: "正文 ![A](https://img.test/a.jpg)" }];
    scanComplete = true;
    loadCounts = {};
    onLoad = null;
    currentSourceId = createSource({ cacheImages: false, imageCacheMaxMb: 2 });

    // Default/disabled: body syncs normally, no assets are created or downloaded.
    const off = await runSync();
    expect(off).toMatchObject({ created: 1, errors: 0, complete: true, deleted: 0 });
    expect(transportCalls).toEqual([]);
    expect(assetsOf("life-a")).toEqual([]);
    expect(JSON.parse(String(docRow("life-a").metadata))).not.toHaveProperty("imageCacheComplete");
    expect(fs.existsSync(cache.imageCacheDirectory(dataDir, USER_ID, currentSourceId))).toBe(false);

    // Enabling cache fills an already-synced, unchanged document without modifying its body/timestamp.
    sources.updateSource(USER_ID, currentSourceId, { config: { cacheImages: true } });
    const beforeBackfill = docRow("life-a");
    const firstBackfill = await runSync();
    expect(firstBackfill).toMatchObject({ skipped: 1, created: 0, updated: 0, errors: 0, complete: true });
    expect(firstBackfill.note).toContain("新增 1 张");
    expect(transportCalls).toEqual(["/a.jpg"]);
    expect(assetsOf("life-a")).toHaveLength(1);
    expect(assetsOf("life-a")[0].status).toBe("cached");
    expect(fs.existsSync(assetFile(assetsOf("life-a")[0])!)).toBe(true);
    const afterBackfill = docRow("life-a");
    expect(afterBackfill.updated_at).toBe(beforeBackfill.updated_at);
    expect(afterBackfill.content).toBe(beforeBackfill.content);
    expect(JSON.parse(String(afterBackfill.metadata))).toMatchObject({ imageCacheComplete: true });
    expect(loadCounts["life-a"]).toBe(2);
    const publicRow = sources.publicSource(sources.getSourceRow(USER_ID, currentSourceId));
    expect(publicRow.imageCache).toMatchObject({ enabled: true, cached: 1, failed: 0, limited: 0, maxMb: 2 });
    expect(JSON.stringify(publicRow)).not.toContain("sync-image-source-secret");

    // Complete marker skips both re-download and body loading on the next unchanged sync.
    const settled = await runSync();
    expect(settled).toMatchObject({ skipped: 1, errors: 0, complete: true });
    expect(settled.note).toBeUndefined();
    expect(transportCalls).toEqual(["/a.jpg"]);
    expect(loadCounts["life-a"]).toBe(2);

    // Failed images are recorded without failing the document sync; the next unchanged sync retries them.
    scanItems.push({
      externalId: "life-b",
      title: "生命周期 B",
      sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
      content: "![ok](https://img.test/ok.jpg) ![flaky](https://img.test/flaky.jpg)",
    });
    const partial = await runSync();
    expect(partial).toMatchObject({ created: 1, skipped: 1, errors: 0, complete: true });
    expect(partial.note).toContain("新增 1 张");
    expect(partial.note).toContain("失败 1 张");
    expect(JSON.parse(String(docRow("life-b").metadata))).not.toHaveProperty("imageCacheComplete");
    expect(assetsOf("life-b").map((row) => [row.source_url, row.status])).toEqual([
      ["https://img.test/flaky.jpg", "failed"],
      ["https://img.test/ok.jpg", "cached"],
    ]);
    expect(cache.listCachedDocumentAssets(String(docRow("life-b").id))).toHaveLength(1);
    expect(transportCalls).toEqual(["/a.jpg", "/ok.jpg", "/flaky.jpg"]);
    expect(loadCounts["life-b"]).toBe(1);

    routes.set("/flaky.jpg", () => uniqueImage("/flaky.jpg", PNG, "image/png"));
    const repaired = await runSync();
    expect(repaired).toMatchObject({ skipped: 2, errors: 0, complete: true });
    expect(repaired.note).toContain("新增 1 张");
    expect(repaired.note).toContain("复用 1 张");
    expect(repaired.note).not.toContain("失败 1 张");
    expect(transportCalls).toEqual(["/a.jpg", "/ok.jpg", "/flaky.jpg", "/flaky.jpg"]);
    expect(loadCounts["life-a"]).toBe(2);
    expect(loadCounts["life-b"]).toBe(2);
    expect(JSON.parse(String(docRow("life-b").metadata))).toMatchObject({ imageCacheComplete: true });
    expect(assetsOf("life-b").every((row) => row.status === "cached" && row.file_name)).toBe(true);
    expect(assetsOf("life-b")).toHaveLength(2);
    const oldFlakyFile = assetFile(assetsOf("life-b").find((row) => row.source_url === "https://img.test/flaky.jpg")!)!;
    expect(fs.existsSync(oldFlakyFile)).toBe(true);

    // Disabling stops new downloads and leaves already cached files/assets untouched.
    sources.updateSource(USER_ID, currentSourceId, { config: { cacheImages: false } });
    scanItems[1] = {
      externalId: "life-b",
      title: "生命周期 B 更新",
      sourceUpdatedAt: "2026-01-02T00:00:00.000Z",
      content: "![ok](https://img.test/ok.jpg) ![off](https://img.test/off-new.jpg)",
    };
    const disabledUpdate = await runSync();
    expect(disabledUpdate).toMatchObject({ skipped: 1, updated: 1, errors: 0, complete: true });
    expect(disabledUpdate.note).toBeUndefined();
    expect(transportCalls).toEqual(["/a.jpg", "/ok.jpg", "/flaky.jpg", "/flaky.jpg"]);
    expect(docRow("life-b").content).toContain("off-new.jpg");
    expect(assetsOf("life-b")).toHaveLength(2);
    expect(fs.existsSync(oldFlakyFile)).toBe(true);
    expect(sources.publicSource(sources.getSourceRow(USER_ID, currentSourceId)).imageCache).toMatchObject({ enabled: false, cached: 3 });

    // Re-enabling backfills on the next unchanged sync: reuses unchanged images, drops stale ones and adds new ones.
    sources.updateSource(USER_ID, currentSourceId, { config: { cacheImages: true } });
    const beforeReenable = docRow("life-b");
    const reenabled = await runSync();
    expect(reenabled).toMatchObject({ skipped: 2, updated: 0, errors: 0, complete: true });
    expect(reenabled.note).toContain("新增 1 张");
    expect(reenabled.note).toContain("复用 1 张");
    expect(transportCalls).toEqual(["/a.jpg", "/ok.jpg", "/flaky.jpg", "/flaky.jpg", "/off-new.jpg"]);
    expect(docRow("life-b").updated_at).toBe(beforeReenable.updated_at);
    expect(assetsOf("life-b").map((row) => row.source_url)).toEqual(["https://img.test/off-new.jpg", "https://img.test/ok.jpg"]);
    expect(fs.existsSync(oldFlakyFile)).toBe(false);
    expect(JSON.parse(String(docRow("life-b").metadata))).toMatchObject({ imageCacheComplete: true });

    // A cached PDF original at the source attachment root is unrelated to image cleanup.
    const pdfPath = path.join(dataDir, "attachments", USER_ID, currentSourceId, `${"b".repeat(64)}.pdf`);
    fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
    fs.writeFileSync(pdfPath, "%PDF-1.7 cached-original");

    // Removing a document from a complete scan soft-deletes it and cleans its cached images.
    const aFile = assetFile(assetsOf("life-a")[0])!;
    scanItems = [scanItems[1]];
    const deleted = await runSync();
    expect(deleted).toMatchObject({ skipped: 1, deleted: 1, errors: 0, complete: true });
    expect(docRow("life-a").deleted_at).toBeTruthy();
    expect(assetsOf("life-a")).toEqual([]);
    expect(fs.existsSync(aFile)).toBe(false);
    expect(fs.existsSync(pdfPath)).toBe(true);
    expect(assetsOf("life-b")).toHaveLength(2);

    scanItems = [];
    const deletedRest = await runSync();
    expect(deletedRest).toMatchObject({ deleted: 1, errors: 0, complete: true });
    expect(db.prepare("SELECT COUNT(*) AS n FROM document_assets WHERE source_id = ?").get(currentSourceId)).toEqual({ n: 0 });
    expect(fs.existsSync(pdfPath)).toBe(true);
    expect(fs.readFileSync(pdfPath, "utf8")).toBe("%PDF-1.7 cached-original");
  });

  it("keeps document sync complete when image backfill loading fails, and retries next time", async () => {
    resetTransport();
    scanItems = [{ externalId: "backfill-fail", title: "补写失败", sourceUpdatedAt: "2026-01-01T00:00:00.000Z", content: "![ok](https://img.test/ok.jpg)" }];
    scanComplete = true;
    loadCounts = {};
    onLoad = null;
    currentSourceId = createSource({ cacheImages: true });

    const first = await runSync();
    expect(first).toMatchObject({ created: 1, errors: 0, complete: true });
    expect(JSON.parse(String(docRow("backfill-fail").metadata))).toMatchObject({ imageCacheComplete: true });

    // Simulate a legacy/incomplete document whose next load fails transiently.
    db.prepare("UPDATE documents SET metadata = ? WHERE id = ?").run(JSON.stringify({ legacy: true }), docRow("backfill-fail").id);
    scanItems[0].loadError = new Error("boom transient load");
    const failedBackfill = await runSync();
    expect(failedBackfill).toMatchObject({ skipped: 1, errors: 0, complete: true });
    expect(failedBackfill.note).toContain("1 篇文档的图片缓存补写失败");
    expect(JSON.parse(String(docRow("backfill-fail").metadata))).toMatchObject({ legacy: true });
    expect(JSON.parse(String(docRow("backfill-fail").metadata))).not.toHaveProperty("imageCacheComplete");
    const job = db.prepare("SELECT status, error FROM sync_jobs WHERE source_id = ? ORDER BY created_at DESC LIMIT 1").get(currentSourceId) as { status: string; error: string | null };
    expect(job).toEqual({ status: "success", error: null });
    expect(loadCounts["backfill-fail"]).toBe(2);

    scanItems[0].loadError = undefined;
    const retried = await runSync();
    expect(retried).toMatchObject({ skipped: 1, errors: 0, complete: true });
    expect(retried.note).toContain("复用 1 张");
    expect(JSON.parse(String(docRow("backfill-fail").metadata))).toMatchObject({ legacy: true, imageCacheComplete: true });
    expect(assetsOf("backfill-fail")).toHaveLength(1);
    expect(transportCalls).toEqual(["/ok.jpg"]);
  });

  it("cancels an in-flight image backfill without pruning old assets or failing a sync item", async () => {
    resetTransport();
    scanItems = [{ externalId: "cancel-doc", title: "取消缓存", sourceUpdatedAt: "2026-01-01T00:00:00.000Z", content: "![a](https://img.test/a.jpg)" }];
    scanComplete = true;
    loadCounts = {};
    onLoad = null;
    currentSourceId = createSource({ cacheImages: true });
    const initial = await runSync();
    expect(initial).toMatchObject({ created: 1, errors: 0, complete: true });
    const oldAsset = assetsOf("cancel-doc")[0];
    const oldFile = assetFile(oldAsset)!;
    expect(fs.existsSync(oldFile)).toBe(true);

    // Mark incomplete and expand candidates so a second image transfer can be aborted mid-flight.
    db.prepare("UPDATE documents SET metadata = ? WHERE id = ?").run(JSON.stringify({ original: "kept" }), docRow("cancel-doc").id);
    scanItems[0].content = "![a](https://img.test/a.jpg) ![hang](https://img.test/hang.jpg)";
    let started!: () => void;
    const hangStarted = new Promise<void>((resolve) => { started = resolve; });
    routes.set("/hang.jpg", (request) => new Promise<FakeResponse>((resolve) => {
      const stream = new Readable({ read() {} });
      request.signal.addEventListener("abort", () => stream.destroy(), { once: true });
      started();
      resolve({ status: 200, headers: { "content-type": "image/jpeg" }, stream });
    }));
    const pending = runSync();
    await hangStarted;
    expect(sync.cancelSourceSync(currentSourceId)).toBe(true);
    await expect(pending).rejects.toThrow("同步已取消");
    expect(sync.isSourceSyncing(currentSourceId)).toBe(false);
    expect(fs.existsSync(oldFile)).toBe(true);
    expect(assetsOf("cancel-doc").map((row) => row.source_url)).toEqual(["https://img.test/a.jpg"]);
    expect(JSON.stringify(JSON.parse(String(docRow("cancel-doc").metadata)))).not.toContain("imageCacheComplete");
    const job = db.prepare("SELECT status, error FROM sync_jobs WHERE source_id = ? ORDER BY created_at DESC LIMIT 1").get(currentSourceId) as { status: string; error: string };
    expect(job).toEqual({ status: "error", error: "同步已取消" });
    expect(transportCalls).toEqual(["/a.jpg", "/hang.jpg"]);
  });

  it("caches CamScanner page originals through sync while preserving original PDF caches", async () => {
    resetTransport();
    const token = "SYNC-CAMSCAN-SECRET";
    const pageResponse = (name: string) => imageResponse(Buffer.concat([JPEG, Buffer.from(`:${name}`)]));
    routes.set("/download_file", (request) => {
      const page = request.url.searchParams.get("file_name") ?? "";
      expect(request.url.searchParams.get("token")).toBe(token);
      return pageResponse(page);
    });
    scanItems = [{
      externalId: "scan-1",
      title: "扫描文档",
      sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
      content: "OCR 第一页正文",
      contentFormat: "text",
      url: "https://www.camscanner.com/file/detail?id=scan-1",
      images: [
        { kind: "page", key: "camscanner:page:p1", pageIndex: 1, getRequest: () => ({ url: `https://img.test/download_file?token=${token}&file_name=p1.jpg` }) },
        { kind: "page", key: "camscanner:page:p2", pageIndex: 2, getRequest: () => ({ url: `https://img.test/download_file?token=${token}&file_name=p2.jpg` }) },
      ],
    }];
    scanComplete = true;
    loadCounts = {};
    onLoad = null;
    // The connector-specific page conversion is covered in camscanner.test.ts; here sync
    // consumes the same lazy page candidates through the shared scan mock.
    currentSourceId = createSource({ cacheImages: true });
    const stats = await runSync();
    expect(stats).toMatchObject({ created: 1, errors: 0, complete: true });
    expect(stats.note).toContain("新增 2 张");
    expect(transportCalls).toEqual(["/download_file", "/download_file"]);
    const assets = cache.listCachedDocumentAssets(String(docRow("scan-1").id));
    expect(assets.map((asset) => ({ kind: asset.kind, sourceUrl: asset.sourceUrl, pageIndex: asset.pageIndex }))).toEqual([
      { kind: "page", sourceUrl: "camscanner:page:p1", pageIndex: 1 },
      { kind: "page", sourceUrl: "camscanner:page:p2", pageIndex: 2 },
    ]);
    expect(JSON.stringify(assets)).not.toContain(token);
    expect(JSON.stringify(docRow("scan-1"))).not.toContain(token);
    expect(JSON.stringify(stats)).not.toContain(token);
    const sourceRow = sources.publicSource(sources.getSourceRow(USER_ID, currentSourceId));
    expect(sourceRow.imageCache).toMatchObject({ cached: 2, bytes: assets.reduce((sum, asset) => sum + asset.size, 0) });
    expect(JSON.stringify(sourceRow)).not.toContain(token);
  });
});
