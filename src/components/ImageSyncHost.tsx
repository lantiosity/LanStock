import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '@/context/AppContext';
import { useSync } from '@/context/SyncContext';
import { useServerStorage } from '@/context/ServerStorageContext';
import { repo } from '@/db/repository';
import { gitClient } from '@/lib/sync/client';
import { gitSyncSessionKey, withSyncTargetBindingLock } from '@/lib/sync/engine';
import { isSameSyncBinding } from '@/lib/sync/binding';
import {
  cacheImageRecord,
  collectLcscImageUrls,
  downloadLcscImage,
  getCachedImageMetaSync,
  hydrateImageCache,
  loadCachedImageRecord
} from '@/lib/image-cache';
import type { ImageAsset } from '@shared/contracts';
import { assetToCachedRecord, createImageAsset, imageAssetId, type CachedImageRecord } from '@/lib/image-assets';
import {
  classifyImageSyncFailure,
  createSerialTaskQueue,
  IMAGE_SYNC_AUTH_BACKOFF_MS,
  IMAGE_SYNC_GIT_MIN_INTERVAL_MS,
  IMAGE_SYNC_LOCAL_MIN_INTERVAL_MS,
  imageSyncBatchPauseMs,
  imageSyncIntervalMs,
  imageSyncRetryDelayMs,
  isGitImageAssetBinding,
  isImageSyncPaused,
  prepareImageSyncGitConfig,
  planImageAssetBatches,
  resolveImageAssetStore,
  resolveImageStoreConnection,
  syncImageAsset,
  type ImageAssetStoreBinding,
  type ImageSyncFailureKind
} from '@/lib/image-sync';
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

/** 可被同步开始打断的等待：每 100ms 检查一次是否应该停下。 */
async function sleepInterruptible(ms: number, shouldStop: () => boolean): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (shouldStop()) return;
    const remaining = end - Date.now();
    if (remaining <= 0) return;
    await new Promise((resolve) => { setTimeout(resolve, Math.min(100, remaining)); });
  }
}

type FailedImageState = { attempts: number; retryAt: number; kind: ImageSyncFailureKind };

/** Android WebView 上放宽本机下载 / 团队上传的间隔，给滚动和页签切换让出主线程。 */
const ANDROID_LOCAL_IMAGE_SYNC_INTERVAL_MS = 240;

/**
 * 空闲主图同步器：
 * 1. 启动时仅把 IndexedDB 中缓存的主图元数据载入内存，dataUrl 由 ItemGlyph / 上传逻辑按需惰性读取；
 * 2. 仅在没有主同步、也没有团队服务器同步且网络可用时，按空闲队列逐张处理立创主图：
 *    - 未配置同步：从立创下载并缓存到本机；
 *    - 已配置同步：远端存在则拉取到本机，不存在则下载（或复用本地）后上传到独立图片资产通道；
 *      Git 模式下上传前按需刷新 GitHub App OAuth 令牌，并做最小间隔节流与指数退避；
 * 3. 批量处理串行执行（前一任务结束才开始下一次），切换绑定仅清理失败队列，同步状态刷新不会重建 store。
 * 主图不写入库存文本同步文件，也不阻塞文本同步。
 */
export function ImageSyncHost() {
  const { ready, items, settings, syncConfig, serverStorage } = useApp();
  const { syncing } = useSync();
  const { syncing: serverSyncing } = useServerStorage();
  const [cacheReady, setCacheReady] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine !== false);
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
  );
  const failedRef = useRef(new Map<string, FailedImageState>());
  const batchPausedUntilRef = useRef(0);
  const authBackoffUntilRef = useRef(0);
  const rateLimitStopsRef = useRef(0);
  /** 上一次实际向 Git 发起主图同步（含 get/put）结束的时间：跨批次也保证最小上传间隔。 */
  const lastGitActivityAtRef = useRef(0);
  const gateRef = useRef(createSerialTaskQueue());
  const passTokenRef = useRef(0);

  const blocked = syncing || serverSyncing;
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  const onlineRef = useRef(online);
  onlineRef.current = online;

  const urls = useMemo(() => collectLcscImageUrls(items), [items]);
  const urlsKey = urls.join('\n');
  const commitIdentity = useMemo(
    () => gitCommitIdentityForDevice({ id: settings.deviceId, name: settings.deviceName }),
    [settings.deviceId, settings.deviceName]
  );

  // 仅以真正影响连接/凭据的字段作为依赖：同步状态、时间戳刷新不会重建 store 或打断队列。
  const connection = useMemo(
    () => resolveImageStoreConnection(syncConfig, serverStorage),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      syncConfig?.provider,
      syncConfig?.token,
      syncConfig?.repo,
      syncConfig?.owner,
      syncConfig?.repoId,
      syncConfig?.branch,
      syncConfig?.repoUrl,
      serverStorage?.enabled,
      serverStorage?.serverUrl,
      serverStorage?.token
    ]
  );
  const binding = useMemo(
    () => resolveImageAssetStore(connection.git, connection.server, commitIdentity),
    [connection, commitIdentity]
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
    const onOnline = () => {
      // 网络恢复后立即重试此前因网络错误而退避的主图；限流/鉴权等错误继续遵守退避。
      for (const [url, state] of failedRef.current) {
        if (state.kind === 'network') failedRef.current.delete(url);
      }
      setOnline(true);
    };
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => setPageVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  useEffect(() => {
    // 切换同步仓库或团队服务器后，重新尝试此前失败的主图。
    failedRef.current.clear();
    rateLimitStopsRef.current = 0;
  }, [binding.key]);

  useEffect(() => {
    // 同一目标但令牌/凭据变化（如 OAuth 续期）时解除鉴权/限流暂停，但保留单图失败历史。
    batchPausedUntilRef.current = 0;
    authBackoffUntilRef.current = 0;
  }, [binding]);

  useEffect(() => {
    if (!ready || !cacheReady || blocked || !online || !pageVisible || urls.length === 0) return;
    const passToken = ++passTokenRef.current;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const shouldStop = () =>
      cancelled ||
      passTokenRef.current !== passToken ||
      blockedRef.current ||
      !onlineRef.current ||
      (typeof document !== 'undefined' && document.visibilityState === 'hidden');
    const known = new Set(urls);
    for (const url of failedRef.current.keys()) {
      if (!known.has(url)) failedRef.current.delete(url);
    }

    const runPass = async (): Promise<number | null> => {
      if (shouldStop()) return null;
      // 已经全部缓存/同步时不做任何网络请求（包括 OAuth 续期）。
      const needsWork = urls.some((url) => {
        const meta = getCachedImageMetaSync(url);
        return binding.store ? meta?.syncedStore !== binding.key : !meta;
      });
      if (!needsWork) return null;

      // 1. Git 模式下先按需刷新 GitHub App OAuth 令牌，让本次资产 store 使用最新令牌。
      let effectiveBinding: ImageAssetStoreBinding = binding;
      let localOnly = false;
      if (isGitImageAssetBinding(binding)) {
        if (authBackoffUntilRef.current > Date.now()) {
          localOnly = true;
        } else {
          const oauthBindingConfig = await repo.getSyncConfig();
          const auth = await prepareImageSyncGitConfig({
            loadConfig: () => repo.getSyncConfig(),
            refresh: (provider, refreshToken, clientId) =>
              gitClient.oauthRefresh(provider, refreshToken, clientId),
            save: async (config) => {
              // 后台续期与断开连接/切换团队存储/修改口令竞争时，绝不覆盖更新的会话配置。
              return withSyncTargetBindingLock(async () => {
                const [team, current] = await Promise.all([
                  repo.getServerStorageConfig(),
                  repo.getSyncConfig()
                ]);
                if (!oauthBindingConfig || team?.enabled || !current) return false;
                // 仅校验仍绑定同一仓库；口令/加密设置在续期期间被修改时仍要保存新令牌，
                // 否则上游已轮换生效的新 refreshToken 会丢失并导致必须重新授权。
                if (!isSameSyncBinding(current, oauthBindingConfig)) return false;
                await repo.saveSyncConfig({
                  ...current,
                  token: config.token,
                  refreshToken: config.refreshToken,
                  tokenExpiresAt: config.tokenExpiresAt,
                  refreshTokenExpiresAt: config.refreshTokenExpiresAt
                });
                config.encryption = current.encryption;
                config.passphrase = current.passphrase;
                return true;
              });
            }
          });
          if (shouldStop()) return null;
          if (auth.authUnavailable) {
            // 续期失败不阻塞本机缓存/下载：本轮降级为仅本机缓存，不再向 Git 发出必然 401 的请求。
            localOnly = true;
            authBackoffUntilRef.current = Date.now() + IMAGE_SYNC_AUTH_BACKOFF_MS;
          } else if (auth.config) {
            const [latest, team] = await Promise.all([
              repo.getSyncConfig(),
              repo.getServerStorageConfig()
            ]);
            if (team?.enabled || !latest || gitSyncSessionKey(latest) !== gitSyncSessionKey(auth.config)) {
              return null;
            }
            effectiveBinding = resolveImageAssetStore(latest, connection.server, commitIdentity);
          }
        }
      }
      if (localOnly) {
        effectiveBinding = { key: binding.key, store: null };
      }
      const interval = localOnly
        ? IMAGE_SYNC_LOCAL_MIN_INTERVAL_MS
        : imageSyncIntervalMs(effectiveBinding);
      const throttledGit = !localOnly && isGitImageAssetBinding(effectiveBinding);
      const syncInterval =
        !throttledGit && import.meta.env.VITE_TARGET === 'android'
          ? Math.max(interval, ANDROID_LOCAL_IMAGE_SYNC_INTERVAL_MS)
          : interval;
      let nextWakeAt: number | null = null;

      const batchStore = throttledGit && effectiveBinding.store?.putMany ? effectiveBinding.store : null;
      if (batchStore?.putMany) {
        // GitHub / GitLab 批量模式：逐张读取远端并准备本地缓存（不按 1.5 秒节流），
        // 然后把缺失的主图按文件数与请求体预算分批，一次提交写入多张。
        const putMany = batchStore.putMany.bind(batchStore);
        const nowIso = () => new Date().toISOString();
        const pendingUrls = urls.filter((url) => {
          const meta = getCachedImageMetaSync(url);
          return meta?.syncedStore !== effectiveBinding.key;
        });
        const prepared: Array<{ url: string; record: CachedImageRecord; asset: ImageAsset }> = [];
        const preparedById = new Map<string, { url: string; record: CachedImageRecord; asset: ImageAsset }>();
        const recordFailure = (url: string, error: unknown): void => {
          const failure = classifyImageSyncFailure(error, Date.now());
          const attempts = (failedRef.current.get(url)?.attempts ?? 0) + 1;
          const retryAt = Date.now() + imageSyncRetryDelayMs(attempts, failure);
          failedRef.current.set(url, { attempts, retryAt, kind: failure.kind });
          nextWakeAt = nextWakeAt === null ? retryAt : Math.min(nextWakeAt, retryAt);
        };
        const pauseBatch = (failure: ReturnType<typeof classifyImageSyncFailure>): void => {
          rateLimitStopsRef.current += 1;
          batchPausedUntilRef.current = Date.now() + imageSyncBatchPauseMs(rateLimitStopsRef.current, failure);
          if (failure.kind === 'auth') authBackoffUntilRef.current = batchPausedUntilRef.current;
          nextWakeAt =
            nextWakeAt === null ? batchPausedUntilRef.current : Math.min(nextWakeAt, batchPausedUntilRef.current);
        };
        const markSuccess = (url: string): void => {
          failedRef.current.delete(url);
          rateLimitStopsRef.current = 0;
          authBackoffUntilRef.current = 0;
        };

        for (const url of pendingUrls) {
          if (shouldStop()) return null;
          const pausedUntil = batchPausedUntilRef.current;
          if (pausedUntil > Date.now()) {
            nextWakeAt = nextWakeAt === null ? pausedUntil : Math.min(nextWakeAt, pausedUntil);
            break;
          }
          const failed = failedRef.current.get(url);
          if (failed && failed.retryAt > Date.now()) continue;
          try {
            const id = imageAssetId(url);
            const remote = await batchStore.get(id);
            lastGitActivityAtRef.current = Date.now();
            if (shouldStop()) return null;
            if (remote) {
              const existing = await loadCachedImageRecord(url);
              const record = assetToCachedRecord(remote, effectiveBinding.key, existing?.cachedAt ?? nowIso());
              await cacheImageRecord(record);
              markSuccess(url);
              continue;
            }
            let record = await loadCachedImageRecord(url);
            if (!record) {
              const downloaded = await downloadLcscImage(url);
              if (shouldStop()) return null;
              record = {
                url,
                id,
                dataUrl: downloaded.dataUrl,
                contentType: downloaded.contentType,
                bytes: downloaded.bytes,
                cachedAt: nowIso()
              };
              await cacheImageRecord(record);
            }
            const asset = createImageAsset(record, nowIso());
            if (!asset) throw new Error('主图缓存数据无效，无法同步');
            const item = { url, record, asset };
            prepared.push(item);
            preparedById.set(asset.id, item);
          } catch (error) {
            if (isImageSyncPaused(error) || shouldStop()) return null;
            const failure = classifyImageSyncFailure(error, Date.now());
            if (failure.pausesBatch) {
              pauseBatch(failure);
              break;
            }
            recordFailure(url, error);
          }
        }

        if (prepared.length > 0 && !shouldStop()) {
          for (const batch of planImageAssetBatches(prepared.map((item) => item.asset))) {
            if (shouldStop()) return null;
            if (batchPausedUntilRef.current > Date.now()) {
              nextWakeAt =
                nextWakeAt === null ? batchPausedUntilRef.current : Math.min(nextWakeAt, batchPausedUntilRef.current);
              break;
            }
            const remaining = lastGitActivityAtRef.current + IMAGE_SYNC_GIT_MIN_INTERVAL_MS - Date.now();
            if (remaining > 0) {
              await sleepInterruptible(remaining, shouldStop);
              if (shouldStop()) return null;
            }
            try {
              await putMany(batch);
              lastGitActivityAtRef.current = Date.now();
              for (const asset of batch) {
                const item = preparedById.get(asset.id);
                if (!item) continue;
                const synced: CachedImageRecord = {
                  ...item.record,
                  syncedStore: effectiveBinding.key,
                  syncedAt: asset.updatedAt
                };
                await cacheImageRecord(synced);
                markSuccess(item.url);
              }
            } catch (error) {
              lastGitActivityAtRef.current = Date.now();
              if (isImageSyncPaused(error) || shouldStop()) return null;
              const failure = classifyImageSyncFailure(error, Date.now());
              if (failure.pausesBatch) pauseBatch(failure);
              for (const asset of batch) {
                const item = preparedById.get(asset.id);
                if (item) recordFailure(item.url, error);
              }
              if (failure.pausesBatch) break;
            }
          }
        }
      } else for (const url of urls) {
        if (shouldStop()) return null;
        const meta = getCachedImageMetaSync(url);
        if (!effectiveBinding.store && meta) continue;
        if (effectiveBinding.store && meta?.syncedStore === effectiveBinding.key) continue;
        const pausedUntil = batchPausedUntilRef.current;
        if (pausedUntil > Date.now()) {
          nextWakeAt = nextWakeAt === null ? pausedUntil : Math.min(nextWakeAt, pausedUntil);
          break;
        }
        const failed = failedRef.current.get(url);
        if (failed && failed.retryAt > Date.now()) {
          nextWakeAt = nextWakeAt === null ? failed.retryAt : Math.min(nextWakeAt, failed.retryAt);
          continue;
        }
        if (throttledGit) {
          // 跨批次也保持最小间隔：上一次 Git 请求结束后至少间隔 1.5 秒再处理下一张。
          const remaining =
            lastGitActivityAtRef.current + IMAGE_SYNC_GIT_MIN_INTERVAL_MS - Date.now();
          if (remaining > 0) {
            await sleepInterruptible(remaining, shouldStop);
            if (shouldStop()) return null;
          }
        }
        try {
          await syncImageAsset(url, {
            store: effectiveBinding.store,
            storeKey: effectiveBinding.key,
            loadLocal: (value) => loadCachedImageRecord(value),
            saveLocal: (record) => cacheImageRecord(record),
            download: (value) => downloadLcscImage(value),
            shouldStop
          });
          failedRef.current.delete(url);
          rateLimitStopsRef.current = 0;
          authBackoffUntilRef.current = 0;
        } catch (error) {
          if (isImageSyncPaused(error) || shouldStop()) return null;
          const failure = classifyImageSyncFailure(error, Date.now());
          if (failure.pausesBatch) {
            // 401 / 403 / 429：立即暂停整批请求，避免继续狂发与历史膨胀。
            rateLimitStopsRef.current += 1;
            const pause = imageSyncBatchPauseMs(rateLimitStopsRef.current, failure);
            batchPausedUntilRef.current = Date.now() + pause;
            if (failure.kind === 'auth') {
              authBackoffUntilRef.current = Date.now() + pause;
            }
            nextWakeAt =
              nextWakeAt === null ? batchPausedUntilRef.current : Math.min(nextWakeAt, batchPausedUntilRef.current);
            break;
          }
          const attempts = (failedRef.current.get(url)?.attempts ?? 0) + 1;
          const retryAt = Date.now() + imageSyncRetryDelayMs(attempts, failure);
          failedRef.current.set(url, { attempts, retryAt, kind: failure.kind });
          nextWakeAt = nextWakeAt === null ? retryAt : Math.min(nextWakeAt, retryAt);
        } finally {
          if (throttledGit) lastGitActivityAtRef.current = Date.now();
        }
        if (shouldStop()) return null;
        if (!throttledGit && syncInterval > 0) {
          await sleepInterruptible(syncInterval, shouldStop);
          if (shouldStop()) return null;
        }
      }

      const now = Date.now();
      if (batchPausedUntilRef.current > now) {
        nextWakeAt =
          nextWakeAt === null ? batchPausedUntilRef.current : Math.min(nextWakeAt, batchPausedUntilRef.current);
      }
      if (authBackoffUntilRef.current > now) {
        nextWakeAt =
          nextWakeAt === null ? authBackoffUntilRef.current : Math.min(nextWakeAt, authBackoffUntilRef.current);
      }
      for (const url of urls) {
        const meta = getCachedImageMetaSync(url);
        if (!effectiveBinding.store && meta) continue;
        if (effectiveBinding.store && meta?.syncedStore === effectiveBinding.key) continue;
        const failed = failedRef.current.get(url);
        if (failed && failed.retryAt > now) {
          nextWakeAt = nextWakeAt === null ? failed.retryAt : Math.min(nextWakeAt, failed.retryAt);
        }
      }
      return nextWakeAt;
    };

    const cancelIdle = scheduleIdle(() => {
      void gateRef.current(async () => {
        if (shouldStop()) return;
        let nextWakeAt: number | null;
        try {
          nextWakeAt = await runPass();
        } catch {
          // 单次批量异常不影响其他后台任务，下一轮重试。
          nextWakeAt = Date.now() + 60_000;
        }
        if (shouldStop() || nextWakeAt === null || nextWakeAt <= Date.now()) return;
        retryTimer = setTimeout(() => {
          if (!cancelled) setRetryTick((tick) => tick + 1);
        }, Math.max(1_000, nextWakeAt - Date.now()));
      });
    }, 1_500);

    return () => {
      cancelled = true;
      cancelIdle();
      if (retryTimer) clearTimeout(retryTimer);
    };
    // urls 仅在 urlsKey 变化时使用新值；不要把 items/urls 的引用变化直接作为依赖，
    // 否则数据刷新（如写入 syncedStore / cachedAt）会不断打断正在进行的队列。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, cacheReady, syncing, serverSyncing, online, pageVisible, binding, connection, commitIdentity, urlsKey, retryTick]);

  return null;
}
