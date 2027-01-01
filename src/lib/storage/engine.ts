import type { ServerStorageGetResponse, ServerStoragePutResponse } from '@shared/contracts';
import type { DeviceInfo, ServerStorageConfig, SyncConfig, SyncData } from '@/types';
import { validateSyncData } from '@/lib/sync/crypto';
import { sameSyncDataContent, syncDataContentSignature, touchDevice } from '@/lib/sync/engine';
import { emptyMergeStats, mergeSyncData, type MergeStats } from '@/lib/sync/merge';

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
  /**
   * 首次连接使用：只在内存中计算并上传合并快照，不写入共享本地库；
   * 调用方在目标互斥锁内确认没有其他目标后再原子提交本地数据与团队配置。
   */
  deferApply?: boolean;
  /**
   * 提交前确认当前会话仍然有效（仍启用团队服务器且连接标识一致）。
   * 旧任务在退出/切换团队模式后必须被拒绝，不得继续上传或替换本地数据。
   */
  assertSessionActive?: () => Promise<void> | void;
};

export type ServerSyncResult = {
  merged: SyncData;
  stats: MergeStats;
  pushed: boolean;
  remoteExisted: boolean;
  revision: string | null;
  at: string;
  /** 提交成功后本机又有新写入（上传快照未包含），调用方应继续保持 dirty 并安排再次同步。 */
  pending: boolean;
};

export type ServerPullResult = {
  merged: SyncData | null;
  changed: boolean;
  remoteExisted: boolean;
  revision: string | null;
  updatedAt: string | null;
  at: string;
  /**
   * 合并后的本机数据是否包含服务器快照尚未保存的本地改动。
   * 为 true 时不得把合并结果记为“已保存/已上传”基线，必须安排推送。
   */
  pending: boolean;
};

export class ServerSyncAbortedError extends Error {
  code = 'SYNC_ABORTED';
  constructor(message = '团队服务器连接已变更或已退出，本次同步已取消') {
    super(message);
    this.name = 'ServerSyncAbortedError';
  }
}

export function isServerSyncAborted(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { code?: unknown }).code === 'SYNC_ABORTED';
}

export type SyncTargetConfigReader = {
  getSyncConfig(): Promise<SyncConfig | null>;
  getServerStorageConfig(): Promise<ServerStorageConfig | null>;
};

/**
 * N02：首次启用团队服务器前的跨目标核对。
 * 以“当时生效的持久化配置”为准：只要 Git 多端同步已绑定，或团队存储已经启用，
 * 就取消本次团队连接，避免两个目标同时成功并把 Git 私有数据上传到团队端。
 */
export async function assertTeamServerConnectAllowed(target: SyncTargetConfigReader): Promise<void> {
  const [git, team] = await Promise.all([target.getSyncConfig(), target.getServerStorageConfig()]);
  if (git?.token && git.repo) {
    throw new ServerSyncAbortedError('当前已连接 Git 多端同步，已取消启用团队服务器；请先在「多端同步」页断开连接后再启用');
  }
  if (team?.enabled) {
    throw new ServerSyncAbortedError('团队服务器存储已启用，本次连接已取消');
  }
}

/** 客户端对服务器返回数据的结构与字段检查（与 Git 同步共用同一套校验，防止损坏数据落库）。 */
export function isSyncDataShape(value: unknown): value is SyncData {
  try {
    validateSyncData(value);
    return true;
  } catch {
    return false;
  }
}

function remoteSyncData(response: ServerStorageGetResponse): SyncData | null {
  if (!response.exists) return null;
  if (!isSyncDataShape(response.data)) {
    throw new Error('团队服务器返回的库存数据格式无法识别，已停止同步');
  }
  return response.data;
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

export type ServerPullStateDecision = {
  /** 界面层应记录的“已保存到服务器”的本地数据签名。 */
  baseline: string | null;
  /** 是否仍有未上传的本地改动需要继续推送。 */
  needsPush: boolean;
};

/**
 * R09：只读拉取后决定界面层的 saved/dirty 状态。
 * 合并快照包含尚未上传的本地改动（pending）或最新本地签名与合并结果不一致时，
 * 都不能把合并结果记为已保存基线，并应安排推送。
 */
export function resolveServerPullState(params: {
  pending: boolean;
  currentBaseline: string | null;
  latestLocalSignature: string | null;
  mergedSignature: string;
}): ServerPullStateDecision {
  if (params.pending) {
    return { baseline: params.currentBaseline, needsPush: true };
  }
  return {
    baseline: params.mergedSignature,
    needsPush: params.latestLocalSignature !== null && params.latestLocalSignature !== params.mergedSignature
  };
}

/**
 * 团队服务器模式的一次完整同步：
 * 1. 读取服务器快照；
 * 2. 加锁读取本地数据，与服务器数据合并（与 Git 同步相同的并集 / HLC / 补负校正规则）；
 * 3. 以读取到的服务器修订号为基准提交合并后的完整快照，提交成功后再加锁落盘本地（除非 deferApply）；
 *    若修订号已被其他设备更新，
 *    重新读取并合并，最多重试 SERVER_SYNC_RETRY_LIMIT 次。
 *
 * 推送失败不落盘合并结果，避免中间合成校正/未确认快照留在本地；下次同步会继续尝试。
 */
export async function runServerSync(deps: ServerSyncDeps): Promise<ServerSyncResult> {
  const nowFn = deps.now ?? (() => new Date());
  let totalStats = emptyMergeStats();
  let lastError: unknown = null;
  const assertActive = async (): Promise<void> => {
    await deps.assertSessionActive?.();
  };

  for (let attempt = 0; attempt < SERVER_SYNC_RETRY_LIMIT; attempt++) {
    await assertActive();
    const remote = await deps.transport.getSnapshot();
    await assertActive();
    const remoteData = remoteSyncData(remote);

    const step = await deps.withLock(async () => {
      await assertActive();
      const nowIso = nowFn().toISOString();
      const baseLocal = await deps.loadLocal();
      const local = touchDevice(baseLocal, deps.device, nowIso);
      const result = remoteData ? mergeSyncData(local, remoteData) : { merged: local, stats: emptyMergeStats() };
      const merged: SyncData = { ...result.merged, generatedAt: nowIso };
      return { merged, stats: result.stats, nowIso, baseLocal };
    });
    totalStats = addStats(totalStats, step.stats);

    try {
      // 提交前最后一次核对：退出团队模式/切换连接后的旧任务不得继续上传。
      await assertActive();
      const put = await deps.transport.putSnapshot(remote.revision, step.merged);
      // 上传等待期间退出/切换连接时，旧任务不得把结果继续当作成功写回配置。
      await assertActive();
      // 只有远端提交成功后才落盘本地合并结果；若提交期间本机又有新数据，
      // 不能拿旧合并覆盖它们，保留 pending 交给后续同步继续推送。
      const pending = await deps.withLock(async () => {
        await assertActive();
        const latestLocal = await deps.loadLocal();
        if (deps.deferApply) return false;
        if (!sameSyncDataContent(latestLocal, step.baseLocal)) return true;
        try {
          await deps.applyMerged(step.merged);
          return false;
        } catch {
          // 远端已提交成功，本地落盘失败不能当作远端失败；保留 pending 让下次同步恢复。
          return true;
        }
      });
      return {
        merged: step.merged,
        stats: totalStats,
        pushed: true,
        remoteExisted: remote.exists,
        revision: put.revision,
        at: step.nowIso,
        pending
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
  await deps.assertSessionActive?.();
  const remote = await deps.transport.getSnapshot();
  await deps.assertSessionActive?.();
  const remoteData = remoteSyncData(remote);
  if (!remote.exists || !remoteData) {
    return {
      merged: null,
      changed: false,
      remoteExisted: false,
      revision: remote.revision,
      updatedAt: remote.updatedAt,
      at: nowFn().toISOString(),
      pending: false
    };
  }
  const at = nowFn().toISOString();
  const step = await deps.withLock(async () => {
    await deps.assertSessionActive?.();
    const local = await deps.loadLocal();
    const result = mergeSyncData(local, remoteData);
    const merged: SyncData = { ...result.merged, generatedAt: at };
    const changed = syncDataContentSignature(local) !== syncDataContentSignature(merged);
    if (changed) {
      await deps.assertSessionActive?.();
      await deps.applyMerged(merged);
    }
    return { merged, changed };
  });
  // R09：合并结果若含有服务器快照没有的本地改动，则它只是本地缓存，绝非“已保存”。
  const pending = syncDataContentSignature(step.merged) !== syncDataContentSignature(remoteData);
  return {
    merged: step.merged,
    changed: step.changed,
    remoteExisted: true,
    revision: remote.revision,
    updatedAt: remote.updatedAt,
    at,
    pending
  };
}
