export interface SavedView { id: string; name: string; query: string }

export function cleanExcerpt(value: string, title = ""): string {
  let text = value
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*(?:\)|$)/g, (_, label: string) =>
      /^[\w.-]+\.[a-z]{2,}(?:\/\S*)?$/i.test(label.trim()) ? "" : label)
    .replace(/https?:\/\/[^\s<>]+/g, "")
    .replace(/\S*(?:https?%3A%2F%2F|imageUrl=)\S*/gi, "")
    .replace(/<[^>]*>/g, "")
    .replace(/^[\s#>*-]+/gm, "")
    .replace(/[*_\x60~|]/g, "")
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();
  if (title && text.startsWith(title)) text = text.slice(title.length).trim();
  return text.slice(0, 240);
}

export function externalUrl(value: string | null | undefined): string | null {
  try {
    const url = new URL(value || "");
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch { return null; }
}

export function savedQuery(params: URLSearchParams): string {
  const copy = new URLSearchParams();
  for (const key of ["q", "mode", "sourceId", "folder", "deduplicate", "kind", "format", "tag", "from", "to", "sort"]) {
    const value = params.get(key);
    if (value) copy.set(key, value);
  }
  return copy.toString();
}

export function loadSavedViews(userId: string): SavedView[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem("kb:views:" + userId) || "[]");
    if (!Array.isArray(value)) return [];
    return value.filter((view): view is SavedView => view && typeof view.id === "string"
      && typeof view.name === "string" && typeof view.query === "string")
      .slice(0, 12).map(view => ({ ...view, name: view.name.slice(0, 40),
        query: savedQuery(new URLSearchParams(view.query)) }));
  } catch { return []; }
}

export function storeSavedViews(userId: string, views: SavedView[]): void {
  localStorage.setItem("kb:views:" + userId, JSON.stringify(views.slice(0, 12)));
  window.dispatchEvent(new Event("kb:views-changed"));
}

const DOCUMENT_ASSET_URL_RE = /^\/api\/documents\/[^/?#]+\/assets\/[^/?#]+(?:\?[^#]*)?$/;

function decodeImageReference(value: string): string {
  return value
    .trim()
    .replace(/&amp;/gi, "&")
    .replace(/&#0*38;|&#x0*26;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'");
}

function imageMatchKeys(value: string, baseUrl: string | null): Set<string> {
  const keys = new Set<string>();
  const add = (candidate: string) => {
    if (!candidate) return;
    keys.add(candidate);
    try { keys.add(decodeURI(candidate)); } catch { /* malformed escapes are compared as-is */ }
    try { keys.add(decodeURIComponent(candidate)); } catch { /* malformed escapes are compared as-is */ }
  };
  const raw = decodeImageReference(value).replace(/\\/g, "");
  if (!raw) return keys;
  add(raw.split("#")[0]);
  const absolute = /^\/\//.test(raw) ? "https:" + raw : raw;
  try {
    const url = new URL(absolute, baseUrl || undefined);
    if (url.protocol === "http:" || url.protocol === "https:") {
      url.hash = "";
      add(url.href);
      try { add(decodeURIComponent(url.href)); } catch { /* malformed escapes are compared as-is */ }
    }
  } catch { /* relative references require a base URL */ }
  return keys;
}

/**
 * Resolves the candidate chain for one body image: the cached local asset is
 * tried first (same origin, works offline), followed by the remote original
 * so a missing or failed cache entry falls back transparently. Without cached
 * assets this is exactly [documentImageUrl(src, doc)].
 */
export function documentImageCandidates(
  src: string | undefined,
  doc: { id: string; sourceType: string; url: string | null; assets?: Array<{ kind: string; sourceUrl?: string; url?: string }> },
): string[] {
  const direct = documentImageUrl(src, doc);
  if (!direct || !src) return direct ? [direct] : [];
  if (/^data:/i.test(direct)) return [direct];
  const assets = doc.assets;
  if (!assets?.length) return [direct];
  const sourceKeys = imageMatchKeys(src, doc.url);
  const cached = assets.find((asset) => {
    if (asset.kind !== "content" || !asset.sourceUrl || !asset.url) return false;
    const assetKeys = imageMatchKeys(asset.sourceUrl, doc.url);
    for (const key of sourceKeys) if (assetKeys.has(key)) return true;
    return false;
  });
  return cached?.url && cached.url !== direct ? [cached.url, direct] : [direct];
}

export function documentImageUrl(src: string | undefined, doc: { id: string; sourceType: string; url: string | null }): string | undefined {
  if (!src) return undefined;
  if (DOCUMENT_ASSET_URL_RE.test(src.trim())) return src.trim();
  if (/^https?:\/\//i.test(src)) return src;
  if (/^\/\//.test(src)) return "https:" + src;
  if (/^data:image\/(png|jpeg|gif|webp);base64,/i.test(src)) return src;
  if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return undefined;
  if (["local", "smb"].includes(doc.sourceType)) return `/api/documents/${encodeURIComponent(doc.id)}/image?src=${encodeURIComponent(src)}`;
  try { const url = new URL(src, doc.url || ""); return externalUrl(url.href) || undefined; } catch { return undefined; }
}

export function visibleFolders(folders: string[], collapsed: ReadonlySet<string>) {
  const parents = new Set(folders.filter(value => value.includes("/")).map(value => value.slice(0, value.lastIndexOf("/"))));
  return folders.filter(value => {
    const parts = value.split("/");
    return !parts.slice(0, -1).some((_, index) => collapsed.has(parts.slice(0, index + 1).join("/")));
  }).map(path => ({ path, hasChildren: parents.has(path), depth: path.split("/").length - 1 }));
}

export function readPreference<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) || "null") ?? fallback; } catch { return fallback; }
}
export function writePreference(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Reading remains available when storage is full or disabled. */ }
}
export function folderStateKey(userId: string, sourceId: string): string { return `kb:folders:${userId}:${sourceId}`; }
export function documentPathSegments(path: string | null | undefined): string[] {
  return (path || "").replace(/\\/g, "/").split("/").map(part => part.trim()).filter(Boolean);
}
export function folderBrowseUrl(sourceId: string, folder = ""): string {
  const params = new URLSearchParams({ sourceId });
  if (folder) params.set("folder", folder);
  return "/library?" + params.toString();
}
export function citationLink(citation: { documentId: string; excerpt?: string }): string {
  return `/library?doc=${encodeURIComponent(citation.documentId)}` + (citation.excerpt ? `&passage=${encodeURIComponent(citation.excerpt)}` : "");
}
