import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http, { type IncomingHttpHeaders, type RequestOptions } from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import * as cheerio from "cheerio";
import pLimit from "p-limit";
import { attachmentCacheDirectory } from "../connectors/smb-cache.js";
import type { LoadedImageCandidate } from "../connectors/types.js";
import { db, newId, nowIso } from "../db.js";
import type { DocumentAssetRow, SourceType } from "../types.js";

export const DEFAULT_IMAGE_CACHE_MAX_MB = 1024;
export const MIN_IMAGE_CACHE_MAX_MB = 1;
export const MAX_IMAGE_CACHE_MAX_MB = 102_400;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGES_PER_DOCUMENT = 200;
export const DEFAULT_IMAGE_TIMEOUT_MS = 25_000;
export const MAX_IMAGE_REDIRECTS = 4;
export const IMAGE_CACHE_COMPLETE_KEY = "imageCacheComplete";

const ALLOWED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const ASSET_FILENAME_RE = /^[a-f0-9]{64}\.(jpg|png|gif|webp)$/;
const MIME_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};
const BASE_REQUEST_HEADERS: Record<string, string> = {
  "User-Agent": "KnowledgeBase/1.0 (offline image cache)",
  Accept: "image/jpeg,image/png,image/gif,image/webp,*/*;q=0.1",
  "Accept-Encoding": "identity",
};

export interface ImageCacheSettings {
  enabled: boolean;
  maxMb: number;
  maxBytes: number;
}

export interface ImageCacheStats {
  enabled: boolean;
  cached: number;
  failed: number;
  limited: number;
  bytes: number;
  maxMb: number;
}

export interface CachedDocumentAsset {
  id: string;
  kind: string;
  sourceUrl: string;
  pageIndex: number | null;
  mimeType: string;
  size: number;
  url: string;
}

export function supportsImageCache(type: string): boolean {
  return type === "cubox" || type === "camscanner";
}

export function imageCacheSettings(
  config: Record<string, unknown>,
  sourceType: string,
): ImageCacheSettings {
  const rawEnabled = config.cacheImages;
  const enabled = supportsImageCache(sourceType) && (rawEnabled === true || rawEnabled === "true");
  const rawMax = config.imageCacheMaxMb;
  let parsed = typeof rawMax === "number" ? rawMax : typeof rawMax === "string" && rawMax.trim() ? Number(rawMax) : NaN;
  if (!Number.isFinite(parsed)) parsed = DEFAULT_IMAGE_CACHE_MAX_MB;
  const maxMb = Math.min(MAX_IMAGE_CACHE_MAX_MB, Math.max(MIN_IMAGE_CACHE_MAX_MB, Math.floor(parsed)));
  return { enabled, maxMb, maxBytes: maxMb * 1024 * 1024 };
}

export function imageCacheDirectory(dataDir: string, userId: string, sourceId: string): string {
  return path.join(attachmentCacheDirectory(dataDir, userId, sourceId), "images");
}

export function resolveCachedAssetPath(
  dataDir: string,
  userId: string,
  sourceId: string,
  fileName: string,
): string | null {
  if (!ASSET_FILENAME_RE.test(fileName)) return null;
  const directory = path.resolve(imageCacheDirectory(dataDir, userId, sourceId));
  const full = path.resolve(directory, fileName);
  return path.dirname(full) === directory ? full : null;
}

export function imageCacheStats(
  sourceId: string,
  sourceType: string,
  config: Record<string, unknown>,
): ImageCacheStats {
  const settings = imageCacheSettings(config, sourceType);
  const rows = db
    .prepare(
      `SELECT status, COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes
       FROM document_assets WHERE source_id = ? GROUP BY status`,
    )
    .all(sourceId) as Array<{ status: string; count: number; bytes: number }>;
  let cached = 0;
  let failed = 0;
  let limited = 0;
  let bytes = 0;
  for (const row of rows) {
    if (row.status === "cached") {
      cached += Number(row.count);
      bytes += Number(row.bytes);
    } else if (row.status === "failed") failed += Number(row.count);
    else if (row.status === "limited") limited += Number(row.count);
  }
  return { enabled: settings.enabled, cached, failed, limited, bytes, maxMb: settings.maxMb };
}

export function listCachedDocumentAssets(documentId: string): CachedDocumentAsset[] {
  const rows = db
    .prepare(
      `SELECT id, kind, source_url, page_index, mime_type, size
       FROM document_assets
       WHERE document_id = ? AND status = 'cached' AND file_name IS NOT NULL
       ORDER BY CASE WHEN kind = 'page' THEN 0 ELSE 1 END, COALESCE(page_index, 0), created_at, id`,
    )
    .all(documentId) as Array<{
      id: string;
      kind: string;
      source_url: string;
      page_index: number | null;
      mime_type: string | null;
      size: number | null;
    }>;
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    sourceUrl: row.source_url,
    pageIndex: row.page_index,
    mimeType: row.mime_type || "application/octet-stream",
    size: Number(row.size ?? 0),
    url: `/api/documents/${encodeURIComponent(documentId)}/assets/${encodeURIComponent(row.id)}`,
  }));
}

export function hasImageCacheComplete(metadataRaw: string | null): boolean {
  if (!metadataRaw) return false;
  try {
    const parsed = JSON.parse(metadataRaw) as unknown;
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as Record<string, unknown>)[IMAGE_CACHE_COMPLETE_KEY] === true);
  } catch {
    return false;
  }
}

/** Adds/removes the internal completion marker without touching updated_at. */
export function setImageCacheMarker(documentId: string, metadataRaw: string | null, complete: boolean): void {
  let metadata: Record<string, unknown> = {};
  if (metadataRaw) {
    try {
      const parsed = JSON.parse(metadataRaw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
    } catch {
      metadata = {};
    }
  }
  if (complete) metadata[IMAGE_CACHE_COMPLETE_KEY] = true;
  else delete metadata[IMAGE_CACHE_COMPLETE_KEY];
  if (!metadataRaw && !complete) return;
  const next = JSON.stringify(metadata);
  if (next !== metadataRaw) {
    db.prepare("UPDATE documents SET metadata = ? WHERE id = ?").run(next, documentId);
  }
}

// ---------------------------------------------------------------------------
// Remote image URL extraction (pure; no network).
// ---------------------------------------------------------------------------

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, code: string) => {
    if (code[0] !== "#") return HTML_ENTITIES[code.toLowerCase()] ?? match;
    const numeric = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    if (!Number.isFinite(numeric) || numeric <= 0 || numeric > 0x10ffff || (numeric >= 0xd800 && numeric <= 0xdfff)) return match;
    try {
      return String.fromCodePoint(numeric);
    } catch {
      return match;
    }
  });
}

/**
 * Normalizes an image reference to an absolute credential-free HTTP(S) URL.
 * Data URIs, script schemes, relative URLs without a base, and userinfo URLs
 * are deliberately not cacheable.
 */
export function normalizeRemoteImageUrl(raw: string, baseUrl?: string | null): string | null {
  let value = decodeHtmlEntities(raw.trim());
  if (!value) return null;
  value = value.replace(/\\([\\()<>[\]])/g, "$1").replace(/[\r\n\t]/g, "");
  if (/^data:/i.test(value)) return null;
  if (/^\/\//.test(value)) value = `https:${value}`;
  let base: string | undefined;
  if (baseUrl) {
    try {
      const parsedBase = new URL(baseUrl);
      if (parsedBase.protocol === "http:" || parsedBase.protocol === "https:") base = baseUrl;
    } catch {
      base = undefined;
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(value, base);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  parsed.hash = "";
  return parsed.href;
}

function htmlImageSource(tag: string): string | null {
  try {
    const image = cheerio.load(tag)("img").first();
    const attrs = ["src", "data-src", "data-original", "data-lazy-src", "data-actualsrc"];
    for (const attr of attrs) {
      const value = image.attr(attr)?.trim();
      if (value && !/^data:/i.test(value)) return value;
    }
  } catch {
    // Malformed embedded HTML is simply skipped.
  }
  return null;
}

/**
 * Extracts Markdown and embedded HTML image candidates while preserving order.
 * Fenced/inline code and HTML comments are ignored so example markup does not
 * trigger downloads. Reference-style Markdown images are supported.
 */
export function extractRemoteImageCandidates(
  content: string,
  contentFormat: string | null | undefined,
  baseUrl?: string | null,
): LoadedImageCandidate[] {
  if (!content) return [];
  const isMarkdown = !contentFormat || contentFormat === "markdown" || contentFormat === "html";
  let text = content;
  if (isMarkdown) {
    text = text
      .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\r?\n[\s\S]*?^ {0,3}\1[ \t]*$/gm, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/(`+)[^`\n]*?\1/g, "");
  }
  const found: Array<{ index: number; raw: string }> = [];
  const htmlRe = /<img\b[^>]*>/gi;
  let htmlMatch: RegExpExecArray | null;
  while ((htmlMatch = htmlRe.exec(text))) {
    const raw = htmlImageSource(htmlMatch[0]);
    if (raw) found.push({ index: htmlMatch.index, raw });
  }
  if (isMarkdown) {
    const inlineRe =
      /!\[(?:\\.|[^\]\\])*\]\(\s*(?:<([^<>\r\n]+)>|((?:\\.|[^()\s]|\([^()]*\))+))(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^)\\])*\)))?\s*\)/g;
    let inlineMatch: RegExpExecArray | null;
    while ((inlineMatch = inlineRe.exec(text))) {
      const raw = inlineMatch[1] ?? inlineMatch[2];
      if (raw) found.push({ index: inlineMatch.index, raw });
    }
    const definitions = new Map<string, string>();
    const definitionRe = /^ {0,3}\[([^\]]+)\]:[ \t]*(?:\r?\n[ \t]*)?(?:<([^>\r\n]+)>|(\S+))/gm;
    let definitionMatch: RegExpExecArray | null;
    while ((definitionMatch = definitionRe.exec(text))) {
      const label = definitionMatch[1].trim().replace(/\s+/g, " ").toLowerCase();
      const raw = definitionMatch[2] ?? definitionMatch[3];
      if (label && raw && !definitions.has(label)) definitions.set(label, raw);
    }
    if (definitions.size) {
      const referenceRe = /!\[((?:\\.|[^\]\\])*)\]\[([^\]]*)\]/g;
      let referenceMatch: RegExpExecArray | null;
      while ((referenceMatch = referenceRe.exec(text))) {
        const label = (referenceMatch[2] || referenceMatch[1]).trim().replace(/\s+/g, " ").toLowerCase();
        const raw = definitions.get(label);
        if (raw) found.push({ index: referenceMatch.index, raw });
      }
    }
  }
  found.sort((left, right) => left.index - right.index);
  const seen = new Set<string>();
  const candidates: LoadedImageCandidate[] = [];
  for (const item of found) {
    const key = normalizeRemoteImageUrl(item.raw, baseUrl);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    candidates.push({ kind: "content", key });
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// SSRF guards and DNS-pinned HTTP(S) downloader.
// ---------------------------------------------------------------------------

export type ImageDownloadErrorKind =
  | "invalid-url"
  | "blocked-address"
  | "dns"
  | "network"
  | "timeout"
  | "http"
  | "redirect"
  | "too-large"
  | "budget"
  | "invalid-image"
  | "aborted";

export class ImageDownloadError extends Error {
  kind: ImageDownloadErrorKind;
  status?: number;
  constructor(kind: ImageDownloadErrorKind, message: string, status?: number) {
    super(message);
    this.name = "ImageDownloadError";
    this.kind = kind;
    this.status = status;
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type HostLookup = (hostname: string) => Promise<ResolvedAddress[]>;

export const defaultHostLookup: HostLookup = async (hostname) => {
  const rows = await dns.lookup(hostname, { all: true, verbatim: true });
  return rows.map((row) => ({ address: row.address, family: row.family === 6 ? 6 : 4 }));
};

function isPublicIpv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number(part));
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 168 && b === 63 && c === 129 && octets[3] === 16) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function parseIpv6(address: string): number[] | null {
  let value = address.toLowerCase();
  if (!value || value.includes("%")) return null;
  if (value.includes(".")) {
    const lastColon = value.lastIndexOf(":");
    if (lastColon < 0) return null;
    const tail = value.slice(lastColon + 1);
    if (net.isIP(tail) !== 4) return null;
    const octets = tail.split(".").map(Number);
    value = `${value.slice(0, lastColon + 1)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const all = [...left, ...right];
  if (all.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    return left.map((part) => parseInt(part, 16));
  }
  if (all.length >= 8) return null;
  const zeros = new Array(8 - all.length).fill(0) as number[];
  return [...left.map((part) => parseInt(part, 16)), ...zeros, ...right.map((part) => parseInt(part, 16))];
}

function isPublicIpv6(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5] = groups;
  // Unspecified, loopback, IPv4-compatible/mapped and reserved low addresses.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0) return false;
  // NAT64 (64:ff9b::/96 and 64:ff9b:1::/48).
  if (g0 === 0x0064 && g1 === 0xff9b) return false;
  // Discard-only 100::/64.
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return false;
  // 6to4, Teredo, benchmarking, ORCHID/ORCHIDv2 and documentation prefixes.
  if (g0 === 0x2002) return false;
  if (g0 === 0x2001 && g1 === 0x0000) return false;
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0) return false;
  if (g0 === 0x2001 && ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) return false;
  if (g0 === 0x2001 && g1 === 0x0db8) return false;
  if (g0 === 0x3fff && (g1 & 0xf000) === 0) return false;
  // Only global unicast (2000::/3) is eligible; this excludes ULA, link-local,
  // site-local, multicast, and other special-purpose blocks.
  if ((g0 & 0xe000) !== 0x2000) return false;
  if (g5 === 0xffff && g0 === 0 && g1 === 0) return false;
  return true;
}

export function isPublicIpAddress(address: string): boolean {
  const value = address.trim();
  const family = net.isIP(value);
  if (family === 4) return isPublicIpv4(value);
  if (family === 6) {
    const groups = parseIpv6(value);
    return groups ? isPublicIpv6(groups) : false;
  }
  return false;
}

export interface ValidatedImageUrl {
  url: URL;
  addresses: ResolvedAddress[];
}

export async function resolvePublicImageUrl(
  rawUrl: string,
  lookup: HostLookup = defaultHostLookup,
): Promise<ValidatedImageUrl> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ImageDownloadError("invalid-url", "图片地址无效或不是 HTTP(S) 地址");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ImageDownloadError("invalid-url", "图片地址无效或不是 HTTP(S) 地址");
  }
  if (parsed.username || parsed.password) {
    throw new ImageDownloadError("invalid-url", "图片地址包含不允许的凭证信息");
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) throw new ImageDownloadError("invalid-url", "图片地址无效或不是 HTTP(S) 地址");
  const literal = host.replace(/^\[|\]$/g, "");
  if (net.isIP(literal)) {
    if (!isPublicIpAddress(literal)) {
      throw new ImageDownloadError("blocked-address", "图片地址指向内网、回环或受限网络，已拒绝下载");
    }
    return { url: parsed, addresses: [{ address: literal, family: net.isIPv6(literal) ? 6 : 4 }] };
  }
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new ImageDownloadError("blocked-address", "图片地址指向内网、回环或受限网络，已拒绝下载");
  }
  let addresses: ResolvedAddress[];
  try {
    addresses = await lookup(host);
  } catch {
    throw new ImageDownloadError("dns", "图片域名解析失败");
  }
  if (!addresses.length) throw new ImageDownloadError("dns", "图片域名解析失败");
  for (const item of addresses) {
    if (!item || (item.family !== 4 && item.family !== 6) || !isPublicIpAddress(item.address)) {
      throw new ImageDownloadError("blocked-address", "图片地址指向内网、回环或受限网络，已拒绝下载");
    }
  }
  return { url: parsed, addresses };
}

/** Builds a lookup function pinned to the already validated addresses (no re-resolution). */
export function createPinnedLookup(addresses: ResolvedAddress[]): RequestOptions["lookup"] {
  const sorted = [...addresses].sort((left, right) => (left.family === 4 ? 0 : 1) - (right.family === 4 ? 0 : 1));
  const lookup = (
    _hostname: string,
    options: unknown,
    callback: (error: NodeJS.ErrnoException | null, address?: string | ResolvedAddress[], family?: number) => void,
  ): void => {
    let requestedFamily: 4 | 6 | undefined;
    let all = false;
    if (typeof options === "number") {
      if (options === 4 || options === 6) requestedFamily = options;
    } else if (options && typeof options === "object") {
      const opts = options as { family?: number | string; all?: boolean };
      if (opts.family === 4 || opts.family === "IPv4" || opts.family === "4") requestedFamily = 4;
      else if (opts.family === 6 || opts.family === "IPv6" || opts.family === "6") requestedFamily = 6;
      all = Boolean(opts.all);
    }
    const candidates = requestedFamily ? sorted.filter((item) => item.family === requestedFamily) : sorted;
    if (!candidates.length) {
      callback(Object.assign(new Error("No matching address family"), { code: "ENOTFOUND" }));
      return;
    }
    if (all) callback(null, candidates);
    else callback(null, candidates[0].address, candidates[0].family);
  };
  return lookup as unknown as RequestOptions["lookup"];
}

export interface ImageTransportRequest {
  url: URL;
  addresses: ResolvedAddress[];
  signal: AbortSignal;
  headers: Record<string, string>;
}

export interface ImageTransportResponse {
  status: number;
  headers: IncomingHttpHeaders;
  stream: Readable;
}

export type ImageTransport = (request: ImageTransportRequest) => Promise<ImageTransportResponse>;

const defaultTransport: ImageTransport = ({ url, addresses, signal, headers }) =>
  new Promise<ImageTransportResponse>((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    let request: http.ClientRequest;
    try {
      request = client.request(
        url,
        {
          method: "GET",
          headers,
          lookup: createPinnedLookup(addresses),
          signal,
          agent: false,
        },
        (response) => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            stream: response,
          });
        },
      );
    } catch (error) {
      reject(error);
      return;
    }
    request.on("error", reject);
    request.end();
  });

function firstHeader(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

export function detectRasterImageType(buffer: Buffer): "image/jpeg" | "image/png" | "image/gif" | "image/webp" | null {
  if (!buffer || buffer.length < 3) return null;
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buffer.length >= 6) {
    const signature = buffer.subarray(0, 6).toString("ascii");
    if (signature === "GIF87a" || signature === "GIF89a") return "image/gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function normalizeDeclaredImageMime(value: string): string | null {
  if (!value) return "";
  const cleaned = value.split(";")[0].trim().toLowerCase();
  if (cleaned === "image/jpeg" || cleaned === "image/jpg") return "image/jpeg";
  if (ALLOWED_IMAGE_MIMES.has(cleaned)) return cleaned;
  return null;
}

export interface RemoteImageDownload {
  buffer: Buffer;
  mimeType: string;
  size: number;
}

export interface DownloadImageOptions {
  signal?: AbortSignal;
  lookup?: HostLookup;
  transport?: ImageTransport;
  maxImageBytes?: number;
  /** Remaining capacity for this source. Undefined means unlimited. */
  budgetBytes?: number;
  timeoutMs?: number;
}

/**
 * Downloads one image with SSRF checks on every redirect hop and connects only
 * to the validated DNS addresses. Error messages and state are URL-free.
 */
export async function downloadRemoteImage(
  rawUrl: string,
  options: DownloadImageOptions = {},
): Promise<RemoteImageDownload> {
  const maxImageBytes = options.maxImageBytes ?? MAX_IMAGE_BYTES;
  const budget = options.budgetBytes;
  const lookup = options.lookup ?? defaultHostLookup;
  const transport = options.transport ?? defaultTransport;
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);
  const external = options.signal;
  const abortFromExternal = () => timeoutController.abort();
  if (external?.aborted) timeoutController.abort();
  else external?.addEventListener("abort", abortFromExternal, { once: true });
  const signal = timeoutController.signal;

  const mapThrown = (error: unknown): ImageDownloadError => {
    if (error instanceof ImageDownloadError) return error;
    if (external?.aborted) return new ImageDownloadError("aborted", "同步已取消");
    if (timedOut) return new ImageDownloadError("timeout", "图片下载超时");
    return new ImageDownloadError("network", "图片下载失败（网络异常）");
  };

  try {
    if (external?.aborted) throw new ImageDownloadError("aborted", "同步已取消");
    if (budget !== undefined && budget <= 0) throw new ImageDownloadError("budget", "图片缓存已达来源上限");
    let current = rawUrl;
    for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop++) {
      const validated = await resolvePublicImageUrl(current, lookup);
      let response: ImageTransportResponse;
      try {
        response = await transport({
          url: validated.url,
          addresses: validated.addresses,
          signal,
          headers: { ...BASE_REQUEST_HEADERS },
        });
      } catch (error) {
        throw mapThrown(error);
      }
      const status = response.status;
      if ([301, 302, 303, 307, 308].includes(status)) {
        response.stream.destroy();
        if (hop >= MAX_IMAGE_REDIRECTS) throw new ImageDownloadError("redirect", "图片重定向次数过多");
        const location = firstHeader(response.headers.location).trim();
        if (!location) throw new ImageDownloadError("redirect", "图片重定向地址无效");
        let next: URL;
        try {
          next = new URL(location, validated.url);
        } catch {
          throw new ImageDownloadError("redirect", "图片重定向地址无效");
        }
        if (next.protocol !== "http:" && next.protocol !== "https:") {
          throw new ImageDownloadError("redirect", "图片重定向地址无效");
        }
        current = next.href;
        continue;
      }
      if (status !== 200) {
        response.stream.destroy();
        throw new ImageDownloadError("http", `图片下载失败（HTTP ${status}）`, status);
      }
      const encoding = firstHeader(response.headers["content-encoding"]).trim().toLowerCase();
      if (encoding && encoding !== "identity") {
        response.stream.destroy();
        throw new ImageDownloadError("invalid-image", "图片类型不受支持或内容与图片格式不符");
      }
      const declaredHeader = firstHeader(response.headers["content-type"]);
      const declared = normalizeDeclaredImageMime(declaredHeader);
      if (declared === null) {
        response.stream.destroy();
        throw new ImageDownloadError("invalid-image", "图片类型不受支持或内容与图片格式不符");
      }
      const sniffOnly = declared === "";
      const contentLengthRaw = firstHeader(response.headers["content-length"]).trim();
      if (contentLengthRaw) {
        const declaredSize = Number(contentLengthRaw);
        if (Number.isFinite(declaredSize) && declaredSize >= 0) {
          if (declaredSize > maxImageBytes) {
            response.stream.destroy();
            throw new ImageDownloadError("too-large", `图片超过单张大小上限（${Math.floor(maxImageBytes / 1024 / 1024)} MB）`);
          }
          if (budget !== undefined && declaredSize > budget) {
            response.stream.destroy();
            throw new ImageDownloadError("budget", "图片缓存已达来源上限");
          }
        }
      }
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of response.stream) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          size += buffer.length;
          if (size > maxImageBytes) {
            response.stream.destroy();
            throw new ImageDownloadError("too-large", `图片超过单张大小上限（${Math.floor(maxImageBytes / 1024 / 1024)} MB）`);
          }
          if (budget !== undefined && size > budget) {
            response.stream.destroy();
            throw new ImageDownloadError("budget", "图片缓存已达来源上限");
          }
          chunks.push(buffer);
        }
      } catch (error) {
        response.stream.destroy();
        throw mapThrown(error);
      }
      if (external?.aborted) throw new ImageDownloadError("aborted", "同步已取消");
      if (timedOut) throw new ImageDownloadError("timeout", "图片下载超时");
      const buffer = Buffer.concat(chunks, size);
      if (!buffer.length) throw new ImageDownloadError("invalid-image", "图片内容为空");
      const detected = detectRasterImageType(buffer);
      if (!detected || (!sniffOnly && declared !== detected)) {
        throw new ImageDownloadError("invalid-image", "图片类型不受支持或内容与图片格式不符");
      }
      return { buffer, mimeType: detected, size: buffer.length };
    }
    throw new ImageDownloadError("redirect", "图片重定向次数过多");
  } catch (error) {
    if (external?.aborted) throw new ImageDownloadError("aborted", "同步已取消");
    if (timedOut) throw new ImageDownloadError("timeout", "图片下载超时");
    throw error instanceof ImageDownloadError ? error : mapThrown(error);
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", abortFromExternal);
  }
}

// ---------------------------------------------------------------------------
// Per-document cache pass and cleanup.
// ---------------------------------------------------------------------------

export interface ImageCacheRunInput {
  dataDir: string;
  userId: string;
  sourceId: string;
  sourceType: SourceType;
  config: Record<string, unknown>;
  documentId: string;
  content: string;
  contentFormat?: string | null;
  baseUrl?: string | null;
  images?: LoadedImageCandidate[];
  signal?: AbortSignal;
  transport?: ImageTransport;
  lookup?: HostLookup;
  timeoutMs?: number;
  maxImageBytes?: number;
}

export interface ImageCacheRunSummary {
  enabled: boolean;
  candidates: number;
  cached: number;
  reused: number;
  failed: number;
  limited: number;
  truncated: number;
  aborted: boolean;
  complete: boolean;
}

interface NormalizedCandidate {
  kind: "content" | "page";
  key: string;
  pageIndex: number | null;
  getRequest?: () => { url: string };
}

function normalizeCandidateList(
  content: string,
  contentFormat: string | null | undefined,
  baseUrl: string | null | undefined,
  provided: LoadedImageCandidate[] | undefined,
): { candidates: NormalizedCandidate[]; truncated: number } {
  const extracted = extractRemoteImageCandidates(content || "", contentFormat, baseUrl);
  const combined = [...(provided ?? []), ...extracted];
  const seen = new Set<string>();
  const unique: NormalizedCandidate[] = [];
  for (const candidate of combined) {
    if (!candidate || (candidate.kind !== "content" && candidate.kind !== "page")) continue;
    const key = typeof candidate.key === "string" ? candidate.key.trim() : "";
    if (!key || key.length > 4096) continue;
    const dedupeKey = `${candidate.kind}\u0000${key}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const pageIndex =
      candidate.kind === "page" && typeof candidate.pageIndex === "number" && Number.isFinite(candidate.pageIndex) && candidate.pageIndex >= 1
        ? Math.floor(candidate.pageIndex)
        : null;
    unique.push({
      kind: candidate.kind,
      key,
      pageIndex,
      getRequest: typeof candidate.getRequest === "function" ? candidate.getRequest : undefined,
    });
  }
  const candidates = unique.slice(0, MAX_IMAGES_PER_DOCUMENT);
  return { candidates, truncated: unique.length - candidates.length };
}

function assetRow(documentId: string, candidate: NormalizedCandidate): DocumentAssetRow | undefined {
  return db
    .prepare("SELECT * FROM document_assets WHERE document_id = ? AND kind = ? AND source_url = ?")
    .get(documentId, candidate.kind, candidate.key) as DocumentAssetRow | undefined;
}

function cachedBytesExcluding(sourceId: string, excludeRowId: string | null): number {
  const row = excludeRowId
    ? db
        .prepare("SELECT COALESCE(SUM(size), 0) AS total FROM document_assets WHERE source_id = ? AND status = 'cached' AND id != ?")
        .get(sourceId, excludeRowId)
    : db
        .prepare("SELECT COALESCE(SUM(size), 0) AS total FROM document_assets WHERE source_id = ? AND status = 'cached'")
        .get(sourceId);
  return Number((row as { total: number } | undefined)?.total ?? 0);
}

function writeAssetStatus(
  existing: DocumentAssetRow | undefined,
  input: {
    userId: string;
    sourceId: string;
    documentId: string;
    candidate: NormalizedCandidate;
    status: "failed" | "limited";
    error: string;
  },
): void {
  const timestamp = nowIso();
  if (existing) {
    db.prepare(
      `UPDATE document_assets
       SET page_index = ?, file_name = NULL, mime_type = NULL, size = NULL, sha256 = NULL,
           status = ?, error = ?, updated_at = ?
       WHERE id = ?`,
    ).run(input.candidate.pageIndex, input.status, input.error.slice(0, 500), timestamp, existing.id);
    return;
  }
  db.prepare(
    `INSERT INTO document_assets(
       id, user_id, source_id, document_id, kind, source_url, page_index,
       file_name, mime_type, size, sha256, status, error, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
  ).run(
    newId("asset"),
    input.userId,
    input.sourceId,
    input.documentId,
    input.candidate.kind,
    input.candidate.key,
    input.candidate.pageIndex,
    input.status,
    input.error.slice(0, 500),
    timestamp,
    timestamp,
  );
}

function writeCachedAsset(
  existing: DocumentAssetRow | undefined,
  input: {
    userId: string;
    sourceId: string;
    documentId: string;
    candidate: NormalizedCandidate;
    fileName: string;
    mimeType: string;
    size: number;
    sha256: string;
  },
): void {
  const timestamp = nowIso();
  if (existing) {
    db.prepare(
      `UPDATE document_assets
       SET page_index = ?, file_name = ?, mime_type = ?, size = ?, sha256 = ?,
           status = 'cached', error = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(
      input.candidate.pageIndex,
      input.fileName,
      input.mimeType,
      input.size,
      input.sha256,
      timestamp,
      existing.id,
    );
    return;
  }
  db.prepare(
    `INSERT INTO document_assets(
       id, user_id, source_id, document_id, kind, source_url, page_index,
       file_name, mime_type, size, sha256, status, error, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'cached', NULL, ?, ?)`,
  ).run(
    newId("asset"),
    input.userId,
    input.sourceId,
    input.documentId,
    input.candidate.kind,
    input.candidate.key,
    input.candidate.pageIndex,
    input.fileName,
    input.mimeType,
    input.size,
    input.sha256,
    timestamp,
    timestamp,
  );
}

function safeErrorForImage(error: unknown): { kind: ImageDownloadErrorKind | "unknown"; message: string } {
  if (error instanceof ImageDownloadError) return { kind: error.kind, message: error.message };
  return { kind: "unknown", message: "图片下载失败" };
}

export async function applyDocumentImageCache(input: ImageCacheRunInput): Promise<ImageCacheRunSummary> {
  const settings = imageCacheSettings(input.config, input.sourceType);
  const empty: ImageCacheRunSummary = {
    enabled: settings.enabled,
    candidates: 0,
    cached: 0,
    reused: 0,
    failed: 0,
    limited: 0,
    truncated: 0,
    aborted: false,
    complete: false,
  };
  if (!settings.enabled) return { ...empty, complete: true };
  const summary: ImageCacheRunSummary = { ...empty };
  const { candidates, truncated } = normalizeCandidateList(
    input.content,
    input.contentFormat,
    input.baseUrl,
    input.images,
  );
  summary.candidates = candidates.length;
  summary.truncated = truncated;
  const imagesDir = imageCacheDirectory(input.dataDir, input.userId, input.sourceId);
  const limit = pLimit(4);
  let commitQueue: Promise<unknown> = Promise.resolve();
  const withCommit = <T>(action: () => Promise<T> | T): Promise<T> => {
    const next = commitQueue.then(action, action);
    commitQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const pruneAfter = async (): Promise<void> => {
    const keep = new Set(candidates.map((candidate) => `${candidate.kind}\u0000${candidate.key}`));
    const rows = db
      .prepare("SELECT * FROM document_assets WHERE document_id = ? AND user_id = ? AND source_id = ?")
      .all(input.documentId, input.userId, input.sourceId) as DocumentAssetRow[];
    const stale = rows.filter((row) => !keep.has(`${row.kind}\u0000${row.source_url}`));
    if (!stale.length) return;
    const remove = db.transaction(() => {
      const statement = db.prepare("DELETE FROM document_assets WHERE id = ?");
      for (const row of stale) statement.run(row.id);
    });
    remove();
    const files = new Set(stale.map((row) => row.file_name).filter((name): name is string => Boolean(name)));
    for (const fileName of files) await removeFileIfUnreferenced(input.dataDir, input.userId, input.sourceId, fileName);
  };

  const tasks = candidates.map((candidate) =>
    limit(async () => {
      if (input.signal?.aborted) {
        summary.aborted = true;
        return;
      }
      const existing = assetRow(input.documentId, candidate);
      if (existing?.status === "cached" && existing.file_name) {
        const filePath = resolveCachedAssetPath(input.dataDir, input.userId, input.sourceId, existing.file_name);
        if (filePath && fs.existsSync(filePath)) {
          // Reusing the bytes must not preserve an obsolete page position when
          // the source corrects its physical page order.
          if (existing.page_index !== candidate.pageIndex) {
            db.prepare("UPDATE document_assets SET page_index = ?, updated_at = ? WHERE id = ?").run(
              candidate.pageIndex,
              nowIso(),
              existing.id,
            );
          }
          summary.reused += 1;
          return;
        }
      }
      const availableBefore = settings.maxBytes - cachedBytesExcluding(input.sourceId, existing?.status === "cached" ? existing.id : null);
      if (availableBefore <= 0) {
        writeAssetStatus(existing, {
          ...input,
          candidate,
          status: "limited",
          error: `图片缓存已达来源上限（${settings.maxMb} MB）`,
        });
        summary.limited += 1;
        return;
      }
      let requestUrl: string;
      try {
        if (candidate.getRequest) {
          const request = candidate.getRequest();
          requestUrl = typeof request?.url === "string" ? request.url : "";
        } else {
          requestUrl = candidate.key;
        }
        if (!requestUrl) throw new ImageDownloadError("invalid-url", "图片地址无效或不是 HTTP(S) 地址");
      } catch (error) {
        const safe = safeErrorForImage(error);
        writeAssetStatus(existing, { ...input, candidate, status: "failed", error: safe.message });
        summary.failed += 1;
        return;
      }
      let downloaded: RemoteImageDownload;
      try {
        downloaded = await downloadRemoteImage(requestUrl, {
          signal: input.signal,
          lookup: input.lookup,
          transport: input.transport,
          timeoutMs: input.timeoutMs,
          maxImageBytes: input.maxImageBytes,
          budgetBytes: availableBefore,
        });
      } catch (error) {
        const safe = safeErrorForImage(error);
        if (safe.kind === "aborted") {
          summary.aborted = true;
          return;
        }
        if (safe.kind === "budget") {
          writeAssetStatus(existing, {
            ...input,
            candidate,
            status: "limited",
            error: `图片缓存已达来源上限（${settings.maxMb} MB）`,
          });
          summary.limited += 1;
          return;
        }
        writeAssetStatus(existing, { ...input, candidate, status: "failed", error: safe.message });
        summary.failed += 1;
        return;
      }
      try {
        const outcome = await withCommit(async () => {
          if (input.signal?.aborted) return "aborted" as const;
          const current = assetRow(input.documentId, candidate) ?? existing;
          const excludeId = current?.status === "cached" ? current.id : null;
          if (cachedBytesExcluding(input.sourceId, excludeId) + downloaded.size > settings.maxBytes) {
            return "budget" as const;
          }
          const sha256 = crypto.createHash("sha256").update(downloaded.buffer).digest("hex");
          const fileName = `${sha256}.${MIME_EXTENSIONS[downloaded.mimeType] ?? "jpg"}`;
          const target = resolveCachedAssetPath(input.dataDir, input.userId, input.sourceId, fileName);
          if (!target) return "failed" as const;
          await fsp.mkdir(imagesDir, { recursive: true });
          if (!fs.existsSync(target)) {
            const temporary = path.join(imagesDir, `.${fileName}.${randomSuffix()}.tmp`);
            try {
              await fsp.writeFile(temporary, downloaded.buffer, { mode: 0o600 });
              await fsp.rename(temporary, target);
            } catch (error) {
              await fsp.unlink(temporary).catch(() => undefined);
              throw error;
            }
          }
          writeCachedAsset(current, {
            ...input,
            candidate,
            fileName,
            mimeType: downloaded.mimeType,
            size: downloaded.size,
            sha256,
          });
          return "cached" as const;
        });
        if (outcome === "aborted") {
          summary.aborted = true;
        } else if (outcome === "budget") {
          writeAssetStatus(existing, {
            ...input,
            candidate,
            status: "limited",
            error: `图片缓存已达来源上限（${settings.maxMb} MB）`,
          });
          summary.limited += 1;
        } else if (outcome === "failed") {
          writeAssetStatus(existing, { ...input, candidate, status: "failed", error: "图片缓存文件路径无效" });
          summary.failed += 1;
        } else {
          summary.cached += 1;
        }
      } catch {
        writeAssetStatus(existing, { ...input, candidate, status: "failed", error: "图片写入本地缓存失败" });
        summary.failed += 1;
      }
    }),
  );
  await Promise.all(tasks);
  if (!summary.aborted) await pruneAfter();
  else summary.aborted = true;
  summary.complete = !summary.aborted && summary.failed === 0 && summary.limited === 0;
  return summary;
}

function randomSuffix(): string {
  return crypto.randomBytes(6).toString("hex");
}

async function removeFileIfUnreferenced(
  dataDir: string,
  userId: string,
  sourceId: string,
  fileName: string,
): Promise<number> {
  const filePath = resolveCachedAssetPath(dataDir, userId, sourceId, fileName);
  if (!filePath) return 0;
  const stillReferenced = db
    .prepare("SELECT 1 FROM document_assets WHERE source_id = ? AND file_name = ? LIMIT 1")
    .get(sourceId, fileName);
  if (stillReferenced) return 0;
  try {
    const stat = await fsp.stat(filePath);
    await fsp.unlink(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

export interface ImageCleanupResult {
  removedAssets: number;
  removedFiles: number;
  freedBytes: number;
}

/** Removes all cached image assets owned by one document (never original files). */
export async function removeDocumentImages(
  dataDir: string,
  userId: string,
  sourceId: string,
  documentId: string,
): Promise<ImageCleanupResult> {
  const rows = db
    .prepare("SELECT * FROM document_assets WHERE document_id = ? AND user_id = ? AND source_id = ?")
    .all(documentId, userId, sourceId) as DocumentAssetRow[];
  if (!rows.length) return { removedAssets: 0, removedFiles: 0, freedBytes: 0 };
  const remove = db.transaction(() => {
    db.prepare("DELETE FROM document_assets WHERE document_id = ? AND user_id = ? AND source_id = ?").run(documentId, userId, sourceId);
  });
  remove();
  const uniqueFiles = new Set(rows.map((row) => row.file_name).filter((name): name is string => Boolean(name)));
  let removedFiles = 0;
  let freedBytes = 0;
  for (const fileName of uniqueFiles) {
    const size = await removeFileIfUnreferenced(dataDir, userId, sourceId, fileName);
    if (size > 0) {
      removedFiles += 1;
      freedBytes += size;
    }
  }
  return { removedAssets: rows.length, removedFiles, freedBytes };
}

/**
 * Clears every cached image of a source and resets the per-document backfill
 * markers. PDF/SMB original caches live outside the images directory and are
 * never touched.
 */
export async function clearSourceImages(
  dataDir: string,
  userId: string,
  sourceId: string,
): Promise<ImageCleanupResult> {
  const rows = db
    .prepare("SELECT * FROM document_assets WHERE source_id = ? AND user_id = ?")
    .all(sourceId, userId) as DocumentAssetRow[];
  const uniqueFiles = new Set(rows.map((row) => row.file_name).filter((name): name is string => Boolean(name)));
  const remove = db.transaction(() => {
    db.prepare("DELETE FROM document_assets WHERE source_id = ? AND user_id = ?").run(sourceId, userId);
    const documents = db
      .prepare("SELECT id, metadata FROM documents WHERE source_id = ? AND user_id = ? AND metadata IS NOT NULL")
      .all(sourceId, userId) as Array<{ id: string; metadata: string | null }>;
    const update = db.prepare("UPDATE documents SET metadata = ? WHERE id = ?");
    for (const document of documents) {
      try {
        const parsed = JSON.parse(document.metadata ?? "null") as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && IMAGE_CACHE_COMPLETE_KEY in parsed) {
          const next = { ...(parsed as Record<string, unknown>) };
          delete next[IMAGE_CACHE_COMPLETE_KEY];
          update.run(JSON.stringify(next), document.id);
        }
      } catch {
        // Leave unrelated malformed metadata untouched.
      }
    }
  });
  remove();
  let removedFiles = 0;
  let freedBytes = 0;
  for (const fileName of uniqueFiles) {
    const size = await removeFileIfUnreferenced(dataDir, userId, sourceId, fileName);
    if (size > 0) {
      removedFiles += 1;
      freedBytes += size;
    }
  }
  try {
    const directory = imageCacheDirectory(dataDir, userId, sourceId);
    const remaining = await fsp.readdir(directory);
    if (!remaining.length) await fsp.rmdir(directory);
  } catch {
    // Missing or non-empty directories are fine.
  }
  return { removedAssets: rows.length, removedFiles, freedBytes };
}
