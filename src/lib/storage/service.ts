import type { ServerStorageConfig, SyncData } from '@/types';
import type { MergeStats } from '@/lib/sync/merge';
import { repo } from '@/db/repository';
import {
  createServerStorageTransport,
  getServerStorageSnapshot,
  ServerStorageClientError
} from './client';
import { isSyncDataShape, runServerPull, runServerSync } from './engine';

export type ServerSyncOutcome =
  | {
      ok: true;
      merged: SyncData;
      stats: MergeStats;
      pushed: boolean;
      remoteExisted: boolean;
      revision: string | null;
      at: string;
    }
  | { ok: false; error: string };

export type ServerPullOutcome =
  | {
      ok: true;
      merged: SyncData | null;
      changed: boolean;
      remoteExisted: boolean;
      revision: string | null;
      updatedAt: string | null;
      at: string;
    }
  | { ok: false; error: string };

export type ServerReloadOutcome =
  | { ok: true; merged: SyncData; revision: string | null; at: string }
  | { ok: false; error: string };

export function describeServerStorageError(err: unknown): string {
  if (err instanceof ServerStorageClientError) return err.message;
  if (err instanceof Error) {
    if (/Failed to fetch|NetworkError|Load failed/i.test(err.message)) {
      return '无法连接团队服务器，请检查服务器地址、网络以及服务器是否正在运行';
    }
    return err.message;
  }
  return '团队服务器同步失败，请稍后重试';
}

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function serverDeps(config: Pick<ServerStorageConfig, 'serverUrl' | 'token'>) {
  return {
    transport: createServerStorageTransport(config.serverUrl, config.token),
    withLock: <T,>(fn: () => Promise<T>) => repo.runExclusive(fn),
    loadLocal: () => repo.loadSyncData(),
    applyMerged: (data: SyncData) => repo.applyMergedUnlocked(data)
  };
}

/** 读取服务器快照，与本地缓存合并并提交；不修改团队服务器配置（由调用方决定是否启用/记录状态）。 */
export async function executeServerSync(config: Pick<ServerStorageConfig, 'serverUrl' | 'token'>): Promise<ServerSyncOutcome> {
  if (isOffline()) return { ok: false, error: '当前设备处于离线状态，恢复网络后再同步' };
  try {
    const device = await repo.getDeviceInfo();
    const result = await runServerSync({ ...serverDeps(config), device });
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: describeServerStorageError(err) };
  }
}

/** 只拉取并合并服务器上的新数据，不提交；用于轮询与窗口聚焦。 */
export async function executeServerPull(config: Pick<ServerStorageConfig, 'serverUrl' | 'token'>): Promise<ServerPullOutcome> {
  if (isOffline()) return { ok: false, error: '当前设备处于离线状态' };
  try {
    const device = await repo.getDeviceInfo();
    const result = await runServerPull({ ...serverDeps(config), device });
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: describeServerStorageError(err) };
  }
}

/** 丢弃本机缓存，直接用服务器快照替换本地库存数据。 */
export async function executeServerReload(config: Pick<ServerStorageConfig, 'serverUrl' | 'token'>): Promise<ServerReloadOutcome> {
  if (isOffline()) return { ok: false, error: '当前设备处于离线状态，恢复网络后再从服务器载入' };
  try {
    const remote = await getServerStorageSnapshot(config.serverUrl, config.token);
    if (!remote.exists || !remote.data) {
      return { ok: false, error: '团队服务器上还没有保存库存数据' };
    }
    if (!isSyncDataShape(remote.data)) {
      return { ok: false, error: '团队服务器返回的库存数据格式无法识别' };
    }
    await repo.replaceLocalWithServerData(remote.data);
    return { ok: true, merged: remote.data, revision: remote.revision, at: new Date().toISOString() };
  } catch (err) {
    return { ok: false, error: describeServerStorageError(err) };
  }
}

/** 应用启动时（首次加载数据前）自动从已启用的团队服务器拉取并合并，失败则保留本地缓存并记录错误。 */
export async function syncServerStorageOnBoot(): Promise<void> {
  const config = await repo.getServerStorageConfig();
  if (!config?.enabled) return;
  const outcome = await executeServerSync(config);
  try {
    if (outcome.ok) {
      await repo.saveServerStorageConfig({
        ...config,
        lastStatus: 'success',
        lastSyncAt: outcome.at,
        lastError: '',
        lastRevision: outcome.revision
      });
    } else {
      await repo.saveServerStorageConfig({ ...config, lastStatus: 'error', lastError: outcome.error });
    }
  } catch {
    // 状态写入失败不应阻断应用启动
  }
}
