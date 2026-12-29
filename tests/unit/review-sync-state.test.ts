import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerStorageConfig, SyncData } from '@/types';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import { assertServerStorageActive, syncServerStorageOnBoot } from '@/lib/storage/service';
import { isServerSyncAborted, runServerSync, type ServerStorageTransport } from '@/lib/storage/engine';

const openDbs: LanStockDB[] = [];
const openNames = new Set<string>();
let seq = 0;

/** 两个共享同一 IndexedDB 的仓储实例，模拟同一站点的两个标签页（各有独立异步锁）。 */
async function makeSharedRepos(): Promise<[InventoryRepository, InventoryRepository]> {
  const name = `lanstock-review-r01-${Date.now()}-${++seq}`;
  openNames.add(name);
  const dbA = createDb(name);
  const dbB = createDb(name);
  openDbs.push(dbA, dbB);
  const repoA = createRepository(dbA, new AsyncMutex());
  const repoB = createRepository(dbB, new AsyncMutex());
  await repoA.init();
  await repoB.init();
  return [repoA, repoB];
}

afterEach(async () => {
  vi.unstubAllGlobals();
  while (openDbs.length) {
    try {
      openDbs.pop()!.close();
    } catch {
      // 连接已关闭
    }
  }
  for (const name of openNames) {
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  }
  openNames.clear();
});

function serverConfig(overrides: Partial<ServerStorageConfig> = {}): ServerStorageConfig {
  return {
    enabled: true,
    serverUrl: 'https://team.example.com',
    token: 'team-secret-token',
    serverName: '团队库存服务器',
    lastSyncAt: null,
    lastStatus: 'idle',
    lastError: '',
    lastRevision: null,
    ...overrides
  };
}

function addItem(repo: InventoryRepository, model: string, qty = 1) {
  return repo.inbound(
    [{ mpn: model, lcscCode: `C-${model}`, location: 'A-01', batch: 'B1', qty, unitCost: 5 }],
    { method: 'manual', actor: '测试员', title: `入库 ${model}` }
  );
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** 模拟带修订号的团队服务器（内存实现）。 */
class MemoryTeamServer {
  current: { revision: string; data: SyncData } | null = null;
  version = 0;
  getCalls = 0;
  putCalls = 0;
  beforeGet?: () => Promise<void> | void;

  transport(): ServerStorageTransport {
    return {
      getSnapshot: async () => {
        this.getCalls += 1;
        if (this.beforeGet) await this.beforeGet();
        return this.current
          ? {
              exists: true,
              revision: this.current.revision,
              updatedAt: '2026-01-02T00:00:00.000Z',
              data: clone(this.current.data)
            }
          : { exists: false, revision: null, updatedAt: null, data: null };
      },
      putSnapshot: async (baseRevision, data) => {
        this.putCalls += 1;
        if ((this.current?.revision ?? null) !== baseRevision) {
          throw Object.assign(new Error('团队库存已被其他设备更新'), { code: 'CONFLICT', status: 409 });
        }
        const revision = `rev-${++this.version}`;
        this.current = { revision, data: clone(data) };
        return { revision, updatedAt: '2026-01-02T00:00:00.000Z' };
      }
    };
  }
}

async function syncWith(
  repo: InventoryRepository,
  transport: ServerStorageTransport,
  assertSessionActive?: () => Promise<void>
) {
  return runServerSync({
    transport,
    withLock: (fn) => repo.runExclusive(fn),
    loadLocal: () => repo.loadSyncData(),
    applyMerged: (data) => repo.applyMergedUnlocked(data),
    device: await repo.getDeviceInfo(),
    assertSessionActive
  });
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
}

describe('R01 团队模式退出与旧任务失效（多实例/交错）', () => {
  it('等待服务器响应期间退出并新增本地数据：旧同步被取消，不再上传也不再修改配置', async () => {
    const [repoA, repoB] = await makeSharedRepos();
    await addItem(repoA, 'BASE', 1);
    const config = serverConfig();
    await repoA.saveServerStorageConfig(config);

    const server = new MemoryTeamServer();
    await syncWith(repoA, server.transport());
    const snapshotBefore = clone(server.current!.data);
    const putCallsBefore = server.putCalls;

    let releaseGet!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    let getStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      getStarted = resolve;
    });
    let paused = false;
    server.beforeGet = async () => {
      if (paused) return;
      paused = true;
      getStarted();
      await gate;
    };

    // B（另一标签页）开始启动同步并等待服务器返回快照
    const syncPromise = syncWith(repoB, server.transport(), () => assertServerStorageActive(config, repoB));
    await started;
    // A 退出团队模式，随后新增仅供本地使用的库存
    await repoA.saveServerStorageConfig(null);
    await addItem(repoA, 'LOCAL-ONLY', 4);
    releaseGet();

    const error = await syncPromise.then(
      () => null,
      (err) => err
    );
    expect(isServerSyncAborted(error)).toBe(true);
    expect(server.putCalls).toBe(putCallsBefore);
    expect(server.current!.data).toEqual(snapshotBefore);
    expect(server.current!.data.items.map((item) => item.mpn)).toEqual(['BASE']);
    // 本地连接状态保持断开，不能被旧任务写回启用
    expect(await repoA.getServerStorageConfig()).toBeNull();
    expect(await repoB.getServerStorageConfig()).toBeNull();
    expect((await repoA.loadAll()).items.map((item) => item.mpn).sort()).toEqual(['BASE', 'LOCAL-ONLY']);
  });

  it('等待结束、读取本地数据前退出并新增本地数据：旧任务在取锁后的复查中被拒绝', async () => {
    const [repoA, repoB] = await makeSharedRepos();
    await addItem(repoA, 'BASE', 1);
    const config = serverConfig();
    await repoA.saveServerStorageConfig(config);

    const server = new MemoryTeamServer();
    await syncWith(repoA, server.transport());
    const snapshotBefore = clone(server.current!.data);
    const putCallsBefore = server.putCalls;

    let interleaved = false;
    const syncPromise = runServerSync({
      transport: server.transport(),
      withLock: async <T,>(fn: () => Promise<T>): Promise<T> => {
        if (!interleaved) {
          interleaved = true;
          // B 已拿到服务器响应并通过第一次会话检查，但在取锁读取本地之前：
          // A 退出团队模式并新增仅本地使用的库存（跨标签写锁此时空闲，写入可以完成）。
          await repoA.saveServerStorageConfig(null);
          await addItem(repoA, 'LOCAL-ONLY', 4);
        }
        return repoB.runExclusive(fn);
      },
      loadLocal: () => repoB.loadSyncData(),
      applyMerged: (data) => repoB.applyMergedUnlocked(data),
      device: await repoB.getDeviceInfo(),
      assertSessionActive: () => assertServerStorageActive(config, repoB)
    });

    const error = await syncPromise.then(
      () => null,
      (err) => err
    );
    expect(interleaved).toBe(true);
    expect(isServerSyncAborted(error)).toBe(true);
    expect(server.putCalls).toBe(putCallsBefore);
    expect(server.current!.data).toEqual(snapshotBefore);
    expect(server.current!.data.items.map((item) => item.mpn)).toEqual(['BASE']);
    expect(await repoA.getServerStorageConfig()).toBeNull();
    expect((await repoA.loadAll()).items.map((item) => item.mpn).sort()).toEqual(['BASE', 'LOCAL-ONLY']);
  });

  it('启动同步等待响应期间退出：旧任务不上传，也不把旧配置写回', async () => {
    const [repoA, repoB] = await makeSharedRepos();
    await addItem(repoA, 'BASE', 1);
    const config = serverConfig();
    await repoA.saveServerStorageConfig(config);
    const serverData = await repoA.loadSyncData();

    let releaseGet!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    let getStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      getStarted = resolve;
    });
    let getCalls = 0;
    let putCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = String(init?.method ?? 'GET');
      if (url === 'https://team.example.com/api/storage/data' && method === 'GET') {
        getCalls += 1;
        if (getCalls === 1) {
          getStarted();
          await gate;
        }
        return jsonResponse({
          exists: true,
          revision: 'rev-1',
          updatedAt: '2026-01-02T00:00:00.000Z',
          data: clone(serverData)
        });
      }
      if (url === 'https://team.example.com/api/storage/data' && method === 'PUT') {
        putCalls += 1;
        return jsonResponse({ revision: 'rev-2', updatedAt: '2026-01-02T00:01:00.000Z' });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const bootPromise = syncServerStorageOnBoot(repoB);
    await started;
    // 另一标签页退出团队模式并新增仅本地使用的库存
    await repoA.saveServerStorageConfig(null);
    await addItem(repoA, 'LOCAL-ONLY', 4);
    releaseGet();
    await bootPromise;

    expect(getCalls).toBe(1);
    expect(putCalls).toBe(0);
    expect(await repoA.getServerStorageConfig()).toBeNull();
    expect((await repoA.loadAll()).items.map((item) => item.mpn).sort()).toEqual(['BASE', 'LOCAL-ONLY']);
  });

  it('启动同步提交等待期间退出：旧任务不恢复配置，退出后新增的本地数据也不进入服务器', async () => {
    const [repoA, repoB] = await makeSharedRepos();
    await addItem(repoA, 'BASE', 1);
    const config = serverConfig();
    await repoA.saveServerStorageConfig(config);
    const serverData = await repoA.loadSyncData();

    let releasePut!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    let putStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      putStarted = resolve;
    });
    let putCalls = 0;
    let uploadedBody: { baseRevision: string | null; data: SyncData } | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = String(init?.method ?? 'GET');
      if (url === 'https://team.example.com/api/storage/data' && method === 'GET') {
        return jsonResponse({
          exists: true,
          revision: 'rev-1',
          updatedAt: '2026-01-02T00:00:00.000Z',
          data: clone(serverData)
        });
      }
      if (url === 'https://team.example.com/api/storage/data' && method === 'PUT') {
        putCalls += 1;
        putStarted();
        await gate;
        uploadedBody = JSON.parse(String(init?.body ?? '{}')) as { baseRevision: string | null; data: SyncData };
        return jsonResponse({ revision: 'rev-2', updatedAt: '2026-01-02T00:01:00.000Z' });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const bootPromise = syncServerStorageOnBoot(repoB);
    await started;
    // PUT 已发出（提交前校验已通过），此时另一标签页退出团队模式并新增本地数据
    await repoA.saveServerStorageConfig(null);
    await addItem(repoA, 'LOCAL-ONLY', 4);
    releasePut();
    await bootPromise;

    expect(putCalls).toBe(1);
    // 上传的是退出前已合并的快照，不含退出后新增的 LOCAL-ONLY
    expect(uploadedBody).not.toBeNull();
    expect(uploadedBody!.data.items.map((item) => item.mpn)).toEqual(['BASE']);
    // 旧启动任务不得把旧配置写回启用
    expect(await repoA.getServerStorageConfig()).toBeNull();
    expect(await repoB.getServerStorageConfig()).toBeNull();
    expect((await repoA.loadAll()).items.map((item) => item.mpn).sort()).toEqual(['BASE', 'LOCAL-ONLY']);
  });
});
