import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import {
  readCloudSyncSnapshot,
  writeCloudSyncSnapshot,
  type CloudSyncSnapshot,
} from '@/lib/edgeone-blob';

export const dynamic = 'force-dynamic';

/** 单次同步快照大小上限（4 MB），避免异常大包占满配额 */
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const MAX_HISTORY_ITEMS = 200;
const MAX_PROGRESS_ITEMS = 500;
const MAX_SEARCH_HISTORY_ITEMS = 100;

export async function GET(req: Request) {
  const denied = guardRequest(req);
  if (denied) return denied;

  try {
    const result = await readCloudSyncSnapshot();
    return NextResponse.json(result, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : '读取云端数据失败';
    return jsonError(message, 502);
  }
}

export async function PUT(req: Request) {
  const denied = guardRequest(req);
  if (denied) return denied;

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    return jsonError('请求体读取失败', 400);
  }

  if (Buffer.byteLength(rawText, 'utf8') > MAX_SNAPSHOT_BYTES) {
    return jsonError('同步数据超过 4MB 上限', 413);
  }

  let body: Partial<CloudSyncSnapshot>;
  try {
    body = JSON.parse(rawText) as Partial<CloudSyncSnapshot>;
  } catch {
    return jsonError('JSON 格式不正确', 400);
  }

  if (body.version !== 1) {
    return jsonError('不支持的同步快照版本', 400);
  }

  const now = Date.now();
  const snapshot: CloudSyncSnapshot = {
    version: 1,
    updatedAt:
      typeof body.updatedAt === 'number' && Number.isFinite(body.updatedAt) && body.updatedAt > 0
        ? Math.min(body.updatedAt, now)
        : now,
    settings: typeof body.settings === 'string' ? body.settings : null,
    history: Array.isArray(body.history) ? body.history.slice(0, MAX_HISTORY_ITEMS) : [],
    progress: Array.isArray(body.progress) ? body.progress.slice(0, MAX_PROGRESS_ITEMS) : [],
    searchHistory: Array.isArray(body.searchHistory)
      ? body.searchHistory.slice(0, MAX_SEARCH_HISTORY_ITEMS)
      : [],
  };

  try {
    const result = await writeCloudSyncSnapshot(snapshot);
    return NextResponse.json(result, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : '写入云端数据失败';
    return jsonError(message, 502);
  }
}
