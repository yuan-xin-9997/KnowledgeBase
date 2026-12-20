import assert from "node:assert/strict";
import fs from "node:fs";
import { cleanExcerpt, externalUrl, loadSavedViews, savedQuery, storeSavedViews, documentImageUrl, documentImageCandidates, visibleFolders, readPreference, writePreference, folderStateKey, citationLink, documentPathSegments, folderBrowseUrl } from "../web/src/lib/library.ts";

const preview = cleanExcerpt("# 阅读资料\n[mp.weixin.qq.com](https://example.com/" + "x".repeat(500) + ")\n**可读的正文**", "阅读资料");
assert.equal(preview, "可读的正文");
assert.equal(cleanExcerpt("[原文](https://example.com/truncated"), "原文");
assert.equal(cleanExcerpt("?imageUrl=https%3A%2F%2Fexample.com%2Fimage.png) 这是真正正文"), "这是真正正文");
assert.equal(cleanExcerpt("内容".repeat(300)).length, 240);
assert.equal(externalUrl("javascript:alert(1)"), null);
assert.equal(externalUrl("data:text/html,hello"), null);
assert.equal(externalUrl("smb://nas/private"), null);
assert.equal(externalUrl("https://example.com/article"), "https://example.com/article");
assert.equal(savedQuery(new URLSearchParams("q=知识&sourceId=s1&doc=secret&page=8&redirect=https://example.com")),
  new URLSearchParams({ q: "知识", sourceId: "s1" }).toString());
const values = new Map();
globalThis.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
let changed = 0;
globalThis.window = { dispatchEvent: () => { changed++; } };
storeSavedViews("reader-one", [{ id: "v1", name: "专业资料", query: "sourceId=s1&doc=private" }]);
assert.equal(changed, 1);
assert.equal(loadSavedViews("reader-one")[0].query, "sourceId=s1");
assert.deepEqual(loadSavedViews("reader-two"), []);
values.set("kb:views:reader-one", "invalid JSON");
assert.deepEqual(loadSavedViews("reader-one"), []);
values.set("kb:views:reader-one", JSON.stringify([{ id: "bad", name: 3, query: "q=x" }]));
assert.deepEqual(loadSavedViews("reader-one"), []);
delete globalThis.localStorage;
delete globalThis.window;
const aiAccess = fs.readFileSync(new URL("../web/src/pages/AiAccessPage.tsx", import.meta.url), "utf8");
assert.equal(/localStorage|sessionStorage/.test(aiAccess), false);
assert.match(aiAccess, /setCreated\(null\)/);
assert.match(aiAccess, /无法再次查看/);
console.log("Reader checks passed: readable previews, safe links, saved filters and user isolation.");

const localDoc = { id: "d1", sourceType: "local", url: null };
assert.equal(documentImageUrl("../图片/a b.png", localDoc), "/api/documents/d1/image?src=" + encodeURIComponent("../图片/a b.png"));
assert.equal(documentImageUrl("javascript:alert(1)", localDoc), undefined);
assert.equal(documentImageUrl("https://cdn.example/image.png", localDoc), "https://cdn.example/image.png");
assert.equal(documentImageUrl("../image.png", { ...localDoc, sourceType: "cubox", url: "https://example.com/a/page" }), "https://example.com/image.png");

// Reader images prefer an exact cached content asset, then fall back to the resolved original.
assert.deepEqual(documentImageCandidates("../图片/a b.png", localDoc), ["/api/documents/d1/image?src=" + encodeURIComponent("../图片/a b.png")]);
assert.deepEqual(documentImageCandidates("https://cdn.example/image.png", localDoc), ["https://cdn.example/image.png"]);
const cachedImageDoc = {
  id: "cached", sourceType: "cubox", url: "https://example.com/posts/2026/a",
  assets: [
    { kind: "content", sourceUrl: "https://cdn.example/photo.jpg?w=1&amp;h=2", url: "/api/documents/cached/assets/content-1" },
    { kind: "page", sourceUrl: "https://cdn.example/page.jpg", url: "/api/documents/cached/assets/page-1" },
    { kind: "content", sourceUrl: "https://example.com/posts/gallery/a b.png", url: "/api/documents/cached/assets/content-2" },
    { kind: "content", sourceUrl: "https://example.com/a.png", url: "/api/documents/cached/assets/content-3" },
  ],
};
assert.deepEqual(documentImageCandidates("https://cdn.example/photo.jpg?w=1&amp;h=2#view", cachedImageDoc), [
  "/api/documents/cached/assets/content-1", "https://cdn.example/photo.jpg?w=1&amp;h=2#view",
]);
assert.deepEqual(documentImageCandidates("//cdn.example/photo.jpg?w=1&h=2", cachedImageDoc), [
  "/api/documents/cached/assets/content-1", "https://cdn.example/photo.jpg?w=1&h=2",
]);
assert.deepEqual(documentImageCandidates("../gallery/a%20b.png", cachedImageDoc), [
  "/api/documents/cached/assets/content-2", "https://example.com/posts/gallery/a%20b.png",
]);
assert.deepEqual(documentImageCandidates("https://cdn.example/photo.jpg?w=1&#x26;h=2", cachedImageDoc), [
  "/api/documents/cached/assets/content-1", "https://cdn.example/photo.jpg?w=1&#x26;h=2",
]);
assert.deepEqual(documentImageCandidates("https://cdn.example/photo.jpg?w=1&h=3", cachedImageDoc), ["https://cdn.example/photo.jpg?w=1&h=3"]);
assert.deepEqual(documentImageCandidates("https://example.com/a.png", cachedImageDoc), [
  "/api/documents/cached/assets/content-3", "https://example.com/a.png",
]);
// Page scans and unmatched, data:, direct API, and asset-less sources never cross-match content assets.
assert.deepEqual(documentImageCandidates("https://cdn.example/page.jpg", cachedImageDoc), ["https://cdn.example/page.jpg"]);
assert.deepEqual(documentImageCandidates("https://cdn.example/unmatched.jpg", cachedImageDoc), ["https://cdn.example/unmatched.jpg"]);
assert.deepEqual(documentImageCandidates("data:image/png;base64,AAAA", cachedImageDoc), ["data:image/png;base64,AAAA"]);
assert.deepEqual(documentImageCandidates("/api/documents/cached/assets/content-1", cachedImageDoc), ["/api/documents/cached/assets/content-1"]);
assert.deepEqual(documentImageCandidates("https://cdn.example/photo.jpg", { ...cachedImageDoc, assets: [] }), ["https://cdn.example/photo.jpg"]);
assert.deepEqual(documentImageCandidates("https://cdn.example/photo.jpg", { id: "cached", sourceType: "cubox", url: "https://example.com/posts/2026/a" }), ["https://cdn.example/photo.jpg"]);
assert.deepEqual(documentImageCandidates("javascript:alert(1)", cachedImageDoc), []);
assert.deepEqual(documentImageCandidates(undefined, cachedImageDoc), []);

const readerImage = fs.readFileSync(new URL("../web/src/components/library/ReaderImage.tsx", import.meta.url), "utf8");
assert.match(readerImage, /documentImageCandidates\(/);
assert.match(readerImage, /safeIndex < candidates\.length - 1/);
assert.match(readerImage, /setCandidateIndex\(safeIndex \+ 1\)/);
assert.match(readerImage, /referrerPolicy="no-referrer"/);
assert.match(readerImage, /setAttempt\(/);
assert.match(readerImage, /retry=/);
assert.match(readerImage, /data-cached-asset/);
assert.match(readerImage, /onError=\{handleImageError\}/);
// Every image preview shares the same centered modal and interactive toolbar.
assert.match(readerImage, /<dialog[^>]*className="image-dialog"[^>]*aria-label=/);
assert.match(readerImage, /createPortal\(/);
assert.match(readerImage, /window\.document\.body/);
assert.match(readerImage, /className="image-dialog-zoom"/);
assert.match(readerImage, /onClick=\{\(\) => setZoom\(1\)\}>\{zoomPercent\}%/);
assert.match(readerImage, /disabled=\{zoom <= MIN_ZOOM\}/);
assert.match(readerImage, /disabled=\{zoom >= MAX_ZOOM\}/);
// Overflowing images pan with pointer drag (touch keeps native scrolling).
assert.match(readerImage, /function isScrollable\(area: HTMLElement\)/);
assert.match(readerImage, /new ResizeObserver\(syncPannable\)/);
assert.match(readerImage, /onPointerDown=\{startPan\}/);
assert.match(readerImage, /onPointerMove=\{movePan\}/);
assert.match(readerImage, /onPointerUp=\{finishPan\}/);
assert.match(readerImage, /onPointerCancel=\{finishPan\}/);
assert.match(readerImage, /onLostPointerCapture=\{finishPan\}/);
assert.match(readerImage, /setPointerCapture\(event\.pointerId\)/);
assert.match(readerImage, /area\.scrollLeft = active\.scrollLeft -/);
assert.match(readerImage, /area\.scrollTop = active\.scrollTop -/);
assert.match(readerImage, /event\.pointerType === "touch"/);
assert.match(readerImage, /draggable=\{false\}/);
assert.match(readerImage, /is-pannable/);
assert.match(readerImage, /is-dragging/);
const readerGallery = fs.readFileSync(new URL("../web/src/components/library/ReaderGallery.tsx", import.meta.url), "utf8");
assert.match(readerGallery, /asset\.kind === "page"/);
assert.match(readerGallery, /\.sort\(\(left, right\) => \(left\.pageIndex/);
assert.match(readerGallery, /<ReaderImage src=\{asset\.url\}/);
assert.match(readerGallery, /aria-label="扫描原图画廊"/);
assert.match(readerGallery, /已离线缓存 \{pages\.length\} 页/);
assert.match(readerGallery, /第 \{page\} 页/);
const readingBody = fs.readFileSync(new URL("../web/src/components/library/ReadingBody.tsx", import.meta.url), "utf8");
assert.match(readingBody, /<ReaderGallery document=\{document\} \/>/);
assert.match(readingBody, /img: \(\{ src, alt \}\) => <ReaderImage src=\{src\} alt=\{alt\} document=\{document\} \/>,/);
const styles = fs.readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");
assert.match(styles, /\.reader-gallery-grid\s*\{/);
assert.match(styles, /\.reader-gallery-item figcaption\s*\{/);
assert.match(styles, /@media[\s\S]*?\.reader-gallery-grid \{ grid-template-columns: 1fr; \}/);
assert.match(styles, /button:not\(:disabled\)\s*\{\s*cursor:\s*pointer;\s*\}/);
assert.match(styles, /button:disabled\s*\{\s*cursor:\s*not-allowed;\s*\}/);
const dialogRule = styles.slice(styles.indexOf(".image-dialog {"), styles.indexOf(".image-dialog::backdrop"));
assert.match(dialogRule, /position:\s*fixed/);
assert.match(dialogRule, /inset:\s*0/);
assert.match(dialogRule, /margin:\s*auto/);
const dialogTools = styles.slice(styles.indexOf(".image-dialog-tools {"), styles.indexOf(".image-dialog-viewport {"));
assert.match(dialogTools, /\.image-dialog-tools button\s*\{[^}]*cursor:\s*pointer/);
assert.match(dialogTools, /\.image-dialog-tools button:hover:not\(:disabled\)/);
assert.match(styles, /\.image-dialog-viewport\.is-pannable\s*\{[^}]*cursor:\s*grab/);
assert.match(styles, /\.image-dialog-viewport\.is-dragging\s*\{[^}]*cursor:\s*grabbing/);
// Tailwind's reset removes list markers. Markdown lists must explicitly bring
// them back, with enough voice for ordered steps and tidy nested/task lists.
assert.match(styles, /\.prose-kb ul\s*\{\s*list-style-type:\s*disc;\s*\}/);
assert.match(styles, /\.prose-kb ol\s*\{\s*list-style-type:\s*decimal;\s*\}/);
assert.match(styles, /\.prose-kb li\.task-list-item\s*\{\s*list-style-type:\s*none;\s*\}/);
assert.match(styles, /\.reader-content li::marker\s*\{[^}]*color:\s*#405ab0/);
assert.match(styles, /\.reader-content h2\s*\{[^}]*font-size:\s*24px/);
assert.match(styles, /\.reader-content h3\s*\{[^}]*font-size:\s*20px/);
assert.match(readingBody, /readerPlugin\(terms, document\.title\)/);
assert.match(readingBody, /documentOutline\(content, document\.title\)/);
console.log("Reader image checks passed: centered shared viewer, pointer toolbar, drag-to-pan, cached assets first, safe remote fallback, offline gallery.");
assert.equal(savedQuery(new URLSearchParams("sourceId=s&folder=a%2Fb")), "sourceId=s&folder=a%2Fb");
assert.deepEqual(documentPathSegments("资料\\金融/2026//年度.pdf"), ["资料", "金融", "2026", "年度.pdf"]);
assert.deepEqual(documentPathSegments(null), []);
assert.deepEqual(documentPathSegments("/"), []);
assert.equal(folderBrowseUrl("s 1", "资料/2026"), "/library?sourceId=s+1&folder=%E8%B5%84%E6%96%99%2F2026");
assert.equal(folderBrowseUrl("s1"), "/library?sourceId=s1");

const folders = ["a", "a/b", "a/b/c", "a/d", "ab", "ab/e"];
assert.deepEqual(visibleFolders(folders, new Set(["a"])).map(row => row.path), ["a", "ab", "ab/e"]);
assert.deepEqual(visibleFolders(folders, new Set(["a/b"])).map(row => row.path), ["a", "a/b", "a/d", "ab", "ab/e"]);
assert.deepEqual(visibleFolders(folders, new Set(folders)).map(row => row.path), ["a", "ab"]);
assert.deepEqual(visibleFolders(folders, new Set()).map(row => row.path), folders);
assert.deepEqual(visibleFolders(folders, new Set())[1], { path: "a/b", hasChildren: true, depth: 1 });
assert.equal(visibleFolders(folders, new Set())[2].hasChildren, false);
assert.deepEqual(visibleFolders([], new Set()), []);

assert.equal(visibleFolders(["ab", "abc"], new Set())[0].hasChildren, false);

const prefs = new Map();
globalThis.localStorage = { getItem: key => prefs.get(key) ?? null, setItem: (key, value) => prefs.set(key, value) };
writePreference(folderStateKey("one", "s"), { paths: ["a"], all: false });
assert.deepEqual(readPreference(folderStateKey("one", "s"), {}), { paths: ["a"], all: false });
assert.deepEqual(readPreference(folderStateKey("two", "s"), {}), {});
globalThis.localStorage = { getItem: () => { throw new Error("disabled"); }, setItem: () => { throw new Error("full"); } };
assert.deepEqual(readPreference("x", {}), {});
assert.doesNotThrow(() => writePreference("x", {}));
delete globalThis.localStorage;
const { documentOutline, passageOffset, sameDocumentTitle } = await import("../web/src/lib/reading.ts");
const markdown = "# 标题\n正文\n```md\n## 代码里的标题\n```\n## 正文小节\n片段定位";
assert.deepEqual(documentOutline(markdown).map(item => item.title), ["标题", "正文小节"]);
assert.equal(markdown.slice(documentOutline(markdown)[1].offset).startsWith("## 正文小节"), true);
assert.deepEqual(documentOutline(markdown, "标题").map(item => item.title), ["正文小节"]);
assert.deepEqual(documentOutline("# 另一个标题\n## 小节", "标题").map(item => item.title), ["另一个标题", "小节"]);
assert.deepEqual(documentOutline("## 标题\n正文", "标题").map(item => item.title), ["标题"]);
assert.equal(sameDocumentTitle("  Markdown   TITLE ", "markdown title"), true);
assert.equal(sameDocumentTitle("标题", "其他标题"), false);
assert.equal(sameDocumentTitle("", ""), false);
assert.equal(passageOffset(markdown, "片段定位"), markdown.indexOf("片段定位"));
assert.equal(passageOffset(markdown, "不存在"), -1);
assert.equal(citationLink({ documentId: "d", excerpt: "引用正文" }), "/library?doc=d&passage=" + encodeURIComponent("引用正文"));

// Render the actual Markdown pipeline: a leading H1 matching the reader header
// disappears, while normal headings, list items and original offsets survive.
const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const ReactMarkdown = (await import("react-markdown")).default;
const remarkGfm = (await import("remark-gfm")).default;
const { readerPlugin } = await import("../web/src/components/library/ReadingBody.tsx");
const renderMarkdown = (content, title) => renderToStaticMarkup(
  React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, readerPlugin([], title)] }, content),
);
const deduplicated = renderMarkdown("# 标题\n\n## 小节\n\n1. 第一项\n2. 第二项\n", "标题");
assert.doesNotMatch(deduplicated, /<h1\b/);
assert.match(deduplicated, /<h2 data-offset="6">小节<\/h2>/);
assert.equal((deduplicated.match(/<li data-offset=/g) || []).length, 2);
assert.match(renderMarkdown("# 标题\n\n## 小节", "别的标题"), /<h1 data-offset="0">标题<\/h1>/);
assert.equal((renderMarkdown("# 标题\n\n## 小节\n\n# 标题", "标题").match(/<h1\b/g) || []).length, 1);

const originalFetch = globalThis.fetch;
let folderRequest;
globalThis.fetch = async url => { folderRequest = url; return new Response(JSON.stringify({ folders: [], items: [], total: 0 })); };
const { api } = await import("../web/src/lib/api.ts");
await api.documents.folders("source", "");
assert.equal(new URL("http://test" + folderRequest).searchParams.has("parent"), true);
assert.equal(new URL("http://test" + folderRequest).searchParams.get("parent"), "");
globalThis.fetch = originalFetch;
import { previewKind } from "../web/src/lib/documentPreview.ts";
for (const [mimeType, filePath, url, fileAvailable, expected] of [
  ["application/pdf", "a", null, true, "pdf"],
  ["application/pdf", null, "https://example.test/detail?id=1", false, null],
  ["application/pdf", null, "https://example.test/files/a.pdf?download=1", false, "pdf"],
  ["text/html; charset=utf-8", null, null, false, "html"],
  ["audio/mpeg", null, null, false, "audio"],
  ["video/mp4", null, null, false, "video"],
  [null, "a.PDF", null, false, "pdf"],
  [null, "a.mp3", null, false, "audio"],
  [null, "a.webm", null, false, "video"],
  ["text/plain", "a.txt", null, false, null],
]) {
  assert.equal(previewKind({ mimeType, filePath, kind: "file", url, fileAvailable }), expected);
}
const { documentTypeLabel } = await import("../web/src/lib/format.ts");
for (const [kind, mimeType, expected] of [
  ["file", "image/jpeg", "JPG 图片"],
  ["file", "application/pdf", "PDF 文档"],
  ["file", "application/pdf; charset=binary", "PDF 文档"],
  ["pdf", null, "PDF 文档"],
  ["file", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "Word 文档"],
  ["file", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Excel 表格"],
  ["file", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "PPT 演示文稿"],
  ["file", "text/markdown", "Markdown 文档"],
  ["file", "text/plain", "文本文件"],
  ["file", "text/x-python", "代码文件"],
  ["article", "text/markdown", "文章"],
  ["note", "text/markdown", "笔记"],
  ["file", "application/octet-stream", "文件"],
  ["file", null, "文件"],
]) {
  const actual = documentTypeLabel({ kind, mimeType });
  assert.equal(actual, expected, `${kind} / ${mimeType}`);
  assert.notEqual(actual, "专业资料");
}
console.log("Document type checks passed: labels reflect actual kind and MIME type.");
