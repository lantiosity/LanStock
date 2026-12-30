import { afterEach, describe, expect, it } from 'vitest';
import type { GitFileInfo, GitPutFileResponse, GitRepoInfo } from '@shared/contracts';
import type { DeviceInfo, Item, Movement, Operation, SyncData } from '@/types';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import { mergeSyncData } from '@/lib/sync/merge';
import { runSync, syncDataContentSignature, type GitSyncClient } from '@/lib/sync/engine';
import { computeDataSignature, computeDeviceSignature } from '@/lib/sync/signature';
import { parseSyncEnvelope } from '@/lib/sync/crypto';
import { runServerPull, runServerSync, type ServerStorageTransport } from '@/lib/storage/engine';

const openDbs: LanStockDB[] = [];
const openNames = new Set<string>();
let seq = 0;

async function makeRepo(): Promise<InventoryRepository> {
  const name = `lanstock-signature-test-${Date.now()}-${++seq}`;
  openNames.add(name);
  const db = createDb(name);
  openDbs.push(db);
  const repo = createRepository(db, new AsyncMutex());
  await repo.init();
  return repo;
}

async function makeSharedRepos(): Promise<[InventoryRepository, InventoryRepository]> {
  const name = `lanstock-signature-shared-${Date.now()}-${++seq}`;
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

function makeItem(over: Partial<Item> = {}): Item {
  return {
    id: 'item-1',
    lcscCode: 'C7593',
    mpn: 'NE555DR',
    brand: 'TI',
    pkg: 'SOIC-8',
    category: '其他',
    description: '',
    params: {},
    datasheetUrl: '',
    productUrl: '',
    imageUrl: '',
    supplier: '立创商城',
    location: 'A-01',
    batch: 'B1',
    stock: 10,
    minStock: 0,
    unitCost: 2,
    moq: 1,
    notes: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
    lww: '0000000000002:000000:dev-a',
    ...over
  };
}

function makeMovement(over: Partial<Movement> = {}): Movement {
  return {
    id: 'mv-1',
    operationId: 'op-1',
    itemId: 'item-1',
    itemLabel: 'NE555DR · C7593',
    itemMeta: { mpn: 'NE555DR', lcscCode: 'C7593', pkg: 'SOIC-8', location: 'A-01', batch: 'B1' },
    type: 'in',
    delta: 10,
    unitCost: 2,
    project: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    actor: '测试',
    note: '',
    source: 'manual',
    ...over
  };
}

function makeOperation(over: Partial<Operation> = {}): Operation {
  return {
    id: 'op-1',
    kind: 'inbound',
    method: 'manual',
    title: '入库',
    ref: '',
    project: '',
    actor: '测试',
    note: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over
  };
}

function makeDevice(over: Partial<DeviceInfo> = {}): DeviceInfo {
  return {
    id: 'dev-a',
    name: '设备 A',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    ...over
  };
}

function makeSyncData(over: Partial<SyncData> = {}): SyncData {
  return {
    schemaVersion: 1,
    generatedAt: '2026-01-02T00:00:00.000Z',
    items: [],
    movements: [],
    operations: [],
    devices: [],
    itemAliases: {},
    suppressedMovementIds: [],
    ...over
  };
}

class FakeGit implements GitSyncClient {
  exists = false;
  content = '';
  version = 1;
  async getFile(): Promise<GitFileInfo> {
    return {
      exists: this.exists,
      content: this.exists ? this.content : null,
      version: this.exists ? String(this.version) : null,
      revision: this.exists ? String(this.version) : null
    };
  }
  async putFile(args: Parameters<GitSyncClient['putFile']>[0]): Promise<GitPutFileResponse> {
    const currentVersion = this.exists ? String(this.version) : null;
    if (currentVersion !== (args.version ?? null)) {
      throw Object.assign(new Error('远端已被更新'), { code: 'CONFLICT', status: 409 });
    }
    this.exists = true;
    this.content = Buffer.from(args.contentBase64, 'base64').toString('utf8');
    this.version += 1;
    return { version: String(this.version), revision: String(this.version), commit: `commit-${this.version}` };
  }
}

const repoInfo: GitRepoInfo = {
  provider: 'github',
  id: '1',
  owner: 'lan',
  name: 'lanstock-sync',
  fullName: 'lan/lanstock-sync',
  branch: 'main',
  url: 'https://github.com/lan/lanstock-sync',
  private: true,
  description: ''
};

class FakeTeamServer {
  current: { revision: string; data: SyncData } | null = null;
  version = 0;
  putCalls = 0;
  getCalls = 0;

  transport(): ServerStorageTransport {
    return {
      getSnapshot: async () => {
        this.getCalls += 1;
        return this.current
          ? { exists: true, revision: this.current.revision, updatedAt: '2026-01-02T00:00:00.000Z', data: JSON.parse(JSON.stringify(this.current.data)) as SyncData }
          : { exists: false, revision: null, updatedAt: null, data: null };
      },
      putSnapshot: async (baseRevision, data) => {
        this.putCalls += 1;
        if ((this.current?.revision ?? null) !== baseRevision) {
          throw Object.assign(new Error('团队库存已被其他设备更新'), { code: 'CONFLICT', status: 409 });
        }
        const revision = `rev-${++this.version}`;
        this.current = { revision, data: JSON.parse(JSON.stringify(data)) as SyncData };
        return { revision, updatedAt: '2026-01-02T00:00:00.000Z' };
      }
    };
  }
}

async function fullTeamSync(repo: InventoryRepository, server: FakeTeamServer) {
  return runServerSync({
    transport: server.transport(),
    withLock: (fn) => repo.runExclusive(fn),
    loadLocal: () => repo.loadSyncData(),
    applyMerged: (data) => repo.applyMergedUnlocked(data),
    device: await repo.getDeviceInfo()
  });
}

async function addInbound(repo: InventoryRepository, mpn: string, qty: number) {
  return repo.inbound([{ mpn, lcscCode: `C-${mpn}`, qty, unitCost: 5, location: 'A-01', batch: 'B1' }], {
    method: 'manual',
    actor: '测试员',
    title: `入库 ${mpn}`
  });
}

function dataSignatureOf(data: SyncData): string {
  return computeDataSignature(data.items, data.movements, data.operations, data.devices);
}

async function repoSignature(repo: InventoryRepository): Promise<string> {
  return dataSignatureOf(await repo.loadSyncData());
}

describe('N13 数据内容签名忽略设备心跳，覆盖业务改动', () => {
  it('computeDataSignature 不随设备 lastSeenAt 心跳变化，真正数据变化仍会改变签名', () => {
    const items = [makeItem()];
    const movements = [makeMovement()];
    const operations = [makeOperation()];
    const devices = [makeDevice({ lastSeenAt: '2026-01-01T00:00:00.000Z' })];

    const base = computeDataSignature(items, movements, operations, devices);
    // 各标签页/设备刷新心跳不应使业务内容基线失效
    expect(
      computeDataSignature(items, movements, operations, [makeDevice({ lastSeenAt: '2026-01-01T00:00:06.000Z' })])
    ).toBe(base);
    expect(
      computeDataSignature(items, movements, operations, [
        makeDevice({ lastSeenAt: '2026-01-01T00:00:06.000Z' }),
        makeDevice({ id: 'dev-b', name: '设备 B' })
      ])
    ).not.toBe(base);
    // 设备改名/新设备仍会改变签名（排除的只有心跳）
    expect(computeDataSignature(items, movements, operations, [makeDevice({ name: '改名的设备' })])).not.toBe(base);
    // 真正的本地业务改动仍会改变签名
    expect(computeDataSignature([makeItem({ stock: 11 })], movements, operations, devices)).not.toBe(base);
    expect(computeDataSignature(items, [makeMovement(), makeMovement({ id: 'mv-2', delta: 2 })], operations, devices)).not.toBe(base);
    expect(
      computeDataSignature(items, movements, [makeOperation(), makeOperation({ id: 'op-2', title: '另一单' })], devices)
    ).not.toBe(base);
    expect(computeDeviceSignature(devices)).toBe(
      computeDeviceSignature([makeDevice({ lastSeenAt: '2030-01-01T00:00:00.000Z' })])
    );
  });

  it('syncDataContentSignature 忽略心跳但纳入 itemAliases 与 suppressedMovementIds 元数据', () => {
    const baseData = makeSyncData({
      items: [makeItem()],
      movements: [makeMovement()],
      operations: [makeOperation()],
      devices: [makeDevice({ lastSeenAt: '2026-01-01T00:00:00.000Z' })]
    });
    const base = syncDataContentSignature(baseData);
    // 仅设备心跳变化：内容签名一致（避免 pending 误判与标签页循环上传）
    expect(
      syncDataContentSignature({
        ...baseData,
        devices: [makeDevice({ lastSeenAt: '2026-02-02T02:02:02.000Z' })]
      })
    ).toBe(base);

    // 仅新增/修改历史 ID 映射：必须改变内容签名，数组/映射顺序不影响语义
    const withAlias = syncDataContentSignature({ ...baseData, itemAliases: { 'old-a': 'item-1', 'old-b': 'item-2' } });
    expect(withAlias).not.toBe(base);
    expect(
      syncDataContentSignature({ ...baseData, itemAliases: { 'old-b': 'item-2', 'old-a': 'item-1' } })
    ).toBe(withAlias);
    expect(syncDataContentSignature({ ...baseData, itemAliases: { 'old-a': 'item-1', 'old-b': 'item-9' } })).not.toBe(withAlias);

    // 仅去重墓碑变化：必须改变内容签名，顺序无关
    const withSuppressed = syncDataContentSignature({ ...baseData, suppressedMovementIds: ['mv-3', 'mv-2'] });
    expect(withSuppressed).not.toBe(base);
    expect(
      syncDataContentSignature({ ...baseData, suppressedMovementIds: ['mv-2', 'mv-3', 'mv-2'] })
    ).toBe(withSuppressed);
    expect(syncDataContentSignature({ ...baseData, suppressedMovementIds: ['mv-2'] })).not.toBe(withSuppressed);
  });

  it('合并结果保留 itemAliases/suppressedMovementIds，经 Git 与团队同步上传下发不走样', async () => {
    const repo = await makeRepo();
    await addInbound(repo, 'BASE', 1);
    const localData = await repo.loadSyncData();
    const seeded: SyncData = {
      ...localData,
      itemAliases: { 'legacy-item-id': localData.items[0].id },
      suppressedMovementIds: ['mv-suppressed-2', 'mv-suppressed-1']
    };
    await repo.runExclusive(() => repo.applyMergedUnlocked(seeded));
    const expectedSig = syncDataContentSignature(seeded);

    // Git 同步上行：合并扩展字段必须保留
    const git = new FakeGit();
    const pushed = await runSync(
      { repo: repoInfo, token: 't', encryption: false, passphrase: '' },
      {
        git,
        withLock: (fn) => repo.runExclusive(fn),
        loadLocal: () => repo.loadSyncData(),
        applyMerged: (data) => repo.applyMergedUnlocked(data),
        device: await repo.getDeviceInfo()
      }
    );
    const envelope = parseSyncEnvelope(git.content);
    expect(envelope.encrypted).toBe(false);
    if (!envelope.encrypted) {
      expect(envelope.data.itemAliases).toEqual(seeded.itemAliases);
      expect(envelope.data.suppressedMovementIds).toEqual(['mv-suppressed-1', 'mv-suppressed-2']);
      expect(syncDataContentSignature(envelope.data)).toBe(expectedSig);
    }

    // 另一台设备拉取同一 Git 远端后仍保留元数据
    const repoB = await makeRepo();
    await runSync(
      { repo: repoInfo, token: 't', encryption: false, passphrase: '' },
      {
        git,
        withLock: (fn) => repoB.runExclusive(fn),
        loadLocal: () => repoB.loadSyncData(),
        applyMerged: (data) => repoB.applyMergedUnlocked(data),
        device: await repoB.getDeviceInfo()
      }
    );
    const pulledB = await repoB.loadSyncData();
    expect(pulledB.itemAliases).toEqual(seeded.itemAliases);
    expect(pulledB.suppressedMovementIds).toEqual(['mv-suppressed-1', 'mv-suppressed-2']);

    // 团队服务器同步：上传快照与内容签名保留元数据，仅心跳变化不产生 pending
    const server = new FakeTeamServer();
    const teamResult = await fullTeamSync(repo, server);
    expect(teamResult.pending).toBe(false);
    const serverData = server.current!.data;
    expect(serverData.itemAliases).toEqual(seeded.itemAliases);
    expect(serverData.suppressedMovementIds).toEqual(['mv-suppressed-1', 'mv-suppressed-2']);
    expect(syncDataContentSignature(serverData)).toBe(expectedSig);
    const merged = mergeSyncData(await repo.loadSyncData(), serverData).merged;
    expect(merged.itemAliases).toEqual(seeded.itemAliases);
    expect(merged.suppressedMovementIds).toEqual(['mv-suppressed-1', 'mv-suppressed-2']);
    expect(pushed.pushed).toBe(true);
  });
});

describe('N13 团队标签页交替运行多轮后稳定收敛', () => {
  it('共享内存库、独立基线：业务内容不变时心跳更新不再触发对端差异/上传，本地改动仍会上传', async () => {
    const [repoA, repoB] = await makeSharedRepos();
    await addInbound(repoA, 'STABLE', 2);
    const server = new FakeTeamServer();
    const initial = await fullTeamSync(repoA, server);
    expect(initial.pending).toBe(false);
    const putAfterSeed = server.putCalls;

    type Tab = { name: string; repo: InventoryRepository; baseline: string; stateSig: string };
    const makeTab = async (name: string, repo: InventoryRepository): Promise<Tab> => {
      const sig = await repoSignature(repo);
      return { name, repo, baseline: sig, stateSig: sig };
    };
    const tabA = await makeTab('A', repoA);
    const tabB = await makeTab('B', repoB);
    expect(tabA.baseline).toBe(tabB.baseline);

    const refreshState = async (tab: Tab) => {
      tab.stateSig = await repoSignature(tab.repo);
    };
    const maybeFullSync = async (tab: Tab): Promise<boolean> => {
      await refreshState(tab);
      if (tab.stateSig === tab.baseline) return false;
      const result = await fullTeamSync(tab.repo, server);
      tab.baseline = dataSignatureOf(result.merged);
      await refreshState(tab);
      return true;
    };

    // A 手动同步一次（仅刷新心跳），跨标签页刷新后 B 不应因此认为有业务改动
    const manual = await fullTeamSync(tabA.repo, server);
    tabA.baseline = dataSignatureOf(manual.merged);
    await refreshState(tabA);
    await refreshState(tabB);
    expect(tabB.stateSig).toBe(tabB.baseline);
    await refreshState(tabA);
    expect(tabA.stateSig).toBe(tabA.baseline);

    const putsAfterManual = server.putCalls;
    expect(putsAfterManual).toBe(putAfterSeed + 1);

    let scheduledSyncs = 0;
    for (let round = 0; round < 6; round++) {
      for (const tab of [tabA, tabB]) {
        if (await maybeFullSync(tab)) scheduledSyncs += 1;
        // 模拟其它标签页刷新状态（共享库读到对方同步后的数据）
        await refreshState(tab === tabA ? tabB : tabA);
      }
      const snapshot = server.current!.data;
      expect(snapshot.items).toHaveLength(1);
      expect(snapshot.items[0].stock).toBe(2);
      expect(snapshot.movements).toHaveLength(1);
      expect(snapshot.operations).toHaveLength(1);
    }
    expect(scheduledSyncs).toBe(0);
    expect(server.putCalls).toBe(putsAfterManual);
    expect(tabA.baseline).toBe(tabB.baseline);
    expect(syncDataContentSignature(server.current!.data)).toBe(syncDataContentSignature(await repoA.loadSyncData()));

    // 真正的本地改动仍会被识别为 pending 并上传；随后再次收敛
    await addInbound(tabA.repo, 'REAL-CHANGE', 4);
    await refreshState(tabA);
    expect(tabA.stateSig).not.toBe(tabA.baseline);
    await refreshState(tabB);
    expect(tabB.stateSig).not.toBe(tabB.baseline);

    const pushesBeforeChange = server.putCalls;
    let changeSyncs = 0;
    for (let round = 0; round < 3; round++) {
      for (const tab of [tabA, tabB]) {
        if (await maybeFullSync(tab)) changeSyncs += 1;
        await refreshState(tab === tabA ? tabB : tabA);
      }
    }
    expect(changeSyncs).toBeGreaterThanOrEqual(1);
    expect(server.putCalls).toBeGreaterThan(pushesBeforeChange);
    expect(tabA.baseline).toBe(tabB.baseline);
    const changed = server.current!.data;
    expect(changed.items.map((item) => item.mpn).sort()).toEqual(['REAL-CHANGE', 'STABLE']);
    expect(changed.items.find((item) => item.mpn === 'REAL-CHANGE')?.stock).toBe(4);
    expect(changed.movements).toHaveLength(2);

    // 改动上传后继续交替 6 轮：不再产生任何同步
    const pushesAfterChange = server.putCalls;
    let stableSyncs = 0;
    for (let round = 0; round < 6; round++) {
      for (const tab of [tabA, tabB]) {
        if (await maybeFullSync(tab)) stableSyncs += 1;
        await refreshState(tab === tabA ? tabB : tabA);
      }
    }
    expect(stableSyncs).toBe(0);
    expect(server.putCalls).toBe(pushesAfterChange);
  });

  it('两台独立设备：对端仅刷新心跳时只读拉取不产生 changed/pending，也不误触发上传', async () => {
    const repoA = await makeRepo();
    const repoB = await makeRepo();
    await addInbound(repoA, 'BASE', 2);
    const server = new FakeTeamServer();
    await fullTeamSync(repoA, server);
    const joined = await fullTeamSync(repoB, server);
    expect(joined.remoteExisted).toBe(true);
    const putBefore = server.putCalls;

    // A 再次同步只刷新心跳，业务内容不变
    await fullTeamSync(repoA, server);
    expect(server.putCalls).toBe(putBefore + 1);
    const revisionAfterA = server.current!.revision;

    const pulled = await runServerPull({
      transport: server.transport(),
      withLock: (fn) => repoB.runExclusive(fn),
      loadLocal: () => repoB.loadSyncData(),
      applyMerged: (data) => repoB.applyMergedUnlocked(data),
      device: await repoB.getDeviceInfo()
    });
    expect(pulled.changed).toBe(false);
    expect(pulled.pending).toBe(false);
    expect(pulled.merged).not.toBeNull();
    expect(server.current!.revision).toBe(revisionAfterA);
    expect(server.putCalls).toBe(putBefore + 1);
    expect(syncDataContentSignature(pulled.merged!)).toBe(
      syncDataContentSignature(server.current!.data)
    );
    const localB = await repoB.loadSyncData();
    expect(localB.items.map((item) => item.mpn)).toEqual(['BASE']);
    expect(localB.items[0].stock).toBe(2);
  });
});
