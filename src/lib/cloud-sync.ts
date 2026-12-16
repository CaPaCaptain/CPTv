'use client';

import { db, type HistoryEntry, type ProgressEntry, type SearchHistoryEntry } from './db';
import { PERSIST_KEY, flushPendingPersist } from './persist-storage';
import { useAppStore } from './store';
import type { CloudSyncSnapshot } from './edgeone-blob';

const CLOUD_SYNC_TS_KEY = 'cptv-cloud-sync-ts';
const SETTINGS_PUSH_DEBOUNCE_MS = 2000;
const DB_PUSH_DEBOUNCE_MS = 10000;

export type CloudSyncStatus = 'idle' | 'syncing' | 'synced' | 'unavailable' | 'error';

export interface CloudSyncState {
  status: CloudSyncStatus;
  available: boolean | null;
  lastSyncedAt: number | null;
  error: string | null;
}

let state: CloudSyncState = {
  status: 'idle',
  available: null,
  lastSyncedAt: null,
  error: null,
};

const listeners = new Set<() => void>();
let initialized = false;
let initialPullDone = false;
let applyingCloud = false;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let pendingDirty = false;
let lastSettingsFingerprint = '';

function emit() {
  for (const fn of listeners) fn();
}

function setState(patch: Partial<CloudSyncState>) {
  state = { ...state, ...patch };
  emit();
}

export function getCloudSyncState(): CloudSyncState {
  return state;
}

export function subscribeCloudSync(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getLocalSyncedTs(): number {
  try {
    const raw = localStorage.getItem(CLOUD_SYNC_TS_KEY);
    const n = raw ? Number(raw) : 0;
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function setLocalSyncedTs(ts: number) {
  try {
    localStorage.setItem(CLOUD_SYNC_TS_KEY, String(ts));
  } catch {
    /* ignore storage errors */
  }
}

/** 构造不含高频探测字段（sourceHealth / qualityMap）的配置指纹，避免搜索测速频繁触发写 Blob */
function computeSettingsFingerprint(): string {
  const s = useAppStore.getState();
  return JSON.stringify({
    customAPIs: s.customAPIs,
    selectedKeys: s.selectedKeys,
    envKeysSeen: s.envKeysSeen,
    subscriptions: s.subscriptions,
    liveEnvKeysSeen: s.liveEnvKeysSeen,
    liveSubscriptions: s.liveSubscriptions,
    liveSelectedUrls: s.liveSelectedUrls,
    liveFavorites: s.liveFavorites,
    liveRecent: s.liveRecent,
    envSubsSeen: s.envSubsSeen,
    yellowFilter: s.yellowFilter,
    adFilter: s.adFilter,
    doubanEnabled: s.doubanEnabled,
    recommendSource: s.recommendSource,
    recommendSourceTouched: s.recommendSourceTouched,
    doubanCategories: s.doubanCategories,
    autoplayNext: s.autoplayNext,
    volumeBoost: s.volumeBoost,
    miniProgressBar: s.miniProgressBar,
    skipMarks: s.skipMarks,
    autoSkipSegments: s.autoSkipSegments,
    imageProxyMode: s.imageProxyMode,
    imageProxyModeTouched: s.imageProxyModeTouched,
    customImageProxy: s.customImageProxy,
  });
}

function hasMeaningfulLocalData(
  history: HistoryEntry[],
  progress: ProgressEntry[],
  searchHistory: SearchHistoryEntry[]
): boolean {
  const s = useAppStore.getState();
  return (
    s.customAPIs.length > 0 ||
    s.subscriptions.length > 0 ||
    s.liveSubscriptions.length > 0 ||
    s.liveFavorites.length > 0 ||
    Object.keys(s.skipMarks).length > 0 ||
    history.length > 0 ||
    progress.length > 0 ||
    searchHistory.length > 0
  );
}

async function buildLocalSnapshot(): Promise<CloudSyncSnapshot> {
  flushPendingPersist();
  const [history, progress, searchHistory] = await Promise.all([
    db.history.toArray().catch(() => [] as HistoryEntry[]),
    db.progress.toArray().catch(() => [] as ProgressEntry[]),
    db.searchHistory.toArray().catch(() => [] as SearchHistoryEntry[]),
  ]);
  let settings: string | null = null;
  try {
    settings = localStorage.getItem(PERSIST_KEY);
  } catch {
    settings = null;
  }
  return {
    version: 1,
    updatedAt: Date.now(),
    settings,
    history,
    progress,
    searchHistory,
  };
}

async function applyCloudSnapshot(
  snapshot: CloudSyncSnapshot,
  options: { force?: boolean } = {}
): Promise<void> {
  applyingCloud = true;
  try {
    if (typeof snapshot.settings === 'string') {
      flushPendingPersist();
      localStorage.setItem(PERSIST_KEY, snapshot.settings);
      await useAppStore.persist.rehydrate();
    }

    if (options.force) {
      await db.transaction('rw', db.history, db.progress, db.searchHistory, async () => {
        await db.history.clear();
        await db.progress.clear();
        await db.searchHistory.clear();
        if (snapshot.history.length > 0) await db.history.bulkPut(snapshot.history);
        if (snapshot.progress.length > 0) await db.progress.bulkPut(snapshot.progress);
        if (snapshot.searchHistory.length > 0) await db.searchHistory.bulkPut(snapshot.searchHistory);
      });
    } else {
      // 自动拉取时按时间戳合并 IndexedDB 记录，避免覆盖本机刚产生的更新进度
      const [localHistory, localProgress, localSearch] = await Promise.all([
        db.history.toArray().catch(() => [] as HistoryEntry[]),
        db.progress.toArray().catch(() => [] as ProgressEntry[]),
        db.searchHistory.toArray().catch(() => [] as SearchHistoryEntry[]),
      ]);

      const historyMap = new Map(localHistory.map((h) => [h.id, h]));
      const historyToPut: HistoryEntry[] = [];
      for (const h of snapshot.history) {
        const existing = historyMap.get(h.id);
        if (!existing || h.timestamp >= existing.timestamp) historyToPut.push(h);
      }

      const progressMap = new Map(localProgress.map((p) => [p.key, p]));
      const progressToPut: ProgressEntry[] = [];
      for (const p of snapshot.progress) {
        const existing = progressMap.get(p.key);
        if (!existing || p.updatedAt >= existing.updatedAt) progressToPut.push(p);
      }

      const searchMap = new Map(localSearch.map((s) => [s.text, s]));
      const searchToPut: SearchHistoryEntry[] = [];
      for (const s of snapshot.searchHistory) {
        const existing = searchMap.get(s.text);
        if (!existing || s.timestamp >= existing.timestamp) searchToPut.push(s);
      }

      await Promise.all([
        historyToPut.length > 0 ? db.history.bulkPut(historyToPut) : Promise.resolve(),
        progressToPut.length > 0 ? db.progress.bulkPut(progressToPut) : Promise.resolve(),
        searchToPut.length > 0 ? db.searchHistory.bulkPut(searchToPut) : Promise.resolve(),
      ]);
    }

    lastSettingsFingerprint = computeSettingsFingerprint();
    setLocalSyncedTs(snapshot.updatedAt);
  } finally {
    applyingCloud = false;
  }
}

/** 立即将当前浏览器数据上传到 EdgeOne Blob */
export async function pushCloudSync(options: { keepalive?: boolean } = {}): Promise<boolean> {
  if (state.available === false) return false;
  if (pushTimer) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  pendingDirty = false;

  setState({ status: 'syncing', error: null });
  try {
    const snapshot = await buildLocalSnapshot();
    const res = await fetch('/api/cloud-sync', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      keepalive: options.keepalive,
      body: JSON.stringify(snapshot),
    });

    if (res.status === 401 || res.status === 503) {
      setState({ status: 'idle' });
      return false;
    }

    const data = (await res.json().catch(() => null)) as {
      available?: boolean;
      updatedAt?: number;
      error?: string;
    } | null;

    if (!res.ok) {
      throw new Error(data?.error || `HTTP ${res.status}`);
    }

    if (data?.available === false) {
      setState({ status: 'unavailable', available: false, error: null });
      return false;
    }

    const syncedAt = data?.updatedAt ?? snapshot.updatedAt;
    setLocalSyncedTs(syncedAt);
    lastSettingsFingerprint = computeSettingsFingerprint();
    setState({
      status: 'synced',
      available: true,
      lastSyncedAt: syncedAt,
      error: null,
    });
    return true;
  } catch (err) {
    setState({
      status: 'error',
      error: err instanceof Error ? err.message : '云同步上传失败',
    });
    return false;
  }
}

/** 从 EdgeOne Blob 拉取云端数据到本地 */
export async function pullCloudSync(options: { force?: boolean } = {}): Promise<'applied' | 'empty' | 'skipped' | 'unavailable' | 'error'> {
  setState({ status: 'syncing', error: null });
  try {
    const res = await fetch('/api/cloud-sync', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
    });

    if (res.status === 401 || res.status === 503) {
      setState({ status: 'idle' });
      return 'skipped';
    }

    const data = (await res.json().catch(() => null)) as {
      available?: boolean;
      snapshot?: CloudSyncSnapshot | null;
      error?: string;
    } | null;

    if (!res.ok) {
      throw new Error(data?.error || `HTTP ${res.status}`);
    }

    if (data?.available === false) {
      setState({ status: 'unavailable', available: false, error: null });
      return 'unavailable';
    }

    const snapshot = data?.snapshot ?? null;
    if (!snapshot) {
      setState({
        status: 'synced',
        available: true,
        lastSyncedAt: getLocalSyncedTs() || null,
        error: null,
      });
      return 'empty';
    }

    const localTs = getLocalSyncedTs();
    if (options.force || snapshot.updatedAt > localTs) {
      await applyCloudSnapshot(snapshot, { force: options.force });
      setState({
        status: 'synced',
        available: true,
        lastSyncedAt: snapshot.updatedAt,
        error: null,
      });
      return 'applied';
    }

    setState({
      status: 'synced',
      available: true,
      lastSyncedAt: Math.max(localTs, snapshot.updatedAt),
      error: null,
    });
    return 'skipped';
  } catch (err) {
    setState({
      status: 'error',
      error: err instanceof Error ? err.message : '云同步拉取失败',
    });
    return 'error';
  }
}

export function scheduleCloudSyncPush(delayMs = SETTINGS_PUSH_DEBOUNCE_MS) {
  if (!initialPullDone || applyingCloud || state.available === false) return;
  pendingDirty = true;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void pushCloudSync();
  }, delayMs);
}

function attachListeners() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  lastSettingsFingerprint = computeSettingsFingerprint();

  useAppStore.subscribe(() => {
    if (applyingCloud || !initialPullDone || state.available === false) return;
    const fp = computeSettingsFingerprint();
    if (fp !== lastSettingsFingerprint) {
      lastSettingsFingerprint = fp;
      scheduleCloudSyncPush(SETTINGS_PUSH_DEBOUNCE_MS);
    }
  });

  window.addEventListener('cptv:db-changed', () => {
    if (applyingCloud || !initialPullDone || state.available === false) return;
    scheduleCloudSyncPush(DB_PUSH_DEBOUNCE_MS);
  });

  const flushOnLeave = () => {
    if (pendingDirty && initialPullDone && state.available === true) {
      void pushCloudSync({ keepalive: true });
    }
  };
  window.addEventListener('pagehide', flushOnLeave);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushOnLeave();
  });
}

/**
 * 登录后初始化 EdgeOne Blob 云同步（幂等）：
 * 1. 先从云端拉取，若云端有较新快照则应用到本地；
 * 2. 若云端为空且本地已有数据，则立即做一次初始上传；
 * 3. 开启后续变更的自动防抖推送。
 */
export async function initCloudSync(): Promise<void> {
  if (typeof window === 'undefined') return;
  if (initialPullDone && state.available !== null) return;

  attachListeners();
  const result = await pullCloudSync();
  if (result === 'unavailable') return;
  if (result === 'error') return;

  initialPullDone = true;

  if (result === 'empty') {
    const [history, progress, searchHistory] = await Promise.all([
      db.history.toArray().catch(() => [] as HistoryEntry[]),
      db.progress.toArray().catch(() => [] as ProgressEntry[]),
      db.searchHistory.toArray().catch(() => [] as SearchHistoryEntry[]),
    ]);
    if (hasMeaningfulLocalData(history, progress, searchHistory)) {
      await pushCloudSync();
    }
  }
}
