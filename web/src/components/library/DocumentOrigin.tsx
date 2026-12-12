import { Fragment } from "react";
import { Link } from "react-router-dom";
import { FolderOpen } from "lucide-react";
import type { DocumentDetail } from "../../lib/types";
import { documentPathSegments, folderBrowseUrl } from "../../lib/library";
import { sourceTypeLabel } from "../../lib/format";

/**
 * Shows where a document lives: its source, the path below that source and the
 * kind of document. Both the reading pane and the standalone page use it so the
 * origin is visible before the title, without opening the details panel.
 */
export default function DocumentOrigin({ doc, showSource = true }: { doc: DocumentDetail; showSource?: boolean }) {
  const segments = documentPathSegments(doc.relativePath);
  const folders = segments.slice(0, -1);
  const leaf = segments[segments.length - 1] || "";
  const hasPath = segments.length > 1 || (segments.length === 1 && leaf !== doc.title);
  const kind = doc.mimeType?.includes("pdf") ? "PDF 文档" : doc.kind === "article" ? "文章" : "专业资料";
  const typeLabel = sourceTypeLabel(doc.sourceType);
  const showType = !doc.sourceName.toLowerCase().includes(typeLabel.toLowerCase());
  if (!showSource && !hasPath) return null;
  return (
    <div className="reading-origin">
      {showSource && (
        <Link to={folderBrowseUrl(doc.sourceId)} className="reading-origin-source" title={"浏览来源 " + doc.sourceName}>
          <span className={"source-dot " + (doc.sourceType === "cubox" ? "violet" : "")} />
          <span className="reading-origin-name">{doc.sourceName}</span>
          {showType && <span className="reading-origin-type">{typeLabel}</span>}
        </Link>
      )}
      {hasPath && (
        <span className="reading-origin-path" title={segments.join(" / ")}>
          <FolderOpen size={12} aria-hidden />
          {folders.map((folder, index) => {
            const path = folders.slice(0, index + 1).join("/");
            return (
              <Fragment key={path}>
                <Link to={folderBrowseUrl(doc.sourceId, path)} className="reading-origin-folder">
                  {folder}<span aria-hidden>/</span>
                </Link>
              </Fragment>
            );
          })}
          <span className="reading-origin-leaf">{leaf}</span>
        </span>
      )}
      <span className="reading-origin-kind">{kind}</span>
    </div>
  );
}
