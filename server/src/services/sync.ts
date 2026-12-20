import { config as appConfig } from "../config.js";
import { removeCachedAttachment } from "../connectors/smb-cache.js";
import type { ScanSummary, ScanItem, SyncContext } from "../connectors/types.js";
import { getConnector } from "../connectors/index.js";
import { db, newId, nowIso } from "../db.js";
import {
  applyDocumentImageCache,
  hasImageCacheComplete,
  imageCacheSettings,
  removeDocumentImages,
  setImageCacheMarker,
  type HostLookup,
  type ImageCacheRunSummary,
  type ImageTransport,
} from "./image-cache.js";
import { getSourceRow, sourceConfig } from "./sources.js";
import { indexDocument } from "./search.js";
import type { SourceRow, SyncJobRow } from "../types.js";

export interface SyncStats {
  scanned: number;
  processed: number;
  created: number;
  updated: number;
  skipped: number;
  deleted: number;
  errors: number;
  durationMs: number;
  complete: boolean;
  note?: string;
}

interface ExistingDoc {
  id: string;
  deleted_at: string | null;
  file_path: string | null;
  source_updated_at: string | null;
  size: number | null;
  has_content: number | null;
  metadata: string | null;
}

export interface SyncRunOptions {
  force?: boolean;
  retryJobId?: string;
  /** Test seams for the offline image downloader; production uses DNS/HTTP. */
  imageLookup?: HostLookup;
  imageTransport?: ImageTransport;
  imageTimeoutMs?: number;
}

const activeJobs = new Map<string, { jobId: string; controller: AbortController }>();
let schedulerTimer: NodeJS.Timeout | null = null;

export function isSourceSyncing(sourceId: string): boolean {
  return activeJobs.has(sourceId);
}

export function cleanupInterruptedJobs(): void {
  db.prepare(
    `UPDATE sync_jobs SET status = 'error', error = '服务重启，任务中断', finished_at = ?
     WHERE status IN ('queued', 'running')`,
  ).run(nowIso());
  db.prepare(
    `UPDATE sources SET last_sync_status = 'error', last_sync_error = '服务重启，任务中断'
     WHERE last_sync_status = 'running'`,
  ).run();
}

export function getJob(userId: string, jobId: string): SyncJobRow {
  const row = db
    .prepare("SELECT * FROM sync_jobs WHERE id = ? AND user_id = ?")
    .get(jobId, userId) as SyncJobRow | undefined;
  if (!row) throw new Error("同步任务不存在");
  return row;
}

export function startSync(
  userId: string,
  sourceId: string,
  options: SyncRunOptions = {},
): SyncJobRow {
  const source = getSourceRow(userId, sourceId);
  if (options.retryJobId) {
    const prior = getJob(userId, options.retryJobId);
    if (prior.source_id !== sourceId) throw new Error("重试任务与来源不匹配");
    if (!db.prepare("SELECT 1 FROM sync_items WHERE job_id = ? AND action = 'error'").get(options.retryJobId)) throw new Error("该任务没有可重试的失败项");
  }
  const connector = getConnector(source.type);
  if (!connector) throw new Error(`不支持的信息来源类型：${source.type}`);
  if (!source.enabled) throw new Error("该信息来源已停用");
  if (activeJobs.has(sourceId)) throw new Error("该信息来源正在同步中，请稍候");
  const id = newId("job");
  const now = nowIso();
  db.prepare(
    `INSERT INTO sync_jobs(id, source_id, user_id, status, created_at)
     VALUES(?, ?, ?, 'queued', ?)`,
  ).run(id, sourceId, userId, now);
  activeJobs.set(sourceId, { jobId: id, controller: new AbortController() });
  queueMicrotask(() => {
    void runJob(userId, sourceId, id, options).catch((error) => {
      // runJob writes the failure state itself; this is a last-resort guard.
      console.error("sync job failed", error);
    });
  });
  return getJob(userId, id);
}

function writeJob(id: string, stats: SyncStats): void {
  db.prepare("UPDATE sync_jobs SET stats = ? WHERE id = ?").run(JSON.stringify(stats), id);
}

function updateSourceStatus(
  sourceId: string,
  status: string,
  error: string | null,
  syncedAt?: string,
): void {
  if (syncedAt) {
    db.prepare(
      `UPDATE sources SET last_sync_at = ?, last_sync_status = ?, last_sync_error = ?, updated_at = ?
       WHERE id = ?`,
    ).run(syncedAt, status, error, nowIso(), sourceId);
  } else {
    db.prepare(
      `UPDATE sources SET last_sync_status = ?, last_sync_error = ?, updated_at = ? WHERE id = ?`,
    ).run(status, error, nowIso(), sourceId);
  }
}

export async function runJob(
  userId: string,
  sourceId: string,
  jobId: string,
  options: SyncRunOptions = {},
): Promise<SyncStats> {
  const source = getSourceRow(userId, sourceId);
  const connector = getConnector(source.type);
  if (!connector) throw new Error(`不支持的信息来源类型：${source.type}`);
  const active = activeJobs.get(sourceId);
  if (active && active.jobId !== jobId) throw new Error("该信息来源正在同步中，请稍候");
  const controller = active?.controller ?? new AbortController();
  activeJobs.set(sourceId, { jobId, controller });
  const started = Date.now();
  const stats: SyncStats = {
    scanned: 0,
    processed: 0,
    created: 0,
    updated: 0,
    skipped: 0,
    deleted: 0,
    errors: 0,
    durationMs: 0,
    complete: false,
  };
  const now = nowIso();
  db.prepare(
    "UPDATE sync_jobs SET status = 'running', started_at = ?, error = NULL WHERE id = ?",
  ).run(now, jobId);
  updateSourceStatus(sourceId, "running", null);
  const config = sourceConfig(source);
  const imageSettings = imageCacheSettings(config, source.type);
  const imageTotals = {
    cached: 0,
    reused: 0,
    failed: 0,
    limited: 0,
    truncated: 0,
    backfillErrors: 0,
    internalErrors: 0,
  };
  const accumulateImages = (result: ImageCacheRunSummary): void => {
    imageTotals.cached += result.cached;
    imageTotals.reused += result.reused;
    imageTotals.failed += result.failed;
    imageTotals.limited += result.limited;
    imageTotals.truncated += result.truncated;
  };
  const imageSummaryNote = (): string | undefined => {
    const parts: string[] = [];
    if (imageTotals.cached || imageTotals.reused || imageTotals.failed || imageTotals.limited) {
      parts.push(
        `图片缓存：新增 ${imageTotals.cached} 张、复用 ${imageTotals.reused} 张、失败 ${imageTotals.failed} 张、达到上限 ${imageTotals.limited} 张`,
      );
    }
    if (imageTotals.truncated) parts.push(`${imageTotals.truncated} 张图片超出单文档处理上限，未处理`);
    if (imageTotals.backfillErrors) parts.push(`${imageTotals.backfillErrors} 篇文档的图片缓存补写失败，稍后同步将重试`);
    if (imageTotals.internalErrors) parts.push(`${imageTotals.internalErrors} 篇文档的图片缓存处理异常，稍后同步将重试`);
    return parts.length ? parts.join("；") : undefined;
  };
  const existing = new Map<string, ExistingDoc>();
  for (const row of db
    .prepare(
      "SELECT id, external_id, source_updated_at, size, length(content) > 0 AS has_content, deleted_at, file_path, metadata FROM documents WHERE source_id = ?",
    )
    .all(sourceId) as Array<ExistingDoc & { external_id: string }>) {
    existing.set(row.external_id, row);
  }
  const retryIds = options.retryJobId ? new Set((db.prepare("SELECT external_id FROM sync_items WHERE job_id = ? AND action = 'error'").all(options.retryJobId) as Array<{ external_id: string }>).map(row => row.external_id)) : null;
  const record = db.prepare("INSERT OR REPLACE INTO sync_items(job_id,external_id,title,action,error) VALUES(?,?,?,?,?)");
  const seen = new Set<string>();
  let lastPersist = 0;

  const persist = (force = false) => {
    stats.durationMs = Date.now() - started;
    if (force || Date.now() - lastPersist > 1200) {
      writeJob(jobId, stats);
      lastPersist = Date.now();
    }
  };

  const ctx: SyncContext = {
    sourceId,
    userId,
    since: options.retryJobId ? null : source.last_sync_at,
    signal: controller.signal,
    onProgress: (progress) => {
      stats.processed = progress.processed;
      persist();
    },
    log: (message) => {
      console.log(`[sync:${source.name}] ${message}`);
    },
  };

  let summary: ScanSummary = { complete: false, scanned: 0 };
  const iterator = connector.scan(config, ctx);
  try {
    while (true) {
      const next = await iterator.next();
      if (next.done) {
        summary = next.value;
        break;
      }
      if (controller.signal.aborted) throw new Error("同步已取消");
      const item = next.value;
      stats.scanned += 1;
      seen.add(item.externalId);
      if (retryIds && !retryIds.has(item.externalId)) continue;
      try {
        const prior = existing.get(item.externalId);
        const unchanged =
          !options.force && !retryIds &&
          prior &&
          !prior.deleted_at &&
          Boolean(prior.has_content) &&
          item.sourceUpdatedAt &&
          prior.source_updated_at &&
          item.sourceUpdatedAt <= prior.source_updated_at &&
          (item.size == null || prior.size == null || item.size === prior.size);
        if (unchanged) {
          const needsImageBackfill =
            imageSettings.enabled &&
            Boolean(prior) &&
            !hasImageCacheComplete(prior.metadata);
          if (!needsImageBackfill) {
            stats.skipped += 1;
            record.run(jobId, item.externalId, item.title, "skipped", null);
          } else {
            // The document body is already current; only fill missing/failed
            // image assets. This must not change the body, updated_at, or
            // turn an image download failure into a document error.
            stats.skipped += 1;
            record.run(jobId, item.externalId, item.title, "skipped", null);
            try {
              const loaded = await item.load();
              if (controller.signal.aborted) throw new Error("同步已取消");
              const content = (loaded.content ?? "").slice(0, 2_000_000);
              const result = await applyDocumentImageCache({
                dataDir: appConfig.dataDir,
                userId,
                sourceId,
                sourceType: source.type,
                config,
                documentId: prior.id,
                content,
                contentFormat: loaded.contentFormat ?? (item.kind === "file" ? "text" : "markdown"),
                baseUrl: loaded.url ?? item.url ?? null,
                images: loaded.images,
                signal: controller.signal,
                lookup: options.imageLookup,
                transport: options.imageTransport,
                timeoutMs: options.imageTimeoutMs,
              });
              accumulateImages(result);
              setImageCacheMarker(
                prior.id,
                prior.metadata,
                result.complete && loaded.metadata?.imageCacheIncomplete !== true,
              );
              if (result.failed || result.limited || result.truncated) {
                ctx.log(
                  `图片缓存 ${item.title}：新增 ${result.cached} 张、失败 ${result.failed} 张、达到上限 ${result.limited} 张、超限未处理 ${result.truncated} 张`,
                );
              }
            } catch (error) {
              if (controller.signal.aborted) throw new Error("同步已取消");
              imageTotals.backfillErrors += 1;
              ctx.log(
                `图片补缓存 ${item.title} 失败：${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
        } else {
          const loaded = await item.load();
          const content = (loaded.content ?? "").slice(0, 2_000_000);
          const title = (loaded.title || item.title || "未命名文档").slice(0, 1000);
          const docId = prior?.id ?? newId("doc");
          const tags = [...new Set([...(item.tags ?? []), ...(loaded.tags ?? [])])]
            .map((tag) => tag.trim())
            .filter(Boolean)
            .slice(0, 100);
          let metadata = JSON.stringify({
            ...(item.metadata ?? {}),
            ...(loaded.metadata ?? {}),
          });
          if (metadata.length > 200_000) metadata = JSON.stringify({ truncated: true });
          const timestamp = nowIso();
          db.prepare(
            `INSERT INTO documents(
              id, user_id, source_id, external_id, kind, title, description, author, url,
              mime_type, size, content, content_format, published_at, source_created_at,
              source_updated_at, file_path, metadata, created_at, updated_at, deleted_at)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
             ON CONFLICT(source_id, external_id) DO UPDATE SET
               kind = excluded.kind, title = excluded.title, description = excluded.description, author = excluded.author,
               url = excluded.url, mime_type = excluded.mime_type, size = excluded.size,
               content = excluded.content, content_format = excluded.content_format,
               published_at = excluded.published_at, source_created_at = excluded.source_created_at,
               source_updated_at = excluded.source_updated_at, file_path = excluded.file_path,
               metadata = excluded.metadata, updated_at = excluded.updated_at, deleted_at = NULL`,
          ).run(
            docId,
            userId,
            sourceId,
            item.externalId,
            item.kind,
            title,
            loaded.description ?? item.description ?? null,
            loaded.author ?? item.author ?? null,
            loaded.url ?? item.url ?? null,
            loaded.mimeType ?? item.mimeType ?? null,
            loaded.size ?? item.size ?? null,
            content,
            loaded.contentFormat ?? (item.kind === "file" ? "text" : "markdown"),
            loaded.publishedAt ?? item.publishedAt ?? null,
            loaded.sourceCreatedAt ?? item.sourceCreatedAt ?? null,
            loaded.sourceUpdatedAt ?? item.sourceUpdatedAt ?? null,
            item.filePath ?? null,
            metadata,
            timestamp,
            timestamp,
          );
          const tagInsert = db.prepare(
            "INSERT OR IGNORE INTO document_tags(document_id, tag) VALUES(?, ?)",
          );
          db.prepare("DELETE FROM document_tags WHERE document_id = ?").run(docId);
          for (const tag of tags) tagInsert.run(docId, tag);
          indexDocument(docId);
          if (prior) stats.updated += 1;
          else stats.created += 1;
          record.run(jobId, item.externalId, title, prior ? "updated" : "created", null);
          if (imageSettings.enabled) {
            try {
              const result = await applyDocumentImageCache({
                dataDir: appConfig.dataDir,
                userId,
                sourceId,
                sourceType: source.type,
                config,
                documentId: docId,
                content,
                contentFormat: loaded.contentFormat ?? (item.kind === "file" ? "text" : "markdown"),
                baseUrl: loaded.url ?? item.url ?? null,
                images: loaded.images,
                signal: controller.signal,
                lookup: options.imageLookup,
                transport: options.imageTransport,
                timeoutMs: options.imageTimeoutMs,
              });
              accumulateImages(result);
              setImageCacheMarker(
                docId,
                metadata,
                result.complete && loaded.metadata?.imageCacheIncomplete !== true,
              );
              if (result.failed || result.limited || result.truncated) {
                ctx.log(
                  `图片缓存 ${title}：新增 ${result.cached} 张、失败 ${result.failed} 张、达到上限 ${result.limited} 张、超限未处理 ${result.truncated} 张`,
                );
              }
            } catch (error) {
              // Image caching is best-effort and never turns a successful
              // document upsert into a failed sync item.
              imageTotals.internalErrors += 1;
              ctx.log(
                `图片缓存 ${title} 处理失败：${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
        }
      } catch (error) {
        stats.errors += 1;
        record.run(jobId, item.externalId, item.title, "error", error instanceof Error ? error.message : String(error));
        ctx.log(
          `处理 ${item.title} 失败：${error instanceof Error ? error.message : String(error)}`,
        );
        // Store a metadata-only record so the file remains discoverable by name.
        const errorMetadata = JSON.stringify({ ...(item.metadata ?? {}), extractionError: true });
        try {
          const timestamp = nowIso();
          const prior = existing.get(item.externalId);
          if (!prior) {
            const docId = newId("doc");
            db.prepare(
              `INSERT OR IGNORE INTO documents(
                id, user_id, source_id, external_id, kind, title, description, mime_type, size,
                content, content_format, source_created_at, source_updated_at, file_path,
                metadata, created_at, updated_at)
               VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'text', ?, ?, ?, ?, ?, ?)`,
            ).run(
              docId,
              userId,
              sourceId,
              item.externalId,
              item.kind,
              item.title,
              item.description ?? null,
              item.mimeType ?? null,
              item.size ?? null,
              item.sourceCreatedAt ?? null,
              item.sourceUpdatedAt ?? null,
              item.filePath ?? null,
              errorMetadata,
              timestamp,
              timestamp,
            );
            indexDocument(docId);
            stats.created += 1;
          } else {
            db.prepare(
              `UPDATE documents SET kind = ?, title = ?, description = ?, mime_type = ?, size = ?,
                source_created_at = ?, source_updated_at = ?, file_path = ?, metadata = ?, updated_at = ?
               WHERE id = ?`,
            ).run(
              item.kind,
              item.title,
              item.description ?? null,
              item.mimeType ?? null,
              item.size ?? null,
              item.sourceCreatedAt ?? null,
              item.sourceUpdatedAt ?? null,
              item.filePath ?? null,
              errorMetadata,
              timestamp,
              prior.id,
            );
          }
        } catch {
          // ignore secondary failures
        }
      }
      persist();
    }

    if (controller.signal.aborted) throw new Error("同步已取消");
    if (retryIds) for (const externalId of retryIds) if (!seen.has(externalId)) {
      stats.errors++;
      record.run(jobId, externalId, externalId, "error", "本次扫描未找到该项目，请检查来源或执行完整同步");
    }
    stats.complete = Boolean(summary.complete) && stats.errors === 0;
    stats.note = [summary.note, imageSummaryNote()].filter(Boolean).join("；") || undefined;
    stats.durationMs = Date.now() - started;

    if (summary.complete && !retryIds) {
      const removeIndex = db.prepare("DELETE FROM documents_fts WHERE doc_id = ?");
      const softDelete = db.prepare(
        "UPDATE documents SET deleted_at = ?, updated_at = ? WHERE id = ?",
      );
      const timestamp = nowIso();
      const cachedToRemove: Array<string | null> = [];
      const removedDocumentIds: string[] = [];
      const remove = db.transaction(() => {
        for (const [externalId, row] of existing) {
          if (!row.deleted_at && !seen.has(externalId)) {
            softDelete.run(timestamp, timestamp, row.id);
            removeIndex.run(row.id);
            stats.deleted += 1;
            record.run(jobId, externalId, externalId, "deleted", null);
            cachedToRemove.push(row.file_path);
            removedDocumentIds.push(row.id);
          }
        }
      });
      remove();
      for (const filePath of cachedToRemove) await removeCachedAttachment(appConfig.dataDir, userId, sourceId, filePath);
      for (const removedId of removedDocumentIds) {
        try {
          await removeDocumentImages(appConfig.dataDir, userId, sourceId, removedId);
        } catch (error) {
          console.warn("[sync] 清理已删除文档的图片缓存失败", error instanceof Error ? error.message : error);
        }
      }
    }

    persist(true);
    db.prepare(
      "UPDATE sync_jobs SET status = 'success', stats = ?, finished_at = ? WHERE id = ?",
    ).run(JSON.stringify(stats), nowIso(), jobId);
    updateSourceStatus(sourceId, "success", stats.errors ? `${stats.errors} 项处理失败，请在同步记录中重试` : null, retryIds ? undefined : nowIso());
  } catch (error) {
    stats.durationMs = Date.now() - started;
    const message = error instanceof Error ? error.message : String(error);
    writeJob(jobId, stats);
    db.prepare(
      "UPDATE sync_jobs SET status = 'error', stats = ?, error = ?, finished_at = ? WHERE id = ?",
    ).run(JSON.stringify(stats), message, nowIso(), jobId);
    updateSourceStatus(sourceId, "error", message);
    throw error;
  } finally {
    try { await iterator.return({ complete: false, scanned: stats.scanned }); } catch { /* Preserve the original sync error. */ }
    activeJobs.delete(sourceId);
  }
  return stats;
}

export function cancelSourceSync(sourceId: string): boolean {
  const job = activeJobs.get(sourceId);
  if (!job) return false;
  job.controller.abort();
  return true;
}

export function startScheduler(): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    try {
      const now = Date.now();
      const rows = db
        .prepare(
          `SELECT * FROM sources
           WHERE enabled = 1 AND sync_interval_minutes > 0 AND (last_sync_status IS NULL OR last_sync_status != 'running')`,
        )
        .all() as SourceRow[];
      for (const source of rows) {
        if (activeJobs.has(source.id)) continue;
        const last = source.last_sync_at ? new Date(source.last_sync_at).getTime() : 0;
        if (last && now - last < source.sync_interval_minutes * 60_000) continue;
        if (!last && source.last_sync_status === "error") {
          // Do not hammer a failing source on every tick.
          const updated = new Date(source.updated_at).getTime();
          if (now - updated < 30 * 60_000) continue;
        }
        try {
          startSync(source.user_id, source.id);
          console.log(`[scheduler] started sync for source ${source.name}`);
        } catch (error) {
          console.warn(
            `[scheduler] could not start ${source.name}:`,
            error instanceof Error ? error.message : error,
          );
        }
      }
    } catch (error) {
      console.error("[scheduler] tick failed", error);
    }
  }, 120_000);
  schedulerTimer.unref?.();
}

export function stopScheduler(): void {
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = null;
  for (const [, job] of activeJobs) job.controller.abort();
  activeJobs.clear();
}
