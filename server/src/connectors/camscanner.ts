import { config as appConfig } from "../config.js";
import type { Connector, LoadedContent, ScanItem, SyncContext } from "./types.js";
import { createAttachmentCache } from "./smb-cache.js";

const DOMESTIC_API = "https://cs8.intsig.net/sync";
const INTERNATIONAL_API = "https://d82.intsig.net/sync";
const WEB_ORIGIN = "https://www.camscanner.com";
const DEFAULT_MAX_DOCS = 5000;
const MAX_DOCS = 50_000;
const REQUEST_TIMEOUT_MS = 30_000;
const TOKEN_ERROR = "扫描全能王登录 Token 无效或已过期，请重新登录网页版后更新 Token";
const PDF_CACHE_MAX_BYTES = 1024 * 1024 * 1024;
const MAX_PDF_BYTES = 100 * 1024 * 1024;

type JsonObject = Record<string, unknown>;
type QueryValue = string | number | boolean | null | undefined;

export interface CamScannerConfig {
  token: string;
  international: boolean;
  maxDocs: number;
}

interface ListedDocument {
  id: string;
  doc: JsonObject;
}

interface DocumentListResult {
  documents: ListedDocument[];
  invalidCount: number;
}

interface DirectoryIndex {
  /** Directory id to full path, used by document objects that still expose dir_id. */
  names: Map<string, string>;
  /** Directory membership: CamScanner exposes it only on the directory entry. */
  documents: Map<string, { folderId?: string; folder: string }>;
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return undefined;
}

export function parseCamScannerConfig(config: Record<string, unknown>): CamScannerConfig {
  const token = textValue(config.token);
  if (!token) throw new Error("请填写扫描全能王网页版登录 Token");
  const max = numberValue(config.maxDocs);
  return {
    token,
    international: config.international === true || config.international === "true",
    maxDocs: max !== undefined && max >= 1 ? Math.min(MAX_DOCS, Math.floor(max)) : DEFAULT_MAX_DOCS,
  };
}

function sanitizedMessage(message: string, token: string): string {
  let clean = message;
  const encoded = new URLSearchParams({ token }).toString().slice("token=".length);
  for (const secret of [token, encodeURIComponent(token), encoded]) {
    if (secret) clean = clean.split(secret).join("***");
  }
  return clean;
}

function errorMessage(error: unknown, token: string): string {
  if (error instanceof Error) return sanitizedMessage(error.message, token);
  return sanitizedMessage(String(error), token);
}

function apiDetail(payload: JsonObject | null, response?: Response): string {
  const detail =
    textValue(payload?.error_msg) ||
    textValue(payload?.msg) ||
    textValue(payload?.message) ||
    response?.headers.get("x-is-error-msg") ||
    "";
  return detail.slice(0, 200);
}

function looksLikeTokenError(detail: string): boolean {
  return /(?:token.{0,24}(?:not acceptable|invalid|expired)|invalid.{0,24}token)/i.test(detail);
}

async function requestPayload(
  config: CamScannerConfig,
  pathname: string,
  params: Record<string, QueryValue>,
  signal: AbortSignal,
): Promise<JsonObject> {
  const base = config.international ? INTERNATIONAL_API : DOMESTIC_API;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) query.set(key, String(value));
  }
  let response: Response;
  try {
    response = await fetch(`${base}${pathname}?${query.toString()}`, {
      headers: {
        Accept: "application/json, text/plain, */*",
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
  } catch (error) {
    if (signal.aborted) throw new Error("同步已取消");
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Error("扫描全能王接口请求超时，请检查网络后重试");
    }
    throw new Error(`无法连接扫描全能王：${errorMessage(error, config.token)}`);
  }

  let body = "";
  try {
    body = await response.text();
  } catch (error) {
    if (signal.aborted) throw new Error("同步已取消");
    throw new Error(`读取扫描全能王接口响应失败：${errorMessage(error, config.token)}`);
  }
  let parsed: unknown = null;
  if (body.trim()) {
    try {
      parsed = JSON.parse(body);
    } catch {
      /* A non-JSON page is reported below without echoing credentials. */
    }
  }
  const payload = isRecord(parsed) ? parsed : null;
  const headerCode = numberValue(response.headers.get("x-is-error-code"));
  const payloadCode = numberValue(payload?.error_code ?? payload?.ret);
  const code = payloadCode ?? headerCode;
  const detail = apiDetail(payload, response);

  if (!response.ok) {
    if (response.status === 406 || code === 105 || looksLikeTokenError(detail)) {
      throw new Error(TOKEN_ERROR);
    }
    const suffix = `${code !== undefined ? `，代码 ${code}` : ""}${detail ? `：${detail}` : ""}`;
    throw new Error(
      sanitizedMessage(`扫描全能王接口请求失败（HTTP ${response.status}${suffix}）`, config.token),
    );
  }
  if (!payload) throw new Error("扫描全能王接口返回了无法解析的内容，请稍后重试");
  if (payloadCode !== undefined && payloadCode !== 0) {
    if (payloadCode === 105 || looksLikeTokenError(detail)) throw new Error(TOKEN_ERROR);
    throw new Error(
      sanitizedMessage(
        `扫描全能王接口返回错误（代码 ${payloadCode}）${detail ? `：${detail}` : ""}`,
        config.token,
      ),
    );
  }
  return payload;
}

function documentId(doc: JsonObject): string {
  const value = [doc.file_name, doc.doc_id, doc.id].find(
    (candidate) => typeof candidate === "string" && candidate.trim(),
  );
  if (typeof value !== "string") return "";
  return value.trim().replace(/\.jdoc$/i, "");
}

async function fetchDocumentList(
  config: CamScannerConfig,
  signal: AbortSignal,
): Promise<DocumentListResult> {
  const payload = await requestPayload(
    config,
    "/query_doc_list",
    {
      token: config.token,
      order_type: 0,
      filter_esign: 2,
      isDomestic: !config.international,
    },
    signal,
  );
  const data = isRecord(payload.data) ? payload.data : null;
  if (!data || !Array.isArray(data.doc_list)) {
    throw new Error("扫描全能王文档列表格式无效，已停止同步以保留历史数据");
  }

  const documents: ListedDocument[] = [];
  const seen = new Set<string>();
  let invalidCount = 0;
  for (const entry of data.doc_list) {
    if (!isRecord(entry)) {
      invalidCount += 1;
      continue;
    }
    const id = documentId(entry);
    if (!id) {
      invalidCount += 1;
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    documents.push({ id, doc: entry });
  }
  return { documents, invalidCount };
}

async function documentCount(config: CamScannerConfig, signal: AbortSignal): Promise<number | null> {
  try {
    const payload = await requestPayload(
      config,
      "/query_doc_count",
      { token: config.token, filter_esign: 2 },
      signal,
    );
    const count = numberValue(isRecord(payload.data) ? payload.data.count : undefined);
    return count !== undefined && count >= 0 ? Math.floor(count) : null;
  } catch {
    // The list endpoint is authoritative for this connector. A missing count is
    // only a completeness hint, so do not fail the whole sync because of it.
    if (signal.aborted) throw new Error("同步已取消");
    return null;
  }
}

function pathSegment(value: string): string {
  return value.replace(/\s*[\\/]+\s*/g, " ").trim();
}

function collectDirectories(
  entries: unknown,
  parentPath: string[],
  index: DirectoryIndex,
): void {
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const id = textValue(entry.dir_id) || textValue(entry.id);
    const title = pathSegment(textValue(entry.title) || textValue(entry.name));
    const path = [...parentPath, title].filter(Boolean).join("/");
    if (id && path) index.names.set(id, path);
    // The real /query_dir/v2 response has no dir_id on /query_doc_list items.
    // Membership is only present as docs: [{ doc_id }] on each directory.
    if (Array.isArray(entry.docs)) {
      for (const member of entry.docs) {
        if (!isRecord(member)) continue;
        const docId = textValue(member.doc_id) || textValue(member.id);
        if (!docId || !path || index.documents.has(docId)) continue;
        index.documents.set(docId, { ...(id ? { folderId: id } : {}), folder: path });
      }
    }
    collectDirectories(entry.dirs ?? entry.children, title ? [...parentPath, title] : parentPath, index);
  }
}

async function fetchDirectories(
  config: CamScannerConfig,
  signal: AbortSignal,
): Promise<DirectoryIndex> {
  const index: DirectoryIndex = { names: new Map(), documents: new Map() };
  try {
    const payload = await requestPayload(
      config,
      "/query_dir/v2",
      {
        token: config.token,
        order_type: 0,
        show_advanced_dir: 1,
        isDomestic: !config.international,
      },
      signal,
    );
    const data = isRecord(payload.data) ? payload.data : null;
    collectDirectories(payload.dirs ?? data?.dirs, [], index);
  } catch {
    if (signal.aborted) throw new Error("同步已取消");
    // Directory layout is additive metadata. The documents still sync if the
    // private directory endpoint changes.
  }
  return index;
}

export function camscannerTime(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  let date: Date;
  if (typeof value === "number" || (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim()))) {
    const timestamp = Number(value);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
    date = new Date(timestamp < 100_000_000_000 ? timestamp * 1000 : timestamp);
  } else {
    date = new Date(String(value));
  }
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const DOCUMENT_TYPES = new Set([
  "ocr",
  "pdf",
  "excel",
  "word",
  "ppt",
  "limg",
  "markdown",
  "html",
  "jsonword",
  "jsonexcel",
  "ocr_txt",
]);
const DOCUMENT_PATHS: Record<string, string> = {
  ocr: "/file/detail",
  pdf: "/file/pdfDetail",
  excel: "/file/officeDetail",
  word: "/file/officeDetail",
  ppt: "/file/officeDetail",
  limg: "/file/detail",
  markdown: "/file/markdownDetail",
  html: "/file/htmlDetail",
  jsonword: "/file/jsonOfficeDetail",
  jsonexcel: "/file/jsonOfficeDetail",
  ocr_txt: "/file/detail",
};
const DOCUMENT_MIME_TYPES: Record<string, string> = {
  ocr: "image/jpeg",
  limg: "image/jpeg",
  ocr_txt: "text/plain",
  pdf: "application/pdf",
  markdown: "text/markdown",
  html: "text/html",
  word: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jsonword: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  excel: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  jsonexcel: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function detectDocumentType(doc: JsonObject, id: string): string {
  const declared = textValue(doc.doc_type).toLowerCase();
  if (DOCUMENT_TYPES.has(declared)) return declared;
  const lower = (typeof doc.file_name === "string" ? doc.file_name : id).toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  const name = lower.endsWith(".jdoc") ? lower.slice(0, -5) : lower;
  if (name.endsWith("_wordj")) return "jsonword";
  if (name.endsWith("_excej")) return "jsonexcel";
  if (name.endsWith("_word0") || name.endsWith("_word1")) return "word";
  if (name.endsWith("_pptx0") || name.endsWith("_pptx1")) return "ppt";
  if (name.endsWith("_exce0") || name.endsWith("_exce1")) return "excel";
  if (name.endsWith("_pdfx0")) return "pdf";
  if (name.endsWith("_limg0")) return "limg";
  if (name.endsWith("_markd")) return "markdown";
  if (name.endsWith("_html0")) return "html";
  return "ocr";
}

function collectTextFragments(value: unknown, fragments: string[], depth = 0): void {
  if (depth > 16) return;
  if (typeof value === "string") {
    if (value.trim()) fragments.push(value.trim());
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectTextFragments(item, fragments, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  const direct = textValue(value.text) || textValue(value.content);
  if (direct) {
    fragments.push(direct);
    return;
  }
  for (const child of [value.children, value.cells, value.lines, value.words, value.contents]) {
    if (Array.isArray(child)) collectTextFragments(child, fragments, depth + 1);
  }
}

/** Extract searchable text from one stored OCR JSON payload. */
export function extractCamScannerPageText(payload: unknown): string {
  if (!isRecord(payload)) return "";
  const markdown = textValue(payload.markdown);
  if (markdown) return markdown;
  const fragments: string[] = [];
  collectTextFragments(payload.contents, fragments);
  if (!fragments.length) {
    collectTextFragments(payload.tables, fragments);
    if (typeof payload.text === "string") collectTextFragments(payload.text, fragments);
  }
  return fragments.join("\n").trim();
}

function camscannerPageId(entry: JsonObject): string {
  for (const raw of [entry.page_id, entry.pageId, entry.id, entry.file_name]) {
    if (typeof raw === "number" && Number.isFinite(raw)) return String(Math.trunc(raw));
    if (typeof raw === "string") {
      let value = raw.trim();
      if (!value) continue;
      value = value.split(/[\\/]/).pop() ?? "";
      value = value.replace(/\.(?:jpe?g|jpage|png)$/i, "");
      if (value) return value.slice(0, 300);
    }
  }
  return "";
}

async function loadDocumentContent(
  config: CamScannerConfig,
  id: string,
  title: string,
  folderName: string | undefined,
  docType: string,
  signal: AbortSignal,
): Promise<LoadedContent> {
  const [payload, pageInfo] = await Promise.all([
    requestPayload(
      config,
      "/query_capy_ocr_list",
      { token: config.token, doc_id: id, type: 1 },
      signal,
    ),
    // OCR results are not a page index: documents without OCR can still have
    // scanned pages, and ocr_list order is not the original page order.
    docType === "ocr"
      ? requestPayload(config, "/query_doc_info", { token: config.token, doc_id: id }, signal)
      : Promise.resolve<JsonObject | null>(null),
  ]);
  const rawData = payload.data;
  if (rawData !== undefined && rawData !== null && !isRecord(rawData)) {
    throw new Error("扫描全能王 OCR 结果格式无效");
  }
  const rawPages = isRecord(rawData) ? rawData.ocr_list : undefined;
  if (rawPages !== undefined && rawPages !== null && !Array.isArray(rawPages)) {
    throw new Error("扫描全能王 OCR 结果格式无效");
  }
  // The real API answers with `data: {}` when a document has no cached OCR.
  // Keep the document and its title instead of failing the whole sync.
  const pages: unknown[] = Array.isArray(rawPages) ? rawPages : [];

  let infoPages: unknown[] = [];
  if (pageInfo) {
    const rawInfo = pageInfo.data;
    if (rawInfo !== undefined && rawInfo !== null && !isRecord(rawInfo)) {
      throw new Error("扫描全能王页面列表格式无效");
    }
    const rawInfoPages = isRecord(rawInfo) ? rawInfo.page_list : undefined;
    if (rawInfoPages !== undefined && rawInfoPages !== null && !Array.isArray(rawInfoPages)) {
      throw new Error("扫描全能王页面列表格式无效");
    }
    infoPages = Array.isArray(rawInfoPages) ? rawInfoPages : [];
    if (isRecord(rawInfo) && !infoPages.length && rawInfo.first_page_id !== undefined) {
      infoPages = [{ file_name: rawInfo.first_page_id }];
    }
  }

  // The document-info page_list is the authoritative physical page order.
  // Append any OCR-only pages defensively so a lagging page_list cannot drop
  // existing OCR text; OCR entries are matched to pages by their page ID.
  const canonicalPages: Array<{ pageId: string; entry: JsonObject }> = [];
  const seenCanonical = new Set<string>();
  let hasPhysicalOrder = false;
  for (const [list, physical] of [[infoPages, true], [pages, false]] as const) {
    for (const entry of list) {
      if (!isRecord(entry)) continue;
      const pageId = camscannerPageId(entry);
      if (!pageId || seenCanonical.has(pageId)) continue;
      seenCanonical.add(pageId);
      canonicalPages.push({ pageId, entry });
      if (physical) hasPhysicalOrder = true;
    }
  }

  const imageBase = config.international ? INTERNATIONAL_API : DOMESTIC_API;
  const images: NonNullable<LoadedContent["images"]> = [];
  for (const [index, { pageId }] of canonicalPages.entries()) {
    images.push({
      kind: "page",
      key: `camscanner:page:${pageId}`,
      pageIndex: index + 1,
      getRequest: () => {
        const query = new URLSearchParams({ token: config.token, file_name: `${pageId}.jpg` });
        return { url: `${imageBase}/download_file?${query.toString()}` };
      },
    });
  }

  const blocks: string[] = [];
  let pageCount = 0;
  let invalidPages = 0;
  const appendOcr = (entry: unknown, pageNumber: number) => {
    if (!isRecord(entry) || typeof entry.ocr !== "string") {
      invalidPages += 1;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry.ocr);
    } catch {
      invalidPages += 1;
      return;
    }
    const text = extractCamScannerPageText(parsed);
    if (!text) return;
    pageCount += 1;
    blocks.push(`## 第 ${pageNumber} 页\n\n${text}`);
  };

  if (hasPhysicalOrder) {
    const ocrByPageId = new Map<string, JsonObject>();
    for (const entry of pages) {
      if (!isRecord(entry)) continue;
      const pageId = camscannerPageId(entry);
      if (pageId && !ocrByPageId.has(pageId)) ocrByPageId.set(pageId, entry);
    }
    const usedOcr = new Set<JsonObject>();
    for (const [index, { pageId }] of canonicalPages.entries()) {
      const entry = ocrByPageId.get(pageId);
      if (!entry || usedOcr.has(entry)) continue;
      usedOcr.add(entry);
      appendOcr(entry, index + 1);
    }
    for (const [index, entry] of pages.entries()) {
      if (isRecord(entry) && usedOcr.has(entry)) continue;
      appendOcr(entry, index + 1);
    }
  } else {
    for (const [index, entry] of pages.entries()) appendOcr(entry, index + 1);
  }
  const content = blocks.join("\n\n").slice(0, 2_000_000);
  const pageListUnavailable = docType === "ocr" && !hasPhysicalOrder;
  return {
    title,
    description: folderName ? `${folderName} · 扫描全能王文档` : "扫描全能王文档",
    content,
    contentFormat: "markdown",
    metadata: {
      ocrPageCount: pageCount,
      ocrPageTotal: pages.length,
      ...(invalidPages ? { ocrInvalidPageCount: invalidPages } : {}),
      // Without the document-info page list there may be unprocessed original
      // pages. Leave the completion marker off so a later sync can retry.
      ...(pageListUnavailable ? { imageCacheIncomplete: true } : {}),
    },
    ...(images.length ? { images } : {}),
  };
}

async function downloadOriginalPdf(
  config: CamScannerConfig,
  docId: string,
  signal: AbortSignal,
): Promise<Buffer | null> {
  const base = config.international ? INTERNATIONAL_API : DOMESTIC_API;
  const url = `${base}/bigfile/download_file?token=${encodeURIComponent(config.token)}&doc_id=${encodeURIComponent(docId)}`;
  let response: Response;
  try {
    response = await fetch(url, { signal });
  } catch {
    if (signal.aborted) throw new Error("同步已取消");
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const declaredSize = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredSize) && declaredSize > MAX_PDF_BYTES) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  let buffer: Buffer;
  try {
    buffer = Buffer.from(await response.arrayBuffer());
  } catch {
    if (signal.aborted) throw new Error("同步已取消");
    return null;
  }
  const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (
    !buffer.length ||
    buffer.length > MAX_PDF_BYTES ||
    !buffer.subarray(0, 5).equals(Buffer.from("%PDF-")) ||
    (contentType !== "application/pdf" && contentType !== "application/octet-stream")
  ) {
    return null;
  }
  return buffer;
}

function tagIdsFrom(value: unknown): string[] | undefined {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[,，]/)
      : [];
  const tags = raw
    .filter((tag): tag is string | number => typeof tag === "string" || typeof tag === "number")
    .map((tag) => String(tag).trim())
    .filter(Boolean);
  const unique = [...new Set(tags)].slice(0, 100);
  return unique.length ? unique : undefined;
}

function buildItem(
  config: CamScannerConfig,
  listed: ListedDocument,
  directories: DirectoryIndex,
  signal: AbortSignal,
): ScanItem {
  const { doc, id } = listed;
  const type = detectDocumentType(doc, id);
  const title = textValue(doc.title).slice(0, 1000) || id;
  const directFolderId = textValue(doc.dir_id) || textValue(doc.folder_id);
  const membership = directories.documents.get(id);
  const folderId = membership?.folderId || directFolderId || undefined;
  const folderName = membership?.folder || (directFolderId ? directories.names.get(directFolderId) : undefined);
  // documentFolder() treats kind=file as a filesystem path and otherwise
  // loses metadata.folder. Store the complete virtual path explicitly so the
  // file classification keeps the CamScanner directory tree intact.
  const leaf = pathSegment(title) || id;
  const relativePath = folderName ? `${folderName}/${leaf}` : leaf;
  const createdAt = camscannerTime(doc.create_time ?? doc.upload_time);
  const updatedAt = camscannerTime(
    doc.modify_time ?? doc.first_page_modify_time ?? doc.upload_time ?? doc.create_time,
  );
  const size = numberValue(doc.size ?? doc.file_size ?? doc.doc_size);
  const tagIds = tagIdsFrom(doc.tag_ids);
  return {
    externalId: id,
    kind: "file",
    title,
    description: folderName ? `${folderName} · 扫描全能王文档` : "扫描全能王文档",
    url: `${WEB_ORIGIN}${DOCUMENT_PATHS[type] ?? "/file/detail"}?id=${encodeURIComponent(id)}`,
    // Native CamScanner "ocr" documents are multi-page scans. Their original
    // pages are JPEG images, not a PDF; the searchable content below is OCR text.
    mimeType: DOCUMENT_MIME_TYPES[type] ?? "text/markdown",
    size: size !== undefined && size >= 0 ? size : null,
    sourceCreatedAt: createdAt,
    sourceUpdatedAt: updatedAt,
    publishedAt: createdAt,
    metadata: {
      docId: id,
      docType: type,
      ...(folderId ? { folderId } : {}),
      ...(folderName ? { folder: folderName } : {}),
      relativePath,
      ...(tagIds?.length ? { tagIds } : {}),
    },
    load: () => loadDocumentContent(config, id, title, folderName, type, signal),
  };
}

const connector: Connector = {
  type: "camscanner",
  label: "扫描全能王",
  description: "使用网页版 Token 同步扫描全能王云端文档与 OCR 文本（非官方接口）",
  async test(config) {
    try {
      const parsed = parseCamScannerConfig(config);
      const { documents } = await fetchDocumentList(parsed, new AbortController().signal);
      return {
        ok: true,
        message: documents.length
          ? `连接成功，找到 ${documents.length} 篇扫描全能王文档`
          : "连接成功，当前账号暂无扫描文档",
        meta: {
          documentCount: documents.length,
          region: parsed.international ? "international" : "domestic",
        },
      };
    } catch (error) {
      return { ok: false, message: errorMessage(error, textValue(config.token)) };
    }
  },
  async *scan(config, ctx: SyncContext) {
    const parsed = parseCamScannerConfig(config);
    const { documents, invalidCount } = await fetchDocumentList(parsed, ctx.signal);
    if (ctx.signal.aborted) throw new Error("同步已取消");
    const directories = await fetchDirectories(parsed, ctx.signal);
    if (ctx.signal.aborted) throw new Error("同步已取消");

    const capped = documents.length > parsed.maxDocs;
    let totalCount: number | null = null;
    if (!capped) totalCount = await documentCount(parsed, ctx.signal);
    if (ctx.signal.aborted) throw new Error("同步已取消");
    const countMismatch = totalCount !== null && totalCount > documents.length;

    const notes: string[] = [];
    if (capped) notes.push(`已达到同步上限 ${parsed.maxDocs} 篇，未清理历史文档`);
    if (countMismatch) {
      notes.push(`文档列表返回 ${documents.length} 篇，接口计数为 ${totalCount} 篇，可能未取得全部文档，未清理历史文档`);
    }
    if (invalidCount) notes.push(`${invalidCount} 条记录缺少文档标识，已跳过，未清理历史文档`);

    const pdfCache = await createAttachmentCache(
      appConfig.dataDir,
      ctx.userId,
      ctx.sourceId,
      PDF_CACHE_MAX_BYTES,
    );
    let pdfDownloadFailed = 0;
    let pdfCacheLimited = 0;
    let scanned = 0;
    for (const listed of documents.slice(0, parsed.maxDocs)) {
      if (ctx.signal.aborted) throw new Error("同步已取消");
      scanned += 1;
      const item = buildItem(parsed, listed, directories, ctx.signal);
      if (item.metadata?.docType === "pdf") {
        const buffer = await downloadOriginalPdf(parsed, item.externalId, ctx.signal);
        if (!buffer) {
          pdfDownloadFailed += 1;
          item.metadata = { ...item.metadata, originalUnavailable: "原始 PDF 暂未取得，可稍后重新同步" };
        } else if (await pdfCache.store(item.externalId, "pdf", buffer)) {
          item.filePath = pdfCache.pathFor(item.externalId, "pdf");
          item.size = buffer.length;
          item.metadata = { ...item.metadata, pdfCached: true };
        } else {
          pdfCacheLimited += 1;
          item.metadata = { ...item.metadata, originalUnavailable: "原件缓存已达容量上限，可稍后重新同步" };
        }
      }
      ctx.onProgress({ processed: scanned, total: Math.min(documents.length, parsed.maxDocs), current: item.title });
      yield item;
    }
    if (pdfDownloadFailed) notes.push(`${pdfDownloadFailed} 个 PDF 原件未下载成功，已保留文件信息，可稍后重新同步`);
    if (pdfCacheLimited) notes.push(`${pdfCacheLimited} 个 PDF 原件因缓存容量上限未保存`);
    if (pdfDownloadFailed || pdfCacheLimited) ctx.log("扫描全能王：部分 PDF 原件未缓存，已保留文件信息和原文链接");
    ctx.log(`扫描全能王：已读取 ${scanned} 篇文档`);
    return {
      complete: !capped && !countMismatch && invalidCount === 0,
      scanned,
      note: notes.length ? notes.join("；") : undefined,
    };
  },
};

export default connector;
