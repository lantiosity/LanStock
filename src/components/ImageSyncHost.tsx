import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '@/context/AppContext';
import { useSync } from '@/context/SyncContext';
import {
  cacheImageRecord,
  collectLcscImageUrls,
  downloadLcscImage,
  getCachedImageRecordSync,
  hydrateImageCache
} from '@/lib/image-cache';
import { resolveImageAssetStore, syncImageAsset } from '@/lib/image-sync';
import { gitCommitIdentityForDevice } from '@/lib/git-commit-identity';

type IdleWindow = Window & {
  requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

function scheduleIdle(callback: () => void, timeoutMs: number): () => void {
  const win = typeof window !== 'undefined' ? (window as IdleWindow) : null;
  if (win?.requestIdleCallback) {
    const id = win.requestIdleCallback(() => callback(), { timeout: timeoutMs });
    return () => win.cancelIdleCallback?.(id);
  }
  const id = setTimeout(callback, Math.min(timeoutMs, 1500));
  return () => clearTimeout(id);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 空闲主图同步器：
 * 1. 把 IndexedDB 中缓存的主图载入内存，ItemGlyph 优先使用缓存图；
 * 2. 仅在没有主同步进行且网络可用时，按空闲队列逐张处理立创主图：
 *    - 未配置同步：从立创下载并缓存到本机；
 *    - 已配置同步：远端存在则拉取到本机，不存在则下载（或复用本地）后上传到独立图片资产通道。
 * 主图不写入库存文本同步文件，也不阻塞文本同步。
 */
export function ImageSyncHost() {
  const { ready, items, settings, syncConfig, serverStorage } = useApp();
  const { syncing } = useSync();
  const [cacheReady, setCacheReady] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine !== false);
  const failedUntilRef = useRef(new Map<string, number>());

  const urls = useMemo(() => collectLcscImageUrls(items), [items]);
  const urlsKey = urls.join('\n');
  const commitIdentity = useMemo(
    () => gitCommitIdentityForDevice({ id: settings.deviceId, name: settings.deviceName }),
    [settings.deviceId, settings.deviceName]
  );
  const binding = useMemo(
    () => resolveImageAssetStore(syncConfig, serverStorage, commitIdentity),
    [syncConfig, serverStorage, commitIdentity]
  );

  useEffect(() => {
    if (!ready) return;
    let alive = true;
    void hydrateImageCache()
      .catch(() => undefined)
      .then(() => {
        if (alive) setCacheReady(true);
      });
    return () => {
      alive = false;
    };
  }, [ready]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    // 切换同步仓库或团队服务器后，重新尝试此前失败的主图。
    failedUntilRef.current.clear();
  }, [binding.key]);

  useEffect(() => {
    if (!ready || !cacheReady || syncing || !online || urls.length === 0) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const known = new Set(urls);
    for (const url of failedUntilRef.current.keys()) {
      if (!known.has(url)) failedUntilRef.current.delete(url);
    }
    const cancelIdle = scheduleIdle(() => {
      void (async () => {
        for (const url of urls) {
          if (cancelled) return;
          const local = getCachedImageRecordSync(url);
          if (!binding.store && local) continue;
          if (binding.store && local?.syncedStore === binding.key) continue;
          const retryAt = failedUntilRef.current.get(url) ?? 0;
          if (retryAt > Date.now()) continue;
          try {
            await syncImageAsset(url, {
              store: binding.store,
              storeKey: binding.key,
              loadLocal: async (value) => getCachedImageRecordSync(value),
              saveLocal: (record) => cacheImageRecord(record),
              download: (value) => downloadLcscImage(value)
            });
            failedUntilRef.current.delete(url);
          } catch {
            failedUntilRef.current.set(url, Date.now() + 60_000);
          }
          if (cancelled) return;
          await wait(80);
        }
        if (cancelled) return;
        const pending = urls
          .map((url) => failedUntilRef.current.get(url) ?? 0)
          .filter((at) => at > Date.now());
        if (pending.length > 0) {
          const waitMs = Math.max(5_000, Math.min(...pending) - Date.now());
          retryTimer = setTimeout(() => {
            if (!cancelled) setRetryTick((tick) => tick + 1);
          }, waitMs);
        }
      })();
    }, 1_500);
    return () => {
      cancelled = true;
      cancelIdle();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [ready, cacheReady, syncing, online, binding, urlsKey, retryTick]);

  return null;
}
