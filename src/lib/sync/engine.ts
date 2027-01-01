import type {
  GitCommitIdentity,
  GitFileInfo,
  GitOAuthProviderId,
  GitOAuthTokenGrant,
  GitProviderId,
  GitPutFilesRequest,
  GitPutFilesResponse,
  GitPutFileResponse,
  GitRepoInfo
} from '@shared/contracts';
import type { DeviceInfo, ServerStorageConfig, SyncConfig, SyncData, SyncLogEntry } from '@/types';
import { gitCommitIdentityForDevice } from '@/lib/git-commit-identity';
import { AsyncMutex, withCrossTabWriteLock } from '@/lib/lock';
import { uid } from '@/lib/utils';
import { repoInfoFromConfig } from './client';
import { decodeSyncEnvelope, encodeSyncData, parseSyncEnvelope, SyncCryptoError, utf8ToBase64 } from './crypto';
import { emptyMergeStats, mergeSyncData, stableStringify, type MergeStats } from './merge';
import { refreshOAuthTokenIfNeeded } from './oauth-token';
import { computeDataSignature, computeDeviceSignature } from './signature';
import { isSameSyncBinding } from './binding';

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
  putFiles?(args: GitPutFilesRequest): Promise<GitPutFilesResponse>;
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
  /**
   * 每个关键阶段核对当前持久化的同步绑定（仓库/令牌/创建时间）是否仍是发起任务时的会话。
   * 断开同步、重新绑定仓库或启用团队存储后，旧任务必须取消：不得写本地、不得上传、不得写回配置。
   */
  assertSessionActive?: () => Promise<void> | void;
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
  /**
   * 写入远端已经成功，但随后核对/读取本机数据失败时的说明。
   * 这属于“写后阶段”的问题，不能当作写入失败回滚本机同步设置（N11）。
   */
  postWriteWarning?: string;
};

export class SyncConflictError extends Error {
  code = 'CONFLICT';
  status?: number;
  constructor(message = '远端同步文件已被其他设备更新') {
    super(message);
    this.name = 'SyncConflictError';
  }
}

/** Git 同步会话在任务执行期间被断开/替换（或团队存储被启用）时抛出的取消错误。 */
export class SyncSessionAbortedError extends Error {
  code = 'SYNC_ABORTED';
  constructor(message = '同步连接已断开或已变更，本次同步已取消') {
    super(message);
    this.name = 'SyncSessionAbortedError';
  }
}

export function isSyncSessionAborted(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { code?: unknown }).code === 'SYNC_ABORTED';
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

/**
 * 业务内容签名：忽略 generatedAt、数组顺序与设备心跳 lastSeenAt，
 * 用于判断两份同步数据的业务内容是否一致（心跳刷新不应产生 pending 或触发再次上传）。
 */
export function syncDataContentSignature(data: SyncData): string {
  const aliases = data.itemAliases ?? {};
  const aliasKeys = Object.keys(aliases).sort();
  const suppressed = Array.from(new Set(data.suppressedMovementIds ?? [])).sort();
  const suppressedItems = Array.from(new Set(data.suppressedItemIds ?? [])).sort();
  const suppressedOperations = Array.from(new Set(data.suppressedOperationIds ?? [])).sort();
  const sourceKeySuppressed = Array.from(new Set(data.sourceKeySuppressedMovementIds ?? [])).sort();
  return stableStringify({
    items: [...data.items].sort(compareById),
    movements: [...data.movements].sort(compareById),
    operations: [...data.operations].sort(compareById),
    devices: computeDeviceSignature(data.devices),
    itemAliases: aliasKeys.map((key) => [key, aliases[key]]),
    suppressedMovementIds: suppressed,
    suppressedItemIds: suppressedItems,
    suppressedOperationIds: suppressedOperations,
    sourceKeySuppressedMovementIds: sourceKeySuppressed
  });
}

/** 仅比较库存、流水、单据与设备元数据（不含心跳）的业务内容。 */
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
 * Git 同步目标（首次绑定、同步提交）与团队服务器目标（首次启用）共用的短临界区互斥锁。
 * 只在“核对持久化配置 + 写入配置/提交状态”的本地阶段持有，不跨网络等待，
 * 避免慢网络把另一目标的绑定流程卡死；浏览器中通过 Web Locks 同时覆盖多个标签页。
 */
export const SYNC_TARGET_BINDING_LOCK = 'lanstock-sync-target-binding';
const syncTargetBindingMutex = new AsyncMutex();

export function withSyncTargetBindingLock<T>(fn: () => Promise<T>): Promise<T> {
  return syncTargetBindingMutex.run(() => withCrossTabWriteLock(SYNC_TARGET_BINDING_LOCK, fn));
}

export type GitSyncSessionTarget = {
  getSyncConfig(): Promise<SyncConfig | null>;
  getServerStorageConfig(): Promise<ServerStorageConfig | null>;
};

/**
 * 同步会话标识：仓库、令牌、创建时间或安全设置（加密开关/口令）任一变化
 * （或断开后配置为空）都视为新会话，迟到的旧任务不得覆盖新安全设置。
 */
export function gitSyncSessionKey(
  config:
    | Pick<
        SyncConfig,
        'provider' | 'repoId' | 'owner' | 'repo' | 'branch' | 'token' | 'createdAt' | 'encryption' | 'passphrase'
      >
    | null
    | undefined
): string | null {
  if (!config || !config.token || !config.repo) return null;
  return [
    config.provider,
    config.repoId ?? '',
    config.owner ?? '',
    config.repo,
    config.branch ?? '',
    config.token,
    config.createdAt ?? '',
    config.encryption ? 'encrypted' : 'plain',
    config.passphrase ?? ''
  ].join('\u0000');
}

/**
 * 核对 Git 同步会话仍然有效：未启用团队服务器存储，且当前持久化的同步绑定与发起任务时一致。
 * 供同步引擎在每个关键阶段（任务开始、读取远端后、写本地前、上传前、上传后）调用。
 */
export async function assertGitSyncSessionActive(target: GitSyncSessionTarget, expectedKey: string): Promise<void> {
  const [team, current] = await Promise.all([target.getServerStorageConfig(), target.getSyncConfig()]);
  if (team?.enabled) {
    throw new SyncSessionAbortedError('已启用团队服务器存储，本次 Git 同步已取消');
  }
  if (!current || gitSyncSessionKey(current) !== expectedKey) {
    throw new SyncSessionAbortedError('同步连接已断开或已变更，本次同步已取消');
  }
}

/**
 * N02：团队服务器连接已经生效时，清理尚未被撤销、仍属于本次 Git 绑定的冲突配置。
 * 只删除与 expectedKey 完全一致的 Git 配置，绝不改动团队配置或本机库存数据。
 */
export async function releaseConflictingGitBinding(
  repo: Pick<GitSyncTaskRepository, 'getServerStorageConfig' | 'getSyncConfig' | 'saveSyncConfig'>,
  expectedKey: string | null
): Promise<boolean> {
  if (!expectedKey) return false;
  return withSyncTargetBindingLock(async () => {
    const [team, current] = await Promise.all([repo.getServerStorageConfig(), repo.getSyncConfig()]);
    if (!team?.enabled) return false;
    if (!current || gitSyncSessionKey(current) !== expectedKey) return false;
    await repo.saveSyncConfig(null);
    return true;
  });
}

export function describeGitSyncError(err: unknown): string {
  if (err instanceof SyncCryptoError) return err.message;
  if (err instanceof Error) {
    if (/Failed to fetch|NetworkError|Load failed/i.test(err.message)) {
      return '网络连接失败，请检查网络后重试；Web / 桌面版请确认本地服务正在运行';
    }
    return err.message;
  }
  return '同步时发生未知错误';
}

export function summarizeGitSync(
  stats: {
    itemsAdded: number;
    itemsUpdated: number;
    movementsAdded: number;
    operationsAdded: number;
    corrections: number;
  },
  remoteExisted: boolean
): string {
  if (!remoteExisted) return '已创建远端同步文件，并将本机数据上传到私有仓库';
  const parts: string[] = [];
  if (stats.itemsAdded > 0) parts.push(`新增 ${stats.itemsAdded} 个物料`);
  if (stats.itemsUpdated > 0) parts.push(`更新 ${stats.itemsUpdated} 项物料`);
  if (stats.movementsAdded > 0) parts.push(`${stats.movementsAdded} 条流水`);
  if (stats.operationsAdded > 0) parts.push(`${stats.operationsAdded} 张单据`);
  if (stats.corrections > 0) parts.push(`自动校正 ${stats.corrections} 项离线并发超卖`);
  return parts.length > 0 ? `已合并：${parts.join('、')}` : '本机与云端已是最新，已更新设备心跳';
}

/**
 * 执行一次双向同步：
 * 1. 核对会话 → 读取远端（没有则视为首次同步），用同步口令解密。
 * 2. 加锁：再次核对话后重新读取本地最新数据 → 合并 → 写回本地（推拉一致）。
 * 3. 上传前再次核对话，将合并后的数据打包（可选 AES-256-GCM 加密）并写回远端；冲突时重读重试。
 * 4. 上传成功后核对本机数据；此阶段的读取失败只返回 pending 与警示，不否定已成功的上传。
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
  let lastSuccess: {
    merged: SyncData;
    stats: MergeStats;
    at: string;
    version: string | null;
    revision: string | null;
    remoteExisted: boolean;
    uploadedSignature: string;
  } | null = null;

  const assertActive = async (): Promise<void> => {
    await deps.assertSessionActive?.();
  };
  const fallbackToLastSuccess = (warning?: string): SyncRunResult | null => {
    if (!lastSuccess) return null;
    return {
      ...lastSuccess,
      pushed: true,
      pending: true,
      ...(warning ? { postWriteWarning: warning } : {})
    };
  };

  for (let attempt = 0; attempt < SYNC_RETRY_LIMIT; attempt++) {
    try {
      // 任务开始：连接已断开/切换或已启用团队存储时直接取消，不发起任何远端请求。
      await assertActive();
      const file = await deps.git.getFile({
        provider: options.repo.provider,
        token: options.token,
        repo: options.repo,
        path
      });
      remoteExisted = file.exists;
      // 读取远端后：等待响应期间可能已断开/切换，绝不能用旧口令继续解密并覆盖本地或上传。
      await assertActive();

      let remoteData: SyncData | null = null;
      if (file.exists) {
        if (!file.content) {
          throw new Error('远端同步文件为空，已停止同步以保护数据');
        }
      const envelope = parseSyncEnvelope(file.content);
        // 一旦本轮已用新口令上传成功，后续冲突重试读到的是“我们刚写入”的远端内容；
        // 此时必须优先用新口令解密，不能继续拿旧口令触发误导性的 WRONG_PASSPHRASE。
        remoteData = await decodeSyncEnvelope(
          envelope,
          lastSuccess ? options.passphrase : options.decodePassphrase ?? options.passphrase
        );
      }

      const step = await deps.withLock(async () => {
        // 写入本地前（取锁后）再次核对；断开后旧任务不得把合并结果写回本地。
        await assertActive();
        const nowIso = nowFn().toISOString();
        const baseLocal = await deps.loadLocal();
        const local = touchDevice(baseLocal, deps.device, nowIso);
        const result = remoteData
          ? mergeSyncData(local, remoteData)
          : { merged: local, stats: emptyMergeStats() };
        const merged: SyncData = { ...result.merged, generatedAt: nowIso };
        return { merged, stats: result.stats, nowIso, baseLocal };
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

      // 上传前最后一次核对；会话已变更时不得再把数据提交到远端。
      await assertActive();

      let put: GitPutFileResponse;
      try {
        put = await deps.git.putFile({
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
      } catch (err) {
        totalStats = addStats(totalStats, step.stats);
        lastMerged = step.merged;
        lastError = err;
        if (isSyncSessionAborted(err)) throw err;
        if (isConflictError(err) && attempt < SYNC_RETRY_LIMIT - 1) {
          // 远端在此期间被其他设备更新：重读并再次合并
          continue;
        }
        // 之前已经成功上传过时，本次重试失败不否定已成功的上传结果
        const fallback = fallbackToLastSuccess(`后续同步失败：${describeGitSyncError(err)}`);
        if (fallback) return fallback;
        throw err;
      }

      // —— 以下进入“写入已成功”阶段：任何失败都不得再被当作写入失败回滚设置/数据 ——
      totalStats = addStats(totalStats, step.stats);
      lastMerged = step.merged;
      lastVersion = put.version;
      lastRevision = put.revision;
      lastError = null;
      const uploadedSignature = computeDataSignature(step.merged.items, step.merged.movements, step.merged.operations);
      lastSuccess = {
        merged: step.merged,
        stats: totalStats,
        at: step.nowIso,
        version: lastVersion,
        revision: lastRevision,
        remoteExisted,
        uploadedSignature
      };

      // R08：上传等待期间本机可能又发生入库/出库。以“已上传的快照”为基线重新读取本地，
      // 若发现新改动则继续下一轮合并上传；重试次数用尽时保留 pending 让界面继续显示未同步。
      let pending = false;
      let postWriteError: string | null = null;
      try {
        await assertActive();
        await deps.withLock(async () => {
          await assertActive();
          const latestLocal = await deps.loadLocal();
          if (!sameSyncDataContent(latestLocal, step.baseLocal)) {
            // 上传期间本机又有新写入：绝不能拿刚上传的旧合并结果覆盖它们，
            // 保留最新本地数据并进入下一轮合并；远端成功结果可作为下一轮输入。
            pending = true;
            return;
          }
          // 只有远端推送成功且本机没有并发写入时才落盘合并结果，
          // 409 冲突重试不会把未确认的中间合成校正写入本地。
          await deps.applyMerged(step.merged);
          pending = false;
        });
      } catch (err) {
        if (isSyncSessionAborted(err)) throw err;
        // 写后读取失败：远端已经写入成功，返回 pending 交由界面在稍后重试，
        // 绝不能把这种情况抛成“同步失败”导致本机仍保留旧口令/旧加密设置。
        pending = true;
        postWriteError = describeGitSyncError(err);
      }
      if (pending && !postWriteError && attempt < SYNC_RETRY_LIMIT - 1) {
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
        uploadedSignature,
        ...(postWriteError ? { postWriteWarning: `上传成功，但随后核对本机数据失败：${postWriteError}` } : {})
      };
    } catch (err) {
      if (isSyncSessionAborted(err)) throw err;
      lastError = err;
      if (lastSuccess) {
        // 之前已有成功上传：后续尝试在读取/合并阶段失败时保留成功结果（N11）
        return fallbackToLastSuccess(`上传已成功，但后续同步步骤失败：${describeGitSyncError(err)}`)!;
      }
      if (!isConflictError(err) || attempt === SYNC_RETRY_LIMIT - 1) throw err;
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

/* --------------------------- 高层 Git 同步任务（界面上下文复用） --------------------------- */

export type GitSyncOverrides = {
  encryption?: boolean;
  passphrase?: string;
  decodePassphrase?: string;
  /** 依次尝试的远端口令候选：本机旧口令失败时可用用户刚输入的新口令读取其他设备已更新的远端。 */
  decodePassphrases?: string[];
};

export type GitSyncTaskRepository = {
  getServerStorageConfig(): Promise<ServerStorageConfig | null>;
  getSyncConfig(): Promise<SyncConfig | null>;
  saveSyncConfig(config: SyncConfig | null): Promise<void>;
  appendSyncLog(entry: SyncLogEntry): Promise<void>;
  getDeviceInfo(): Promise<DeviceInfo>;
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
  loadSyncData(): Promise<SyncData>;
  applyMergedUnlocked(data: SyncData): Promise<void>;
};

export type RunGitSyncTaskDeps = {
  repo: GitSyncTaskRepository;
  git: GitSyncClient;
  overrides?: GitSyncOverrides;
  refresh?: () => Promise<unknown>;
  oauthRefresh?: (provider: GitOAuthProviderId, refreshToken: string, clientId?: string) => Promise<GitOAuthTokenGrant>;
  /** 会话标识解析/更新（用于界面层判断运行中的旧任务是否仍属于当前绑定）。 */
  onSessionKey?: (key: string | null) => void;
  /** 会话核对通过、即将开始网络同步时调用。 */
  onStart?: () => void;
  /** 成功结果与本机同步配置/日志均已持久化后调用。 */
  onSynced?: (result: SyncRunResult) => void;
  now?: () => Date;
};

export type GitSyncTaskOutcome = {
  ok: boolean;
  error?: string;
  summary?: string;
  /** 连接已断开、被其他目标替代或团队存储已启用，任务被取消（不应写回配置/日志）。 */
  aborted?: boolean;
  /** 写入已成功但本机后续刷新失败等非致命提示。 */
  warning?: string;
  result?: SyncRunResult;
  /** 本次同步是否使用了界面传入的安全设置覆盖（加密开关/口令）。 */
  usedOverrides?: boolean;
};

/**
 * 完整的 Git 同步任务：
 * - 任务开始、读取远端后、写本地前、上传前、上传后均核对持久化会话绑定；
 * - 修改口令/加密的 overrides 只在远端写入成功后才随成功配置一起落盘（N11）；
 * - 断开/切换后旧任务不写配置、不写日志、不刷新界面状态（N01）；
 * - 成功配置与日志写入和“断开/绑定”提交共用短互斥锁，避免写回已清空/新绑定配置。
 */
export async function runGitSyncTask(deps: RunGitSyncTaskDeps): Promise<GitSyncTaskOutcome> {
  const { repo, git, overrides } = deps;
  const nowFn = deps.now ?? (() => new Date());
  let base: SyncConfig | null = null;
  let expectedKey: string | null = null;
  let started = false;

  const assertActive = async (): Promise<void> => {
    if (!expectedKey) throw new SyncSessionAbortedError();
    await assertGitSyncSessionActive(repo, expectedKey);
  };

  try {
    // 每次都读取最新持久化配置，不依赖可能过期的闭包状态。
    const serverStorageNow = await repo.getServerStorageConfig();
    if (serverStorageNow?.enabled) {
      deps.onSessionKey?.(null);
      return {
        ok: false,
        aborted: true,
        error: '已启用团队服务器存储，Git 多端同步已停用；请先在「团队服务器」页退出服务器模式'
      };
    }
    base = await repo.getSyncConfig();
    if (!base || !base.token || !base.repo) {
      deps.onSessionKey?.(null);
      return { ok: false, aborted: true, error: '尚未连接同步仓库，请先完成授权与仓库绑定' };
    }
    expectedKey = gitSyncSessionKey(base);
    const expectedOAuthBinding = base;
    deps.onSessionKey?.(expectedKey);

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new Error('当前设备处于离线状态，恢复网络后再同步');
    }

    // 任务开始时核对一次持久化绑定，并通知界面层开始同步。
    await assertActive();
    if (!started) {
      started = true;
      deps.onStart?.();
    }

    const refreshed = await refreshOAuthTokenIfNeeded(base, {
      loadConfig: () => repo.getSyncConfig(),
      now: () => nowFn().getTime(),
      refresh:
        deps.oauthRefresh ??
        (async () => {
          throw new Error('当前环境不支持刷新 GitHub 访问令牌');
        }),
      save: async (config) => {
        // 只有当前持久化绑定仍是本次会话且未启用团队存储时，才允许保存续期后的令牌，
        // 避免刷新令牌的网络等待期间断开/切换后被旧任务写回旧配置。
        return withSyncTargetBindingLock(async () => {
          const [team, current] = await Promise.all([repo.getServerStorageConfig(), repo.getSyncConfig()]);
          if (team?.enabled) throw new SyncSessionAbortedError('已启用团队服务器存储，已取消令牌续期');
          // 续期 RTT 期间另一标签修改口令/加密设置时，令牌已在服务端轮换生效；
          // 仅校验仓库绑定身份未变，并把新令牌写入最新配置，避免静默丢失新 refreshToken。
          if (!current || !isSameSyncBinding(current, expectedOAuthBinding)) {
            throw new SyncSessionAbortedError('同步连接已变更，已取消令牌续期');
          }
          const savedConfig: SyncConfig = {
            ...current,
            token: config.token,
            refreshToken: config.refreshToken,
            tokenExpiresAt: config.tokenExpiresAt,
            refreshTokenExpiresAt: config.refreshTokenExpiresAt
          };
          await repo.saveSyncConfig(savedConfig);
          // 同步返回的续期结果继续沿用并发修改后的最新安全设置，后续步骤不会因旧口令被误判为断开。
          config.encryption = current.encryption;
          config.passphrase = current.passphrase;
          return true;
        });
      }
    });
    base = refreshed.config;
    if (refreshed.refreshed) {
      expectedKey = gitSyncSessionKey(base);
      deps.onSessionKey?.(expectedKey);
    }

    const effective: SyncConfig = {
      ...base,
      encryption: overrides?.encryption !== undefined ? overrides.encryption : base.encryption,
      passphrase: overrides?.passphrase !== undefined ? overrides.passphrase : base.passphrase
    };
    const device = await repo.getDeviceInfo();
    const decodeCandidates: Array<string | undefined> = [];
    for (const candidate of [
      ...(overrides?.decodePassphrases ?? []),
      overrides?.decodePassphrase,
      base.encryption ? base.passphrase : undefined
    ]) {
      if (candidate === undefined || decodeCandidates.includes(candidate)) continue;
      decodeCandidates.push(candidate);
    }
    const attempts: Array<string | undefined> = decodeCandidates.length > 0 ? decodeCandidates : [undefined];
    let result: SyncRunResult | null = null;
    let lastDecodeError: unknown = null;
    for (let index = 0; index < attempts.length; index += 1) {
      try {
        result = await runSync(
          {
            repo: repoInfoFromConfig(effective),
            token: effective.token,
            encryption: effective.encryption,
            passphrase: effective.passphrase,
            decodePassphrase: attempts[index]
          },
          {
            git,
            withLock: (fn) => repo.runExclusive(fn),
            loadLocal: () => repo.loadSyncData(),
            applyMerged: (data) => repo.applyMergedUnlocked(data),
            device,
            now: deps.now,
            assertSessionActive: assertActive
          }
        );
        lastDecodeError = null;
        break;
      } catch (err) {
        lastDecodeError = err;
        const wrongPassphrase =
          err instanceof SyncCryptoError &&
          (err.code === 'WRONG_PASSPHRASE' || err.code === 'PASSPHRASE_REQUIRED');
        if (!wrongPassphrase || index === attempts.length - 1) throw err;
      }
    }
    if (!result) throw lastDecodeError ?? new Error('同步未能完成');

    // 返回成功后、落盘配置前再做一次会话核对：断开后不得恢复配置/日志/刷新状态。
    await assertActive();
    const summary = result.pending
      ? `${summarizeGitSync(result.stats, result.remoteExisted)}（上传期间本机又有新改动，稍后会继续同步）`
      : summarizeGitSync(result.stats, result.remoteExisted);
    let committed = false;
    await withSyncTargetBindingLock(async () => {
      await assertActive();
      const current = await repo.getSyncConfig();
      if (!current || gitSyncSessionKey(current) !== expectedKey) {
        throw new SyncSessionAbortedError();
      }
      // 写回时基于最新持久化配置，只更新本次同步的安全设置（overrides）与结果字段，
      // 保留其他标签页并发修改的 autoSync 等设置。
      const updated: SyncConfig = {
        ...current,
        ...(overrides?.encryption !== undefined ? { encryption: effective.encryption } : {}),
        ...(overrides?.passphrase !== undefined ? { passphrase: effective.passphrase } : {}),
        lastSyncAt: result.at,
        lastStatus: 'success',
        lastError: '',
        lastMessage: summary,
        lastSummary: summary,
        lastRemoteVersion: result.version,
        lastRemoteRevision: result.revision
      };
      await repo.saveSyncConfig(updated);
      // 本任务自身成功更新安全设置后，后续阶段以新配置作为会话基线；
      // 其他仍持有旧口令会话标识的迟到任务会在核对时被取消。
      const committedKey = gitSyncSessionKey(updated);
      if (committedKey) {
        expectedKey = committedKey;
        deps.onSessionKey?.(committedKey);
      }
      committed = true;
      try {
        await repo.appendSyncLog({
          id: uid('log'),
          at: result.at,
          status: 'success',
          direction: result.remoteExisted ? '双向合并' : '初始化云端',
          message: summary,
          stats: {
            itemsAdded: result.stats.itemsAdded,
            itemsUpdated: result.stats.itemsUpdated,
            movementsAdded: result.stats.movementsAdded,
            operationsAdded: result.stats.operationsAdded,
            pulled: result.remoteExisted,
            pushed: result.pushed
          }
        });
      } catch {
        // 日志写入失败不影响已成功的同步与本机配置收敛
      }
    });

    // 配置/日志落盘后再核对一次：若提交等待期间被断开/替代，不得再刷新界面状态或提示成功。
    await assertActive();
    if (committed) {
      try {
        deps.onSynced?.(result);
      } catch {
        // 界面回调异常不影响已落盘的同步结果
      }
    }
    let warning: string | undefined = result.postWriteWarning;
    try {
      await deps.refresh?.();
    } catch (err) {
      // N11：写入远端与保存本机新设置都已成功，刷新界面失败不能回滚配置。
      warning = warning ?? `本机数据已保存，但刷新界面失败：${describeGitSyncError(err)}`;
    }
    return {
      ok: true,
      summary,
      result,
      usedOverrides: Boolean(overrides),
      ...(warning ? { warning } : {})
    };
  } catch (err) {
    const aborted = isSyncSessionAborted(err);
    const message = describeGitSyncError(err);
    if (!aborted && base && expectedKey) {
      // 失败状态只写回仍然属于本次会话的配置；已断开、重新绑定或启用团队存储时绝不覆盖。
      try {
        await withSyncTargetBindingLock(async () => {
          const current = await repo.getSyncConfig();
          if (!current || gitSyncSessionKey(current) !== expectedKey) return;
          const stored: SyncConfig = {
            ...current,
            lastStatus: 'error',
            lastError: message,
            lastMessage: message
          };
          await repo.saveSyncConfig(stored);
          try {
            await repo.appendSyncLog({
              id: uid('log'),
              at: nowFn().toISOString(),
              status: 'error',
              direction: '同步失败',
              message
            });
          } catch {
            // 日志写入失败不覆盖原始错误
          }
        });
        try {
          await deps.refresh?.();
        } catch {
          // 状态刷新失败不覆盖原始错误
        }
      } catch {
        // 状态写入失败不覆盖原始错误
      }
    }
    return { ok: false, error: message, aborted };
  }
}
