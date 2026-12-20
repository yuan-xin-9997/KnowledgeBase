export interface OutlineEntry { offset: number; level: number; title: string }

function normalizedTitle(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

export function sameDocumentTitle(left: string, right: string): boolean {
  const value = normalizedTitle(left);
  return value.length > 0 && value === normalizedTitle(right);
}

export function documentOutline(content: string, documentTitle = ""): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  let offset = 0; let fence = "";
  for (const line of content.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) { if (!fence) fence = marker[1]; else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = ""; }
    if (!fence) {
      const heading = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?$/.exec(line);
      if (heading) entries.push({ offset, level: heading[1].length, title: heading[2].replace(/[*_`]/g, "") });
    }
    offset += line.length + 1;
  }
  // Many Markdown exports (including Yuque) repeat the document title as their
  // first H1. The reader already shows that title, so do not offer it twice in
  // the outline. The body content itself is left untouched to preserve offsets.
  if (documentTitle && entries[0]?.level === 1 && sameDocumentTitle(entries[0].title, documentTitle)) entries.shift();
  return entries;
}
export function passageOffset(content: string, passage: string): number {
  if (!passage) return -1;
  const exact = content.indexOf(passage);
  return exact >= 0 ? exact : content.indexOf(passage.slice(0, 60));
}
