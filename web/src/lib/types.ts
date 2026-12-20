export interface User {
  id: string;
  email: string;
  username: string;
  displayName: string;
  role: "admin" | "user";
}

export type SourceType = "local" | "smb" | "cubox" | "yuque" | "camscanner";

export interface ImageCacheStats {
  enabled: boolean;
  cached: number;
  failed: number;
  limited: number;
  bytes: number;
  maxMb: number;
}

export interface DocumentAsset {
  id: string;
  kind: "content" | "page" | string;
  sourceUrl: string;
  pageIndex: number | null;
  mimeType: string;
  size: number;
  url: string;
}

export interface Source {
  id: string;
  name: string;
  type: SourceType;
  enabled: boolean;
  syncIntervalMinutes: number;
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  lastSyncError: string | null;
  createdAt: string;
  updatedAt: string;
  config: Record<string, unknown>;
  secretFields: string[];
  docCount: number;
  imageCache?: ImageCacheStats;
  activeJob: {
    id: string;
    status: string;
    stats: SyncStats | null;
    startedAt: string | null;
  } | null;
}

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

export interface SyncJob {
  id: string;
  sourceId?: string;
  sourceName?: string;
  status: "queued" | "running" | "success" | "error";
  stats: SyncStats | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface SearchItem {
  duplicateCount?: number;
  id: string;
  title: string;
  snippet: string;
  kind: string;
  sourceId: string;
  sourceName: string;
  author: string | null;
  url: string | null;
  mimeType: string | null;
  tags: string[];
  publishedAt: string | null;
  sourceCreatedAt: string | null;
  updatedAt: string;
  rank: number;
  highlights: string[];
}

export interface SearchResponse {
  items: SearchItem[];
  total: number;
  page: number;
  pageSize: number;
  terms: string[];
  facets?: { sources: Array<{ id: string; name: string; count: number }> };
}

export interface DocumentDetail {
  duplicates?: Array<{ id: string; title: string; sourceName: string }>;
  assets?: DocumentAsset[];
  id: string;
  sourceId: string;
  sourceName: string;
  sourceType: SourceType;
  externalId: string;
  kind: string;
  title: string;
  description: string | null;
  author: string | null;
  url: string | null;
  mimeType: string | null;
  size: number | null;
  content: string | null;
  contentFormat: string;
  language: string | null;
  publishedAt: string | null;
  sourceCreatedAt: string | null;
  sourceUpdatedAt: string | null;
  filePath: string | null;
  folder: string;
  relativePath: string;
  metadata: Record<string, unknown> | null;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  fileAvailable: boolean;
}

export interface Stats {
  stats: { documents: number; sources: number; tags: number; totalSize: number };
  bySource: Array<{
    id: string;
    name: string;
    type: SourceType;
    last_sync_at: string | null;
    last_sync_status: string | null;
    doc_count: number;
  }>;
  byKind: Array<{ kind: string; count: number }>;
  recent: Array<{
    id: string;
    title: string;
    kind: string;
    source_id: string;
    source_name: string;
    date: string;
  }>;
  activeSyncs: Array<{
    id: string;
    source_id: string;
    source_name: string;
    status: string;
    started_at: string | null;
  }>;
}

export interface ProviderKey {
  id: string;
  name: string;
  baseUrl: string | null;
  priority: number;
  status: "active" | "cooldown" | "invalid" | "disabled";
  cooldownUntil: string | null;
  lastError: string | null;
  lastErrorStatus: number | null;
  lastUsedAt: string | null;
  lastOkAt: string | null;
  lastProbeAt: string | null;
  requestCount: number;
  successCount: number;
  failureCount: number;
  apiKeyMasked: string;
  createdAt: string;
}

export interface Provider {
  id: string;
  name: string;
  protocol: "openai" | "anthropic";
  baseUrl: string;
  model: string;
  temperature: number;
  maxTokens: number;
  enabled: boolean;
  priority: number;
  status: string;
  cooldownUntil: string | null;
  lastError: string | null;
  lastUsedAt: string | null;
  apiKeyMasked: string;
  keys: ProviderKey[];
  usage: { requests: number; successes: number; failures: number };
  createdAt: string;
}

export interface ModelMapping {
  id: string;
  fromProviderId: string;
  fromModel: string;
  toProviderId: string;
  toModel: string;
  fromProviderName: string;
  toProviderName: string;
  createdAt: string;
}

export interface RouteLog {
  id: string;
  sessionId: string | null;
  scope: string;
  reason: string;
  fromProviderName: string | null;
  fromKeyPrefix: string | null;
  fromModel: string | null;
  toProviderName: string | null;
  toKeyPrefix: string | null;
  toModel: string | null;
  status: string;
  detail: string | null;
  createdAt: string;
}

export interface ChatRoute {
  providerId: string;
  providerName: string;
  model: string;
  keyId: string;
  keyName: string;
  keyPrefix: string;
  protocol: "openai" | "anthropic";
  switched: boolean;
  note: string | null;
}

export interface ChatSwitchEvent {
  scope: "selection" | "key" | "provider" | "retry";
  reason: string;
  from: {
    providerId: string;
    providerName: string;
    keyId: string;
    keyPrefix: string;
    model: string;
  } | null;
  to: {
    providerId: string;
    providerName: string;
    keyId: string;
    keyPrefix: string;
    model: string;
  } | null;
  at: string;
}

export interface ChatToolEvent {
  id: string;
  name: string;
  arguments: unknown;
  ok: boolean;
  summary: string;
  durationMs: number;
  at: string;
}

export type ApiScope = "documents:read" | "sources:read" | "sources:write" | "sync:write" | "jobs:read";

export interface ApiCredentialMetadata {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: ApiScope[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  status: "active" | "expired" | "revoked";
}

export interface ChatScope {
  folder?: string | null;
  mode: "all" | "sources" | "documents" | "none";
  sourceIds: string[];
  documentIds: string[];
}

export interface ChatSession {
  id: string;
  title: string;
  providerId: string | null;
  scope: ChatScope;
  createdAt: string;
  updatedAt: string;
  messageCount?: number;
  lastMessage?: string | null;
}

export interface Citation {
  excerpt?: string;
  index: number;
  documentId: string;
  title: string;
  sourceName: string;
  url: string | null;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  citations: Citation[] | null;
  route?: ChatRoute | null;
  toolEvents?: ChatToolEvent[];
  createdAt: string;
}

export interface FolderEntry { path: string; count: number; hasChildren: boolean }
export interface SyncItem { externalId: string; title: string; action: string; error: string | null }

export interface BackupStatus {
  busy: boolean;
  lastAttempt: { status: string; time: string; error?: string } | null;
  items: Array<{ id: string; createdAt: string; size: number; error?: string; verification: { ok: boolean; verifiedAt: string; documents?: number; sources?: number; error?: string } | null }>;
}
