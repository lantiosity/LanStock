import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode
} from 'react';
import type { AppSettings, DeviceInfo, Item, Movement, Operation, SyncConfig, SyncLogEntry } from '@/types';
import { repo } from '@/db/repository';
import { BrandMark } from '@/components/layout/Logo';

export type AppData = {
  settings: AppSettings;
  items: Item[];
  movements: Movement[];
  operations: Operation[];
  devices: DeviceInfo[];
  syncConfig: SyncConfig | null;
  syncLogs: SyncLogEntry[];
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
  const [all, syncConfig, syncLogs] = await Promise.all([repo.loadAll(), repo.getSyncConfig(), repo.getSyncLogs()]);
  return {
    settings,
    items: all.items,
    movements: all.movements,
    operations: all.operations,
    devices: all.devices,
    syncConfig,
    syncLogs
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

  const refresh = useCallback(async (): Promise<AppData> => {
    const mySeq = ++seq.current;
    const next = await loadEverything();
    if (mounted.current && mySeq >= appliedSeq.current) {
      appliedSeq.current = mySeq;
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
      try {
        const next = await loadEverything();
        if (cancelled) return;
        appliedSeq.current = ++seq.current;
        setData(next);
        setRevision((r) => r + 1);
        setBootError(null);
      } catch (err) {
        if (!cancelled) setBootError(err instanceof Error ? err.message : '本地数据库初始化失败');
      }
    })();
    const unsubscribe = repo.subscribe(() => {
      void refresh().catch(() => undefined);
    });
    return () => {
      cancelled = true;
      mounted.current = false;
      unsubscribe();
    };
  }, [refresh, bootAttempt]);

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
