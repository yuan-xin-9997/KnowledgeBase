import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { documentImageCandidates } from "../../lib/library";
import type { DocumentDetail } from "../../lib/types";

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;

export default function ReaderImage({ src, alt, document: doc }: { src?: string; alt?: string; document: DocumentDetail }) {
  const candidates = useMemo(() => documentImageCandidates(src, doc), [src, doc]);
  const [candidateIndex, setCandidateIndex] = useState(0);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [reason, setReason] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const safeIndex = Math.min(candidateIndex, Math.max(0, candidates.length - 1));
  const url = candidates[safeIndex];
  const retryUrl = attempt && url?.startsWith("/api/") ? url + (url.includes("?") ? "&" : "?") + "retry=" + attempt : url;
  useEffect(() => { setCandidateIndex(0); setFailed(false); setAttempt(0); setReason(""); }, [src, doc.id]);
  useEffect(() => { if (open) dialog.current?.showModal(); else dialog.current?.close(); }, [open]);
  const diagnose = async (target: string | undefined) => {
    setFailed(true); setReason("图片地址失效、访问受限或格式不受浏览器支持");
    if (target?.startsWith("/api/")) try {
      const response = await fetch(target);
      if (!response.ok) {
        const type = response.headers.get("content-type") || "";
        if (type.includes("json")) {
          const value = await response.json() as { error?: unknown };
          if (typeof value.error === "string" && value.error) setReason(value.error);
        }
      }
    } catch { setReason("网络连接失败，请稍后重试"); }
  };
  const handleImageError = () => {
    // Cached asset first; on failure transparently retry the remote original.
    // Only show the error state after every candidate has failed.
    if (safeIndex < candidates.length - 1) { setCandidateIndex(safeIndex + 1); return; }
    void diagnose(url);
  };
  const retry = () => { setFailed(false); setReason(""); setCandidateIndex(0); setAttempt(value => value + 1); };
  const zoomPercent = Math.round(zoom * 100);
  return <>
    <span className="reader-image" data-cached-asset={url?.startsWith("/api/") && candidates.length > 1 ? "true" : undefined}>
      {failed || !url ? <span className="reader-image-error" role="status">{alt || "图片"}：{reason || "图片地址不可用"}<button type="button" onClick={retry}>重试</button></span>
        : <button type="button" className="reader-image-open" aria-label={"放大图片 " + (alt || "")} onClick={() => { setZoom(1); setOpen(true); }}><img key={`${safeIndex}-${attempt}`} src={retryUrl} alt={alt || ""} loading="lazy" referrerPolicy="no-referrer" onError={handleImageError} /></button>}
    </span>
    {/* Portaled to <body>: a modal dialog may not be nested inside the <p> that renders a Markdown image. */}
    {createPortal(
      <dialog ref={dialog} className="image-dialog" aria-label={"图片预览" + (alt ? "：" + alt : "")} onCancel={() => setOpen(false)} onClose={() => setOpen(false)}>
        <span className="image-dialog-tools">
          <button type="button" disabled={zoom <= MIN_ZOOM} title="缩小" onClick={() => setZoom(value => Math.max(MIN_ZOOM, value - ZOOM_STEP))}>缩小</button>
          <button type="button" className="image-dialog-zoom" title="重置为 100%" onClick={() => setZoom(1)}>{zoomPercent}%</button>
          <button type="button" disabled={zoom >= MAX_ZOOM} title="放大" onClick={() => setZoom(value => Math.min(MAX_ZOOM, value + ZOOM_STEP))}>放大</button>
          <button type="button" title="适应窗口" onClick={() => setZoom(1)}>适应窗口</button>
          <button type="button" className="image-dialog-close" autoFocus title="关闭（Esc）" onClick={() => setOpen(false)}>关闭</button>
        </span>
        {open && url && <span className="image-dialog-viewport"><img key={`dialog-${safeIndex}`} src={retryUrl} alt={alt || ""} referrerPolicy="no-referrer" onError={handleImageError} style={{ width: `${zoom * 100}%`, maxWidth: "none" }} /></span>}
      </dialog>,
      window.document.body,
    )}
  </>;
}
