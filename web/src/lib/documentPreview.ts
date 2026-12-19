import type { DocumentDetail } from "./types";

export function previewKind(doc: Pick<DocumentDetail, "mimeType" | "kind" | "filePath" | "url"> & { fileAvailable?: boolean }): string | null {
  const mime = doc.mimeType?.split(";")[0].trim().toLowerCase();
  const location = (doc.filePath || doc.url || "").split(/[?#]/)[0];
  // Some sources use application/pdf for metadata about a file they do not
  // store (CamScanner returns an HTML detail page, not a PDF response). Only
  // embed a PDF when we have local bytes or a URL that is itself a PDF.
  const pdfAvailable = doc.fileAvailable === true || location.toLowerCase().endsWith(".pdf");
  if (mime === "application/pdf" && pdfAvailable) return "pdf";
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (mime?.startsWith("audio/")) return "audio";
  if (mime?.startsWith("video/")) return "video";
  const extension = location.split(".").pop()?.toLowerCase();
  if (extension === "pdf") return "pdf";
  if (extension === "html" || extension === "htm") return "html";
  if (["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus"].includes(extension || "")) return "audio";
  if (["mp4", "webm", "mov", "m4v", "mkv", "avi"].includes(extension || "")) return "video";
  return (doc.kind === "audio" || doc.kind === "video" || (doc.kind === "pdf" && pdfAvailable)) ? doc.kind : null;
}
