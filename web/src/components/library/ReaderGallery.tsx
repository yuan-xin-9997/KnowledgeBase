import type { DocumentDetail } from "../../lib/types";
import ReaderImage from "./ReaderImage";

/** Original scanned pages cached for a CamScanner document, shown alongside OCR text. */
export default function ReaderGallery({ document }: { document: DocumentDetail }) {
  const pages = (document.assets ?? [])
    .filter((asset) => asset.kind === "page" && typeof asset.url === "string" && asset.url)
    .slice()
    .sort((left, right) => (left.pageIndex ?? Number.MAX_SAFE_INTEGER) - (right.pageIndex ?? Number.MAX_SAFE_INTEGER));
  if (!pages.length) return null;
  return (
    <section className="reader-gallery" aria-label="扫描原图画廊">
      <div className="reader-gallery-head">
        <div>
          <span className="reader-gallery-kicker">扫描原图</span>
          <h2>原页画廊</h2>
        </div>
        <span className="reader-gallery-count">已离线缓存 {pages.length} 页</span>
      </div>
      <div className="reader-gallery-grid">
        {pages.map((asset, index) => {
          const page = asset.pageIndex ?? index + 1;
          return (
            <figure key={asset.id} className="reader-gallery-item">
              <ReaderImage src={asset.url} alt={`扫描原图 第 ${page} 页`} document={document} />
              <figcaption>第 {page} 页</figcaption>
            </figure>
          );
        })}
      </div>
    </section>
  );
}
