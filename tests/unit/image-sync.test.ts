import { describe, expect, it, vi } from 'vitest';
import type { ImageAsset } from '@shared/contracts';
import type { ServerStorageConfig, SyncConfig } from '@/types';
import {
  createImageAsset,
  imageAssetId,
  imageAssetPath,
  normalizeLcscImageUrl,
  parseImageAsset,
  serializeImageAsset,
  type CachedImageRecord
} from '@/lib/image-assets';
import {
  classifyImageSyncFailure,
  createGitImageAssetStore,
  createSerialTaskQueue,
  IMAGE_ASSET_BATCH_MAX_FILES,
  IMAGE_SYNC_AUTH_BACKOFF_MS,
  IMAGE_SYNC_GIT_MIN_INTERVAL_MS,
  IMAGE_SYNC_LOCAL_MIN_INTERVAL_MS,
  IMAGE_SYNC_RETRY_BASE_MS,
  IMAGE_SYNC_RETRY_MAX_MS,
  ImageSyncPausedError,
  imageSyncBatchPauseMs,
  imageSyncIntervalMs,
  imageSyncRetryDelayMs,
  isImageSyncPaused,
  prepareImageSyncGitConfig,
  planImageAssetBatches,
  resolveImageStoreConnection,
  resolveImageAssetStore,
  syncImageAsset,
  type ImageAssetStore
} from '@/lib/image-sync';
import type { GitSyncClient } from '@/lib/sync/engine';
import { gitCommitIdentityForDevice } from '@/lib/git-commit-identity';

const IMAGE_URL = 'https://alimg.szlcsc.com/upload/public/product/middle/20261112/abc.jpg';
const DATA_URL = `data:image/jpeg;base64,${Buffer.from('fake-jpeg').toString('base64')}`;
const UPDATED_AT = '2026-12-29T02:00:00.000Z';

function makeRecord(over: Partial<CachedImageRecord> = {}): CachedImageRecord {
  const url = over.url ?? IMAGE_URL;
  return {
    url,
    id: imageAssetId(url),
    dataUrl: DATA_URL,
    contentType: 'image/jpeg',
    bytes: 9,
    cachedAt: UPDATED_AT,
    ...over
  };
}

function makeAsset(over: Partial<ImageAsset> = {}): ImageAsset {
  const record = makeRecord();
  return {
    format: 'lanstock-image',
    version: 1,
    id: record.id,
    url: record.url,
    dataUrl: record.dataUrl,
    contentType: record.contentType,
    bytes: record.bytes,
    updatedAt: UPDATED_AT,
    ...over
  };
}

function makeSyncConfig(over: Partial<SyncConfig> = {}): SyncConfig {
  return {
    provider: 'github',
    token: 'ghp_test_token',
    accountLogin: 'lan-dev',
    accountName: 'Lan Dev',
    accountAvatarUrl: '',
    accountHtmlUrl: '',
    owner: 'lan-dev',
    repo: 'lanstock-sync',
    repoId: '1',
    branch: 'main',
    repoUrl: 'https://github.com/lan-dev/lanstock-sync',
    encryption: true,
    passphrase: 'pass',
    autoSync: true,
    createdAt: UPDATED_AT,
    lastSyncAt: null,
    lastStatus: 'idle',
    lastMessage: '',
    lastError: '',
    lastRemoteVersion: null,
    lastRemoteRevision: null,
    lastSummary: '',
    ...over
  };
}

describe('立创主图资产格式', () => {
  it('只接受立创图片主机的 HTTPS 地址，并生成稳定的 128 位资产 ID 与路径', () => {
    expect(normalizeLcscImageUrl(`  ${IMAGE_URL}#x  `)).toBe(IMAGE_URL);
    expect(normalizeLcscImageUrl('http://alimg.szlcsc.com/upload/public/product/middle/a.jpg')).toBe('');
    expect(normalizeLcscImageUrl('https://evil.example.com/a.jpg')).toBe('');
    expect(normalizeLcscImageUrl('https://user:pass@alimg.szlcsc.com/a.jpg')).toBe('');
    expect(normalizeLcscImageUrl('https://alimg.szlcsc.com:8443/a.jpg')).toBe('');
    const id = imageAssetId(IMAGE_URL);
    expect(id).toMatch(/^[a-f0-9]{32}$/);
    expect(imageAssetId(` ${IMAGE_URL} `)).toBe(id);
    expect(imageAssetId(IMAGE_URL.replace('abc.jpg', 'def.jpg'))).not.toBe(id);
    expect(imageAssetPath(id)).toBe(`lanstock-images/${id}.json`);
    expect(() => imageAssetPath('../bad')).toThrow();
  });

  it('远端资产序列化往返并拒绝格式、URL、ID 或数据不匹配的内容', () => {
    const asset = makeAsset();
    expect(createImageAsset(makeRecord(), UPDATED_AT)).toEqual(asset);
    expect(parseImageAsset(serializeImageAsset(asset), asset.id)).toEqual(asset);
    expect(parseImageAsset(asset)).toEqual(asset);
    expect(parseImageAsset('{bad json')).toBeNull();
    expect(parseImageAsset({ ...asset, format: 'other' })).toBeNull();
    expect(parseImageAsset({ ...asset, version: 2 })).toBeNull();
    expect(parseImageAsset({ ...asset, id: 'f'.repeat(32) }, asset.id)).toBeNull();
    expect(parseImageAsset({ ...asset, url: 'https://evil.example.com/a.jpg' })).toBeNull();
    expect(parseImageAsset({ ...asset, dataUrl: 'data:text/plain;base64,QQ==' })).toBeNull();
    expect(parseImageAsset({ ...asset, bytes: 0 })).toBeNull();
    expect(parseImageAsset({ ...asset, updatedAt: '' })).toBeNull();
    expect(parseImageAsset(asset, 'f'.repeat(32))).toBeNull();
  });
});

describe('单张立创主图空闲同步状态机', () => {
  function setup(over: {
    local?: CachedImageRecord;
    remote?: ImageAsset | null;
    store?: boolean;
    storeKey?: string;
  } = {}) {
    const saveLocal = vi.fn(async (_record: CachedImageRecord) => {});
    const download = vi.fn(async () => ({ dataUrl: DATA_URL, contentType: 'image/jpeg', bytes: 9 }));
    const store: ImageAssetStore | null =
      over.store === false
        ? null
        : {
            get: vi.fn(async () => over.remote ?? null),
            put: vi.fn(async (_asset: ImageAsset) => {})
          };
    return {
      saveLocal,
      download,
      store,
      loadLocal: vi.fn(async () => over.local),
      storeKey: over.storeKey ?? 'git:github:lan-dev/lanstock-sync@main'
    };
  }

  it('未配置远端同步时只从立创下载并缓存到本机', async () => {
    const deps = setup({ store: false });
    const result = await syncImageAsset(IMAGE_URL, {
      store: null,
      storeKey: '',
      loadLocal: deps.loadLocal,
      saveLocal: deps.saveLocal,
      download: deps.download,
      now: () => UPDATED_AT
    });
    expect(result.status).toBe('downloaded');
    expect(deps.download).toHaveBeenCalledWith(IMAGE_URL);
    expect(deps.saveLocal).toHaveBeenCalledWith(expect.objectContaining({ url: IMAGE_URL, dataUrl: DATA_URL }));
    expect(result.record.syncedStore).toBeUndefined();
  });

  it('本机已有缓存且无远端同步时直接跳过', async () => {
    const local = makeRecord();
    const deps = setup({ store: false, local });
    const result = await syncImageAsset(IMAGE_URL, {
      store: null,
      storeKey: '',
      loadLocal: deps.loadLocal,
      saveLocal: deps.saveLocal,
      download: deps.download
    });
    expect(result.status).toBe('cached');
    expect(deps.download).not.toHaveBeenCalled();
    expect(deps.saveLocal).not.toHaveBeenCalled();
  });

  it('已同步到当前远端仓库的缓存直接跳过', async () => {
    const local = makeRecord({ syncedStore: 'git:github:lan-dev/lanstock-sync@main' });
    const deps = setup({ local });
    const result = await syncImageAsset(IMAGE_URL, {
      store: deps.store,
      storeKey: deps.storeKey,
      loadLocal: deps.loadLocal,
      saveLocal: deps.saveLocal,
      download: deps.download
    });
    expect(result.status).toBe('cached');
    expect(deps.store?.get).not.toHaveBeenCalled();
    expect(deps.download).not.toHaveBeenCalled();
  });

  it('远端已有资产时优先拉取到本机，不重复从立创下载', async () => {
    const remote = makeAsset();
    const deps = setup({ remote });
    const result = await syncImageAsset(IMAGE_URL, {
      store: deps.store,
      storeKey: deps.storeKey,
      loadLocal: deps.loadLocal,
      saveLocal: deps.saveLocal,
      download: deps.download
    });
    expect(result.status).toBe('pulled');
    expect(deps.store?.get).toHaveBeenCalledWith(imageAssetId(IMAGE_URL));
    expect(deps.download).not.toHaveBeenCalled();
    expect(deps.saveLocal).toHaveBeenCalledWith(
      expect.objectContaining({ dataUrl: DATA_URL, syncedStore: deps.storeKey })
    );
  });

  it('远端不存在且本机无缓存时：下载 -> 缓存 -> 上传 -> 标记已同步', async () => {
    const deps = setup();
    const order: string[] = [];
    deps.download.mockImplementation(async () => {
      order.push('download');
      return { dataUrl: DATA_URL, contentType: 'image/jpeg', bytes: 9 };
    });
    (deps.store!.put as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      order.push('put');
    });
    deps.saveLocal.mockImplementation(async () => {
      order.push('save');
    });
    const result = await syncImageAsset(IMAGE_URL, {
      store: deps.store,
      storeKey: deps.storeKey,
      loadLocal: deps.loadLocal,
      saveLocal: deps.saveLocal,
      download: deps.download,
      now: () => UPDATED_AT
    });
    expect(result.status).toBe('downloaded');
    expect(order).toEqual(['download', 'save', 'put', 'save']);
    const uploaded = (deps.store!.put as ReturnType<typeof vi.fn>).mock.calls[0][0] as ImageAsset;
    expect(uploaded).toMatchObject({
      format: 'lanstock-image',
      version: 1,
      id: imageAssetId(IMAGE_URL),
      url: IMAGE_URL,
      dataUrl: DATA_URL,
      updatedAt: UPDATED_AT
    });
    expect(result.record.syncedStore).toBe(deps.storeKey);
  });

  it('远端不存在但本机已有未同步缓存时直接上传，不再下载', async () => {
    const local = makeRecord();
    const deps = setup({ local });
    const result = await syncImageAsset(IMAGE_URL, {
      store: deps.store,
      storeKey: deps.storeKey,
      loadLocal: deps.loadLocal,
      saveLocal: deps.saveLocal,
      download: deps.download,
      now: () => UPDATED_AT
    });
    expect(result.status).toBe('uploaded');
    expect(deps.download).not.toHaveBeenCalled();
    expect(deps.store?.put).toHaveBeenCalledTimes(1);
    expect(result.record.syncedStore).toBe(deps.storeKey);
  });

  it('远端读取失败时向上抛出，交给空闲调度稍后重试', async () => {
    const deps = setup();
    (deps.store!.get as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('network down'));
    await expect(
      syncImageAsset(IMAGE_URL, {
        store: deps.store,
        storeKey: deps.storeKey,
        loadLocal: deps.loadLocal,
        saveLocal: deps.saveLocal,
        download: deps.download
      })
    ).rejects.toThrow('network down');
    expect(deps.download).not.toHaveBeenCalled();
    expect(deps.store?.put).not.toHaveBeenCalled();
  });
});

describe('Git 主图资产仓库与连接模式选择', () => {
  it('按 lanstock-images/<id>.json 读写，冲突时重读重试，已有远端资产不重复上传', async () => {
    const files = new Map<string, { content: string; version: string }>();
    let putAttempts = 0;
    const git: GitSyncClient = {
      getFile: vi.fn(async ({ path }) => {
        const file = files.get(path);
        return file
          ? { exists: true, content: file.content, version: file.version, revision: file.version }
          : { exists: false, content: null, version: null, revision: null };
      }),
      putFile: vi.fn(async ({ path, contentBase64 }) => {
        putAttempts += 1;
        if (putAttempts === 1) {
          // 模拟另一设备抢先写入导致的冲突：重新读取后应发现已有有效资产并成功结束
          files.set(path, { content: serializeImageAsset(makeAsset({ updatedAt: '2026-12-29T02:00:01.000Z' })), version: 'v-other' });
          throw Object.assign(new Error('conflict'), { code: 'CONFLICT', status: 409 });
        }
        files.set(path, {
          content: Buffer.from(contentBase64, 'base64').toString('utf8'),
          version: `v${putAttempts}`
        });
        return { version: `v${putAttempts}`, revision: `v${putAttempts}`, commit: 'c' };
      })
    };
    const store = createGitImageAssetStore(makeSyncConfig(), git);
    const asset = makeAsset({ updatedAt: '2026-12-29T02:00:00.000Z' });
    await store.put(asset);
    const path = imageAssetPath(asset.id);
    expect(files.has(path)).toBe(true);
    expect(putAttempts).toBe(1);
    const fetched = await store.get(asset.id);
    expect(fetched?.dataUrl).toBe(DATA_URL);
    // 远端已有有效资产时，再次 put 直接跳过上传
    await store.put(asset);
    expect(putAttempts).toBe(1);
  });

  it('上传成功后新设备可拉取同一资产', async () => {
    const files = new Map<string, { content: string; version: string }>();
    const git: GitSyncClient = {
      getFile: vi.fn(async ({ path }) => {
        const file = files.get(path);
        return file
          ? { exists: true, content: file.content, version: file.version, revision: file.version }
          : { exists: false, content: null, version: null, revision: null };
      }),
      putFile: vi.fn(async ({ path, contentBase64, message }) => {
        expect(message).toContain('立创主图');
        files.set(path, {
          content: Buffer.from(contentBase64, 'base64').toString('utf8'),
          version: 'v1'
        });
        return { version: 'v1', revision: 'v1', commit: 'c' };
      })
    };
    const storeA = createGitImageAssetStore(makeSyncConfig(), git);
    const storeB = createGitImageAssetStore(makeSyncConfig(), git);
    const asset = makeAsset();
    await storeA.put(asset);
    expect(await storeB.get(asset.id)).toEqual(asset);
  });

  it('上传主图资产时使用设备名作为提交身份', async () => {
    let captured: Parameters<GitSyncClient['putFile']>[0] | undefined;
    const putFile = vi.fn(async (args: Parameters<GitSyncClient['putFile']>[0]) => {
      captured = args;
      return { version: 'v1', revision: 'v1', commit: 'c' };
    });
    const git: GitSyncClient = {
      getFile: vi.fn(async () => ({ exists: false, content: null, version: null, revision: null })),
      putFile
    };
    const identity = gitCommitIdentityForDevice({ id: 'device-1234', name: '实验室电脑 A' });
    const store = createGitImageAssetStore(makeSyncConfig(), git, identity);
    await store.put(makeAsset());
    expect(identity).toEqual({ name: '实验室电脑 A', email: 'lanstock+device-1234@lanstock.local' });
    expect(captured).toMatchObject({
      path: `lanstock-images/${makeAsset().id}.json`,
      identity
    });
  });

  it('按配置选择团队服务器资产仓库、Git 资产仓库或仅本机缓存', () => {
    const serverConfig: ServerStorageConfig = {
      enabled: true,
      serverUrl: 'https://inventory.example.com',
      token: 'storage-token',
      serverName: '团队库存',
      lastSyncAt: null,
      lastStatus: 'idle',
      lastError: '',
      lastRevision: null
    };
    const serverBinding = resolveImageAssetStore(makeSyncConfig(), serverConfig);
    expect(serverBinding.key).toBe('server:https://inventory.example.com');
    expect(serverBinding.store).not.toBeNull();

    const gitBinding = resolveImageAssetStore(makeSyncConfig(), { ...serverConfig, enabled: false });
    expect(gitBinding.key).toBe('git:github:lan-dev/lanstock-sync@main');
    expect(gitBinding.store).not.toBeNull();

    expect(resolveImageAssetStore(null, null)).toEqual({ key: '', store: null });
    expect(resolveImageAssetStore({ ...makeSyncConfig(), token: '' }, null)).toEqual({ key: '', store: null });
  });

  it('GitHub / GitLab 主图仓库提供 putMany：多张主图合并为一次多文件提交', async () => {
    for (const provider of ['github', 'gitlab'] as const) {
      const putFiles = vi.fn(
        async (_args: Parameters<NonNullable<GitSyncClient['putFiles']>>[0]) => ({
          commit: 'batch-commit',
          created: [],
          existing: []
        })
      );
      const git = {
        getFile: vi.fn(),
        putFile: vi.fn(),
        putFiles
      } as unknown as GitSyncClient;
      const identity = gitCommitIdentityForDevice({ id: 'device-1', name: '测试设备' });
      const config = makeSyncConfig({ provider, owner: 'lan-dev', repo: 'lanstock-sync' });
      const store = createGitImageAssetStore(config, git, identity);
      expect(store.putMany).toBeTypeOf('function');
      const assets = [
        makeAsset({ id: 'a'.repeat(16), url: 'https://alimg.szlcsc.com/upload/public/product/middle/a.jpg' }),
        makeAsset({ id: 'b'.repeat(16), url: 'https://alimg.szlcsc.com/upload/public/product/middle/b.jpg' })
      ];
      await store.putMany!(assets);
      expect(putFiles).toHaveBeenCalledTimes(1);
      expect(putFiles.mock.calls[0][0]).toMatchObject({
        provider,
        repo: { provider, owner: 'lan-dev', name: 'lanstock-sync' },
        identity
      });
      const called = putFiles.mock.calls[0][0] as {
        files: Array<{ path: string; contentBase64: string }>;
        message: string;
      };
      expect(called.message).toContain('立创主图 2 张');
      expect(called.files).toEqual(
        assets.map((asset) => ({
          path: imageAssetPath(asset.id),
          contentBase64: Buffer.from(serializeImageAsset(asset), 'utf8').toString('base64')
        }))
      );
    }
  });

  it('Gitee 主图仓库不提供批量接口，继续逐张上传', () => {
    const git = {
      getFile: vi.fn(),
      putFile: vi.fn(),
      putFiles: vi.fn()
    } as unknown as GitSyncClient;
    const store = createGitImageAssetStore(makeSyncConfig({ provider: 'gitee', repoUrl: 'https://gitee.com/lan-dev/r' }), git);
    expect(store.putMany).toBeUndefined();
  });

  it('主图分批同时受 20 张上限与请求体预算约束', () => {
    const tiny = Array.from({ length: 25 }, (_, index) =>
      makeAsset({
        id: index.toString(16).padStart(16, '0'),
        url: `https://alimg.szlcsc.com/upload/public/product/middle/${index}.jpg`
      })
    );
    const batches = planImageAssetBatches(tiny);
    expect(batches.map((batch) => batch.length)).toEqual([IMAGE_ASSET_BATCH_MAX_FILES, 5]);

    const largeDataUrl = `data:image/jpeg;base64,${'A'.repeat(1_048_576)}`;
    const large = Array.from({ length: 14 }, (_, index) =>
      makeAsset({
        id: (100 + index).toString(16).padStart(16, '0'),
        url: `https://alimg.szlcsc.com/upload/public/product/middle/large-${index}.jpg`,
        dataUrl: largeDataUrl
      })
    );
    const budgetBatches = planImageAssetBatches(large);
    expect(budgetBatches.length).toBeGreaterThan(1);
    expect(budgetBatches.every((batch) => batch.length < large.length)).toBe(true);
    expect(budgetBatches.flat().map((asset) => asset.id)).toHaveLength(large.length);
  });
});

describe('主图同步连接参数解析与依赖稳定性', () => {
  it('仅抽取实际连接字段：同步状态/时间戳更新不影响解析结果，令牌变化会更新存储凭据', () => {
    const base = makeSyncConfig();
    const server: ServerStorageConfig = {
      enabled: false,
      serverUrl: 'https://inventory.example.com',
      token: 'storage-token',
      serverName: '团队库存',
      lastSyncAt: null,
      lastStatus: 'idle',
      lastError: '',
      lastRevision: null
    };
    const first = resolveImageStoreConnection(base, server);
    const refreshed = resolveImageStoreConnection(
      {
        ...base,
        lastSyncAt: '2026-12-29T09:00:00.000Z',
        lastStatus: 'success',
        lastError: '',
        lastMessage: '同步完成',
        lastRemoteRevision: 'rev-2',
        lastSummary: '已同步'
      },
      { ...server, lastSyncAt: '2026-12-29T09:00:00.000Z', lastStatus: 'success', lastRevision: 'r2' }
    );
    expect(refreshed).toEqual(first);
    // 启用团队服务器后连接切换为服务器资产通道。
    const serverMode = resolveImageStoreConnection(base, { ...server, enabled: true });
    expect(serverMode.server).toEqual({ enabled: true, serverUrl: server.serverUrl, token: 'storage-token' });
    expect(resolveImageAssetStore(serverMode.git, serverMode.server).key).toBe(
      'server:https://inventory.example.com'
    );

    // 同一仓库仅刷新 OAuth 令牌：连接保持不变，但新建 store 会使用最新令牌。
    const rotated = resolveImageStoreConnection({ ...base, token: 'ghp_rotated' }, server);
    const before = resolveImageAssetStore(first.git, first.server);
    const after = resolveImageAssetStore(rotated.git, rotated.server);
    expect(after.key).toBe(before.key);
    expect(after.store).not.toBe(before.store);

    const tokens: string[] = [];
    const git: GitSyncClient = {
      getFile: vi.fn(async ({ token }) => {
        tokens.push(token);
        return { exists: false, content: null, version: null, revision: null };
      }),
      putFile: vi.fn()
    };
    const rotatedStore = createGitImageAssetStore(rotated.git!, git);
    return rotatedStore.get(makeRecord().id).then(() => {
      expect(tokens).toEqual(['ghp_rotated']);
    });
  });

  it('按连接类型给出不同的主图处理间隔：Git 上传至少 1.5 秒，其余保持 80ms', () => {
    expect(IMAGE_SYNC_GIT_MIN_INTERVAL_MS).toBeGreaterThanOrEqual(1500);
    expect(imageSyncIntervalMs({ key: 'git:github:lan-dev/repo@main' })).toBe(IMAGE_SYNC_GIT_MIN_INTERVAL_MS);
    expect(imageSyncIntervalMs({ key: 'server:https://inventory.example.com' })).toBe(
      IMAGE_SYNC_LOCAL_MIN_INTERVAL_MS
    );
    expect(imageSyncIntervalMs({ key: '' })).toBe(IMAGE_SYNC_LOCAL_MIN_INTERVAL_MS);
  });
});

describe('主图同步 OAuth 令牌准备', () => {
  const NOW = 1_800_000_000_000;
  const expiring = makeSyncConfig({
    provider: 'github',
    refreshToken: 'ghr_refresh',
    tokenExpiresAt: NOW + 60_000,
    refreshTokenExpiresAt: NOW + 86_400_000
  });

  it('令牌未临期时不请求刷新，直接返回持久化配置', async () => {
    const refresh = vi.fn();
    const save = vi.fn(async () => {});
    const config = makeSyncConfig({ tokenExpiresAt: NOW + 3_600_000, refreshToken: 'ghr_refresh' });
    const result = await prepareImageSyncGitConfig({
      loadConfig: async () => config,
      refresh,
      save,
      now: () => NOW
    });
    expect(result).toEqual({ config, refreshed: false, authUnavailable: false });
    expect(refresh).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('GitHub App 令牌将过期时刷新并保存新令牌，返回可立即用于资产 store 的配置', async () => {
    const refresh = vi.fn(async () => ({
      token: 'gho_new_access',
      refreshToken: 'ghr_new_refresh',
      expiresIn: 3600,
      refreshTokenExpiresIn: 86_400
    }));
    const save = vi.fn(async (_config: SyncConfig) => {});
    const result = await prepareImageSyncGitConfig({
      loadConfig: async () => expiring,
      refresh,
      save,
      now: () => NOW
    });
    expect(refresh).toHaveBeenCalledWith('github', 'ghr_refresh', expiring.oauthClientId);
    expect(save).toHaveBeenCalledTimes(1);
    expect(result.refreshed).toBe(true);
    expect(result.authUnavailable).toBe(false);
    expect(result.config).toMatchObject({
      token: 'gho_new_access',
      refreshToken: 'ghr_new_refresh',
      tokenExpiresAt: NOW + 3_600_000,
      refreshTokenExpiresAt: NOW + 86_400_000
    });
    // 刷新后的配置用于资产仓库时，请求携带的是新令牌。
    const tokens: string[] = [];
    const git: GitSyncClient = {
      getFile: vi.fn(async ({ token }) => {
        tokens.push(token);
        return { exists: false, content: null, version: null, revision: null };
      }),
      putFile: vi.fn()
    };
    const store = createGitImageAssetStore(result.config!, git);
    await store.get(makeRecord().id);
    expect(tokens).toEqual(['gho_new_access']);
  });

  it('刷新令牌已过期或刷新请求失败时不抛出：返回 authUnavailable 供宿主降级到本机缓存', async () => {
    const refresh = vi.fn(async () => {
      throw new Error('invalid_grant');
    });
    const save = vi.fn(async () => {});
    const result = await prepareImageSyncGitConfig({
      loadConfig: async () => expiring,
      refresh,
      save,
      now: () => NOW
    });
    expect(result.authUnavailable).toBe(true);
    expect(result.refreshed).toBe(false);
    expect(result.config).toEqual(expiring);
    expect(result.error).toContain('invalid_grant');
    expect(save).not.toHaveBeenCalled();

    const expiredRefresh = { ...expiring, refreshTokenExpiresAt: NOW - 1 };
    const refreshExpired = vi.fn(async () => ({ token: 'never' }));
    const expiredResult = await prepareImageSyncGitConfig({
      loadConfig: async () => expiredRefresh,
      refresh: refreshExpired,
      save,
      now: () => NOW
    });
    expect(expiredResult.authUnavailable).toBe(true);
    expect(expiredResult.error).toContain('续期凭证已过期');
    expect(refreshExpired).not.toHaveBeenCalled();
  });
});

describe('主图同步失败分类、退避与批量串行', () => {
  it('401/403/429 会暂停整批请求；409 冲突与网络错误只影响单张退避', () => {
    expect(classifyImageSyncFailure({ status: 401, code: 'AUTH' })).toMatchObject({
      kind: 'auth',
      pausesBatch: true
    });
    expect(classifyImageSyncFailure({ status: 403, code: 'FORBIDDEN' })).toMatchObject({
      kind: 'forbidden',
      pausesBatch: true
    });
    expect(classifyImageSyncFailure({ status: 429, code: 'RATE_LIMIT' })).toMatchObject({
      kind: 'rate-limit',
      pausesBatch: true
    });
    expect(classifyImageSyncFailure({ status: 418, message: '接口限流' })).toMatchObject({
      kind: 'rate-limit',
      pausesBatch: true
    });
    expect(classifyImageSyncFailure({ status: 409, code: 'CONFLICT' })).toMatchObject({
      kind: 'conflict',
      pausesBatch: false
    });
    expect(classifyImageSyncFailure({ code: 'NETWORK' })).toMatchObject({
      kind: 'network',
      pausesBatch: false
    });
  });

  it('尊重 Retry-After（秒数/HTTP 日期/头部对象），并按失败次数指数退避', () => {
    const now = 1_800_000_000_000;
    const fromSeconds = classifyImageSyncFailure({ status: 429, retryAfterSeconds: 120 }, now);
    expect(fromSeconds.retryAfterMs).toBe(120_000);
    const fromHeader = classifyImageSyncFailure(
      { status: 403, headers: { 'Retry-After': '90' } },
      now
    );
    expect(fromHeader.retryAfterMs).toBe(90_000);
    const fromHeadersGetter = classifyImageSyncFailure(
      {
        status: 429,
        headers: { get: (name: string) => (name.toLowerCase() === 'retry-after' ? '45' : null) }
      },
      now
    );
    expect(fromHeadersGetter.retryAfterMs).toBe(45_000);
    const fromDate = classifyImageSyncFailure(
      { status: 429, headers: { 'retry-after': new Date(now + 30_000).toUTCString() } },
      now
    );
    expect(fromDate.retryAfterMs).toBeGreaterThanOrEqual(29_000);
    expect(fromDate.retryAfterMs).toBeLessThanOrEqual(30_000);
    const fromRateReset = classifyImageSyncFailure(
      { status: 403, headers: { 'x-ratelimit-reset': String(Math.floor((now + 60_000) / 1000)) } },
      now
    );
    expect(fromRateReset.retryAfterMs).toBeGreaterThanOrEqual(59_000);

    const rateLimit = classifyImageSyncFailure({ status: 429, retryAfterSeconds: 150 }, now);
    // 指数退避（60s -> 120s -> 240s，封顶 15 分钟），且至少不小于 Retry-After。
    expect(imageSyncRetryDelayMs(1, rateLimit)).toBe(150_000);
    expect(imageSyncRetryDelayMs(2, rateLimit)).toBe(150_000);
    expect(imageSyncRetryDelayMs(3, rateLimit)).toBe(240_000);
    expect(imageSyncRetryDelayMs(20, rateLimit)).toBe(IMAGE_SYNC_RETRY_MAX_MS);
    const noRetryAfter = classifyImageSyncFailure({ status: 409, code: 'CONFLICT' });
    expect(imageSyncRetryDelayMs(1, noRetryAfter)).toBe(IMAGE_SYNC_RETRY_BASE_MS);
    expect(imageSyncRetryDelayMs(2, noRetryAfter)).toBe(IMAGE_SYNC_RETRY_BASE_MS * 2);
    expect(imageSyncRetryDelayMs(3, noRetryAfter)).toBe(IMAGE_SYNC_RETRY_BASE_MS * 4);

    // 整批暂停：401 默认 5 分钟起，429 指数增长并至少满足 Retry-After。
    const auth = classifyImageSyncFailure({ status: 401, code: 'AUTH' });
    expect(imageSyncBatchPauseMs(1, auth)).toBe(IMAGE_SYNC_AUTH_BACKOFF_MS);
    const rate = classifyImageSyncFailure({ status: 429, retryAfterSeconds: 5_000 }, now);
    expect(imageSyncBatchPauseMs(1, rate)).toBe(5_000_000);
    expect(imageSyncBatchPauseMs(2, rate)).toBe(5_000_000);
    const rateSmall = classifyImageSyncFailure({ status: 429 }, now);
    expect(imageSyncBatchPauseMs(2, rateSmall)).toBe(120_000);
  });

  it('串行任务队列保证批量处理不会并发，前一个任务失败也不阻塞后续任务', async () => {
    const enqueue = createSerialTaskQueue();
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const task = (name: string, ms: number, fail = false) => async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      events.push(`start:${name}`);
      await new Promise((resolve) => { setTimeout(resolve, ms); });
      events.push(`end:${name}`);
      active -= 1;
      if (fail) throw new Error(`${name} failed`);
      return name;
    };
    const first = enqueue(task('a', 20));
    const second = enqueue(task('b', 5, true));
    const third = enqueue(task('c', 5));
    await expect(first).resolves.toBe('a');
    await expect(second).rejects.toThrow('b failed');
    await expect(third).resolves.toBe('c');
    expect(maxActive).toBe(1);
    expect(events).toEqual(['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
  });

  it('同步开始后 shouldStop 会让状态机在下一个网络步骤前暂停（不记失败）', async () => {
    const deps = {
      store: {
        get: vi.fn(async () => makeAsset()),
        put: vi.fn(async () => {})
      } as ImageAssetStore,
      storeKey: 'git:github:lan-dev/lanstock-sync@main',
      saveLocal: vi.fn(async () => {}),
      download: vi.fn(async () => ({ dataUrl: DATA_URL, contentType: 'image/jpeg', bytes: 9 }))
    };
    let stop = false;
    const loadLocal = vi.fn(async () => {
      stop = true;
      return undefined;
    });
    await expect(
      syncImageAsset(IMAGE_URL, {
        ...deps,
        loadLocal,
        shouldStop: () => stop
      })
    ).rejects.toBeInstanceOf(ImageSyncPausedError);
    expect(deps.store.get).not.toHaveBeenCalled();
    expect(deps.download).not.toHaveBeenCalled();
    expect(deps.saveLocal).not.toHaveBeenCalled();

    // 主动暂停开始前就不执行任何读取。
    const paused = await syncImageAsset(IMAGE_URL, {
      ...deps,
      loadLocal: vi.fn(async () => undefined),
      shouldStop: () => true
    }).catch((error: unknown) => error);
    expect(paused).toBeInstanceOf(ImageSyncPausedError);
    expect(isImageSyncPaused(paused)).toBe(true);
    expect(deps.store.get).not.toHaveBeenCalled();
  });
});
