import type {
  GitCommitIdentity,
  GitFileInfo,
  GitProviderId,
  GitPutFileResponse,
  GitRepoInfo
} from '@shared/contracts';
import type { DeviceInfo, SyncData } from '@/types';
import { gitCommitIdentityForDevice } from '@/lib/git-commit-identity';
import { decodeSyncEnvelope, encodeSyncData, parseSyncEnvelope, utf8ToBase64 } from './crypto';
import { emptyMergeStats, mergeSyncData, stableStringify, type MergeStats } from './merge';
import { computeDataSignature } from './signature';

export const SYNC_FILE_PATH = 'lanstock-sync.json';
export const SYNC_RETRY_LIMIT = 3;

export type GitSyncClient = {
  getFile(args: { provider: GitProviderId; token: string; repo: GitRepoInfo; path: string }): Promise<GitFileInfo>;
  putFile(args: {
    provider: GitProviderId;
    token: string;
    repo: GitRepoInfo;
    path: string;
    message: string;
    contentBase64: string;
    version?: string | null;
    revision?: string | null;
    identity?: GitCommitIdentity;
  }): Promise<GitPutFileResponse>;
};

export type SyncRunDeps = {
  git: GitSyncClient;
  /** 与库存写操作共用的一把互斥锁：保证“读取本地 → 合并 → 落库”期间不被本地入库/出库插入。 */
  withLock: <T>(fn: () => Promise<T>) => Promise<T>;
  loadLocal: () => Promise<SyncData>;
  applyMerged: (data: SyncData) => Promise<void>;
  device: DeviceInfo;
  /** 测试时可注入固定时间 */
  now?: () => Date;
};

export type SyncRunOptions = {
  repo: GitRepoInfo;
  token: string;
  encryption: boolean;
  passphrase: string;
  /** 读取远端旧数据时使用的口令；修改同步口令时与 passphrase 不同。 */
  decodePassphrase?: string;
  path?: string;
};

export type SyncRunResult = {
  merged: SyncData;
  stats: MergeStats;
  pushed: boolean;
  remoteExisted: boolean;
  version: string | null;
  revision: string | null;
  at: string;
  /**
   * 上传成功后再次核对本地数据：若上传等待期间本机又有写入且重试次数已用尽，
   * 返回时这些改动尚未包含在已推送的快照中（界面不得把它记为已同步）。
   */
  pending: boolean;
  /** 最后一次成功上传的合并快照对应的界面数据签名（不含 generatedAt 与设备心跳时钟）。 */
  uploadedSignature: string;
};

export class SyncConflictError extends Error {
  code = 'CONFLICT';
  status?: number;
  constructor(message = '远端同步文件已被其他设备更新') {
    super(message);
    this.name = 'SyncConflictError';
  }
}

function isConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; status?: number };
  return e.code === 'CONFLICT' || e.status === 409 || e.status === 412;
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

function compareById<T extends { id: string }>(a: T, b: T): number {
  return a.id.localeCompare(b.id);
}

/** 业务内容签名：忽略 generatedAt 与数组顺序，用于判断两份同步数据是否一致。 */
export function syncDataContentSignature(data: SyncData): string {
  return stableStringify({
    items: [...data.items].sort(compareById),
    movements: [...data.movements].sort(compareById),
    operations: [...data.operations].sort(compareById),
    devices: [...data.devices].sort(compareById)
  });
}

/** 仅比较库存、流水、单据与设备记录的业务内容。 */
export function sameSyncDataContent(a: SyncData, b: SyncData): boolean {
  return syncDataContentSignature(a) === syncDataContentSignature(b);
}

/** 将本机设备心跳写入同步数据（同一设备只保留一条）。 */
export function touchDevice(data: SyncData, device: DeviceInfo, nowIso: string): SyncData {
  const existing = data.devices.find((d) => d.id === device.id);
  const record: DeviceInfo = existing
    ? { ...existing, name: device.name || existing.name, lastSeenAt: nowIso }
    : { id: device.id, name: device.name || '未命名设备', createdAt: nowIso, lastSeenAt: nowIso };
  return {
    ...data,
    devices: [...data.devices.filter((d) => d.id !== device.id), record].sort((a, b) => a.id.localeCompare(b.id))
  };
}

/**
 * 执行一次双向同步：
 * 1. 读取远端（没有则视为首次同步），用同步口令解密。
 * 2. 加锁：重新读取本地最新数据 → 合并 → 写回本地（推拉一致）。
 * 3. 将合并后的数据打包（可选 AES-256-GCM 加密）并写回远端；冲突时重读重试。
 */
export async function runSync(options: SyncRunOptions, deps: SyncRunDeps): Promise<SyncRunResult> {
  const path = options.path || SYNC_FILE_PATH;
  const nowFn = deps.now ?? (() => new Date());
  let totalStats = emptyMergeStats();
  let lastMerged: SyncData | null = null;
  let lastVersion: string | null = null;
  let lastRevision: string | null = null;
  let remoteExisted = false;
  let lastError: unknown = null;

  for (let attempt = 0; attempt < SYNC_RETRY_LIMIT; attempt++) {
    const file = await deps.git.getFile({
      provider: options.repo.provider,
      token: options.token,
      repo: options.repo,
      path
    });
    remoteExisted = file.exists;

    let remoteData: SyncData | null = null;
    if (file.exists) {
      if (!file.content) {
        throw new Error('远端同步文件为空，已停止同步以保护数据');
      }
      const envelope = parseSyncEnvelope(file.content);
      remoteData = await decodeSyncEnvelope(envelope, options.decodePassphrase ?? options.passphrase);
    }

    const step = await deps.withLock(async () => {
      const nowIso = nowFn().toISOString();
      const local = touchDevice(await deps.loadLocal(), deps.device, nowIso);
      const result = remoteData
        ? mergeSyncData(local, remoteData)
        : { merged: local, stats: emptyMergeStats() };
      const merged: SyncData = { ...result.merged, generatedAt: nowIso };
      await deps.applyMerged(merged);
      return { merged, stats: result.stats, nowIso };
    });

    const envelope = await encodeSyncData(
      { ...step.merged, generatedAt: step.nowIso },
      {
        encrypted: options.encryption,
        passphrase: options.passphrase,
        deviceId: deps.device.id,
        updatedAt: step.nowIso
      }
    );
    const text = JSON.stringify(envelope, null, options.encryption ? 0 : 2);
    const contentBase64 = utf8ToBase64(text);
    const deviceLabel = deps.device.name || 'LanStock 设备';
    const message = remoteExisted
      ? `sync: merge from ${deviceLabel} (${step.nowIso.slice(0, 16).replace('T', ' ')} UTC)`
      : `sync: initialize from ${deviceLabel}`;

    try {
      const put = await deps.git.putFile({
        provider: options.repo.provider,
        token: options.token,
        repo: options.repo,
        path,
        message,
        contentBase64,
        version: file.version,
        revision: file.revision,
        identity: gitCommitIdentityForDevice(deps.device)
      });
      totalStats = addStats(totalStats, step.stats);
      lastMerged = step.merged;
      lastVersion = put.version;
      lastRevision = put.revision;
      lastError = null;
      // R08：上传等待期间本机可能又发生入库/出库。以“已上传的快照”为基线重新读取本地，
      // 若发现新改动则继续下一轮合并上传；重试次数用尽时保留 pending 让界面继续显示未同步。
      const latestLocal = await deps.withLock(() => deps.loadLocal());
      const pending = !sameSyncDataContent(latestLocal, step.merged);
      if (pending && attempt < SYNC_RETRY_LIMIT - 1) {
        continue;
      }
      return {
        merged: step.merged,
        stats: totalStats,
        pushed: true,
        remoteExisted,
        version: lastVersion,
        revision: lastRevision,
        at: step.nowIso,
        pending,
        uploadedSignature: computeDataSignature(step.merged.items, step.merged.movements, step.merged.operations)
      };
    } catch (err) {
      totalStats = addStats(totalStats, step.stats);
      lastMerged = step.merged;
      lastError = err;
      if (!isConflictError(err) || attempt === SYNC_RETRY_LIMIT - 1) throw err;
      // 远端在此期间被其他设备更新：重读并再次合并
    }
  }

  // 理论上不可达；保留类型收口
  if (lastError) throw lastError;
  if (!lastMerged) throw new Error('同步未能完成');
  return {
    merged: lastMerged,
    stats: totalStats,
    pushed: false,
    remoteExisted,
    version: lastVersion,
    revision: lastRevision,
    at: nowFn().toISOString(),
    pending: false,
    uploadedSignature: computeDataSignature(lastMerged.items, lastMerged.movements, lastMerged.operations)
  };
}
