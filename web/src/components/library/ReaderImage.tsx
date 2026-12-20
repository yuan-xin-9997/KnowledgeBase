import { useEffect, useMemo, useRef, useState } from "react";
import { documentImageCandidates } from "../../lib/library";
import type { DocumentDetail } from "../../lib/types";

export default function ReaderImage({ src, alt, document }: { src?: string; alt?: string; document: DocumentDetail }) {
  const candidates = useMemo(() => documentImageCandidates(src, document), [src, document]);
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
  useEffect(() => { setCandidateIndex(0); setFailed(false); setAttempt(0); setReason(""); }, [src, document.id]);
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
  return <span className="reader-image" data-cached-asset={url?.startsWith("/api/") && candidates.length > 1 ? "true" : undefined}>
    {failed || !url ? <span className="reader-image-error" role="status">{alt || "图片"}：{reason || "图片地址不可用"}<button type="button" onClick={retry}>重试</button></span>
      : <button type="button" className="reader-image-open" aria-label={"放大图片 " + (alt || "")} onClick={() => { setZoom(1); setOpen(true); }}><img key={`${safeIndex}-${attempt}`} src={retryUrl} alt={alt || ""} loading="lazy" referrerPolicy="no-referrer" onError={handleImageError} /></button>}
    <dialog ref={dialog} className="image-dialog" onCancel={() => setOpen(false)} onClose={() => setOpen(false)}>
      <span className="image-dialog-tools"><button type="button" onClick={() => setZoom(value => Math.max(0.25, value - 0.25))}>缩小</button><span>{Math.round(zoom * 100)}%</span><button type="button" onClick={() => setZoom(value => Math.min(4, value + 0.25))}>放大</button><button type="button" onClick={() => setZoom(1)}>适应窗口</button><button type="button" autoFocus onClick={() => setOpen(false)}>关闭</button></span>
      {open && url && <span className="image-dialog-viewport"><img key={`dialog-${safeIndex}`} src={retryUrl} alt={alt || ""} referrerPolicy="no-referrer" onError={handleImageError} style={{ width: `${zoom * 100}%`, maxWidth: "none" }} /></span>}
    </dialog>
  </span>;
}
