import type { ServerStorageGetResponse, ServerStoragePutResponse } from '@shared/contracts';
import type { DeviceInfo, SyncData } from '@/types';
import { emptyMergeStats, mergeSyncData, stableStringify, type MergeStats } from '@/lib/sync/merge';
import { touchDevice } from '@/lib/sync/engine';

export const SERVER_SYNC_RETRY_LIMIT = 3;

export type ServerStorageTransport = {
  getSnapshot(): Promise<ServerStorageGetResponse>;
  putSnapshot(baseRevision: string | null, data: SyncData): Promise<ServerStoragePutResponse>;
};

export type ServerSyncDeps = {
  transport: ServerStorageTransport;
  withLock: <T>(fn: () => Promise<T>) => Promise<T>;
  loadLocal: () => Promise<SyncData>;
  applyMerged: (data: SyncData) => Promise<void>;
  device: DeviceInfo;
  now?: () => Date;
};

export type ServerSyncResult = {
  merged: SyncData;
  stats: MergeStats;
  pushed: boolean;
  remoteExisted: boolean;
  revision: string | null;
  at: string;
};

export type ServerPullResult = {
  merged: SyncData | null;
  changed: boolean;
  remoteExisted: boolean;
  revision: string | null;
  updatedAt: string | null;
  at: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 客户端对服务器返回数据的形状检查（服务器端另有完整校验）。 */
export function isSyncDataShape(value: unknown): value is SyncData {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    typeof value.generatedAt === 'string' &&
    Array.isArray(value.items) &&
    Array.isArray(value.movements) &&
    Array.isArray(value.operations) &&
    Array.isArray(value.devices)
  );
}

function remoteSyncData(response: ServerStorageGetResponse): SyncData | null {
  if (!response.exists) return null;
  if (!isSyncDataShape(response.data)) {
    throw new Error('团队服务器返回的库存数据格式无法识别，已停止同步');
  }
  return response.data;
}

function contentSignature(data: SyncData): string {
  return stableStringify({
    items: data.items,
    movements: data.movements,
    operations: data.operations,
    devices: data.devices
  });
}

function addStats(a: MergeStats, b: MergeStats): MergeStats {
  return {
    itemsAdded: a.itemsAdded + b.itemsAdded,
    itemsUpdated: a.itemsUpdated + b.itemsUpdated,
    itemsKeptLocal: a.itemsKeptLocal + b.itemsKeptLocal,
    movementsAdded: a.movementsAdded + b.movementsAdded,
    operationsAdded: a.operationsAdded + b.operationsAdded,
    devicesUpdated: a.devicesUpdated + b.devicesUpdated,
    corrections: a.corrections + b.corrections
  };
}

/** 判断错误是否为服务器修订号冲突（其他设备在自己读取之后更新了快照）。 */
export function isServerSyncConflict(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: unknown; status?: unknown };
  return candidate.code === 'CONFLICT' || candidate.status === 409;
}

/**
 * 团队服务器模式的一次完整同步：
 * 1. 读取服务器快照；
 * 2. 加锁读取本地数据，与服务器数据合并（与 Git 同步相同的并集 / HLC / 补负校正规则）并写入本地；
 * 3. 以读取到的服务器修订号为基准提交合并后的完整快照；若修订号已被其他设备更新，
 *    重新读取并合并，最多重试 SERVER_SYNC_RETRY_LIMIT 次。
 *
 * 先合并落本地再推送，即使推送失败，本地也不会丢失数据；下次同步会继续尝试。
 */
export async function runServerSync(deps: ServerSyncDeps): Promise<ServerSyncResult> {
  const nowFn = deps.now ?? (() => new Date());
  let totalStats = emptyMergeStats();
  let lastError: unknown = null;

  for (let attempt = 0; attempt < SERVER_SYNC_RETRY_LIMIT; attempt++) {
    const remote = await deps.transport.getSnapshot();
    const remoteData = remoteSyncData(remote);

    const step = await deps.withLock(async () => {
      const nowIso = nowFn().toISOString();
      const local = touchDevice(await deps.loadLocal(), deps.device, nowIso);
      const result = remoteData ? mergeSyncData(local, remoteData) : { merged: local, stats: emptyMergeStats() };
      const merged: SyncData = { ...result.merged, generatedAt: nowIso };
      await deps.applyMerged(merged);
      return { merged, stats: result.stats, nowIso };
    });
    totalStats = addStats(totalStats, step.stats);

    try {
      const put = await deps.transport.putSnapshot(remote.revision, step.merged);
      return {
        merged: step.merged,
        stats: totalStats,
        pushed: true,
        remoteExisted: remote.exists,
        revision: put.revision,
        at: step.nowIso
      };
    } catch (err) {
      lastError = err;
      if (!isServerSyncConflict(err) || attempt === SERVER_SYNC_RETRY_LIMIT - 1) throw err;
    }
  }

  if (lastError) throw lastError;
  throw new Error('团队服务器同步未能完成');
}

/**
 * 只拉取并合并服务器上的新数据，不提交快照；用于定时刷新、窗口聚焦或手动刷新。
 * 合并只增不减，不会丢弃本机尚未推送的改动。
 */
export async function runServerPull(deps: ServerSyncDeps): Promise<ServerPullResult> {
  const nowFn = deps.now ?? (() => new Date());
  const remote = await deps.transport.getSnapshot();
  const remoteData = remoteSyncData(remote);
  if (!remote.exists || !remoteData) {
    return { merged: null, changed: false, remoteExisted: false, revision: remote.revision, updatedAt: remote.updatedAt, at: nowFn().toISOString() };
  }
  const at = nowFn().toISOString();
  const step = await deps.withLock(async () => {
    const local = await deps.loadLocal();
    const result = mergeSyncData(local, remoteData);
    const merged: SyncData = { ...result.merged, generatedAt: at };
    const changed = contentSignature(local) !== contentSignature(merged);
    if (changed) await deps.applyMerged(merged);
    return { merged, changed };
  });
  return {
    merged: step.merged,
    changed: step.changed,
    remoteExisted: true,
    revision: remote.revision,
    updatedAt: remote.updatedAt,
    at
  };
}
