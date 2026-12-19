import { afterEach, expect, it, vi } from "vitest";
import camscanner, {
  camscannerTime,
  extractCamScannerPageText,
  parseCamScannerConfig,
} from "../camscanner.js";
import type { Connector, LoadedContent, ScanItem, SyncContext } from "../types.js";

const ctx: SyncContext = {
  sourceId: "s",
  userId: "u",
  since: null,
  signal: new AbortController().signal,
  onProgress() {},
  log() {},
};

afterEach(() => vi.unstubAllGlobals());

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
                dir_id: "7",
                tag_ids: ["finance", 3],
              },
              {
                file_name: "annual_pdfx0.jdoc",
                title: "年度报告",
                create_time: 1_700_000_000_000,
                modify_time: 1_700_000_200,
              },
            ],
          },
        });
      }
      if (request.pathname.endsWith("/query_doc_count")) return json({ ret: 0, data: { count: 2 } });
      if (request.pathname.endsWith("/query_dir/v2")) {
        return json({ error_code: 0, dirs: [{ dir_id: "7", title: "发票" }] });
      }
      if (request.pathname.endsWith("/query_capy_ocr_list")) {
        return json({
          error_code: 0,
          data: { ocr_list: ocrPayloads[request.searchParams.get("doc_id") ?? ""] },
        });
      }
      throw new Error(`unexpected request: ${request.pathname}`);
    }),
  );

  const result = await collect(camscanner, { token });
  expect(result.summary).toMatchObject({ complete: true, scanned: 2 });
  expect(result.items).toHaveLength(2);
  expect(result.items[0].item).toMatchObject({
    externalId: "invoices",
    kind: "article",
    title: "十月发票",
    url: "https://www.camscanner.com/file/detail?id=invoices",
    sourceUpdatedAt: new Date(1_700_000_100 * 1000).toISOString(),
    metadata: { docId: "invoices", docType: "ocr", folderId: "7", folder: "发票", tagIds: ["finance", "3"] },
  });
  expect(result.items[0].loaded.content).toContain("## 第 1 页");
  expect(result.items[0].loaded.content).toContain("第一页发票正文");
  expect(result.items[0].loaded.content).toContain("表格内容");
  expect(result.items[0].loaded.content).toContain("金额");
  expect(result.items[0].loaded.metadata).toMatchObject({ ocrPageCount: 2 });

  expect(result.items[1].item.url).toBe("https://www.camscanner.com/file/pdfDetail?id=annual_pdfx0");
  expect(result.items[1].loaded.content).toBe("");

  const docListRequest = requests.find((request) => request.pathname.endsWith("/query_doc_list"));
  expect(docListRequest?.origin).toBe("https://cs8.intsig.net");
  expect(docListRequest?.searchParams.get("token")).toBe(token);
  expect(docListRequest?.searchParams.get("filter_esign")).toBe("2");
  expect(docListRequest?.searchParams.get("isDomestic")).toBe("true");
  const ocrRequest = requests.find((request) => request.pathname.endsWith("/query_capy_ocr_list"));
  expect(ocrRequest?.searchParams.get("doc_id")).toBe("invoices");
  expect(ocrRequest?.searchParams.get("type")).toBe("1");
  expect(JSON.stringify(result)).not.toContain(token);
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
    expect(loaded.metadata).toEqual({ ocrPageCount: 0, ocrPageTotal: 0 });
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
