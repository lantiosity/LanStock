import type { GitCommitIdentity, GitOAuthProviderId, ImageAsset } from '@shared/contracts';
import type { ServerStorageConfig, SyncConfig } from '@/types';
import { getServerImageAsset, putServerImageAsset } from '@/lib/storage/client';
import { gitClient, repoInfoFromConfig } from '@/lib/sync/client';
import { utf8ToBase64 } from '@/lib/sync/crypto';
import {
  isOAuthRefreshTokenExpired,
  refreshOAuthTokenIfNeeded,
  shouldRefreshOAuthToken
} from '@/lib/sync/oauth-token';
import type { GitSyncClient } from '@/lib/sync/engine';
import {
  assetToCachedRecord,
  createImageAsset,
  imageAssetId,
  imageAssetPath,
  normalizeLcscImageUrl,
  parseImageAsset,
  serializeImageAsset,
  type CachedImageRecord
} from './image-assets';

export type ImageAssetStore = {
  get(id: string): Promise<ImageAsset | null>;
  put(asset: ImageAsset): Promise<void>;
  /** GitHub / GitLab：一次提交写入多张新主图；Gitee 与团队存储不提供该能力。 */
  putMany?(assets: ImageAsset[]): Promise<void>;
};

export type ImageAssetStoreBinding = {
  key: string;
  store: ImageAssetStore | null;
};

export type ImageSyncGitConfig = Pick<
  SyncConfig,
  'provider' | 'token' | 'repo' | 'owner' | 'repoId' | 'branch' | 'repoUrl'
>;

export type ImageSyncServerConfig = Pick<ServerStorageConfig, 'enabled' | 'serverUrl' | 'token'>;

/** 图片资产仓库连接参数：只保留真正影响上传目标与凭据的字段，避免同步状态刷新导致重建 store。 */
export type ImageStoreConnection = {
  git: ImageSyncGitConfig | null;
  server: ImageSyncServerConfig | null;
};

/**
 * 从完整配置中抽取稳定的连接参数。
 * `lastSyncAt` / `lastStatus` / `lastError` 等同步状态不属于连接，不会影响返回对象的字段。
 */
export function resolveImageStoreConnection(
  syncConfig: SyncConfig | null | undefined,
  serverStorage: ServerStorageConfig | null | undefined
): ImageStoreConnection {
  return {
    git: syncConfig
      ? {
          provider: syncConfig.provider,
          token: syncConfig.token,
          repo: syncConfig.repo,
          owner: syncConfig.owner,
          repoId: syncConfig.repoId,
          branch: syncConfig.branch,
          repoUrl: syncConfig.repoUrl
        }
      : null,
    server: serverStorage?.enabled
      ? { enabled: true, serverUrl: serverStorage.serverUrl, token: serverStorage.token }
      : null
  };
}

/** 主图 Git 上传的最小间隔：降低 GitHub 次级限流与提交膨胀的速度。 */
export const IMAGE_SYNC_GIT_MIN_INTERVAL_MS = 1_500;
/** 仅本机下载 / 团队服务器上传时每张主图之间的最小间隔。 */
export const IMAGE_SYNC_LOCAL_MIN_INTERVAL_MS = 80;
export const IMAGE_SYNC_RETRY_BASE_MS = 60_000;
export const IMAGE_SYNC_RETRY_MAX_MS = 15 * 60_000;
export const IMAGE_SYNC_AUTH_BACKOFF_MS = 5 * 60_000;
export const IMAGE_SYNC_RATE_LIMIT_BASE_MS = 60_000;
export const IMAGE_SYNC_MAX_RETRY_AFTER_MS = 6 * 60 * 60_000;
/** 单次批量提交的最大主图数量与请求体预算（服务端 /api/git/files/put 上限为 25 MiB）。 */
export const IMAGE_ASSET_BATCH_MAX_FILES = 20;
export const IMAGE_ASSET_BATCH_MAX_REQUEST_BYTES = 12 * 1024 * 1024;

export function isGitImageAssetBinding(binding: Pick<ImageAssetStoreBinding, 'key'>): boolean {
  return binding.key.startsWith('git:');
}

export function imageSyncIntervalMs(binding: Pick<ImageAssetStoreBinding, 'key'>): number {
  return isGitImageAssetBinding(binding)
    ? IMAGE_SYNC_GIT_MIN_INTERVAL_MS
    : IMAGE_SYNC_LOCAL_MIN_INTERVAL_MS;
}

/** 同步被前台同步/离开页面打断时抛出的可识别错误：不记为失败，不触发退避。 */
export class ImageSyncPausedError extends Error {
  code = 'IMAGE_SYNC_PAUSED';
  constructor() {
    super('主图同步已暂停');
    this.name = 'ImageSyncPausedError';
  }
}

export function isImageSyncPaused(error: unknown): boolean {
  if (error instanceof ImageSyncPausedError) return true;
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 'IMAGE_SYNC_PAUSED');
}

/**
 * 串行任务队列：保证主图批量同步期间不会出现两次并发上传/提交。
 * 前一个任务失败不会阻塞后续任务。
 */
export function createSerialTaskQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };
}

/**
 * 将待上传主图拆为可直接交给 Git 批量接口的分组：
 * 同时受文件数量与估算请求体字节数限制，避免大图批次触碰 25 MiB 请求体上限。
 */
export function planImageAssetBatches(assets: ImageAsset[]): ImageAsset[][] {
  const batches: ImageAsset[][] = [];
  let current: ImageAsset[] = [];
  let currentBytes = 512;
  const encoder = new TextEncoder();
  for (const asset of assets) {
    const path = imageAssetPath(asset.id);
    const contentBase64Bytes = Math.ceil(encoder.encode(serializeImageAsset(asset)).length / 3) * 4;
    const entryBytes = contentBase64Bytes + path.length + 80;
    if (
      current.length > 0 &&
      (current.length >= IMAGE_ASSET_BATCH_MAX_FILES ||
        currentBytes + entryBytes > IMAGE_ASSET_BATCH_MAX_REQUEST_BYTES)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 512;
    }
    current.push(asset);
    currentBytes += entryBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export type ImageSyncFailureKind = 'auth' | 'forbidden' | 'rate-limit' | 'conflict' | 'network' | 'other';

export type ImageSyncFailure = {
  kind: ImageSyncFailureKind;
  status: number;
  code: string;
  /** 服务端返回的 Retry-After（已换算为毫秒）；没有则为 null。 */
  retryAfterMs: number | null;
  /** 为 true 时本次批量同步应立即停手，不能继续逐张重试。 */
  pausesBatch: boolean;
};

function readHeader(value: unknown, name: string): string | null {
  if (!value) return null;
  if (typeof (value as { get?: unknown }).get === 'function') {
    const got = (value as { get: (key: string) => unknown }).get(name);
    return typeof got === 'string' ? got : null;
  }
  if (typeof value === 'object') {
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
      if (key.toLowerCase() === name && typeof raw === 'string') return raw;
    }
  }
  return null;
}

function parseRetryAfter(raw: unknown, now: number): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // 数值按秒处理（RFC 7231 Retry-After 为秒）；已明显是毫秒时间戳时按绝对时间。
    const ms = raw > 1_000_000_000 ? raw - now : raw * 1000;
    return Math.min(IMAGE_SYNC_MAX_RETRY_AFTER_MS, Math.max(0, Math.round(ms)));
  }
  const text = String(raw).trim();
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) {
    return Math.min(IMAGE_SYNC_MAX_RETRY_AFTER_MS, Math.max(0, Math.round(Number(text) * 1000)));
  }
  const at = Date.parse(text);
  if (Number.isFinite(at)) {
    return Math.min(IMAGE_SYNC_MAX_RETRY_AFTER_MS, Math.max(0, at - now));
  }
  return null;
}

function retryAfterFromError(error: unknown, now: number): number | null {
  if (!error || typeof error !== 'object') return null;
  const e = error as Record<string, unknown>;
  if (typeof e.retryAfterMs === 'number' && Number.isFinite(e.retryAfterMs)) {
    return Math.min(IMAGE_SYNC_MAX_RETRY_AFTER_MS, Math.max(0, Math.round(e.retryAfterMs)));
  }
  for (const key of ['retryAfterSeconds', 'retryAfter']) {
    if (e[key] !== undefined && e[key] !== null) {
      const parsed = parseRetryAfter(e[key], now);
      if (parsed !== null) return parsed;
    }
  }
  const response = e.response as { headers?: unknown } | undefined;
  for (const headers of [e.headers, response?.headers, e.cause]) {
    if (!headers) continue;
    const retryAfterRaw = readHeader(headers, 'retry-after');
    if (retryAfterRaw !== null) {
      const parsed = parseRetryAfter(retryAfterRaw, now);
      if (parsed !== null) return parsed;
    }
    const resetRaw = readHeader(headers, 'x-ratelimit-reset');
    if (resetRaw !== null) {
      // x-ratelimit-reset 是 Unix 秒时间戳
      const resetSeconds = Number(resetRaw);
      if (Number.isFinite(resetSeconds) && resetSeconds > 0) {
        return Math.min(
          IMAGE_SYNC_MAX_RETRY_AFTER_MS,
          Math.max(0, Math.round(resetSeconds * 1000 - now))
        );
      }
    }
  }
  return null;
}

/** 归类主图同步失败：401/403/429 必须立即暂停整批请求，避免狂发触发更严厉限流。 */
export function classifyImageSyncFailure(error: unknown, now = Date.now()): ImageSyncFailure {
  const e = (error && typeof error === 'object' ? error : {}) as {
    status?: unknown;
    code?: unknown;
    message?: unknown;
  };
  const status = typeof e.status === 'number' && Number.isFinite(e.status) ? e.status : 0;
  const code = typeof e.code === 'string' ? e.code.toUpperCase() : '';
  const message = typeof e.message === 'string' ? e.message : '';
  const retryAfterMs = retryAfterFromError(error, now);
  if (status === 401 || code === 'AUTH') {
    return { kind: 'auth', status, code, retryAfterMs, pausesBatch: true };
  }
  if (status === 429 || code === 'RATE_LIMIT' || /rate.?limit|too many requests|请求过于频繁|限流/i.test(message)) {
    return { kind: 'rate-limit', status, code, retryAfterMs, pausesBatch: true };
  }
  if (status === 403 || code === 'FORBIDDEN') {
    return { kind: 'forbidden', status, code, retryAfterMs, pausesBatch: true };
  }
  if (status === 409 || status === 412 || code === 'CONFLICT') {
    return { kind: 'conflict', status, code, retryAfterMs, pausesBatch: false };
  }
  if (code === 'NETWORK' || code === 'TIMEOUT' || /Failed to fetch|NetworkError|Load failed|timeout/i.test(message)) {
    return { kind: 'network', status, code, retryAfterMs, pausesBatch: false };
  }
  return { kind: 'other', status, code, retryAfterMs, pausesBatch: false };
}

/** 单张主图失败后的重试间隔：指数退避，存在 Retry-After 时至少等待该时长。 */
export function imageSyncRetryDelayMs(attempt: number, failure: ImageSyncFailure): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const exponential = Math.min(
    IMAGE_SYNC_RETRY_MAX_MS,
    IMAGE_SYNC_RETRY_BASE_MS * Math.pow(2, Math.min(6, safeAttempt - 1))
  );
  const retryAfter = failure.retryAfterMs;
  if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(IMAGE_SYNC_MAX_RETRY_AFTER_MS, Math.max(exponential, retryAfter));
  }
  return exponential;
}

/** 整批暂停时长：401 默认 5 分钟；429/403 指数增长；有 Retry-After 时优先遵守且至少等于它。 */
export function imageSyncBatchPauseMs(consecutiveStops: number, failure: ImageSyncFailure): number {
  const stops = Math.max(1, Math.floor(consecutiveStops));
  const base = failure.kind === 'auth' ? IMAGE_SYNC_AUTH_BACKOFF_MS : IMAGE_SYNC_RATE_LIMIT_BASE_MS;
  const exponential = Math.min(
    IMAGE_SYNC_RETRY_MAX_MS,
    base * Math.pow(2, Math.min(6, stops - 1))
  );
  const retryAfter = failure.retryAfterMs;
  if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(IMAGE_SYNC_MAX_RETRY_AFTER_MS, Math.max(exponential, retryAfter));
  }
  return exponential;
}

export type ImageSyncOAuthDeps = {
  loadConfig: () => Promise<SyncConfig | null>;
  refresh: (provider: GitOAuthProviderId, refreshToken: string, clientId?: string) => Promise<{
    token: string;
    refreshToken?: string;
    expiresIn?: number;
    refreshTokenExpiresIn?: number;
  }>;
  save: (config: SyncConfig) => Promise<void | boolean>;
  now?: () => number;
};

export type ImageSyncOAuthResult = {
  config: SyncConfig | null;
  refreshed: boolean;
  /** 是否已经处于需要续期但续期失败/不可用的状态（宿主应降级为仅本机缓存下载）。 */
  authUnavailable: boolean;
  error?: string;
};

/**
 * 主图同步开始前准备最新 Git 配置：读取最新持久化配置，并在 GitHub App OAuth 令牌即将过期/已过期时刷新。
 * 刷新失败不抛出，返回 authUnavailable 让宿主降级到本机缓存，避免继续用过期令牌狂发 401。
 */
export async function prepareImageSyncGitConfig(
  deps: ImageSyncOAuthDeps
): Promise<ImageSyncOAuthResult> {
  let config: SyncConfig | null;
  try {
    config = await deps.loadConfig();
  } catch (error) {
    return {
      config: null,
      refreshed: false,
      authUnavailable: true,
      error: error instanceof Error ? error.message : '读取同步配置失败'
    };
  }
  if (!config) return { config: null, refreshed: false, authUnavailable: false };
  const now = deps.now?.() ?? Date.now();
  if (!shouldRefreshOAuthToken(config, now)) {
    return { config, refreshed: false, authUnavailable: false };
  }
  try {
    if (isOAuthRefreshTokenExpired(config, now)) {
      const providerName = config.provider === 'gitlab' ? 'GitLab' : 'GitHub';
      throw new Error(`${providerName} 授权续期凭证已过期，请重新授权登录`);
    }
    const result = await refreshOAuthTokenIfNeeded(config, {
      refresh: deps.refresh,
      save: deps.save,
      loadConfig: deps.loadConfig,
      now: deps.now
    });
    return { config: result.config, refreshed: result.refreshed, authUnavailable: false };
  } catch (error) {
    return {
      config,
      refreshed: false,
      authUnavailable: true,
      error: error instanceof Error ? error.message : `${config.provider === 'gitlab' ? 'GitLab' : 'GitHub'} 授权续期失败`
    };
  }
}

function isGitConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: string; status?: number };
  return e.code === 'CONFLICT' || e.status === 409 || e.status === 412;
}

/**
 * 每张主图单独存为一个字符串文件：lanstock-images/<id>.json。
 * 文件体积很小、可安全落在 Git Contents API 限制内，按资产 ID 幂等写入；
 * 其他设备无需清单即可根据物品的主图地址计算同一路径并按需拉取。
 */
export function createGitImageAssetStore(
  config: ImageSyncGitConfig,
  git: GitSyncClient = gitClient,
  identity?: GitCommitIdentity
): ImageAssetStore {
  const repo = repoInfoFromConfig(config);
  const auth = { provider: config.provider, token: config.token, repo };
  const store: ImageAssetStore = {
    async get(id) {
      const file = await git.getFile({ ...auth, path: imageAssetPath(id) });
      if (!file.exists || !file.content) return null;
      return parseImageAsset(file.content, id);
    },
    async put(asset) {
      const path = imageAssetPath(asset.id);
      for (let attempt = 0; attempt < 3; attempt++) {
        const file = await git.getFile({ ...auth, path });
        if (file.exists && file.content) {
          const existing = parseImageAsset(file.content, asset.id);
          if (existing) return;
        }
        try {
          await git.putFile({
            ...auth,
            path,
            message: `sync: 立创主图 ${asset.id.slice(0, 12)}`,
            contentBase64: utf8ToBase64(serializeImageAsset(asset)),
            version: file.version,
            revision: file.revision,
            ...(identity ? { identity } : {})
          });
          return;
        } catch (error) {
          if (!isGitConflict(error) || attempt === 2) throw error;
        }
      }
    }
  };
  // GitHub / GitLab 支持多文件一次提交；Gitee 仍逐张走文件 API。
  if (config.provider !== 'gitee' && typeof git.putFiles === 'function') {
    const putFiles = git.putFiles.bind(git);
    store.putMany = async (assets) => {
      if (assets.length === 0) return;
      await putFiles({
        ...auth,
        message: `sync: 立创主图 ${assets.length} 张`,
        files: assets.map((asset) => ({
          path: imageAssetPath(asset.id),
          contentBase64: utf8ToBase64(serializeImageAsset(asset))
        })),
        ...(identity ? { identity } : {})
      });
    };
  }
  return store;
}

export function createServerImageAssetStore(serverUrl: string, token: string): ImageAssetStore {
  return {
    async get(id) {
      const asset = await getServerImageAsset(serverUrl, token, id);
      return asset ? parseImageAsset(asset, id) : null;
    },
    async put(asset) {
      await putServerImageAsset(serverUrl, token, asset);
    }
  };
}

/**
 * 根据当前连接模式返回图片资产仓库：团队服务器模式优先；
 * 否则使用 Git 私有同步仓库；未配置同步时返回 null（仅本机缓存）。
 */
export function resolveImageAssetStore(
  syncConfig: ImageSyncGitConfig | null | undefined,
  serverStorage: ImageSyncServerConfig | null | undefined,
  identity?: GitCommitIdentity
): ImageAssetStoreBinding {
  if (serverStorage?.enabled && serverStorage.serverUrl && serverStorage.token) {
    return {
      key: `server:${serverStorage.serverUrl}`,
      store: createServerImageAssetStore(serverStorage.serverUrl, serverStorage.token)
    };
  }
  if (syncConfig?.provider && syncConfig.token && syncConfig.repo && syncConfig.owner) {
    const repo = repoInfoFromConfig(syncConfig);
    return {
      key: `git:${repo.provider}:${repo.fullName}@${repo.branch}`,
      store: createGitImageAssetStore(syncConfig, gitClient, identity)
    };
  }
  return { key: '', store: null };
}

export type SyncImageAssetDeps = {
  store: ImageAssetStore | null;
  storeKey: string;
  loadLocal: (url: string) => Promise<CachedImageRecord | undefined>;
  saveLocal: (record: CachedImageRecord) => Promise<void>;
  download: (url: string) => Promise<{ dataUrl: string; contentType: string; bytes: number }>;
  now?: () => string;
  /** 同步/团队服务器同步开始或页面卸载时返回 true，在下一个网络步骤前停止。 */
  shouldStop?: () => boolean;
};

export type SyncImageAssetResult = {
  status: 'cached' | 'downloaded' | 'uploaded' | 'pulled' | 'synced';
  record: CachedImageRecord;
};

/**
 * 空闲图片同步的单个资产状态机：
 * - 未配置远端仓库：缺少则从立创下载并写本机缓存；
 * - 已配置：远端存在则拉取到本机；远端不存在则复用本机缓存或从立创下载后上传；
 * - 已确认存在于当前远端仓库的缓存直接跳过。
 */
export async function syncImageAsset(
  urlInput: string,
  deps: SyncImageAssetDeps
): Promise<SyncImageAssetResult> {
  const url = normalizeLcscImageUrl(urlInput);
  if (!url) throw new Error('仅支持同步立创商城主图');
  const id = imageAssetId(url);
  const now = deps.now ?? (() => new Date().toISOString());
  const ensureActive = () => {
    if (deps.shouldStop?.()) throw new ImageSyncPausedError();
  };
  ensureActive();
  const existing = await deps.loadLocal(url);
  ensureActive();

  if (!deps.store) {
    if (existing) return { status: 'cached', record: existing };
    const downloaded = await deps.download(url);
    ensureActive();
    const record: CachedImageRecord = {
      url,
      id,
      dataUrl: downloaded.dataUrl,
      contentType: downloaded.contentType,
      bytes: downloaded.bytes,
      cachedAt: now()
    };
    await deps.saveLocal(record);
    return { status: 'downloaded', record };
  }

  if (existing?.syncedStore === deps.storeKey) {
    return { status: 'cached', record: existing };
  }

  const remote = await deps.store.get(id);
  ensureActive();
  if (remote) {
    if (existing && existing.dataUrl === remote.dataUrl && existing.syncedStore === deps.storeKey) {
      return { status: 'cached', record: existing };
    }
    const record = assetToCachedRecord(remote, deps.storeKey, existing?.cachedAt ?? now());
    await deps.saveLocal(record);
    return { status: 'pulled', record };
  }

  let record = existing;
  let downloaded = false;
  if (!record) {
    const result = await deps.download(url);
    ensureActive();
    record = {
      url,
      id,
      dataUrl: result.dataUrl,
      contentType: result.contentType,
      bytes: result.bytes,
      cachedAt: now()
    };
    await deps.saveLocal(record);
    downloaded = true;
  }
  const asset = createImageAsset(record, now());
  if (!asset) throw new Error('主图缓存数据无效，无法同步');
  ensureActive();
  await deps.store.put(asset);
  ensureActive();
  const synced: CachedImageRecord = { ...record, syncedStore: deps.storeKey, syncedAt: asset.updatedAt };
  await deps.saveLocal(synced);
  return { status: downloaded ? 'downloaded' : 'uploaded', record: synced };
}
