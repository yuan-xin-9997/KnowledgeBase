import * as cheerio from "cheerio";

// Normalize only the served copy; source files and indexed content stay untouched.
export function markdownImages(content: string): string {
  return content.replace(/<img\b[^>]*>/gi, (tag) => {
    const image = cheerio.load(tag)("img");
    let src = "";
    let dataFallback = "";
    for (const attr of ["src", "data-src", "data-original", "data-lazy-src", "data-actualsrc"]) {
      const value = image.attr(attr)?.trim();
      if (!value) continue;
      if (/^data:/i.test(value)) {
        if (!dataFallback) dataFallback = value;
        continue;
      }
      src = value;
      break;
    }
    src = src || dataFallback;
    if (!src) return "";
    const alt = (image.attr("alt") || "").replace(/[\[\]\r\n]/g, " ");
    return `![${alt}](<${src.replace(/</g, "%3C").replace(/>/g, "%3E").replace(/\r?\n/g, "")}>)`;
  });
}

export function sourceDocumentPath(externalId: string, basePath = ""): string {
  const base = basePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const file = externalId.replace(/\\/g, "/");
  return base && file.startsWith(base + "/") ? file.slice(base.length + 1) : file;
}
