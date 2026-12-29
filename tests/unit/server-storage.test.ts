import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImageAsset } from '@shared/contracts';
import type { ServerStorageConfig, SyncData } from '@/types';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { seedDemoData } from '@/db/demo';
import { AsyncMutex } from '@/lib/lock';
import {
  assertRuntimeAllowsServerUrl,
  getServerImageAsset,
  normalizeServerBaseUrl,
  putServerImageAsset,
  ServerStorageClientError
} from '@/lib/storage/client';
import {
  isServerSyncConflict,
  resolveServerPullState,
  runServerPull,
  runServerSync,
  SERVER_SYNC_RETRY_LIMIT,
  type ServerStorageTransport
} from '@/lib/storage/engine';
import { syncDataContentSignature } from '@/lib/sync/engine';

const openDbs: LanStockDB[] = [];
let seq = 0;

async function makeRepo(): Promise<InventoryRepository> {
  const db = createDb(`lanstock-server-storage-test-${Date.now()}-${++seq}`);
  openDbs.push(db);
  const repo = createRepository(db, new AsyncMutex());
  await repo.init();
  return repo;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  while (openDbs.length) {
    const db = openDbs.pop()!;
    db.close();
    await db.delete();
  }
});

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** 内存中的团队服务器：带修订号的整快照存储。 */
class FakeStorageServer {
  current: { revision: string; updatedAt: string; data: SyncData } | null = null;
  version = 0;
  getCalls = 0;
  putCalls = 0;
  conflictError = () => Object.assign(new Error('团队库存已被其他设备更新'), { code: 'CONFLICT', status: 409 });

  transport(): ServerStorageTransport {
    return {
      getSnapshot: async () => {
        this.getCalls += 1;
        return this.current
          ? { exists: true, revision: this.current.revision, updatedAt: this.current.updatedAt, data: clone(this.current.data) }
          : { exists: false, revision: null, updatedAt: null, data: null };
      },
      putSnapshot: async (baseRevision, data) => {
        this.putCalls += 1;
        if ((this.current?.revision ?? null) !== baseRevision) throw this.conflictError();
        const revision = `rev-${++this.version}`;
        const updatedAt = new Date(2026, 0, 2, 3, 4, this.version).toISOString();
        this.current = { revision, updatedAt, data: clone(data) };
        return { revision, updatedAt };
      }
    };
  }

  async injectUpdate(data: SyncData): Promise<string> {
    const revision = `rev-${++this.version}`;
    const updatedAt = new Date(2026, 0, 2, 4, 0, this.version).toISOString();
    this.current = { revision, updatedAt, data: clone(data) };
    return revision;
  }
}

function addItem(repo: InventoryRepository, model: string, qty = 5) {
  return repo.inbound(
    [{ mpn: model, lcscCode: `C-${model}`, location: 'A-01', batch: 'B1', qty, unitCost: 5, minStock: 2 }],
    { method: 'manual', actor: '测试员', title: `入库 ${model}` }
  );
}

async function syncRepo(repo: InventoryRepository, server: FakeStorageServer, transport = server.transport()) {
  const device = await repo.getDeviceInfo();
  return runServerSync({
    transport,
    withLock: (fn) => repo.runExclusive(fn),
    loadLocal: () => repo.loadSyncData(),
    applyMerged: (data) => repo.applyMergedUnlocked(data),
    device
  });
}

async function pullRepo(repo: InventoryRepository, server: FakeStorageServer, transport = server.transport()) {
  const device = await repo.getDeviceInfo();
  return runServerPull({
    transport,
    withLock: (fn) => repo.runExclusive(fn),
    loadLocal: () => repo.loadSyncData(),
    applyMerged: (data) => repo.applyMergedUnlocked(data),
    device
  });
}

function modelsOf(data: SyncData): string[] {
  return data.items.map((item) => item.mpn).sort();
}

describe('团队服务器存储：客户端引擎', () => {
  it('首次同步创建服务器快照；本地缓存被清空后可从服务器完整恢复', async () => {
    const server = new FakeStorageServer();
    const repoA = await makeRepo();
    await addItem(repoA, 'STM32F103C8T6', 15);
    const first = await syncRepo(repoA, server);
    expect(first.pushed).toBe(true);
    expect(first.pending).toBe(false);
    expect(first.remoteExisted).toBe(false);
    expect(server.current).not.toBeNull();
    expect(server.current!.revision).toBe(first.revision);
    expect(modelsOf(server.current!.data)).toEqual(['STM32F103C8T6']);
    expect(server.current!.data.items[0].stock).toBe(15);
    expect(server.current!.data.movements).toHaveLength(1);
    expect(server.current!.data.operations).toHaveLength(1);
    expect(server.current!.data.devices[0].name).toBeTruthy();

    // 另一台空设备（等价于本地数据被清除后重新载入）从服务器拉取并合并
    const repoB = await makeRepo();
    const joined = await syncRepo(repoB, server);
    expect(joined.remoteExisted).toBe(true);
    const restored = await repoB.loadAll();
    expect(restored.items.map((item) => item.mpn)).toEqual(['STM32F103C8T6']);
    expect(restored.items[0].stock).toBe(15);
    expect(restored.movements).toHaveLength(1);
    expect(restored.devices).toHaveLength(2);

    // 清空本机数据后再次同步，仍能从服务器恢复全部库存
    await repoB.clearAllInventory();
    expect((await repoB.loadAll()).items).toHaveLength(0);
    const recovered = await syncRepo(repoB, server);
    expect(recovered.remoteExisted).toBe(true);
    const afterClear = await repoB.loadAll();
    expect(afterClear.items.map((item) => item.mpn)).toEqual(['STM32F103C8T6']);
    expect(afterClear.items[0].stock).toBe(15);
    expect(afterClear.movements).toHaveLength(1);
    expect(afterClear.operations).toHaveLength(1);
  });

  it('并发写入产生修订号冲突时自动重读、合并并重试', async () => {
    const server = new FakeStorageServer();
    const repoA = await makeRepo();
    await addItem(repoA, 'BASE-A');
    await syncRepo(repoA, server);

    const repoB = await makeRepo();
    const repoC = await makeRepo();
    await syncRepo(repoB, server); // B pulls BASE-A
    await syncRepo(repoC, server); // C pulls BASE-A
    await addItem(repoB, 'LOCAL-B', 7);
    await addItem(repoC, 'REMOTE-C', 9);

    // B 第一次 GET 之后、PUT 之前，C 先完成一次同步写入，使 B 的修订号过期
    let raceInjected = false;
    const base = server.transport();
    const racing: ServerStorageTransport = {
      getSnapshot: async () => {
        const snapshot = await base.getSnapshot();
        if (!raceInjected) {
          raceInjected = true;
          const cResult = await syncRepo(repoC, server);
          expect(cResult.pushed).toBe(true);
        }
        return snapshot;
      },
      putSnapshot: (baseRevision, data) => base.putSnapshot(baseRevision, data)
    };
    const result = await syncRepo(repoB, server, racing);
    expect(raceInjected).toBe(true);
    expect(result.pushed).toBe(true);
    expect(server.current).not.toBeNull();
    expect(modelsOf(server.current!.data)).toEqual(['BASE-A', 'LOCAL-B', 'REMOTE-C']);
    expect(server.current!.data.items.find((item) => item.mpn === 'REMOTE-C')?.stock).toBe(9);

    const localB = await repoB.loadAll();
    expect(localB.items.map((item) => item.mpn).sort()).toEqual(['BASE-A', 'LOCAL-B', 'REMOTE-C']);
    // 重试成功后修订号与服务器一致
    expect(result.revision).toBe(server.current!.revision);
    expect(server.putCalls).toBeGreaterThanOrEqual(4);
  });

  it('冲突重试耗尽时抛出 CONFLICT 错误', async () => {
    const server = new FakeStorageServer();
    const repo = await makeRepo();
    await addItem(repo, 'RETRY-LIMIT');
    const base = server.transport();
    let puts = 0;
    const alwaysConflict: ServerStorageTransport = {
      getSnapshot: () => base.getSnapshot(),
      putSnapshot: async (baseRevision, data) => {
        puts += 1;
        await base.putSnapshot(baseRevision, data);
        // 模拟每次 PUT 之前服务器都被另一个设备抢先更新（写入后立即推进修订号）
        if (server.current) await server.injectUpdate(server.current.data);
        throw server.conflictError();
      }
    };
    const error = await syncRepo(repo, server, alwaysConflict).catch((err) => err);
    expect(isServerSyncConflict(error)).toBe(true);
    expect(puts).toBe(SERVER_SYNC_RETRY_LIMIT);
    expect(server.current).not.toBeNull();
  });

  it('拉取只合并服务器上的新数据，不提交本地未保存修改，也不丢失本地数据', async () => {
    const server = new FakeStorageServer();
    const repoA = await makeRepo();
    const repoB = await makeRepo();
    await addItem(repoA, 'FROM-A');
    await syncRepo(repoA, server);
    await syncRepo(repoB, server);

    await addItem(repoA, 'REMOTE-NEW', 3);
    await syncRepo(repoA, server);
    const revisionBeforePull = server.current!.revision;
    const putCallsBefore = server.putCalls;

    await addItem(repoB, 'LOCAL-ONLY', 4);
    const pulled = await pullRepo(repoB, server);
    expect(pulled.remoteExisted).toBe(true);
    expect(pulled.changed).toBe(true);
    // 本机未上传的新增数据使合并结果包含服务器尚未保存的改动
    expect(pulled.pending).toBe(true);
    expect(server.putCalls).toBe(putCallsBefore);
    expect(server.current!.revision).toBe(revisionBeforePull);
    let localB = await repoB.loadAll();
    expect(localB.items.map((item) => item.mpn).sort()).toEqual(['FROM-A', 'LOCAL-ONLY', 'REMOTE-NEW']);

    // 推送时把本地新增与服务器合并
    await syncRepo(repoB, server);
    expect(modelsOf(server.current!.data)).toEqual(['FROM-A', 'LOCAL-ONLY', 'REMOTE-NEW']);
    const localAfterPush = await repoB.loadAll();
    expect(localAfterPush.items.map((item) => item.mpn).sort()).toEqual(['FROM-A', 'LOCAL-ONLY', 'REMOTE-NEW']);

    // 没有新数据时拉取不修改本地
    const stable = await pullRepo(repoB, server);
    expect(stable.changed).toBe(false);
    expect(stable.pending).toBe(false);
    expect(stable.remoteExisted).toBe(true);
  });

  it('远端数据格式异常时拒绝应用并抛出错误', async () => {
    const repo = await makeRepo();
    const device = await repo.getDeviceInfo();
    const bad: ServerStorageTransport = {
      getSnapshot: async () => ({ exists: true, revision: 'rev-bad', updatedAt: new Date().toISOString(), data: { schemaVersion: 1 } }),
      putSnapshot: async () => ({ revision: 'never', updatedAt: new Date().toISOString() })
    };
    await expect(
      runServerSync({
        transport: bad,
        withLock: (fn) => repo.runExclusive(fn),
        loadLocal: () => repo.loadSyncData(),
        applyMerged: (data) => repo.applyMergedUnlocked(data),
        device
      })
    ).rejects.toThrow('无法识别');
    await expect(
      runServerPull({
        transport: bad,
        withLock: (fn) => repo.runExclusive(fn),
        loadLocal: () => repo.loadSyncData(),
        applyMerged: (data) => repo.applyMergedUnlocked(data),
        device
      })
    ).rejects.toThrow('无法识别');
  });

  it('R09 只读拉取等待期间本机新增数据：返回 pending，服务器与基线都不能记为已保存', async () => {
    const server = new FakeStorageServer();
    const repo = await makeRepo();
    await addItem(repo, 'BASE', 1);
    await syncRepo(repo, server);
    const revisionBefore = server.current!.revision;
    const putCallsBefore = server.putCalls;

    let releaseGet!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    let getStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      getStarted = resolve;
    });
    const base = server.transport();
    let firstGet = true;
    const transport: ServerStorageTransport = {
      getSnapshot: async () => {
        const snapshot = await base.getSnapshot();
        if (firstGet) {
          firstGet = false;
          getStarted();
          await gate;
        }
        return snapshot;
      },
      putSnapshot: (baseRevision, data) => base.putSnapshot(baseRevision, data)
    };

    const pullPromise = pullRepo(repo, server, transport);
    await started;
    // 只读拉取等待响应期间，本机入库 4 件
    await addItem(repo, 'LOCAL-DURING-PULL', 4);
    releaseGet();
    const pulled = await pullPromise;

    expect(pulled.remoteExisted).toBe(true);
    expect(pulled.pending).toBe(true);
    expect(pulled.merged).not.toBeNull();
    // 只读拉取不提交；服务器仍是旧快照
    expect(server.putCalls).toBe(putCallsBefore);
    expect(server.current!.revision).toBe(revisionBefore);
    expect(modelsOf(server.current!.data)).toEqual(['BASE']);
    expect(modelsOf(pulled.merged!)).toEqual(['BASE', 'LOCAL-DURING-PULL']);
    expect(syncDataContentSignature(pulled.merged!)).not.toBe(syncDataContentSignature(server.current!.data));
    const local = await repo.loadAll();
    expect(local.items.map((item) => item.mpn).sort()).toEqual(['BASE', 'LOCAL-DURING-PULL']);

    // 界面层基线决策：pending 时保留旧基线且必须继续推送，不能把合并结果当作已保存
    const mergedSig = syncDataContentSignature(pulled.merged!);
    expect(
      resolveServerPullState({
        pending: true,
        currentBaseline: 'baseline-before-pull',
        latestLocalSignature: mergedSig,
        mergedSignature: mergedSig
      })
    ).toEqual({ baseline: 'baseline-before-pull', needsPush: true });
    // 无 pending 但最新本地签名已变化（拉取结束后的新写入）同样需要推送
    expect(
      resolveServerPullState({
        pending: false,
        currentBaseline: 'old',
        latestLocalSignature: 'local-newer',
        mergedSignature: 'merged'
      })
    ).toEqual({ baseline: 'merged', needsPush: true });
    // 合并结果与服务端一致且本地未再变化时才可记为已保存
    expect(
      resolveServerPullState({
        pending: false,
        currentBaseline: 'old',
        latestLocalSignature: 'merged',
        mergedSignature: 'merged'
      })
    ).toEqual({ baseline: 'merged', needsPush: false });
  });

  it('R09 完整同步提交等待期间本机新增数据：返回 pending，服务器快照未包含该改动', async () => {
    const server = new FakeStorageServer();
    const repo = await makeRepo();
    await addItem(repo, 'BASE', 1);
    await syncRepo(repo, server);

    let releasePut!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    let putStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      putStarted = resolve;
    });
    const base = server.transport();
    let firstPut = true;
    const transport: ServerStorageTransport = {
      getSnapshot: () => base.getSnapshot(),
      putSnapshot: async (baseRevision, data) => {
        if (firstPut) {
          firstPut = false;
          putStarted();
          await gate;
        }
        return base.putSnapshot(baseRevision, data);
      }
    };

    const syncPromise = syncRepo(repo, server, transport);
    await started;
    await addItem(repo, 'LOCAL-DURING-PUT', 3);
    releasePut();
    const result = await syncPromise;

    expect(result.pushed).toBe(true);
    expect(result.pending).toBe(true);
    expect(modelsOf(server.current!.data)).toEqual(['BASE']);
    const local = await repo.loadAll();
    expect(local.items.map((item) => item.mpn).sort()).toEqual(['BASE', 'LOCAL-DURING-PUT']);
  });
});

describe('团队服务器存储：仓储配置与保护', () => {
  function config(overrides: Partial<ServerStorageConfig> = {}): ServerStorageConfig {
    return {
      enabled: true,
      serverUrl: 'https://inventory.example.com',
      token: 'team-secret-token',
      serverName: '团队库存服务器',
      lastSyncAt: '2026-01-02T03:04:05.000Z',
      lastStatus: 'success',
      lastError: '',
      lastRevision: 'rev-1',
      ...overrides
    };
  }

  it('保存与读取服务器存储配置，并可清除为本地模式', async () => {
    const repo = await makeRepo();
    expect(await repo.getServerStorageConfig()).toBeNull();
    const cfg = config();
    await repo.saveServerStorageConfig(cfg);
    await expect(repo.getServerStorageConfig()).resolves.toEqual(cfg);
    await repo.saveServerStorageConfig(null);
    await expect(repo.getServerStorageConfig()).resolves.toBeNull();
  });

  it('启用团队服务器后，禁止清除演示数据、清空库存、恢复备份与载入演示数据', async () => {
    const repo = await makeRepo();
    await addItem(repo, 'PROTECTED');
    await repo.saveServerStorageConfig(config());
    const before = await repo.loadAll();
    await expect(repo.clearDemoData()).rejects.toThrow('团队服务器');
    await expect(repo.clearAllInventory()).rejects.toThrow('团队服务器');
    await expect(
      repo.restoreBackup({ items: before.items, movements: before.movements, operations: before.operations })
    ).rejects.toThrow('团队服务器');
    await expect(seedDemoData(repo)).rejects.toThrow('团队服务器');
    const after = await repo.loadAll();
    expect(after.items.map((item) => item.mpn)).toEqual(['PROTECTED']);
    expect(after.items).toHaveLength(1);
  });

  it('用服务器快照替换本地缓存时保留本地设置与配置，并登记当前设备', async () => {
    const repo = await makeRepo();
    await addItem(repo, 'LOCAL-OLD');
    const cfg = config();
    await repo.saveServerStorageConfig(cfg);
    const settingsBefore = await repo.getSettings();
    const device = await repo.getDeviceInfo();

    const serverData: SyncData = {
      schemaVersion: 1,
      generatedAt: '2026-01-02T04:00:00.000Z',
      items: [
        {
          id: 'remote-item-1',
          lcscCode: 'C1',
          mpn: 'REMOTE-ONLY',
          brand: '品牌',
          pkg: '0603',
          category: '其他',
          description: '',
          params: {},
          datasheetUrl: '',
          productUrl: '',
          imageUrl: '',
          supplier: '',
          location: '仓库-A',
          batch: 'B1',
          stock: 3,
          minStock: 1,
          unitCost: 1.5,
          moq: 1,
          notes: '',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          deletedAt: null,
          lww: '0000000000001:000000:other-device'
        }
      ],
      movements: [
        {
          id: 'remote-mv-1',
          operationId: 'remote-op-1',
          itemId: 'remote-item-1',
          itemLabel: 'REMOTE-ONLY',
          itemMeta: { mpn: 'REMOTE-ONLY', lcscCode: 'C1', pkg: '0603', location: '仓库-A', batch: 'B1' },
          type: 'in',
          delta: 5,
          unitCost: 1.5,
          project: '',
          createdAt: '2026-01-01T00:00:00.000Z',
          actor: '其他成员',
          note: '',
          source: 'manual'
        },
        {
          id: 'remote-mv-2',
          operationId: 'remote-op-2',
          itemId: 'remote-item-1',
          itemLabel: 'REMOTE-ONLY',
          itemMeta: { mpn: 'REMOTE-ONLY', lcscCode: 'C1', pkg: '0603', location: '仓库-A', batch: 'B1' },
          type: 'out',
          delta: -2,
          unitCost: 1.5,
          project: '',
          createdAt: '2026-01-01T01:00:00.000Z',
          actor: '其他成员',
          note: '',
          source: 'quick'
        }
      ],
      operations: [
        {
          id: 'remote-op-1',
          kind: 'inbound',
          method: 'manual',
          title: '入库',
          ref: '',
          project: '',
          actor: '其他成员',
          note: '',
          createdAt: '2026-01-01T00:00:00.000Z'
        },
        {
          id: 'remote-op-2',
          kind: 'outbound',
          method: 'quick',
          title: '出库',
          ref: '',
          project: '',
          actor: '其他成员',
          note: '',
          createdAt: '2026-01-01T01:00:00.000Z'
        }
      ],
      devices: [{ id: 'other-device', name: '同事的电脑', createdAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T02:00:00.000Z' }]
    };
    await repo.replaceLocalWithServerData(serverData);
    const loaded = await repo.loadAll();
    expect(loaded.items.map((item) => item.id)).toEqual(['remote-item-1']);
    expect(loaded.items[0].stock).toBe(3);
    expect(loaded.movements).toHaveLength(2);
    expect(loaded.operations).toHaveLength(2);
    expect(loaded.movements.map((m) => m.id).sort()).toEqual(['remote-mv-1', 'remote-mv-2']);
    expect(loaded.devices.map((d) => d.id).sort()).toEqual([device.id, 'other-device'].sort());
    expect(await repo.getSettings()).toEqual(settingsBefore);
    expect(await repo.getServerStorageConfig()).toEqual(cfg);
  });
});

describe('团队服务器地址校验', () => {
  it('规范化根地址并拒绝非根地址、非法协议与内嵌凭据', () => {
    expect(normalizeServerBaseUrl(' https://inventory.example.com/ ')).toBe('https://inventory.example.com');
    expect(normalizeServerBaseUrl('http://192.168.1.20:8787')).toBe('http://192.168.1.20:8787');
    expect(normalizeServerBaseUrl('https://team.example.com:8443')).toBe('https://team.example.com:8443');
    for (const bad of ['', 'inventory.example.com', 'ftp://example.com', 'https://example.com/path', 'https://example.com/?a=1', 'https://example.com/#x', 'https://user:pass@example.com']) {
      expect(() => normalizeServerBaseUrl(bad)).toThrow(ServerStorageClientError);
    }
  });

  it('M-3 Web 端跨源 HTTPS 地址先被同源检查拒绝，不能被 https:// 提前放行', () => {
    vi.stubEnv('VITE_TARGET', 'web');
    vi.stubGlobal('window', {
      location: { protocol: 'https:', origin: 'https://team.example.com' }
    });
    expect(() => assertRuntimeAllowsServerUrl('https://team.example.com')).not.toThrow();
    expect(() => assertRuntimeAllowsServerUrl('https://other.example.com')).toThrow(/Web 版需要直接通过团队服务器地址/);
    // 同页 HTTPS 下的 http 地址仍被混合内容检查拒绝
    expect(() => assertRuntimeAllowsServerUrl('http://team.example.com')).toThrow(/必须使用 HTTPS/);

    vi.stubGlobal('window', {
      location: { protocol: 'http:', origin: 'http://localhost:5173' }
    });
    expect(() => assertRuntimeAllowsServerUrl('https://team.example.com')).toThrow(/Web 版需要直接通过团队服务器地址/);
    expect(() => assertRuntimeAllowsServerUrl('http://team.example.com')).toThrow(/Web 版需要直接通过团队服务器地址/);
    expect(() => assertRuntimeAllowsServerUrl('http://localhost:5173')).not.toThrow();
  });

  it('M-3 桌面/Android 端保持原行为：允许跨源 HTTPS，Android 拒绝明文 HTTP', () => {
    vi.stubGlobal('window', {
      location: { protocol: 'https:', origin: 'https://team.example.com' }
    });
    vi.stubEnv('VITE_TARGET', 'electron');
    expect(() => assertRuntimeAllowsServerUrl('https://other.example.com')).not.toThrow();
    expect(() => assertRuntimeAllowsServerUrl('http://192.168.1.20:8787')).not.toThrow();

    vi.stubEnv('VITE_TARGET', 'android');
    expect(() => assertRuntimeAllowsServerUrl('https://other.example.com')).not.toThrow();
    expect(() => assertRuntimeAllowsServerUrl('http://192.168.1.20:8787')).toThrow(/Android 正式版仅支持 HTTPS/);
  });
});

describe('团队服务器主图资产客户端', () => {
  const id = 'd'.repeat(32);
  const asset: ImageAsset = {
    format: 'lanstock-image',
    version: 1,
    id,
    url: 'https://alimg.szlcsc.com/upload/public/product/middle/a.jpg',
    dataUrl: `data:image/jpeg;base64,${Buffer.from('image-bytes').toString('base64')}`,
    contentType: 'image/jpeg',
    bytes: 11,
    updatedAt: '2026-12-29T02:00:00.000Z'
  };

  it('使用 Bearer 令牌读写 /api/storage/assets/:id 并校验返回结构', async () => {
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: String(init?.method ?? 'GET'),
        auth: headers.get('authorization')
      });
      if (init?.method === 'PUT') {
        return new Response(
          JSON.stringify({ saved: true, updatedAt: asset.updatedAt }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ asset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(await getServerImageAsset('https://team.example.com', 'team-token', id)).toBeNull();
    expect(calls[0]).toEqual({
      url: `https://team.example.com/api/storage/assets/${id}`,
      method: 'GET',
      auth: 'Bearer team-token'
    });
    expect(await putServerImageAsset('https://team.example.com', 'team-token', asset)).toEqual({
      saved: true,
      updatedAt: asset.updatedAt
    });
    expect(calls[1]).toMatchObject({
      url: `https://team.example.com/api/storage/assets/${id}`,
      method: 'PUT',
      auth: 'Bearer team-token'
    });
    const putBody = fetchMock.mock.calls[1][1]?.body as string;
    expect(JSON.parse(putBody)).toEqual({ asset });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ asset }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );
    expect(await getServerImageAsset('https://team.example.com', 'team-token', id)).toEqual(asset);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ asset: { ...asset, dataUrl: 'not-image' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );
    await expect(getServerImageAsset('https://team.example.com', 'team-token', id)).rejects.toMatchObject({
      code: 'UPSTREAM'
    });
  });
});
