import type { GitCommitIdentity, ImageAsset } from '@shared/contracts';
import type { ServerStorageConfig, SyncConfig } from '@/types';
import { getServerImageAsset, putServerImageAsset } from '@/lib/storage/client';
import { gitClient, repoInfoFromConfig } from '@/lib/sync/client';
import { utf8ToBase64 } from '@/lib/sync/crypto';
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
};

export type ImageAssetStoreBinding = {
  key: string;
  store: ImageAssetStore | null;
};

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
  config: Pick<SyncConfig, 'provider' | 'token' | 'repo' | 'owner' | 'repoId' | 'branch' | 'repoUrl'>,
  git: GitSyncClient = gitClient,
  identity?: GitCommitIdentity
): ImageAssetStore {
  const repo = repoInfoFromConfig(config);
  const auth = { provider: config.provider, token: config.token, repo };
  return {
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
  syncConfig: SyncConfig | null | undefined,
  serverStorage: Pick<ServerStorageConfig, 'enabled' | 'serverUrl' | 'token'> | null | undefined,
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
  const existing = await deps.loadLocal(url);

  if (!deps.store) {
    if (existing) return { status: 'cached', record: existing };
    const downloaded = await deps.download(url);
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
  await deps.store.put(asset);
  const synced: CachedImageRecord = { ...record, syncedStore: deps.storeKey, syncedAt: asset.updatedAt };
  await deps.saveLocal(synced);
  return { status: downloaded ? 'downloaded' : 'uploaded', record: synced };
}
