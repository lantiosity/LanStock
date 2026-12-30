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
import type { SyncConfig } from '@/types';
import { repo } from '@/db/repository';
import { runSync } from '@/lib/sync/engine';
import { gitClient, repoInfoFromConfig } from '@/lib/sync/client';
import { SyncCryptoError } from '@/lib/sync/crypto';
import { refreshOAuthTokenIfNeeded } from '@/lib/sync/oauth-token';
import { computeDataSignature } from '@/lib/sync/signature';
import { uid } from '@/lib/utils';
import { useApp } from './AppContext';
import { useToast } from './ToastContext';

export type SyncOverrides = {
  encryption?: boolean;
  passphrase?: string;
  decodePassphrase?: string;
};

export type SyncOutcome = { ok: boolean; error?: string; summary?: string };

type SyncContextValue = {
  syncing: boolean;
  syncNow: (overrides?: SyncOverrides, opts?: { auto?: boolean; quiet?: boolean }) => Promise<SyncOutcome>;
};

const SyncContext = createContext<SyncContextValue | null>(null);

export { computeDataSignature };

function describeError(err: unknown): string {
  if (err instanceof SyncCryptoError) return err.message;
  if (err instanceof Error) {
    if (/Failed to fetch|NetworkError|Load failed/i.test(err.message)) return '网络连接失败，请检查网络后重试；Web / 桌面版请确认本地服务正在运行';
    return err.message;
  }
  return '同步时发生未知错误';
}

function summarize(stats: {
  itemsAdded: number;
  itemsUpdated: number;
  movementsAdded: number;
  operationsAdded: number;
  corrections: number;
}, remoteExisted: boolean): string {
  if (!remoteExisted) return '已创建远端同步文件，并将本机数据上传到私有仓库';
  const parts: string[] = [];
  if (stats.itemsAdded > 0) parts.push(`新增 ${stats.itemsAdded} 个物料`);
  if (stats.itemsUpdated > 0) parts.push(`更新 ${stats.itemsUpdated} 项物料`);
  if (stats.movementsAdded > 0) parts.push(`${stats.movementsAdded} 条流水`);
  if (stats.operationsAdded > 0) parts.push(`${stats.operationsAdded} 张单据`);
  if (stats.corrections > 0) parts.push(`自动校正 ${stats.corrections} 项离线并发超卖`);
  return parts.length > 0 ? `已合并：${parts.join('、')}` : '本机与云端已是最新，已更新设备心跳';
}

export function SyncProvider({ children }: { children: ReactNode }) {
  const { items, movements, operations, syncConfig, serverStorage, refresh, ready } = useApp();
  const toast = useToast();
  const [syncing, setSyncing] = useState(false);
  const runningRef = useRef<Promise<SyncOutcome> | null>(null);
  const syncingRef = useRef(false);
  const lastSyncedSigRef = useRef<string | null>(null);
  const initialSigRef = useRef<string | null>(null);
  const initialAutoStartedRef = useRef(false);

  const signature = useMemo(() => computeDataSignature(items, movements, operations), [items, movements, operations]);

  const syncNow = useCallback(
    (overrides?: SyncOverrides, opts?: { auto?: boolean; quiet?: boolean }): Promise<SyncOutcome> => {
      if (runningRef.current) return runningRef.current;
      const task = (async (): Promise<SyncOutcome> => {
        let base: SyncConfig | null = null;
        try {
          // H-5：每次同步都读取最新的持久化配置，不能依赖可能过期的闭包状态。
          // 退出团队服务器模式后无需刷新页面即可立即恢复 Git 同步（也覆盖跨标签页切换）。
          const serverStorageNow = await repo.getServerStorageConfig();
          if (serverStorageNow?.enabled) {
            return {
              ok: false,
              error: '已启用团队服务器存储，Git 多端同步已停用；请先在「团队服务器」页退出服务器模式'
            };
          }
          base = await repo.getSyncConfig();
          if (!base || !base.token || !base.repo) {
            return { ok: false, error: '尚未连接同步仓库，请先完成授权与仓库绑定' };
          }
          syncingRef.current = true;
          setSyncing(true);
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            throw new Error('当前设备处于离线状态，恢复网络后再同步');
          }
          base = (
            await refreshOAuthTokenIfNeeded(base, {
              refresh: (provider, refreshToken, clientId) => gitClient.oauthRefresh(provider, refreshToken, clientId),
              save: (config) => repo.saveSyncConfig(config)
            })
          ).config;
          const effective: SyncConfig = {
            ...base,
            encryption: overrides?.encryption !== undefined ? overrides.encryption : base.encryption,
            passphrase: overrides?.passphrase !== undefined ? overrides.passphrase : base.passphrase
          };
          const device = await repo.getDeviceInfo();
          const result = await runSync(
            {
              repo: repoInfoFromConfig(effective),
              token: effective.token,
              encryption: effective.encryption,
              passphrase: effective.passphrase,
              decodePassphrase: overrides?.decodePassphrase ?? (base.encryption ? base.passphrase : undefined)
            },
            {
              git: gitClient,
              withLock: (fn) => repo.runExclusive(fn),
              loadLocal: () => repo.loadSyncData(),
              applyMerged: (data) => repo.applyMergedUnlocked(data),
              device
            }
          );
          const summary = result.pending
            ? `${summarize(result.stats, result.remoteExisted)}（上传期间本机又有新改动，稍后会继续同步）`
            : summarize(result.stats, result.remoteExisted);
          const updated: SyncConfig = {
            ...effective,
            lastSyncAt: result.at,
            lastStatus: 'success',
            lastError: '',
            lastMessage: summary,
            lastSummary: summary,
            lastRemoteVersion: result.version,
            lastRemoteRevision: result.revision
          };
          await repo.saveSyncConfig(updated);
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
          // R08：基线只能是本次实际上传的快照签名；刷新后的本地数据可能包含上传等待期间的新写入，
          // 绝不能把最新本地签名当作“已同步”，否则后续自动同步会误判为已是最新。
          lastSyncedSigRef.current = result.uploadedSignature;
          await refresh();
          const changed =
            result.stats.itemsAdded +
              result.stats.itemsUpdated +
              result.stats.movementsAdded +
              result.stats.operationsAdded +
              result.stats.corrections >
            0;
          if (!opts?.quiet && (!opts?.auto || changed || !result.remoteExisted)) {
            toast.success(overrides ? '安全设置已更新并完成同步' : opts?.auto ? '自动同步完成' : '同步完成', summary);
          }
          if (result.stats.corrections > 0) {
            toast.warning(
              '检测到离线并发超卖',
              `已生成 ${result.stats.corrections} 张“同步冲突校正”调整单补足库存，请在流水中核对。`
            );
          }
          return { ok: true, summary };
        } catch (err) {
          const message = describeError(err);
          if (base) {
            const stored: SyncConfig = {
              ...base,
              lastStatus: 'error',
              lastError: message,
              lastMessage: message
            };
            try {
              await repo.saveSyncConfig(stored);
              await repo.appendSyncLog({
                id: uid('log'),
                at: new Date().toISOString(),
                status: 'error',
                direction: '同步失败',
                message
              });
              await refresh();
            } catch {
              // 状态写入失败不覆盖原始错误
            }
          }
          if (!opts?.quiet) toast.error('同步失败', message);
          return { ok: false, error: message };
        } finally {
          syncingRef.current = false;
          runningRef.current = null;
          setSyncing(false);
        }
      })();
      runningRef.current = task;
      return task;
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
    const timer = setTimeout(() => {
      void syncNow(undefined, { auto: true });
    }, 1500);
    return () => clearTimeout(timer);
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
    const timer = setTimeout(() => {
      void syncNow(undefined, { auto: true });
    }, 8000);
    return () => clearTimeout(timer);
    // syncing 必须在依赖里：同步期间数据发生变化时上面的提前返回会被跳过，
    // 同步结束（syncing 变回 false）后需要重新评估签名并安排下一次同步（R08）。
  }, [signature, ready, syncing, syncConfig?.token, syncConfig?.autoSync, syncConfig?.repo, syncConfig?.provider, serverStorage?.enabled, syncNow]);

  const contextValue = useMemo(() => ({ syncing, syncNow }), [syncing, syncNow]);

  return <SyncContext.Provider value={contextValue}>{children}</SyncContext.Provider>;
}

export function useSync(): SyncContextValue {
  const ctx = useContext(SyncContext);
  if (!ctx) throw new Error('useSync 必须在 SyncProvider 内使用');
  return ctx;
}
