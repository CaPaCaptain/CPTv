import { getStore, type Store } from '@edgeone/pages-blob';
import type { HistoryEntry, ProgressEntry, SearchHistoryEntry } from './db';

/** EdgeOne Blob 中保存的全量用户同步快照 */
export interface CloudSyncSnapshot {
  version: 1;
  updatedAt: number;
  /** localStorage[PERSIST_KEY] 的原始 JSON 字符串 */
  settings: string | null;
  history: HistoryEntry[];
  progress: ProgressEntry[];
  searchHistory: SearchHistoryEntry[];
}

export const CLOUD_SYNC_BLOB_KEY = 'user-sync-v1.json';
const DEFAULT_BLOB_STORE_NAME = 'cptv-data';

function getBlobStore(): Store {
  const name = process.env.EDGEONE_BLOB_STORE?.trim() || DEFAULT_BLOB_STORE_NAME;
  const projectId = process.env.EDGEONE_PROJECT_ID?.trim();
  const token = process.env.EDGEONE_API_TOKEN?.trim();

  if (projectId && token) {
    return getStore({
      name,
      projectId,
      token,
      consistency: 'strong',
    });
  }

  return getStore({
    name,
    consistency: 'strong',
  });
}

function isUnavailableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /credential|token|projectId|project_id|EDGEONE|environment|not configured|missing/i.test(msg) ||
    /ECONNREFUSED|ENOTFOUND|fetch failed/i.test(msg)
  );
}

export async function readCloudSyncSnapshot(): Promise<
  | { available: true; snapshot: CloudSyncSnapshot | null }
  | { available: false; snapshot: null; reason: string }
> {
  try {
    const store = getBlobStore();
    const raw = await store.get(CLOUD_SYNC_BLOB_KEY, {
      type: 'json',
      consistency: 'strong',
    });
    if (!raw || typeof raw !== 'object') {
      return { available: true, snapshot: null };
    }
    const data = raw as Partial<CloudSyncSnapshot>;
    if (data.version !== 1 || typeof data.updatedAt !== 'number') {
      return { available: true, snapshot: null };
    }
    return {
      available: true,
      snapshot: {
        version: 1,
        updatedAt: data.updatedAt,
        settings: typeof data.settings === 'string' ? data.settings : null,
        history: Array.isArray(data.history) ? data.history : [],
        progress: Array.isArray(data.progress) ? data.progress : [],
        searchHistory: Array.isArray(data.searchHistory) ? data.searchHistory : [],
      },
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (isUnavailableError(err)) {
      return { available: false, snapshot: null, reason };
    }
    throw err;
  }
}

export async function writeCloudSyncSnapshot(
  snapshot: CloudSyncSnapshot
): Promise<{ available: true; updatedAt: number } | { available: false; reason: string }> {
  try {
    const store = getBlobStore();
    await store.setJSON(CLOUD_SYNC_BLOB_KEY, snapshot, {
      cacheControl: 'no-store',
    });
    return { available: true, updatedAt: snapshot.updatedAt };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (isUnavailableError(err)) {
      return { available: false, reason };
    }
    throw err;
  }
}
