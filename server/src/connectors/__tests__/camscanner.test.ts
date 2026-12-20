import { afterAll, afterEach, expect, it, vi } from "vitest";
import { rm } from "node:fs/promises";
import camscanner, {
  camscannerTime,
  extractCamScannerPageText,
  parseCamScannerConfig,
} from "../camscanner.js";
import { config as appConfig } from "../../config.js";
import { attachmentCacheDirectory } from "../smb-cache.js";
import type { Connector, LoadedContent, ScanItem, SyncContext } from "../types.js";

const ctx: SyncContext = {
  sourceId: "test-camscanner-source",
  userId: "test-camscanner-user",
  since: null,
  signal: new AbortController().signal,
  onProgress() {},
  log() {},
};

afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await rm(attachmentCacheDirectory(appConfig.dataDir, ctx.userId, ctx.sourceId), { recursive: true, force: true });
});

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

async function collect(connector: Connector, config: Record<string, unknown>) {
  const iterator = connector.scan(config, ctx);
  const items: Array<{ item: ScanItem; loaded: LoadedContent }> = [];
  while (true) {
    const next = await iterator.next();
    if (next.done) return { items, summary: next.value };
    items.push({ item: next.value, loaded: await next.value.load() });
  }
}

it("syncs CamScanner documents, folders and OCR text without exposing the token", async () => {
  const token = "csc-secret-token";
  const requests: URL[] = [];
  const ocrPayloads: Record<string, unknown[]> = {
    invoices: [
      { page_id: "p1", ocr: JSON.stringify({ markdown: "# OCR 标题\n\n第一页发票正文" }) },
      {
        page_id: "p2",
        ocr: JSON.stringify({
          contents: [
            { type: "text", text: "表格内容" },
            { type: "table", children: [{ cells: [{ text: "项目" }, { text: "金额" }] }] },
          ],
        }),
      },
    ],
    annual_pdfx0: [],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const request = new URL(url);
      requests.push(request);
      if (request.pathname.endsWith("/query_doc_list")) {
        return json({
          error_code: 0,
          data: {
            doc_list: [
              {
                file_name: "invoices.jdoc",
                title: "十月发票",
                create_time: 1_700_000_000,
                modify_time: 1_700_000_100,
                tag_ids: ["finance", 3],
              },
              {
                file_name: "annual_pdfx0.jdoc",
                title: "年度报告",
                create_time: 1_700_000_000_000,
                modify_time: 1_700_000_200,
              },
              {
                file_name: "receipt_ocr",
                title: "报销单据",
                create_time: 1_700_000_300,
              },
            ],
          },
        });
      }
      if (request.pathname.endsWith("/query_doc_count")) return json({ ret: 0, data: { count: 3 } });
      if (request.pathname.endsWith("/query_dir/v2")) {
        return json({
          error_code: 0,
          dirs: [
            { dir_id: "7", title: "发票", docs: [{ doc_id: "invoices" }] },
            { dir_id: "8", title: "空目录", docs: [] },
            { dir_id: "9", title: "归档", children: [{ dir_id: "10", title: "报销", docs: [{ doc_id: "receipt_ocr" }] }] },
          ],
        });
      }
      if (request.pathname.endsWith("/query_capy_ocr_list")) {
        return json({
          error_code: 0,
          data: { ocr_list: ocrPayloads[request.searchParams.get("doc_id") ?? ""] },
        });
      }
      if (request.pathname.endsWith("/query_doc_info")) {
        return json({
          error_code: 0,
          data:
            request.searchParams.get("doc_id") === "invoices"
              ? { page_list: [{ file_name: "p2.jpg" }, { file_name: "p1.jpg" }] }
              : {},
        });
      }
      if (request.pathname.endsWith("/bigfile/download_file")) {
        expect(request.searchParams.get("doc_id")).toBe("annual_pdfx0");
        return new Response(Buffer.from("%PDF-1.7\noriginal-report-bytes"), {
          headers: { "Content-Type": "application/pdf" },
        });
      }
      throw new Error(`unexpected request: ${request.pathname}`);
    }),
  );

  const result = await collect(camscanner, { token });
  expect(result.summary).toMatchObject({ complete: true, scanned: 3 });
  expect(result.items).toHaveLength(3);
  expect(result.items[0].item).toMatchObject({
    externalId: "invoices",
    kind: "file",
    title: "十月发票",
    mimeType: "image/jpeg",
    url: "https://www.camscanner.com/file/detail?id=invoices",
    sourceUpdatedAt: new Date(1_700_000_100 * 1000).toISOString(),
    metadata: {
      docId: "invoices",
      docType: "ocr",
      folderId: "7",
      folder: "发票",
      relativePath: "发票/十月发票",
      tagIds: ["finance", "3"],
    },
  });
  expect(result.items[0].loaded.content).toContain("## 第 1 页");
  expect(result.items[0].loaded.content).toContain("第一页发票正文");
  expect(result.items[0].loaded.content).toContain("表格内容");
  expect(result.items[0].loaded.content).toContain("金额");
  expect(result.items[0].loaded.content.indexOf("表格内容")).toBeLessThan(
    result.items[0].loaded.content.indexOf("第一页发票正文"),
  );
  expect(result.items[0].loaded.content).toContain("## 第 1 页\n\n表格内容");
  expect(result.items[0].loaded.content).toContain("## 第 2 页\n\n# OCR 标题");
  expect(result.items[0].loaded.images?.map((image) => image.key)).toEqual([
    "camscanner:page:p2",
    "camscanner:page:p1",
  ]);
  expect(result.items[0].loaded.metadata).toMatchObject({ ocrPageCount: 2, ocrPageTotal: 2 });

  expect(result.items[1].item.url).toBe("https://www.camscanner.com/file/pdfDetail?id=annual_pdfx0");
  expect(result.items[1].item).toMatchObject({
    kind: "file",
    mimeType: "application/pdf",
    metadata: { docId: "annual_pdfx0", docType: "pdf", relativePath: "年度报告", pdfCached: true },
  });
  expect(result.items[1].item.filePath).toMatch(/\.pdf$/);
  expect(result.items[1].item.size).toBe(Buffer.byteLength("%PDF-1.7\noriginal-report-bytes"));
  expect(result.items[1].item.metadata?.folder).toBeUndefined();
  expect(result.items[2].item).toMatchObject({
    kind: "file",
    mimeType: "image/jpeg",
    metadata: { docType: "ocr", folderId: "10", folder: "归档/报销", relativePath: "归档/报销/报销单据" },
  });
  expect(result.items[1].loaded.content).toBe("");

  const docListRequest = requests.find((request) => request.pathname.endsWith("/query_doc_list"));
  expect(docListRequest?.origin).toBe("https://cs8.intsig.net");
  expect(docListRequest?.searchParams.get("token")).toBe(token);
  expect(docListRequest?.searchParams.get("filter_esign")).toBe("2");
  expect(docListRequest?.searchParams.get("isDomestic")).toBe("true");
  const ocrRequest = requests.find((request) => request.pathname.endsWith("/query_capy_ocr_list"));
  expect(ocrRequest?.searchParams.get("doc_id")).toBe("invoices");
  expect(ocrRequest?.searchParams.get("type")).toBe("1");
  const infoRequest = requests.find((request) => request.pathname.endsWith("/query_doc_info"));
  expect(infoRequest?.origin).toBe("https://cs8.intsig.net");
  expect(infoRequest?.searchParams.get("doc_id")).toBe("invoices");
  expect(infoRequest?.searchParams.get("token")).toBe(token);
  const pdfRequest = requests.find((request) => request.pathname.endsWith("/bigfile/download_file"));
  expect(pdfRequest?.origin).toBe("https://cs8.intsig.net");
  expect(pdfRequest?.searchParams.get("token")).toBe(token);
  expect(JSON.stringify(result)).not.toContain(token);
});

it("exposes every scanned page, including pages without OCR, as a lazy original-image candidate", async () => {
  const token = "camscanner-page-secret";
  const fetchMock = vi.fn(async (url: string) => {
    const request = new URL(url);
    if (request.pathname.endsWith("/query_doc_list")) {
      return json({ error_code: 0, data: { doc_list: [{ file_name: "scans", title: "票据扫描" }] } });
    }
    if (request.pathname.endsWith("/query_doc_count")) return json({ ret: 0, data: { count: 1 } });
    if (request.pathname.endsWith("/query_dir/v2")) return json({ error_code: 0, dirs: [] });
    if (request.pathname.endsWith("/query_capy_ocr_list")) {
      return json({
        error_code: 0,
        data: {
          ocr_list: [
            { page_id: "page-1", ocr: JSON.stringify({ markdown: "第一页 OCR" }) },
            { page_id: "page-2", file_name: "page-2.jpg", ocr: JSON.stringify({ markdown: "第二页 OCR" }) },
            { page_id: "page-3" },
          ],
        },
      });
    }
    if (request.pathname.endsWith("/query_doc_info")) {
      return json({
        error_code: 0,
        data: {
          page_list: [{ file_name: "page-1.jpg" }, { file_name: "page-2.jpg" }, { file_name: "page-3.jpg" }],
        },
      });
    }
    if (request.pathname.endsWith("/download_file")) throw new Error("loading content must not download page images");
    throw new Error(`unexpected request: ${request.pathname}`);
  });
  vi.stubGlobal("fetch", fetchMock);

  const result = await collect(camscanner, { token });
  expect(result.summary).toMatchObject({ complete: true, scanned: 1 });
  const loaded = result.items[0].loaded;
  expect(loaded.content).toContain("第一页 OCR");
  expect(loaded.content).toContain("第二页 OCR");
  expect(loaded.images?.map((image) => ({
    kind: image.kind,
    key: image.key,
    pageIndex: image.pageIndex,
    url: image.getRequest?.().url,
  }))).toEqual([
    { kind: "page", key: "camscanner:page:page-1", pageIndex: 1, url: `https://cs8.intsig.net/sync/download_file?token=${token}&file_name=page-1.jpg` },
    { kind: "page", key: "camscanner:page:page-2", pageIndex: 2, url: `https://cs8.intsig.net/sync/download_file?token=${token}&file_name=page-2.jpg` },
    { kind: "page", key: "camscanner:page:page-3", pageIndex: 3, url: `https://cs8.intsig.net/sync/download_file?token=${token}&file_name=page-3.jpg` },
  ]);
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes("download_file"))).toBe(false);
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/query_doc_info"))).toBe(true);
  const storedShape = JSON.stringify({ items: result.items.map(({ item, loaded: content }) => ({ item, metadata: content.metadata })), summary: result.summary });
  expect(storedShape).not.toContain(token);
  expect(JSON.stringify(result.items[0].item)).not.toContain(token);
});

it("exposes original pages when a scanned document has no OCR results at all", async () => {
  const token = "camscanner-no-ocr-secret";
  const fetchMock = vi.fn(async (url: string) => {
    const request = new URL(url);
    if (request.pathname.endsWith("/query_doc_list")) {
      return json({
        error_code: 0,
        data: { doc_list: [{ file_name: "no-ocr", title: "无 OCR 的扫描件", page_num: "5" }] },
      });
    }
    if (request.pathname.endsWith("/query_doc_count")) return json({ ret: 0, data: { count: 1 } });
    if (request.pathname.endsWith("/query_dir/v2")) return json({ error_code: 0, dirs: [] });
    if (request.pathname.endsWith("/query_capy_ocr_list")) return json({ error_code: 0, data: {} });
    if (request.pathname.endsWith("/query_doc_info")) {
      return json({
        error_code: 0,
        data: {
          first_page_id: "page-a",
          page_list: ["page-a", "page-b", "page-c", "page-d", "page-e"].map((file_name) => ({ file_name })),
        },
      });
    }
    if (request.pathname.endsWith("/download_file")) throw new Error("loading content must not download page images");
    throw new Error(`unexpected request: ${request.pathname}`);
  });
  vi.stubGlobal("fetch", fetchMock);

  const result = await collect(camscanner, { token });
  expect(result.summary).toMatchObject({ complete: true, scanned: 1 });
  const loaded = result.items[0].loaded;
  expect(loaded.content).toBe("");
  expect(loaded.metadata).toEqual({ ocrPageCount: 0, ocrPageTotal: 0 });
  expect(loaded.images?.map((image) => ({
    kind: image.kind,
    key: image.key,
    pageIndex: image.pageIndex,
  }))).toEqual([
    { kind: "page", key: "camscanner:page:page-a", pageIndex: 1 },
    { kind: "page", key: "camscanner:page:page-b", pageIndex: 2 },
    { kind: "page", key: "camscanner:page:page-c", pageIndex: 3 },
    { kind: "page", key: "camscanner:page:page-d", pageIndex: 4 },
    { kind: "page", key: "camscanner:page:page-e", pageIndex: 5 },
  ]);
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/query_doc_info"))).toBe(true);
  expect(JSON.stringify(result)).not.toContain(token);
});

it("keeps PDF metadata when the original download fails, without leaking the token", async () => {
  const token = "pdf-failure-secret";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const request = new URL(url);
      if (request.pathname.endsWith("/query_doc_list")) {
        return json({ error_code: 0, data: { doc_list: [{ file_name: "broken_pdfx0", title: "无法下载原件的 PDF" }] } });
      }
      if (request.pathname.endsWith("/query_doc_count")) return json({ ret: 0, data: { count: 1 } });
      if (request.pathname.endsWith("/query_dir/v2")) return json({ error_code: 0, dirs: [] });
      if (request.pathname.endsWith("/bigfile/download_file")) return json({ error: `failed ${token}` }, 500);
      if (request.pathname.endsWith("/query_capy_ocr_list")) return json({ error_code: 0, data: { ocr_list: [] } });
      throw new Error(`unexpected request: ${request.pathname}`);
    }),
  );

  const result = await collect(camscanner, { token });
  expect(result.summary).toMatchObject({ complete: true, scanned: 1 });
  expect(result.summary.note).toContain("1 个 PDF 原件未下载成功");
  expect(result.items[0].item).toMatchObject({
    kind: "file",
    mimeType: "application/pdf",
    metadata: { docType: "pdf", originalUnavailable: "原始 PDF 暂未取得，可稍后重新同步" },
  });
  expect(result.items[0].item.filePath).toBeUndefined();
  expect(result.items[0].item.metadata?.pdfCached).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain(token);
});

it("preserves the real directory structure when documents have no dir_id", async () => {
  const scanIds = ["a".repeat(24), "b".repeat(24), "c".repeat(24), "d".repeat(24)];
  const dirs = [
    { dir_id: "dir-1", title: "工作 / 财务", docs: [{ doc_id: scanIds[0] }], lock: false },
    { dir_id: "dir-empty", title: "尚无文档", docs: [] },
    { dir_id: "dir-2", title: "生活", children: [{ dir_id: "dir-2-1", title: "票据", docs: [{ doc_id: scanIds[1] }, { doc_id: scanIds[1] }] }] },
    { dir_id: "dir-3", title: "其他", docs: [{ doc_id: scanIds[2] }] },
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const request = new URL(url);
      if (request.pathname.endsWith("/query_doc_list")) {
        // Real documents only carry file_name/title; dir membership lives on /query_dir/v2.
        return json({
          error_code: 0,
          data: {
            doc_list: scanIds.map((file_name, index) => ({ file_name, title: `扫描 ${index + 1}` })),
          },
        });
      }
      if (request.pathname.endsWith("/query_doc_count")) return json({ ret: 0, data: { count: 4 } });
      if (request.pathname.endsWith("/query_dir/v2")) return json({ error_code: 0, dirs });
      if (request.pathname.endsWith("/query_capy_ocr_list")) return json({ error_code: 0, data: {} });
      if (request.pathname.endsWith("/query_doc_info")) return json({ error_code: 0, data: {} });
      throw new Error(`unexpected request: ${request.pathname}`);
    }),
  );

  const result = await collect(camscanner, { token: "dummy" });
  expect(result.summary).toMatchObject({ complete: true, scanned: 4 });
  expect(result.items.map(({ item }) => item.metadata)).toEqual([
    expect.objectContaining({ folderId: "dir-1", folder: "工作 财务", relativePath: "工作 财务/扫描 1" }),
    expect.objectContaining({ folderId: "dir-2-1", folder: "生活/票据", relativePath: "生活/票据/扫描 2" }),
    expect.objectContaining({ folderId: "dir-3", folder: "其他", relativePath: "其他/扫描 3" }),
    expect.objectContaining({ relativePath: "扫描 4" }),
  ]);
  expect(result.items[3].item.metadata?.folder).toBeUndefined();
  expect(dirs[1].docs).toEqual([]);
  expect(result.items.every(({ item }) => item.kind === "file" && item.mimeType === "image/jpeg")).toBe(true);
});

it("keeps documents when the real API omits cached OCR and accepts string tag IDs", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const request = new URL(url);
      if (request.pathname.endsWith("/query_doc_list")) {
        return json({
          error_code: 0,
          data: {
            doc_list: [
              { file_name: "64b7c4f2a1b2c3d4e5f60718", title: "没有 OCR 的扫描件", tag_ids: "64b7c4f2a1b2c3d4e5f60719" },
              { file_name: "64b7c4f2a1b2c3d4e5f60720", title: "空 OCR 结果", tag_ids: " 64b7c4f2a1b2c3d4e5f60719, 64b7c4f2a1b2c3d4e5f60719, 64b7c4f2a1b2c3d4e5f6071a " },
            ],
          },
        });
      }
      if (request.pathname.endsWith("/query_doc_count")) return json({ ret: 0, data: { count: 2 } });
      if (request.pathname.endsWith("/query_dir/v2")) return json({ error_code: 0, dirs: [] });
      if (request.pathname.endsWith("/query_capy_ocr_list")) {
        return json({
          error_code: 0,
          data: request.searchParams.get("doc_id") === "64b7c4f2a1b2c3d4e5f60718" ? {} : { ocr_list: null },
        });
      }
      if (request.pathname.endsWith("/query_doc_info")) return json({ error_code: 0, data: {} });
      throw new Error(`unexpected request: ${request.pathname}`);
    }),
  );

  const result = await collect(camscanner, { token: "dummy" });
  expect(result.summary).toMatchObject({ complete: true, scanned: 2 });
  expect(result.items[0].item.metadata?.tagIds).toEqual(["64b7c4f2a1b2c3d4e5f60719"]);
  expect(result.items[1].item.metadata?.tagIds).toEqual(["64b7c4f2a1b2c3d4e5f60719", "64b7c4f2a1b2c3d4e5f6071a"]);
  for (const { item, loaded } of result.items) {
    expect(item.title).toBeTruthy();
    expect(loaded.title).toBe(item.title);
    expect(loaded.content).toBe("");
    expect(loaded.metadata).toEqual({ ocrPageCount: 0, ocrPageTotal: 0, imageCacheIncomplete: true });
  }
});

it("uses the international API when configured and never includes tokens in errors", async () => {
  const token = "intl-secret-token";
  let seen: URL | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      seen = new URL(url);
      return json({ error_code: 0, data: { doc_list: [] } });
    }),
  );
  const result = await camscanner.test({ token, international: true });
  expect(result).toMatchObject({ ok: true, message: "连接成功，当前账号暂无扫描文档" });
  expect(seen?.origin).toBe("https://d82.intsig.net");
  expect(seen?.searchParams.get("isDomestic")).toBe("false");

  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      json({ error_code: 500, error_msg: `upstream failed token=${token}` }, 500),
    ),
  );
  const failed = await camscanner.test({ token });
  expect(failed.ok).toBe(false);
  expect(failed.message).toContain("500");
  expect(failed.message).not.toContain(token);
});

it("reports an expired token with a useful message and without the credential", async () => {
  const token = "expired-token-value";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      json(
        { error_code: 105, error_msg: `Token ${token} not acceptable` },
        406,
        { "x-is-error-code": "105", "x-is-error-msg": "Token not acceptable" },
      ),
    ),
  );
  await expect(collect(camscanner, { token })).rejects.toThrow("Token 无效或已过期");
  const result = await camscanner.test({ token });
  expect(result.ok).toBe(false);
  expect(result.message).toContain("请重新登录网页版");
  expect(result.message).not.toContain(token);
});

it("marks capped and count-mismatched scans incomplete so old documents are preserved", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const request = new URL(url);
      if (request.pathname.endsWith("/query_doc_list")) {
        return json({
          error_code: 0,
          data: {
            doc_list: [
              { file_name: "one.jdoc", title: "一" },
              { file_name: "two.jdoc", title: "二" },
              { file_name: "three.jdoc", title: "三" },
            ],
          },
        });
      }
      if (request.pathname.endsWith("/query_dir/v2")) return json({ error_code: 0, dirs: [] });
      if (request.pathname.endsWith("/query_capy_ocr_list")) {
        return json({ error_code: 0, data: { ocr_list: [] } });
      }
      if (request.pathname.endsWith("/query_doc_info")) return json({ error_code: 0, data: {} });
      throw new Error("unexpected count request for capped scan");
    }),
  );
  const capped = await collect(camscanner, { token: "dummy", maxDocs: 1 });
  expect(capped.items).toHaveLength(1);
  expect(capped.summary.complete).toBe(false);
  expect(capped.summary.note).toContain("上限");
  expect(capped.summary.note).toContain("未清理历史文档");

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const request = new URL(url);
      if (request.pathname.endsWith("/query_doc_list")) {
        return json({ error_code: 0, data: { doc_list: [{ file_name: "one.jdoc", title: "一" }] } });
      }
      if (request.pathname.endsWith("/query_dir/v2")) return json({ error_code: 0, dirs: [] });
      if (request.pathname.endsWith("/query_doc_count")) return json({ ret: 0, data: { count: 3 } });
      if (request.pathname.endsWith("/query_capy_ocr_list")) {
        return json({ error_code: 0, data: { ocr_list: [] } });
      }
      if (request.pathname.endsWith("/query_doc_info")) return json({ error_code: 0, data: {} });
      throw new Error("unexpected request");
    }),
  );
  const mismatched = await collect(camscanner, { token: "dummy" });
  expect(mismatched.summary.complete).toBe(false);
  expect(mismatched.summary.note).toContain("接口计数为 3 篇");
  expect(mismatched.summary.note).toContain("未清理历史文档");
});

it("rejects malformed doc and OCR responses instead of syncing an empty collection", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json({ error_code: 0, data: {} })));
  await expect(collect(camscanner, { token: "dummy" })).rejects.toThrow("列表格式无效");

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.includes("/query_doc_list")
        ? json({ error_code: 0, data: { doc_list: [{ file_name: "one.jdoc", title: "一" }] } })
        : url.includes("/query_dir/v2")
          ? json({ error_code: 0, dirs: [] })
          : json({ error_code: 0, data: { ocr_list: "not-an-array" } }),
    ),
  );
  await expect(collect(camscanner, { token: "dummy" })).rejects.toThrow("OCR 结果格式无效");

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.includes("/query_doc_list")
        ? json({ error_code: 0, data: { doc_list: [{ file_name: "one.jdoc", title: "一" }] } })
        : url.includes("/query_dir/v2")
          ? json({ error_code: 0, dirs: [] })
          : json({ error_code: 0, data: "not-an-object" }),
    ),
  );
  await expect(collect(camscanner, { token: "dummy" })).rejects.toThrow("OCR 结果格式无效");
});

it("parses OCR payloads defensively and normalizes CamScanner config and timestamps", () => {
  expect(
    extractCamScannerPageText({
      markdown: "",
      contents: [
        { type: "text", text: "父级文本", children: [{ text: "不重复的子文本" }] },
        { children: [{ cells: [{ text: "单元格" }] }] },
      ],
      tables: [{ text: "表格" }],
    }),
  ).toBe("父级文本\n单元格");
  expect(extractCamScannerPageText({ markdown: "  直接 Markdown  " })).toBe("直接 Markdown");
  expect(extractCamScannerPageText(null)).toBe("");
  expect(parseCamScannerConfig({ token: "  abc  " })).toEqual({
    token: "abc",
    international: false,
    maxDocs: 5000,
  });
  expect(parseCamScannerConfig({ token: "abc", international: "true", maxDocs: 999_999 }).maxDocs).toBe(50_000);
  expect(() => parseCamScannerConfig({ token: " " })).toThrow("Token");
  expect(camscannerTime(1_700_000_000)).toBe(new Date(1_700_000_000_000).toISOString());
  expect(camscannerTime("1700000000000")).toBe(new Date(1_700_000_000_000).toISOString());
  expect(camscannerTime(null)).toBeNull();
  expect(camscannerTime("not-a-date")).toBeNull();
});
