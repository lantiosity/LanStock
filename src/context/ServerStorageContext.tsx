import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import type { ServerStorageConfig } from '@/types';
import { mergeSyncData, type MergeStats } from '@/lib/sync/merge';
import { repo } from '@/db/repository';
import { computeDataSignature } from '@/lib/sync/signature';
import {
  assertRuntimeAllowsServerUrl,
  getServerStorageSnapshot,
  getServerStorageStatus,
  normalizeServerBaseUrl
} from '@/lib/storage/client';
import {
  assertTeamServerConnectAllowed,
  resolveServerPullState,
  ServerSyncAbortedError
} from '@/lib/storage/engine';
import { withSyncTargetBindingLock } from '@/lib/sync/engine';
import {
  assertServerStorageActive,
  describeServerStorageError,
  executeServerPull,
  executeServerReload,
  executeServerSync
} from '@/lib/storage/service';
import { useApp } from './AppContext';

export type ConnectServerInput = {
  serverUrl: string;
  token: string;
};

export type ServerActionResult = {
  ok: boolean;
  error?: string;
  summary?: string;
  remoteExisted?: boolean;
  stats?: MergeStats;
};

type ServerStorageContextValue = {
  enabled: boolean;
  syncing: boolean;
  connect: (input: ConnectServerInput) => Promise<ServerActionResult>;
  disconnect: () => Promise<void>;
  syncNow: (opts?: { quiet?: boolean }) => Promise<ServerActionResult>;
  reloadFromServer: () => Promise<ServerActionResult>;
};

const ServerStorageContext = createContext<ServerStorageContextValue | null>(null);

function signatureOfData(data: {
  items: Parameters<typeof computeDataSignature>[0];
  movements: Parameters<typeof computeDataSignature>[1];
  operations: Parameters<typeof computeDataSignature>[2];
  devices: Parameters<typeof computeDataSignature>[3];
}): string {
  return computeDataSignature(data.items, data.movements, data.operations, data.devices);
}

function configKeyOf(config: Pick<ServerStorageConfig, 'serverUrl' | 'token'> | null | undefined): string {
  return config ? `${config.serverUrl}\u0000${config.token}` : '';
}

function summarizeSync(stats: MergeStats, remoteExisted: boolean): string {
  if (!remoteExisted) return '已创建团队库存并完成首次保存';
  const parts: string[] = [];
  if (stats.itemsAdded > 0) parts.push(`新增 ${stats.itemsAdded} 个物料`);
  if (stats.itemsUpdated > 0) parts.push(`更新 ${stats.itemsUpdated} 项物料`);
  if (stats.movementsAdded > 0) parts.push(`${stats.movementsAdded} 条流水`);
  if (stats.operationsAdded > 0) parts.push(`${stats.operationsAdded} 张单据`);
  if (stats.corrections > 0) parts.push(`自动校正 ${stats.corrections} 项并发超卖`);
  return parts.length > 0 ? `已保存并合并：${parts.join('、')}` : '团队服务器已是最新';
}

const RETRY_DELAYS = [5000, 15000, 30000];
const ABORTED_RESULT = '团队服务器连接已变更，已取消本次操作';

export function ServerStorageProvider({ children }: { children: ReactNode }) {
  const { serverStorage, items, movements, operations, devices, refresh, ready } = useApp();
  const [syncing, setSyncing] = useState(false);
  // 每次后台同步（含只读轮询）结束都会递增，用于在同步结束后重新评估“本地有未保存改动”的 effect。
  const [syncTick, setSyncTick] = useState(0);

  const signature = useMemo(
    () => computeDataSignature(items, movements, operations, devices),
    [items, movements, operations, devices]
  );
  const enabled = Boolean(serverStorage?.enabled);
  const configKey = enabled ? configKeyOf(serverStorage) : '';

  const configRef = useRef<ServerStorageConfig | null>(serverStorage);
  configRef.current = serverStorage;
  const latestSignatureRef = useRef(signature);
  latestSignatureRef.current = signature;
  const localCountRef = useRef(items.length + movements.length + operations.length);
  localCountRef.current = items.length + movements.length + operations.length;

  const syncedSigRef = useRef<string | null>(enabled ? signature : null);
  const syncedConfigKeyRef = useRef<string>(enabled ? configKey : '');
  const syncingRef = useRef(false);
  const mountedRef = useRef(true);
  /**
   * R01：会话代次。退出/切换连接时递增，进行中的旧同步/轮询/重载任务在提交与写回状态的
   * 每一处都会检查代次并失效，绝不能再上传数据或把旧配置写回。
   */
  const sessionEpochRef = useRef(0);
  const pushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryCountRef = useRef(0);
  const runFullSyncRef = useRef<
    ((opts?: { silent?: boolean; reason?: 'local' | 'manual' | 'retry' | 'wake' }) => Promise<ServerActionResult>) | null
  >(null);

  const clearPushTimer = useCallback(() => {
    if (pushTimerRef.current !== null) {
      clearTimeout(pushTimerRef.current);
      pushTimerRef.current = null;
    }
  }, []);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const schedulePush = useCallback(
    (delay = 250) => {
      clearPushTimer();
      pushTimerRef.current = setTimeout(() => {
        pushTimerRef.current = null;
        void runFullSyncRef.current?.({ silent: true, reason: 'local' });
      }, delay);
    },
    [clearPushTimer]
  );

  const scheduleRetry = useCallback((delay: number) => {
    if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current);
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      if (configRef.current?.enabled) void runFullSyncRef.current?.({ silent: true, reason: 'retry' });
    }, delay);
  }, []);

  /** 仅当配置仍是发起同步时的那一份（且会话代次未变）时才写回状态，避免断开/切换后写回过期结果。 */
  const saveConfigIfCurrent = useCallback(
    async (
      active: Pick<ServerStorageConfig, 'serverUrl' | 'token'>,
      patch: Partial<ServerStorageConfig>,
      epoch?: number
    ): Promise<ServerStorageConfig | null> => {
      return withSyncTargetBindingLock(async () => {
        if (epoch !== undefined && epoch !== sessionEpochRef.current) return null;
        const current = await repo.getServerStorageConfig();
        if (epoch !== undefined && epoch !== sessionEpochRef.current) return null;
        if (!current?.enabled || current.serverUrl !== active.serverUrl || current.token !== active.token) {
          return null;
        }
        const next: ServerStorageConfig = { ...current, ...patch };
        await repo.saveServerStorageConfig(next);
        configRef.current = next;
        return next;
      });
    },
    []
  );

  const runFullSync = useCallback(
    async (
      _opts?: { silent?: boolean; reason?: 'local' | 'manual' | 'retry' | 'wake' }
    ): Promise<ServerActionResult> => {
      const active = configRef.current;
      if (!active?.enabled) return { ok: false, error: '尚未连接团队服务器' };
      if (syncingRef.current) return { ok: false, error: '团队服务器同步正在进行，请稍后再试' };
      const epoch = sessionEpochRef.current;
      const epochCurrent = () => epoch === sessionEpochRef.current;
      syncingRef.current = true;
      if (mountedRef.current) setSyncing(true);
      clearPushTimer();
      clearRetryTimer();

      const markFailure = async (message: string): Promise<void> => {
        if (!epochCurrent()) return;
        const saved = await saveConfigIfCurrent(active, { lastStatus: 'error', lastError: message }, epoch);
        if (!saved || !epochCurrent()) return;
        await refresh().catch(() => undefined);
        if (!epochCurrent()) return;
        const delay = RETRY_DELAYS[Math.min(retryCountRef.current, RETRY_DELAYS.length - 1)];
        retryCountRef.current += 1;
        scheduleRetry(delay);
      };

      try {
        // R01：引擎会在合并前、提交快照前重新读取持久化配置确认仍启用且连接一致。
        const outcome = await executeServerSync(active, {
          beforeCommit: () => assertServerStorageActive(active)
        });
        if (!epochCurrent()) return { ok: false, error: ABORTED_RESULT };
        if (!outcome.ok) {
          if (outcome.aborted) return { ok: false, error: outcome.error };
          await markFailure(outcome.error);
          return { ok: false, error: outcome.error };
        }
        const saved = await saveConfigIfCurrent(
          active,
          {
            lastStatus: 'success',
            lastSyncAt: outcome.at,
            lastError: '',
            lastRevision: outcome.revision
          },
          epoch
        );
        if (!saved || !epochCurrent()) return { ok: false, error: ABORTED_RESULT };
        retryCountRef.current = 0;
        // R09：已保存基线是本次真正上传的合并快照，刷新后的本地数据若包含上传期间的新写入，
        // 必须继续视为 dirty 并安排下一次推送。
        const mergedSig = signatureOfData(outcome.merged);
        syncedSigRef.current = mergedSig;
        syncedConfigKeyRef.current = configKeyOf(active);
        const fresh = await refresh();
        if (!epochCurrent()) return { ok: false, error: ABORTED_RESULT };
        const freshSig = computeDataSignature(fresh.items, fresh.movements, fresh.operations, fresh.devices);
        latestSignatureRef.current = freshSig;
        if (outcome.pending || freshSig !== mergedSig) schedulePush(150);
        return {
          ok: true,
          summary: summarizeSync(outcome.stats, outcome.remoteExisted),
          remoteExisted: outcome.remoteExisted,
          stats: outcome.stats
        };
      } catch (err) {
        const message = describeServerStorageError(err);
        if (epochCurrent()) await markFailure(message).catch(() => undefined);
        return { ok: false, error: message };
      } finally {
        if (epochCurrent()) {
          syncingRef.current = false;
          if (mountedRef.current) {
            setSyncing(false);
            setSyncTick((n) => n + 1);
          }
        }
      }
    },
    [clearPushTimer, clearRetryTimer, refresh, saveConfigIfCurrent, schedulePush, scheduleRetry]
  );
  runFullSyncRef.current = runFullSync;

  /** 仅拉取新数据；若本地有未保存改动或同步失败，则交给完整同步处理。 */
  const pullFromServer = useCallback(async (): Promise<void> => {
    const active = configRef.current;
    if (!active?.enabled || syncingRef.current) return;
    if (latestSignatureRef.current !== syncedSigRef.current) return;
    if (active.lastStatus === 'error') return;
    const epoch = sessionEpochRef.current;
    const epochCurrent = () => epoch === sessionEpochRef.current;
    syncingRef.current = true;
    try {
      const outcome = await executeServerPull(active, {
        beforeCommit: () => assertServerStorageActive(active)
      });
      if (!epochCurrent()) return;
      if (!outcome.ok) {
        // 退出/切换连接导致的取消不写错误状态、不安排重试。
        if (outcome.aborted) return;
        const saved = await saveConfigIfCurrent(active, { lastStatus: 'error', lastError: outcome.error }, epoch);
        if (saved && epochCurrent()) {
          await refresh().catch(() => undefined);
          if (!epochCurrent()) return;
          scheduleRetry(RETRY_DELAYS[Math.min(retryCountRef.current, RETRY_DELAYS.length - 1)]);
          retryCountRef.current += 1;
        }
        return;
      }
      if (!outcome.remoteExisted || !outcome.merged) {
        if (localCountRef.current > 0) schedulePush(100);
        return;
      }
      const mergedSig = signatureOfData(outcome.merged);
      await withSyncTargetBindingLock(async () => {
        if (!epochCurrent()) return;
        const current = await repo.getServerStorageConfig();
        if (!epochCurrent()) return;
        if (!current?.enabled || current.serverUrl !== active.serverUrl || current.token !== active.token) return;
        const needsStatusUpdate =
          current.lastStatus !== 'success' || current.lastRevision !== outcome.revision || outcome.changed;
        if (needsStatusUpdate) {
          const next: ServerStorageConfig = {
            ...current,
            lastStatus: 'success',
            lastSyncAt: outcome.at,
            lastError: '',
            lastRevision: outcome.revision
          };
          await repo.saveServerStorageConfig(next);
          if (epochCurrent()) configRef.current = next;
        }
      });
      if (!epochCurrent()) return;
      let latestSig: string;
      if (outcome.changed) {
        const fresh = await refresh();
        if (!epochCurrent()) return;
        latestSig = computeDataSignature(fresh.items, fresh.movements, fresh.operations, fresh.devices);
      } else {
        // 合并期间（或等待响应期间）本机可能又有写入：直接读最新本地数据参与 saved/dirty 判定。
        const localNow = await repo.loadSyncData();
        if (!epochCurrent()) return;
        latestSig = signatureOfData(localNow);
      }
      latestSignatureRef.current = latestSig;
      // R09：合并结果包含服务器尚未保存的本地改动时不能记为已保存基线，并必须安排推送。
      const decision = resolveServerPullState({
        pending: outcome.pending,
        currentBaseline: syncedSigRef.current,
        latestLocalSignature: latestSig,
        mergedSignature: mergedSig
      });
      syncedSigRef.current = decision.baseline;
      if (decision.baseline !== null) syncedConfigKeyRef.current = configKeyOf(active);
      if (decision.needsPush) schedulePush(150);
    } catch (err) {
      if (!epochCurrent()) return;
      const message = describeServerStorageError(err);
      const saved = await saveConfigIfCurrent(active, { lastStatus: 'error', lastError: message }, epoch).catch(() => null);
      if (saved && epochCurrent()) {
        await refresh().catch(() => undefined);
        if (!epochCurrent()) return;
        scheduleRetry(RETRY_DELAYS[Math.min(retryCountRef.current, RETRY_DELAYS.length - 1)]);
        retryCountRef.current += 1;
      }
    } finally {
      if (epochCurrent()) {
        syncingRef.current = false;
        if (mountedRef.current) setSyncTick((n) => n + 1);
        if (
          configRef.current?.enabled &&
          latestSignatureRef.current !== syncedSigRef.current &&
          retryTimerRef.current === null
        ) {
          schedulePush(250);
        }
      }
    }
  }, [refresh, saveConfigIfCurrent, schedulePush, scheduleRetry]);

  const connect = useCallback(
    async (input: ConnectServerInput): Promise<ServerActionResult> => {
      if (syncingRef.current) return { ok: false, error: '团队服务器同步正在进行，请稍后再试' };
      // 新连接开始即开启新会话代次，使任何遗留的旧会话任务失效。
      const epoch = ++sessionEpochRef.current;
      const epochCurrent = () => epoch === sessionEpochRef.current;
      try {
        const gitConfig = await repo.getSyncConfig();
        if (!epochCurrent()) return { ok: false, error: ABORTED_RESULT };
        if (gitConfig?.token && gitConfig.repo) {
          return { ok: false, error: '当前已连接 Git 多端同步，请先在「多端同步」页断开连接后再启用团队服务器' };
        }
        const baseUrl = normalizeServerBaseUrl(input.serverUrl);
        const token = input.token.trim();
        if (!token) return { ok: false, error: '请填写团队服务器访问令牌' };
        assertRuntimeAllowsServerUrl(baseUrl);

        const status = await getServerStorageStatus(baseUrl);
        if (!epochCurrent()) return { ok: false, error: ABORTED_RESULT };
        if (!status.enabled) {
          return { ok: false, error: '该服务器尚未启用团队库存存储；请在服务器配置 LANSTOCK_STORAGE_TOKEN 并重启后再试' };
        }
        const local = await repo.loadSyncData();
        if (!epochCurrent()) return { ok: false, error: ABORTED_RESULT };
        if (local.items.some((item) => item.isDemo) || local.movements.some((item) => item.isDemo) || local.operations.some((item) => item.isDemo)) {
          return { ok: false, error: '当前设备包含演示数据，请先在「设置」中清除演示数据后再连接团队服务器' };
        }
        // 先用 GET 校验地址与令牌，令牌错误时不改动本地数据
        await getServerStorageSnapshot(baseUrl, token);
        if (!epochCurrent()) return { ok: false, error: ABORTED_RESULT };

        if (syncingRef.current) return { ok: false, error: '团队服务器同步正在进行，请稍后再试' };
        syncingRef.current = true;
        if (mountedRef.current) setSyncing(true);
        clearPushTimer();
        clearRetryTimer();
        try {
          // N02：网络合并阶段不持跨目标互斥锁（避免慢网络卡死 Git 绑定），
          // 但在任务开始、读取远端后、写本地前、上传前、上传后都由 beforeCommit
          // 以当时生效的持久化配置为准核对：Git 绑定一旦成功，本次团队连接立即取消，
          // 不会把 Git 私有库存上传到团队端，也不会覆盖本机原库存。
          const outcome = await executeServerSync(
            { serverUrl: baseUrl, token },
            {
              // 首次连接先只上传合并结果，不把远端库存写入共享本地库；避免另一个目标在此期间读走。
              deferApply: true,
              beforeCommit: async () => {
                if (!epochCurrent()) throw new ServerSyncAbortedError(ABORTED_RESULT);
                await assertTeamServerConnectAllowed(repo);
              }
            }
          );
          if (!outcome.ok) return { ok: false, error: outcome.error };
          if (!epochCurrent()) return { ok: false, error: ABORTED_RESULT };
          const GIT_CONFLICT =
            '当前已连接 Git 多端同步，已取消启用团队服务器；请先在「多端同步」页断开连接后再启用团队服务器';
          // 写入持久化团队配置的短临界区：与 Git 绑定/同步提交共用互斥锁，
          // 再次核对两类配置，先到者生效、后到者不落盘。
          const commit = await withSyncTargetBindingLock(async () => {
            if (!epochCurrent()) return { kind: 'aborted' as const };
            const [gitAfter, teamAfter] = await Promise.all([repo.getSyncConfig(), repo.getServerStorageConfig()]);
            if (gitAfter?.token && gitAfter.repo) return { kind: 'conflict' as const, error: GIT_CONFLICT };
            if (teamAfter?.enabled) return { kind: 'conflict' as const, error: '团队服务器存储已启用，请勿重复连接' };
            const saved: ServerStorageConfig = {
              enabled: true,
              serverUrl: baseUrl,
              token,
              serverName: status.name,
              lastSyncAt: outcome.at,
              lastStatus: 'success',
              lastError: '',
              lastRevision: outcome.revision
            };
            // 在共享目标互斥锁内完成“合并当前本地最新数据 + 写入团队配置”的同一事务：
            // 若上传等待期间本机有新写入，重新合并保留；冲突时根本不改动共享本地库存或配置。
            await repo.runExclusive(async () => {
              const localNow = await repo.loadSyncData();
              const mergedNow = mergeSyncData(localNow, outcome.merged).merged;
              await repo.applyMergedUnlocked({ ...mergedNow, generatedAt: outcome.at }, saved);
            });
            configRef.current = saved;
            return { kind: 'saved' as const, saved };
          });
          if (commit.kind === 'aborted') return { ok: false, error: ABORTED_RESULT };
          if (commit.kind === 'conflict') return { ok: false, error: commit.error };
          if (!epochCurrent()) return { ok: false, error: ABORTED_RESULT };
          const saved = commit.saved;
          const mergedSig = signatureOfData(outcome.merged);
          syncedSigRef.current = mergedSig;
          syncedConfigKeyRef.current = configKeyOf(saved);
          const fresh = await refresh();
          if (!epochCurrent()) return { ok: false, error: ABORTED_RESULT };
          const freshSig = computeDataSignature(fresh.items, fresh.movements, fresh.operations, fresh.devices);
          latestSignatureRef.current = freshSig;
          retryCountRef.current = 0;
          if (outcome.pending || freshSig !== mergedSig) schedulePush(150);
          return { ok: true };
        } finally {
          if (epochCurrent()) {
            syncingRef.current = false;
            if (mountedRef.current) {
              setSyncing(false);
              setSyncTick((n) => n + 1);
            }
          }
        }
      } catch (err) {
        return { ok: false, error: describeServerStorageError(err) };
      }
    },
    [clearPushTimer, clearRetryTimer, refresh, schedulePush]
  );

  const disconnect = useCallback(async (): Promise<void> => {
    // R01：不因进行中的同步/轮询而拒绝退出；直接推进代次使其全部失效。
    sessionEpochRef.current += 1;
    syncingRef.current = false;
    clearPushTimer();
    clearRetryTimer();
    retryCountRef.current = 0;
    syncedSigRef.current = null;
    syncedConfigKeyRef.current = '';
    configRef.current = null;
    if (mountedRef.current) setSyncing(false);
    await withSyncTargetBindingLock(async () => {
      configRef.current = null;
      await repo.saveServerStorageConfig(null);
    });
    await refresh();
  }, [clearPushTimer, clearRetryTimer, refresh]);

  const syncNow = useCallback(
    async (opts?: { quiet?: boolean }): Promise<ServerActionResult> => {
      return runFullSync({ silent: opts?.quiet ?? false, reason: 'manual' });
    },
    [runFullSync]
  );

  const reloadFromServer = useCallback(async (): Promise<ServerActionResult> => {
    const active = configRef.current;
    if (!active?.enabled) return { ok: false, error: '尚未连接团队服务器' };
    if (syncingRef.current) return { ok: false, error: '团队服务器同步正在进行，请稍后再试' };
    const epoch = sessionEpochRef.current;
    const epochCurrent = () => epoch === sessionEpochRef.current;
    syncingRef.current = true;
    if (mountedRef.current) setSyncing(true);
    clearPushTimer();
    clearRetryTimer();
    try {
      const outcome = await executeServerReload(active, {
        beforeCommit: () => assertServerStorageActive(active)
      });
      if (!epochCurrent()) return { ok: false, error: ABORTED_RESULT };
      if (!outcome.ok) {
        if (!outcome.aborted) {
          const saved = await saveConfigIfCurrent(active, { lastStatus: 'error', lastError: outcome.error }, epoch);
          if (saved && epochCurrent()) await refresh().catch(() => undefined);
        }
        return { ok: false, error: outcome.error };
      }
      const saved = await saveConfigIfCurrent(
        active,
        {
          lastStatus: 'success',
          lastSyncAt: outcome.at,
          lastError: '',
          lastRevision: outcome.revision
        },
        epoch
      );
      if (!saved || !epochCurrent()) return { ok: false, error: ABORTED_RESULT };
      const mergedSig = signatureOfData(outcome.merged);
      syncedSigRef.current = mergedSig;
      syncedConfigKeyRef.current = configKeyOf(active);
      const fresh = await refresh();
      if (!epochCurrent()) return { ok: false, error: ABORTED_RESULT };
      const freshSig = computeDataSignature(fresh.items, fresh.movements, fresh.operations, fresh.devices);
      latestSignatureRef.current = freshSig;
      retryCountRef.current = 0;
      if (freshSig !== mergedSig) schedulePush(150);
      return { ok: true, summary: '已从团队服务器重新载入本机缓存' };
    } catch (err) {
      const message = describeServerStorageError(err);
      if (epochCurrent()) {
        const saved = await saveConfigIfCurrent(active, { lastStatus: 'error', lastError: message }, epoch).catch(() => null);
        if (saved && epochCurrent()) await refresh().catch(() => undefined);
      }
      return { ok: false, error: message };
    } finally {
      if (epochCurrent()) {
        syncingRef.current = false;
        if (mountedRef.current) {
          setSyncing(false);
          setSyncTick((n) => n + 1);
        }
      }
    }
  }, [clearPushTimer, clearRetryTimer, refresh, saveConfigIfCurrent, schedulePush]);

  // 首次挂载 / 切换服务器配置：启动时的同步已由 AppContext 完成，这里以当前数据作为已保存基线。
  // connect() 在保存配置前已经记录了实际上传快照的基线（syncedConfigKeyRef 相同），不能被刷新后的数据覆盖。
  useEffect(() => {
    if (!ready) return;
    clearPushTimer();
    clearRetryTimer();
    retryCountRef.current = 0;
    if (!serverStorage?.enabled) {
      syncedSigRef.current = null;
      syncedConfigKeyRef.current = '';
      return;
    }
    const key = configKeyOf(serverStorage);
    if (syncedSigRef.current === null || syncedConfigKeyRef.current !== key) {
      syncedSigRef.current = latestSignatureRef.current;
      syncedConfigKeyRef.current = key;
    }
    if (serverStorage.lastStatus === 'error') scheduleRetry(1500);
    // 仅依赖配置身份与 ready；同步状态变化不应重置基线
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, configKey, clearPushTimer, clearRetryTimer, scheduleRetry]);

  // 本地数据发生变化：自动保存到团队服务器（防抖）。
  useEffect(() => {
    if (!ready || !enabled) return;
    if (syncedSigRef.current === null) return;
    if (signature === syncedSigRef.current) {
      if (!syncingRef.current) clearPushTimer();
      return;
    }
    if (syncingRef.current) return;
    // 同步失败时由退避定时器或用户手动重试统一处理，避免本地数据变化触发高频重试。
    if (configRef.current?.lastStatus === 'error') return;
    schedulePush(250);
  }, [signature, ready, enabled, syncTick, clearPushTimer, schedulePush]);

  // 定时拉取其他设备的更改；窗口重新获得焦点或网络恢复时也检查一次。
  useEffect(() => {
    if (!ready || !configKey) return;
    const wake = () => {
      const active = configRef.current;
      if (!active?.enabled || syncingRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (active.lastStatus === 'error') {
        void runFullSyncRef.current?.({ silent: true, reason: 'wake' });
      } else if (latestSignatureRef.current !== syncedSigRef.current) {
        schedulePush(150);
      } else {
        void pullFromServer();
      }
    };
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') wake();
    };
    const timer = setInterval(() => wake(), 20_000);
    window.addEventListener('focus', wake);
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', wake);
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [ready, configKey, pullFromServer, schedulePush]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPushTimer();
      clearRetryTimer();
    };
  }, [clearPushTimer, clearRetryTimer]);

  const value = useMemo<ServerStorageContextValue>(
    () => ({ enabled, syncing, connect, disconnect, syncNow, reloadFromServer }),
    [enabled, syncing, connect, disconnect, syncNow, reloadFromServer]
  );

  return <ServerStorageContext.Provider value={value}>{children}</ServerStorageContext.Provider>;
}

export function useServerStorage(): ServerStorageContextValue {
  const ctx = useContext(ServerStorageContext);
  if (!ctx) throw new Error('useServerStorage 必须在 ServerStorageProvider 内使用');
  return ctx;
}
