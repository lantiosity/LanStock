import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode
} from 'react';
import type {
  AppSettings,
  DeviceInfo,
  HistoryCompaction,
  Item,
  Movement,
  Operation,
  ServerStorageConfig,
  SyncConfig,
  SyncLogEntry
} from '@/types';
import { repo } from '@/db/repository';
import type { ItemAliasMap } from '@/lib/sync/aliases';
import { syncServerStorageOnBoot } from '@/lib/storage/service';
import { computeAppDataSignature, subscribeOtherTabDataChanges } from '@/lib/lock';
import { BrandMark } from '@/components/layout/Logo';

export type AppData = {
  settings: AppSettings;
  items: Item[];
  movements: Movement[];
  operations: Operation[];
  devices: DeviceInfo[];
  syncConfig: SyncConfig | null;
  syncLogs: SyncLogEntry[];
  serverStorage: ServerStorageConfig | null;
  /** 自然键归并后的历史标签 ID → 当前主条目 ID。 */
  itemAliases?: ItemAliasMap;
  /** 最近一次手动历史流水压缩（期初结转）信息；未压缩时为空。 */
  historyCompaction?: HistoryCompaction;
};

type AppContextValue = AppData & {
  ready: boolean;
  bootError: string | null;
  revision: number;
  refresh: () => Promise<AppData>;
  retryBoot: () => void;
};

const AppContext = createContext<AppContextValue | null>(null);

async function loadEverything(): Promise<AppData> {
  const settings = await repo.init();
  const [all, syncConfig, syncLogs, serverStorage, itemAliases, historyCompaction] = await Promise.all([
    repo.loadAll(),
    repo.getSyncConfig(),
    repo.getSyncLogs(),
    repo.getServerStorageConfig(),
    repo.getItemAliases(),
    repo.getHistoryCompaction()
  ]);
  return {
    settings,
    items: all.items,
    movements: all.movements,
    operations: all.operations,
    devices: all.devices,
    syncConfig,
    syncLogs,
    serverStorage,
    itemAliases,
    historyCompaction
  };
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState<AppData | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [bootAttempt, setBootAttempt] = useState(0);
  const appliedSeq = useRef(0);
  const seq = useRef(0);
  const mounted = useRef(true);
  const signatureRef = useRef('');

  const refresh = useCallback(async (): Promise<AppData> => {
    const mySeq = ++seq.current;
    const next = await loadEverything();
    if (mounted.current && mySeq >= appliedSeq.current) {
      appliedSeq.current = mySeq;
      signatureRef.current = computeAppDataSignature(next);
      setData(next);
      setRevision((r) => r + 1);
    }
    return next;
  }, []);

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    setBootError(null);
    (async () => {
      const bootSeq = ++seq.current;
      try {
        await repo.init();
        // 仅在应用启动时执行一次团队服务器同步；后续刷新直接读取本地缓存，避免递归触发同步。
        await syncServerStorageOnBoot().catch(() => undefined);
        const next = await loadEverything();
        // 启动加载期间若已有更新鲜的刷新（本地写入 / 其他标签页广播）完成，旧启动结果不得覆盖它。
        if (cancelled || bootSeq < appliedSeq.current) return;
        appliedSeq.current = bootSeq;
        signatureRef.current = computeAppDataSignature(next);
        setData(next);
        setRevision((r) => r + 1);
        setBootError(null);
      } catch (err) {
        if (!cancelled) setBootError(err instanceof Error ? err.message : '本地数据库初始化失败');
      }
    })();
    let localTimer: ReturnType<typeof setTimeout> | null = null;
    let localQueued = false;
    let localRefreshing = false;
    const runLocalRefresh = () => {
      if (cancelled) return;
      localTimer = null;
      localQueued = false;
      localRefreshing = true;
      void refresh()
        .catch(() => undefined)
        .finally(() => {
          localRefreshing = false;
          // 刷新期间又有写入时，等这一轮读取结束再合并做一次尾随刷新。
          if (cancelled || !localQueued || localTimer !== null) return;
          localTimer = setTimeout(runLocalRefresh, 60);
        });
    };
    const unsubscribe = repo.subscribe(() => {
      if (cancelled) return;
      localQueued = true;
      // 首次写入立即刷新，保持抽屉 / 表单等交互的即时反馈；批量导入 / 演示数据 / 后台补全
      // 在短时间内连续写入时，只做一次尾随刷新，避免 Android WebView 反复重载整库与列表。
      if (localRefreshing || localTimer !== null) return;
      runLocalRefresh();
    });
    return () => {
      cancelled = true;
      mounted.current = false;
      if (localTimer !== null) clearTimeout(localTimer);
      unsubscribe();
    };
  }, [refresh, bootAttempt]);

  // 其它标签页写入了数据：按应用数据签名判断是否有变化，只有签名变化才刷新本地视图，避免无意义重渲染与循环广播。
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let queued = false;

    const refreshIfSignatureChanged = async () => {
      const mySeq = ++seq.current;
      try {
        const next = await loadEverything();
        if (disposed || !mounted.current || mySeq < appliedSeq.current) return;
        const signature = computeAppDataSignature(next);
        if (signature === signatureRef.current) return;
        appliedSeq.current = mySeq;
        signatureRef.current = signature;
        startTransition(() => {
          setData(next);
          setRevision((r) => r + 1);
        });
      } catch {
        // 其它标签页的广播触发的刷新失败不打断当前页面；下一次写入/广播会再次尝试
      }
    };

    const unsubscribe = subscribeOtherTabDataChanges(() => {
      if (disposed) return;
      queued = true;
      if (timer !== null) return;
      // 短时间内的多次写入合并为一次刷新
      timer = setTimeout(() => {
        timer = null;
        if (!queued) return;
        queued = false;
        void refreshIfSignatureChanged();
      }, 80);
    });

    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
    };
  }, []);

  const retryBoot = useCallback(() => {
    setData(null);
    setBootAttempt((n) => n + 1);
  }, []);

  if (!data) {
    return (
      <div className="boot-screen">
        <div className="boot-card">
          <BrandMark size={58} />
          <div>
            <div className="boot-brand">LanStock</div>
            <div className="boot-text">{bootError ? '启动遇到问题' : '正在整理你的元件库…'}</div>
          </div>
          {bootError ? (
            <div className="boot-error">
              <p>{bootError}</p>
              <button type="button" className="btn btn-primary btn-sm" onClick={retryBoot}>
                重试
              </button>
            </div>
          ) : (
            <div className="boot-loader" aria-hidden="true" />
          )}
        </div>
      </div>
    );
  }

  return (
    <AppContext.Provider
      value={{
        ...data,
        ready: true,
        bootError,
        revision,
        refresh,
        retryBoot
      }}
    >
      {children}
    </AppContext.Provider>
  );
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp 必须在 AppProvider 内使用');
  return ctx;
}
