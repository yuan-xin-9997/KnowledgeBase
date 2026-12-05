import { detectTextCharset } from "../connectors/extract.js";

/** Bytes inspected when choosing the charset advertised for an original text file. */
export const TEXT_SAMPLE_BYTES = 128 * 1024;

const TEXTUAL_APPLICATION_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/x-ndjson",
  "application/xml",
  "application/xhtml+xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/sql",
  "application/javascript",
  "application/ecmascript",
  "image/svg+xml",
]);

function baseType(mime: string | null | undefined): string {
  return (mime || "").split(";")[0].trim().toLowerCase();
}

export function isTextualContentType(mime: string | null | undefined): boolean {
  const base = baseType(mime);
  if (!base) return false;
  return (
    base.startsWith("text/") ||
    TEXTUAL_APPLICATION_TYPES.has(base) ||
    base.endsWith("+json") ||
    base.endsWith("+xml")
  );
}

/**
 * Add a charset to textual responses.
 *
 * Text files served without a charset make browsers fall back to their locale
 * default (GBK on a Chinese system), which turns UTF-8 Markdown/HTML into
 * mojibake. The sample is only used to pick the label; the body stays the
 * original byte-for-byte copy so range requests and downloads are unchanged.
 */
export function contentTypeForText(mime: string | null | undefined, sample?: Buffer | null): string {
  const raw = (mime || "").trim() || "application/octet-stream";
  const base = baseType(raw);
  if (!base || !isTextualContentType(base) || /;\s*charset=/i.test(raw) || !sample) return raw;
  return `${base}; charset=${detectTextCharset(sample)}`;
}
