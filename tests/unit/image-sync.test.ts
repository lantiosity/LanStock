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
  createGitImageAssetStore,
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
});
