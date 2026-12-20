import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import cubox, { formatCuboxTime } from "../cubox.js";
import yuque from "../yuque.js";
import { extractText, htmlToText } from "../extract.js";
import local, { parseLocalConfig } from "../local.js";
import { parseSmbConfig } from "../smb.js";
import type { Connector, SyncContext } from "../types.js";

const ctx: SyncContext = { sourceId: "s", userId: "u", since: null, signal: new AbortController().signal, onProgress() {}, log() {} };
afterEach(() => vi.unstubAllGlobals());
async function scan(connector: Connector, config: Record<string, unknown>) {
  const iterator = connector.scan(config, ctx);
  const items = [];
  while (true) { const next = await iterator.next(); if (next.done) return { items, summary: next.value }; items.push({ item: next.value, loaded: await next.value.load() }); }
}
const json = (data: unknown) => new Response(JSON.stringify({ code: 200, data }), { headers: { "Content-Type": "application/json" } });
const encryptedPdfFixture = Buffer.from(
  [
    "JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovUHJvZHVjZXIgPDJkNjRiOTU2OWY+Cj4+CmVuZG9iagoyIDAgb2JqCjw8Ci9UeXBl",
    "IC9QYWdlcwovQ291bnQgMQovS2lkcyBbIDQgMCBSIF0KPj4KZW5kb2JqCjMgMCBvYmoKPDwKL1R5cGUgL0NhdGFsb2cKL1BhZ2Vz",
    "IDIgMCBSCj4+CmVuZG9iago0IDAgb2JqCjw8Ci9UeXBlIC9QYWdlCi9SZXNvdXJjZXMgPDwKL0ZvbnQgPDwKL0YxIDUgMCBSCj4+",
    "Cj4+Ci9NZWRpYUJveCBbIDAuMCAwLjAgMzAwIDIwMCBdCi9QYXJlbnQgMiAwIFIKL0NvbnRlbnRzIDYgMCBSCj4+CmVuZG9iago1",
    "IDAgb2JqCjw8Ci9UeXBlIC9Gb250Ci9TdWJ0eXBlIC9UeXBlMQovQmFzZUZvbnQgL0hlbHZldGljYQo+PgplbmRvYmoKNiAwIG9i",
    "ago8PAovTGVuZ3RoIDYyCj4+CnN0cmVhbQp865IDYsp/Qw3hElHzcEkc8938x3sGhXSVxUXMi7wXvnvP5pkV+gcx8cTob5tDjqxw",
    "Eftf0UQGe/SpvCsY9gplbmRzdHJlYW0KZW5kb2JqCjcgMCBvYmoKPDwKL1YgMgovUiAzCi9MZW5ndGggMTI4Ci9QIDQyOTQ5Njcy",
    "OTIKL0ZpbHRlciAvU3RhbmRhcmQKL08gPGQxNTEwMjgwYThmYmMxYjczZDZhMzY5ZWNhNmMwNDI1ZTcyZGRhYmJhODA1ZDYzNTRj",
    "Y2I3NmJjZDE2MWY0ODE+Ci9VIDwyODViOTRiYmFkMzQ2YjUyMzRiMjE2MGE2M2MyNDg3ZjI4YmY0ZTVlNGU3NThhNDE2NDAwNGU1",
    "NmZmZmEwMTA4Pgo+PgplbmRvYmoKeHJlZgowIDgKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDE1IDAwMDAwIG4gCjAwMDAw",
    "MDAwNTkgMDAwMDAgbiAKMDAwMDAwMDExOCAwMDAwMCBuIAowMDAwMDAwMTY3IDAwMDAwIG4gCjAwMDAwMDAyOTkgMDAwMDAgbiAK",
    "MDAwMDAwMDM2OSAwMDAwMCBuIAowMDAwMDAwNDgxIDAwMDAwIG4gCnRyYWlsZXIKPDwKL1NpemUgOAovUm9vdCAzIDAgUgovSW5m",
    "byAxIDAgUgovSUQgWyA8NGM4MDE3OGMyNDZjMDU3OThhZWExYjIxOWE1YzhjODQ+IDw0YzgwMTc4YzI0NmMwNTc5OGFlYTFiMjE5",
    "YTVjOGM4ND4gXQovRW5jcnlwdCA3IDAgUgo+PgpzdGFydHhyZWYKNjk2CiUlRU9GCg==",
  ].join(""),
  "base64",
);

it("loads Cubox正文、高亮、摘要 and marks a capped/time-window scan incomplete", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/detail") ? json({ id: "1", title: "专业收藏", content: "文章正文", annotations: [{ text: "重要段落", note: "重点" }], insight: { summary: "摘要" } }) : json([{ id: "1", title: "专业收藏" }])));
  const capped = await scan(cubox, { token: "dummy", limit: 1 });
  expect(capped.summary.complete).toBe(false);
  expect(capped.items[0].loaded.content).toContain("文章正文");
  expect(capped.items[0].loaded.content).toContain("重要段落");
  expect(capped.items[0].loaded.content).toContain("摘要");
  const window = await scan(cubox, { token: "dummy", limit: 10, sinceDays: 7 });
  expect(window.summary.complete).toBe(false);
  expect(formatCuboxTime(new Date("2026-10-24T00:00:00Z"))).toBe("2026-10-24T08:00:00.000+0800");
});

it("rejects malformed Cubox responses instead of treating them as an empty collection", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json({ unexpected: true })));
  await expect(scan(cubox, { token: "dummy" })).rejects.toThrow("列表格式无效");
});

it("loads Yuque repositories and document markdown with its token header", async () => {
  const mocked = vi.fn(async (url: string, init: RequestInit) => {
    expect((init.headers as Record<string, string>)["X-Auth-Token"]).toBe("dummy");
    if (url.includes("/docs/3")) return json({ id: 3, title: "语雀文章", body: "# 知识正文" });
    if (url.includes("/docs?")) return json([{ id: 3, slug: "article", title: "语雀文章" }]);
    if (url.includes("/repos/")) return json({ id: 2, namespace: "user/repo", name: "知识库" });
    throw new Error("unexpected request");
  });
  vi.stubGlobal("fetch", mocked);
  const result = await scan(yuque, { token: "dummy", repoIds: ["user/repo"] });
  expect(result.summary.complete).toBe(true);
  expect(result.items[0].loaded.content).toBe("# 知识正文");
  expect(result.items[0].item.externalId).toBe("2/3");
});

it("extracts searchable text and preserves local/SMB exclusion options", async () => {
  const result = await extractText({ buffer: Buffer.from("# 专业知识\n全文检索"), extension: "md" });
  expect(result.content).toContain("全文检索");
  expect(htmlToText("<title>T</title><script>secret</script><p>正文</p>").text).toContain("正文");
  expect(htmlToText("<script>secret</script><p>正文</p>").text).not.toContain("secret");
  expect(parseSmbConfig({ host: "nas", share: "files", username: "user", excludeGlobs: "*.tmp,**/cache/**" }).excludeGlobs).toEqual(["*.tmp", "**/cache/**"]);
});

it("opens encrypted PDFs with the source pdfPassword and explains missing or wrong passwords", async () => {
  await expect(extractText({ buffer: encryptedPdfFixture, extension: "pdf" })).rejects.toThrow(
    "PDF 已加密，无法读取正文",
  );
  await expect(
    extractText({ buffer: encryptedPdfFixture, extension: "pdf", pdfPassword: "wrong-password" }),
  ).rejects.toThrow("PDF 打开密码不正确");
  const result = await extractText({
    buffer: encryptedPdfFixture,
    extension: "pdf",
    pdfPassword: "test-pdf-password",
  });
  expect(result.content).toContain("Password protected test content");
  expect(result.metadata?.totalPages).toBe(1);
});

it("reads a source-level PDF password for local and SMB connectors", () => {
  expect(parseLocalConfig({ path: "/tmp", pdfPassword: "test-pdf-password" }).pdfPassword).toBe(
    "test-pdf-password",
  );
  expect(
    parseSmbConfig({
      host: "nas",
      share: "files",
      username: "user",
      pdfPassword: "test-pdf-password",
    }).pdfPassword,
  ).toBe("test-pdf-password");
});

it("passes the configured PDF password through a local file scan", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kb-pdf-password-"));
  try {
    await writeFile(path.join(directory, "protected.pdf"), encryptedPdfFixture);
    const iterator = local.scan(
      { path: directory, includeExtensions: ["pdf"], pdfPassword: "test-pdf-password" },
      ctx,
    );
    const next = await iterator.next();
    expect(next.done).toBe(false);
    if (next.done) return;
    expect(next.value.externalId).toBe("protected.pdf");
    const loaded = await next.value.load();
    expect(loaded.content).toContain("Password protected test content");
    expect((await iterator.next()).done).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
