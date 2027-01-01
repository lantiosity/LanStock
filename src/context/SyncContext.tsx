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
import { repo } from '@/db/repository';
import { gitClient } from '@/lib/sync/client';
import { gitSyncSessionKey, runGitSyncTask, type GitSyncOverrides } from '@/lib/sync/engine';
import { computeDataSignature } from '@/lib/sync/signature';
import { useApp } from './AppContext';
import { useToast } from './ToastContext';

export type SyncOverrides = GitSyncOverrides;

export type SyncOutcome = {
  ok: boolean;
  error?: string;
  summary?: string;
  /** 连接已断开/被其他同步目标替代，本次任务被取消（未写配置/日志）。 */
  aborted?: boolean;
  /** 写入已成功但本机刷新失败等提示。 */
  warning?: string;
};

type SyncNow = (overrides?: SyncOverrides, opts?: { auto?: boolean; quiet?: boolean }) => Promise<SyncOutcome>;

type RunningRun = {
  runId: number;
  promise: Promise<SyncOutcome>;
  keyPromise: Promise<string | null>;
};

type SyncContextValue = {
  syncing: boolean;
  syncNow: SyncNow;
};

const SyncContext = createContext<SyncContextValue | null>(null);

export { computeDataSignature };

export function SyncProvider({ children }: { children: ReactNode }) {
  const { items, movements, operations, syncConfig, serverStorage, refresh, ready } = useApp();
  const toast = useToast();
  const [syncing, setSyncing] = useState(false);
  const runningMetaRef = useRef<RunningRun | null>(null);
  const runningKeyRef = useRef<string | null | undefined>(undefined);
  const runSeqRef = useRef(0);
  const activeRunIdRef = useRef(0);
  const syncingRef = useRef(false);
  const lastSyncedSigRef = useRef<string | null>(null);
  const initialSigRef = useRef<string | null>(null);
  const initialAutoStartedRef = useRef(false);
  /** 连续自动同步失败次数：指数退避，达到阈值后暂停自动重试，手动同步可重置。 */
  const autoFailuresRef = useRef(0);
  const [autoRetryTick, setAutoRetryTick] = useState(0);

  const signature = useMemo(() => computeDataSignature(items, movements, operations), [items, movements, operations]);

  const syncNow = useCallback<SyncNow>(
    (overrides, opts) => {
      if (!opts?.auto) {
        if (autoFailuresRef.current !== 0) {
          autoFailuresRef.current = 0;
          setAutoRetryTick((tick) => tick + 1);
        }
      }
      const startRun = (): Promise<SyncOutcome> => {
        const runId = ++runSeqRef.current;
        activeRunIdRef.current = runId;
        runningKeyRef.current = undefined;
        let resolveKey!: (key: string | null) => void;
        const keyPromise = new Promise<string | null>((resolve) => {
          resolveKey = resolve;
        });
        let keySettled = false;
        const settleKey = (key: string | null) => {
          if (keySettled) return;
          keySettled = true;
          resolveKey(key);
        };
        const publishKey = (key: string | null) => {
          // 只有仍然是当前活动任务时才更新“运行中会话标识”；
          // 已脱离的旧任务不得把新任务的运行标识覆盖掉。
          if (activeRunIdRef.current === runId) runningKeyRef.current = key;
          settleKey(key);
        };

        const promise = runGitSyncTask({
          repo,
          git: gitClient,
          overrides,
          refresh,
          oauthRefresh: (provider, refreshToken, clientId) => gitClient.oauthRefresh(provider, refreshToken, clientId),
          onSessionKey: publishKey,
          onStart: () => {
            syncingRef.current = true;
            setSyncing(true);
          },
          onSynced: (result) => {
            // R08：基线只能是本次实际上传的快照签名；刷新后的本地数据可能包含上传等待期间的新写入，
            // 绝不能把最新本地签名当作“已同步”，否则后续自动同步会误判为已是最新。
            lastSyncedSigRef.current = result.uploadedSignature;
          }
        })
          .then((outcome): SyncOutcome => {
            if (outcome.ok && outcome.result) {
              const result = outcome.result;
              const changed =
                result.stats.itemsAdded +
                  result.stats.itemsUpdated +
                  result.stats.movementsAdded +
                  result.stats.operationsAdded +
                  result.stats.corrections >
                0;
              if (!opts?.quiet && (!opts?.auto || changed || !result.remoteExisted)) {
                toast.success(
                  overrides ? '安全设置已更新并完成同步' : opts?.auto ? '自动同步完成' : '同步完成',
                  outcome.summary
                );
              }
              if (result.stats.corrections > 0) {
                toast.warning(
                  '检测到离线并发超卖',
                  `已生成 ${result.stats.corrections} 张“同步冲突校正”调整单补足库存，请在流水中核对。`
                );
              }
              if (outcome.warning) {
                toast.warning('同步已完成，但本机刷新失败', outcome.warning);
              }
              autoFailuresRef.current = 0;
              return {
                ok: true,
                summary: outcome.summary,
                ...(outcome.warning ? { warning: outcome.warning } : {})
              };
            }
            if (outcome.warning) toast.warning('同步已完成，但本机刷新失败', outcome.warning);
            const autoFailure = Boolean(opts?.auto) && !outcome.aborted;
            if (autoFailure) autoFailuresRef.current += 1;
            // 被断开/替代导致的取消不弹出“同步失败”，避免旧任务在已断开界面制造假错误。
            if (!outcome.aborted && !opts?.quiet && (!opts?.auto || autoFailuresRef.current === 1)) {
              toast.error('同步失败', outcome.error ?? '同步时发生未知错误');
            }
            if (autoFailure) setAutoRetryTick((tick) => tick + 1);
            return {
              ok: false,
              error: outcome.error,
              ...(outcome.aborted ? { aborted: true } : {})
            };
          })
          .catch((err): SyncOutcome => {
            // runGitSyncTask 已自行处理错误，此处仅兜底非预期异常。
            const message = err instanceof Error ? err.message : '同步时发生未知错误';
            if (opts?.auto) autoFailuresRef.current += 1;
            if (!opts?.quiet) toast.error('同步失败', message);
            if (opts?.auto) setAutoRetryTick((tick) => tick + 1);
            return { ok: false, error: message };
          })
          .finally(() => {
            settleKey(null);
            if (activeRunIdRef.current === runId) {
              activeRunIdRef.current = 0;
              runningMetaRef.current = null;
              runningKeyRef.current = undefined;
              syncingRef.current = false;
              setSyncing(false);
            }
          });

        runningMetaRef.current = { runId, promise, keyPromise };
        return promise;
      };

      function waitThenStart(running: RunningRun): Promise<SyncOutcome> {
        return running.promise
          .catch(() => undefined)
          .then(() => {
            const next = runningMetaRef.current;
            if (next) return waitThenStart(next);
            return startRun();
          });
      }

      const existing = runningMetaRef.current;
      if (!existing) return startRun();

      if (overrides) {
        // 修改安全设置的同步必须真实执行，不能被“运行中任务复用”吞掉 overrides：
        // 等当前任务结束后，再以最新持久化配置发起一次带覆盖参数的同步。
        return waitThenStart(existing);
      }

      return (async (): Promise<SyncOutcome> => {
        for (;;) {
          const current = await repo.getSyncConfig();
          const currentKey = gitSyncSessionKey(current);
          const latest = runningMetaRef.current;
          if (!latest) return startRun();
          const latestKey = runningKeyRef.current !== undefined ? runningKeyRef.current : await latest.keyPromise;
          if (currentKey && latestKey && currentKey === latestKey) {
            // 同一连接会话的重复调用直接复用正在运行的任务。
            return latest.promise;
          }
          if (!currentKey && !latestKey) return latest.promise;
          // 旧任务属于已断开/已切换的旧连接：只摘除一次旧运行标记，然后重新评估；
          // 避免两个并发调用同时清除旧任务后各自 startRun 造成重复同步。
          if (runningMetaRef.current === latest && activeRunIdRef.current === latest.runId) {
            activeRunIdRef.current = 0;
            runningMetaRef.current = null;
            runningKeyRef.current = undefined;
            syncingRef.current = false;
            setSyncing(false);
          }
        }
      })();
    },
    [refresh, toast]
  );

  // 启动时自动拉取一次（若已开启自动同步）
  useEffect(() => {
    if (!ready || initialAutoStartedRef.current) return;
    if (serverStorage?.enabled) return;
    if (initialSigRef.current === null) initialSigRef.current = signature;
    if (!syncConfig?.token || !syncConfig.autoSync) return;
    initialAutoStartedRef.current = true;
    let fired = false;
    const timer = setTimeout(() => {
      fired = true;
      void syncNow(undefined, { auto: true });
    }, 1500);
    return () => {
      clearTimeout(timer);
      // 定时器尚未触发就被依赖变化取消时，允许重新安排，避免启动自动拉取被永久跳过。
      if (!fired) initialAutoStartedRef.current = false;
    };
  }, [ready, signature, syncConfig?.token, syncConfig?.autoSync, serverStorage?.enabled, syncNow]);

  // 数据变化后延迟自动同步：只有签名与本机上次同步完成时不同才触发
  useEffect(() => {
    if (!ready) return;
    if (serverStorage?.enabled) return;
    if (initialSigRef.current === null) initialSigRef.current = signature;
    if (lastSyncedSigRef.current === null) lastSyncedSigRef.current = initialSigRef.current;
    if (signature === lastSyncedSigRef.current) return;
    if (!syncConfig?.token || !syncConfig.autoSync) return;
    if (syncingRef.current) return;
    if (autoFailuresRef.current >= 5) return;
    const retryDelay =
      autoFailuresRef.current === 0
        ? 8000
        : Math.min(300_000, 8000 * 2 ** autoFailuresRef.current);
    const timer = setTimeout(() => {
      void syncNow(undefined, { auto: true });
    }, retryDelay);
    return () => clearTimeout(timer);
    // syncing 必须在依赖里：同步期间数据发生变化时上面的提前返回会被跳过，
    // 同步结束（syncing 变回 false）后需要重新评估签名并安排下一次同步（R08）。
  }, [signature, ready, syncing, syncConfig?.token, syncConfig?.autoSync, syncConfig?.repo, syncConfig?.provider, serverStorage?.enabled, autoRetryTick, syncNow]);

  const contextValue = useMemo(() => ({ syncing, syncNow }), [syncing, syncNow]);

  return <SyncContext.Provider value={contextValue}>{children}</SyncContext.Provider>;
}

export function useSync(): SyncContextValue {
  const ctx = useContext(SyncContext);
  if (!ctx) throw new Error('useSync 必须在 SyncProvider 内使用');
  return ctx;
}
