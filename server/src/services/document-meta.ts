import { createHash } from "node:crypto";
import { sourceDocumentPath } from "./document-images.js";

export interface DocumentPathInfo {
  /** Folder used by the library's folder filter, relative to the source root. */
  folder: string;
  /** Full location below the source root, including the file name or article title. */
  relativePath: string;
}

export function documentPathInfo(
  metadata: string | null,
  externalId: string,
  kind: string,
  title: string,
  basePath = "",
): DocumentPathInfo {
  let meta: Record<string, unknown> = {};
  try { meta = JSON.parse(metadata || "{}"); } catch { /* Older metadata may be invalid. */ }
  let relative = typeof meta.relativePath === "string" ? meta.relativePath : "";
  if (!relative && kind === "file") relative = sourceDocumentPath(externalId, basePath);
  if (!relative) {
    const container = typeof meta.folder === "string" ? meta.folder : typeof meta.repository === "string" ? meta.repository : "";
    relative = [container, title].filter(Boolean).join("/");
  }
  const cleaned = relative.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const folder = cleaned.includes("/") ? cleaned.slice(0, cleaned.lastIndexOf("/")) : "";
  return { folder, relativePath: cleaned || title };
}

export function documentFolder(metadata: string | null, externalId: string, kind: string): string {
  let meta: Record<string, unknown> = {};
  try { meta = JSON.parse(metadata || "{}"); } catch { /* Older metadata may be invalid. */ }
  const relative = typeof meta.relativePath === "string" ? meta.relativePath : kind === "file" ? externalId : "";
  return relative ? relative.replace(/\\/g, "/").split("/").slice(0, -1).join("/")
    : typeof meta.folder === "string" ? meta.folder.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") : "";
}

export function contentFingerprint(content: string | null): string | null {
  const normalized = (content || "").normalize("NFKC").replace(/\s+/g, " ").trim();
  return normalized.length >= 80 ? createHash("sha256").update(normalized).digest("hex") : null;
}
