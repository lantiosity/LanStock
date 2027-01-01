import type { ServerStorageConfig, SyncData } from '@/types';
import type { MergeStats } from '@/lib/sync/merge';
import { repo as defaultRepo, type InventoryRepository } from '@/db/repository';
import {
  createServerStorageTransport,
  getServerStorageSnapshot,
  ServerStorageClientError
} from './client';
import {
  isServerSyncAborted,
  isSyncDataShape,
  runServerPull,
  runServerSync,
  ServerSyncAbortedError
} from './engine';
import { withSyncTargetBindingLock } from '@/lib/sync/engine';

/** 团队存储服务实际使用的仓储方法子集，便于测试与多标签页交错模拟时注入独立实例。 */
export type ServerStorageRepository = Pick<
  InventoryRepository,
  | 'getServerStorageConfig'
  | 'saveServerStorageConfig'
  | 'getDeviceInfo'
  | 'runExclusive'
  | 'loadSyncData'
  | 'applyMergedUnlocked'
  | 'replaceLocalWithServerData'
>;

export type ServerExecutionOptions = {
  /** 提交前确认会话仍有效；默认校验当前持久化配置仍启用且连接标识一致。 */
  beforeCommit?: () => Promise<void> | void;
  /** 测试或多标签页模拟时可注入独立仓储实例；默认使用全局 repo。 */
  repo?: ServerStorageRepository;
  /** 首次连接：先只预览并上传合并快照，不写入共享本地库。 */
  deferApply?: boolean;
};

export type ServerSyncOutcome =
  | {
      ok: true;
      merged: SyncData;
      stats: MergeStats;
      pushed: boolean;
      remoteExisted: boolean;
      revision: string | null;
      at: string;
      pending: boolean;
    }
  | { ok: false; error: string; aborted?: boolean };

export type ServerPullOutcome =
  | {
      ok: true;
      merged: SyncData | null;
      changed: boolean;
      remoteExisted: boolean;
      revision: string | null;
      updatedAt: string | null;
      at: string;
      pending: boolean;
    }
  | { ok: false; error: string; aborted?: boolean };

export type ServerReloadOutcome =
  | { ok: true; merged: SyncData; revision: string | null; at: string }
  | { ok: false; error: string; aborted?: boolean };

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

/**
 * R01：提交前重新读取当前持久化配置，确认团队模式仍启用且连接标识（地址 + 令牌）一致。
 * 退出团队模式、切换服务器或令牌后的旧任务会在这里被拒绝，不能再上传旧连接的数据。
 */
export async function assertServerStorageActive(
  expected: Pick<ServerStorageConfig, 'serverUrl' | 'token'>,
  target: ServerStorageRepository = defaultRepo
): Promise<void> {
  const current = await target.getServerStorageConfig();
  if (!current?.enabled || current.serverUrl !== expected.serverUrl || current.token !== expected.token) {
    throw new ServerSyncAbortedError('团队服务器已退出或连接已变更，已取消本次操作');
  }
}

function serverDeps(
  target: ServerStorageRepository,
  config: Pick<ServerStorageConfig, 'serverUrl' | 'token'>,
  beforeCommit?: () => Promise<void> | void,
  deferApply = false
) {
  return {
    transport: createServerStorageTransport(config.serverUrl, config.token),
    withLock: <T,>(fn: () => Promise<T>) => target.runExclusive(fn),
    loadLocal: () => target.loadSyncData(),
    applyMerged: (data: SyncData) => target.applyMergedUnlocked(data),
    ...(deferApply ? { deferApply: true } : {}),
    ...(beforeCommit ? { assertSessionActive: beforeCommit } : {})
  };
}

/** 读取服务器快照，与本地缓存合并并提交；不修改团队服务器配置（由调用方决定是否启用/记录状态）。 */
export async function executeServerSync(
  config: Pick<ServerStorageConfig, 'serverUrl' | 'token'>,
  options: ServerExecutionOptions = {}
): Promise<ServerSyncOutcome> {
  if (isOffline()) return { ok: false, error: '当前设备处于离线状态，恢复网络后再同步' };
  const target = options.repo ?? defaultRepo;
  try {
    const guard = options.beforeCommit ?? (() => assertServerStorageActive(config, target));
    const device = await target.getDeviceInfo();
    const result = await runServerSync({
      ...serverDeps(target, config, guard, options.deferApply === true),
      device
    });
    return { ok: true, ...result };
  } catch (err) {
    return {
      ok: false,
      error: describeServerStorageError(err),
      ...(isServerSyncAborted(err) ? { aborted: true } : {})
    };
  }
}

/** 只拉取并合并服务器上的新数据，不提交；用于轮询与窗口聚焦。 */
export async function executeServerPull(
  config: Pick<ServerStorageConfig, 'serverUrl' | 'token'>,
  options: ServerExecutionOptions = {}
): Promise<ServerPullOutcome> {
  if (isOffline()) return { ok: false, error: '当前设备处于离线状态' };
  const target = options.repo ?? defaultRepo;
  try {
    const guard = options.beforeCommit ?? (() => assertServerStorageActive(config, target));
    const device = await target.getDeviceInfo();
    const result = await runServerPull({ ...serverDeps(target, config, guard), device });
    return { ok: true, ...result };
  } catch (err) {
    return {
      ok: false,
      error: describeServerStorageError(err),
      ...(isServerSyncAborted(err) ? { aborted: true } : {})
    };
  }
}

/** 丢弃本机缓存，直接用服务器快照替换本地库存数据。 */
export async function executeServerReload(
  config: Pick<ServerStorageConfig, 'serverUrl' | 'token'>,
  options: ServerExecutionOptions = {}
): Promise<ServerReloadOutcome> {
  if (isOffline()) return { ok: false, error: '当前设备处于离线状态，恢复网络后再从服务器载入' };
  const target = options.repo ?? defaultRepo;
  try {
    const guard = options.beforeCommit ?? (() => assertServerStorageActive(config, target));
    const remote = await getServerStorageSnapshot(config.serverUrl, config.token);
    if (!remote.exists || !remote.data) {
      return { ok: false, error: '团队服务器上还没有保存库存数据' };
    }
    if (!isSyncDataShape(remote.data)) {
      return { ok: false, error: '团队服务器返回的库存数据格式无法识别' };
    }
    // 拉取期间退出团队模式时不得再覆盖本机数据。
    await guard();
    // 写锁内再次核对连接：排队等待期间退出或切换服务器后，旧重载不得替换本机缓存。
    await target.replaceLocalWithServerData(remote.data, config);
    return { ok: true, merged: remote.data, revision: remote.revision, at: new Date().toISOString() };
  } catch (err) {
    return {
      ok: false,
      error: describeServerStorageError(err),
      ...(isServerSyncAborted(err) ? { aborted: true } : {})
    };
  }
}

/**
 * 应用启动时（首次加载数据前）自动从已启用的团队服务器拉取并合并，失败则保留本地缓存并记录错误。
 * R01：快照期间若其他标签页退出了团队模式，旧任务既不得上传本地数据，也不得把旧配置写回。
 */
export async function syncServerStorageOnBoot(target: ServerStorageRepository = defaultRepo): Promise<void> {
  const config = await withSyncTargetBindingLock(() => target.getServerStorageConfig());
  if (!config?.enabled) return;
  const expected = { serverUrl: config.serverUrl, token: config.token };
  const outcome = await executeServerSync(config, {
    repo: target,
    beforeCommit: () => assertServerStorageActive(expected, target)
  });
  // 已被退出/切换连接的任务直接放弃，不能把失败或旧配置写回本地。
  if (!outcome.ok && outcome.aborted) return;
  try {
    await withSyncTargetBindingLock(async () => {
      const current = await target.getServerStorageConfig();
      if (!current?.enabled || current.serverUrl !== config.serverUrl || current.token !== config.token) return;
      if (outcome.ok) {
        await target.saveServerStorageConfig({
          ...current,
          lastStatus: 'success',
          lastSyncAt: outcome.at,
          lastError: '',
          lastRevision: outcome.revision
        });
      } else {
        await target.saveServerStorageConfig({ ...current, lastStatus: 'error', lastError: outcome.error });
      }
    });
  } catch {
    // 状态写入失败不应阻断应用启动
  }
}
