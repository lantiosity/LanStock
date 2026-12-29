import { afterEach, describe, expect, it } from 'vitest';
import type { GitFileInfo, GitPutFileResponse, GitRepoInfo } from '@shared/contracts';
import type { DeviceInfo, Item, Movement, Operation, SyncData } from '@/types';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import { HlcClock, parseHlc } from '@/lib/sync/hlc';
import {
  decodeSyncEnvelope,
  encodeSyncData,
  parseSyncEnvelope,
  SyncCryptoError
} from '@/lib/sync/crypto';
import { emptySyncData, mergeSyncData, replayStockCost } from '@/lib/sync/merge';
import { runSync, SYNC_FILE_PATH, type GitSyncClient } from '@/lib/sync/engine';
import { gitCommitIdentityForDevice } from '@/lib/git-commit-identity';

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

const openDbs: LanStockDB[] = [];
let seq = 0;
async function makeRepo(): Promise<InventoryRepository> {
  const db = createDb(`lanstock-sync-test-${Date.now()}-${++seq}`);
  openDbs.push(db);
  const repo = createRepository(db, new AsyncMutex());
  await repo.init();
  return repo;
}
afterEach(async () => {
  while (openDbs.length) {
    const db = openDbs.pop()!;
    db.close();
    await db.delete();
  }
});

class FakeGit implements GitSyncClient {
  exists = false;
  content = '';
  version = 1;
  getCalls = 0;
  putCalls = 0;
  beforePut?: (args: Parameters<GitSyncClient['putFile']>[0]) => Promise<void> | void;
  lastPutArgs?: Parameters<GitSyncClient['putFile']>[0];

  async getFile(): Promise<GitFileInfo> {
    this.getCalls++;
    return {
      exists: this.exists,
      content: this.exists ? this.content : null,
      version: this.exists ? String(this.version) : null,
      revision: this.exists ? String(this.version) : null
    };
  }

  async putFile(args: Parameters<GitSyncClient['putFile']>[0]): Promise<GitPutFileResponse> {
    this.putCalls++;
    this.lastPutArgs = args;
    if (this.beforePut) await this.beforePut(args);
    const currentVersion = this.exists ? String(this.version) : null;
    if (currentVersion !== (args.version ?? null)) {
      throw Object.assign(new Error('远端已被更新'), { code: 'CONFLICT', status: 409 });
    }
    this.exists = true;
    this.content = Buffer.from(args.contentBase64, 'base64').toString('utf8');
    this.version++;
    return { version: String(this.version), revision: String(this.version), commit: `commit-${this.version}` };
  }

  /** 模拟另一台设备直接向远端写入（绕过当前客户端的版本）。 */
  async inject(content: string): Promise<void> {
    this.exists = true;
    this.content = content;
    this.version++;
  }
}

async function syncRepo(
  repo: InventoryRepository,
  git: GitSyncClient,
  opts: { encryption: boolean; passphrase: string; device?: DeviceInfo; now?: () => Date }
) {
  const device = opts.device ?? (await repo.getDeviceInfo());
  return runSync(
    { repo: repoInfo, token: 'fake-token', encryption: opts.encryption, passphrase: opts.passphrase },
    {
      git,
      withLock: (fn) => repo.runExclusive(fn),
      loadLocal: () => repo.loadSyncData(),
      applyMerged: (data) => repo.applyMergedUnlocked(data),
      device,
      now: opts.now
    }
  );
}

const itemBase = (over: Partial<Item> & Pick<Item, 'id'>): Item => ({
  lcscCode: 'C8734', mpn: 'STM32F103C8T6', brand: 'ST', pkg: 'LQFP-48', category: '集成电路',
  description: '', params: {}, datasheetUrl: '', productUrl: '', imageUrl: '', supplier: '立创商城',
  location: 'A-01', batch: '', stock: 0, minStock: 0, unitCost: 0, moq: 0, notes: '',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', deletedAt: null, lww: '0000000000001:000000:dev-a',
  ...over
});

const movementBase = (over: Partial<Movement> & Pick<Movement, 'id' | 'itemId' | 'delta' | 'operationId'>): Movement => ({
  itemLabel: 'STM32F103C8T6 · C8734',
  itemMeta: { mpn: 'STM32F103C8T6', lcscCode: 'C8734', pkg: 'LQFP-48', location: 'A-01', batch: '' },
  type: 'in',
  unitCost: 10,
  project: '',
  createdAt: '2026-01-01T00:00:00.000Z',
  actor: '我',
  note: '',
  source: 'manual',
  ...over
});

describe('HLC 混合逻辑时钟', () => {
  it('生成字典序单调的 HLC，并在观察远端后继续保持单调', () => {
    const a = new HlcClock('device-a');
    const t1 = a.tick(1000);
    const t2 = a.tick(1000);
    const t3 = a.tick(2000);
    expect(t1 < t2).toBe(true);
    expect(t2 < t3).toBe(true);
    expect(parseHlc(t3)).toMatchObject({ physical: 2000, deviceId: 'device-a' });

    const b = new HlcClock('device-b');
    const remoteFuture = b.tick(999999);
    a.observe(remoteFuture);
    const afterObserve = a.tick(3000);
    expect(afterObserve > remoteFuture).toBe(true);
    expect(parseHlc(afterObserve)?.physical).toBe(999999);
    expect(afterObserve.endsWith(':device-a')).toBe(true);
  });
});

describe('同步信封加解密', () => {
  const sample = (): SyncData => ({
    schemaVersion: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    items: [itemBase({ id: 'i1', stock: 10, unitCost: 5 })],
    movements: [movementBase({ id: 'm1', itemId: 'i1', delta: 10, operationId: 'o1', unitCost: 5 })],
    operations: [{ id: 'o1', kind: 'inbound', method: 'manual', title: '手动入库', ref: '', project: '', actor: '我', note: '', createdAt: '2026-01-01T00:00:00.000Z' }],
    devices: [{ id: 'dev-a', name: 'A', createdAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z' }]
  });

  it('AES-GCM 加密往返；错误口令报错；明文模式可用', async () => {
    const data = sample();
    const enc = await encodeSyncData(data, { encrypted: true, passphrase: 'correct horse battery staple', deviceId: 'dev-a', updatedAt: '2026-01-02T00:00:00.000Z' });
    expect(enc.encrypted).toBe(true);
    const text = JSON.stringify(enc);
    expect(text).not.toContain('STM32F103C8T6');
    const parsed = parseSyncEnvelope(text);
    const dec = await decodeSyncEnvelope(parsed, 'correct horse battery staple');
    expect(dec).toEqual(data);
    await expect(decodeSyncEnvelope(parsed, 'wrong passphrase')).rejects.toMatchObject({ code: 'WRONG_PASSPHRASE' });
    await expect(decodeSyncEnvelope(parsed, '')).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });

    const plain = await encodeSyncData(data, { encrypted: false, deviceId: 'dev-a' });
    expect(plain.encrypted).toBe(false);
    expect(await decodeSyncEnvelope(plain)).toEqual(data);
  });

  it('拒绝损坏或非 LanStock 的同步文件', async () => {
    expect(() => parseSyncEnvelope('not-json')).toThrow(SyncCryptoError);
    expect(() => parseSyncEnvelope('{"foo":1}')).toThrow(/不是 LanStock 同步数据/);
    await expect(decodeSyncEnvelope({ ...(await encodeSyncData(sample(), { encrypted: false, deviceId: 'd' })) } as never)).resolves.toBeTruthy();
    await expect(
      decodeSyncEnvelope({ schemaVersion: 99 } as unknown as Parameters<typeof decodeSyncEnvelope>[0], 'x')
    ).rejects.toThrow();
  });
});

describe('合并算法', () => {
  it('流水与单据取并集；物料元数据按 HLC LWW；库存由流水重算', () => {
    const local: SyncData = {
      ...emptySyncData('2026-01-02T00:00:00.000Z'),
      items: [itemBase({ id: 'i1', stock: 0, notes: '本地较新', lww: '0000000000002:000000:dev-a', unitCost: 99 })],
      movements: [movementBase({ id: 'm1', itemId: 'i1', delta: 10, operationId: 'o1', unitCost: 10 })],
      operations: [{ id: 'o1', kind: 'inbound', method: 'manual', title: '入库1', ref: '', project: '', actor: '我', note: '', createdAt: '2026-01-01T00:00:00.000Z' }]
    };
    const remote: SyncData = {
      ...emptySyncData('2026-01-03T00:00:00.000Z'),
      items: [itemBase({ id: 'i1', notes: '远端较旧', lww: '0000000000001:000000:dev-b' }), itemBase({ id: 'i2', lww: '0000000000001:000000:dev-b' })],
      movements: [
        movementBase({ id: 'm1', itemId: 'i1', delta: 10, operationId: 'o1', unitCost: 10 }),
        movementBase({ id: 'm2', itemId: 'i1', delta: -4, unitCost: 10, type: 'out', operationId: 'o2', createdAt: '2026-01-01T01:00:00.000Z' })
      ],
      operations: [
        { id: 'o1', kind: 'inbound', method: 'manual', title: '入库1', ref: '', project: '', actor: '我', note: '', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'o2', kind: 'outbound', method: 'quick', title: '出库', ref: '', project: '', actor: '我', note: '', createdAt: '2026-01-01T01:00:00.000Z' }
      ]
    };
    const { merged, stats } = mergeSyncData(local, remote);
    expect(merged.items.find((i) => i.id === 'i1')).toMatchObject({ notes: '本地较新', stock: 6, unitCost: 10 });
    expect(merged.items.find((i) => i.id === 'i2')).toBeTruthy();
    expect(merged.movements.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(merged.operations.map((o) => o.id)).toEqual(['o1', 'o2']);
    expect(stats.movementsAdded).toBe(1);
    expect(stats.operationsAdded).toBe(1);
    expect(stats.itemsAdded).toBe(1);
    expect(stats.itemsKeptLocal).toBe(1);
    expect(stats.corrections).toBe(0);
  });

  it('并发出库导致负库存时生成确定性校正，双方独立合并结果一致且幂等', () => {
    const mk = (dev: string, moveId: string, opId: string): SyncData => ({
      ...emptySyncData('2026-01-04T00:00:00.000Z'),
      items: [itemBase({ id: 'i1', lww: '0000000000001:000000:dev-a', unitCost: 10 })],
      movements: [
        movementBase({ id: 'in-1', itemId: 'i1', delta: 10, operationId: 'in-op', unitCost: 10 }),
        movementBase({ id: moveId, itemId: 'i1', delta: -8, operationId: opId, type: 'out', unitCost: 10, createdAt: `2026-01-01T0${dev === 'a' ? '1' : '2'}:00:00.000Z` })
      ],
      operations: [
        { id: 'in-op', kind: 'inbound', method: 'manual', title: '入库', ref: '', project: '', actor: '我', note: '', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: opId, kind: 'outbound', method: 'quick', title: `出库-${dev}`, ref: '', project: '', actor: '我', note: '', createdAt: `2026-01-01T0${dev === 'a' ? '1' : '2'}:00:00.000Z` }
      ]
    });
    const a = mk('a', 'out-a', 'op-a');
    const b = mk('b', 'out-b', 'op-b');
    const ab = mergeSyncData(a, b);
    const ba = mergeSyncData(b, a);
    expect(ab.merged.items[0].stock).toBe(0);
    expect(ab.stats.corrections).toBe(1);
    const fixes = ab.merged.movements.filter((m) => m.id.startsWith('syncfix-mv-'));
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({ delta: 6, type: 'adjust', source: 'system', unitCost: 10 });
    expect(ba.merged.movements.map((m) => m.id).sort()).toEqual(ab.merged.movements.map((m) => m.id).sort());
    expect(ba.merged.operations.map((o) => o.id).sort()).toEqual(ab.merged.operations.map((o) => o.id).sort());
    // 再次合并已含校正的数据不会重复校正
    const again = mergeSyncData(ab.merged, ab.merged);
    expect(again.stats.corrections).toBe(0);
    expect(again.merged.items[0].stock).toBe(0);
    expect(again.merged.movements.filter((m) => m.id.startsWith('syncfix-mv-'))).toHaveLength(1);
    expect(replayStockCost(ab.merged.movements).stock).toBe(0);
  });
});

describe('同步引擎（模拟 Git 远端）', () => {
  it('首次同步初始化远端；第二台设备拉取；双向同步后两端一致', async () => {
    const git = new FakeGit();
    const a = await makeRepo();
    const b = await makeRepo();
    const baseTime = new Date('2026-03-01T08:00:00.000Z');

    await a.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 10, unitCost: 10, location: 'A-01' }], {
      method: 'manual', actor: 'A', createdAt: baseTime.toISOString()
    });
    const first = await syncRepo(a, git, { encryption: true, passphrase: 'sync-pass-123', now: () => new Date('2026-03-01T08:01:00.000Z') });
    expect(first.remoteExisted).toBe(false);
    expect(first.pushed).toBe(true);
    expect(git.exists).toBe(true);
    // 远端内容已加密，不含明文型号
    expect(git.content).not.toContain('STM32F103C8T6');
    expect(git.content).toContain('"encrypted":true');
    // 提交身份使用当前设备名，邮箱由设备 ID 稳定派生，不暴露真实邮箱。
    const deviceA = await a.getDeviceInfo();
    expect(git.lastPutArgs?.identity).toEqual(gitCommitIdentityForDevice(deviceA));
    expect(git.lastPutArgs?.identity?.name).toBe(deviceA.name);
    expect(git.lastPutArgs?.identity?.email).toBe(`lanstock+${deviceA.id}@lanstock.local`);
    expect(git.lastPutArgs?.message).toContain(deviceA.name);

    const bState0 = await b.loadSyncData();
    expect(bState0.items).toHaveLength(0);
    const pull = await syncRepo(b, git, { encryption: true, passphrase: 'sync-pass-123', now: () => new Date('2026-03-01T08:02:00.000Z') });
    expect(pull.remoteExisted).toBe(true);
    expect(pull.stats.itemsAdded).toBe(1);
    const bItems = (await b.loadAll()).items;
    expect(bItems[0]).toMatchObject({ lcscCode: 'C8734', stock: 10, unitCost: 10 });

    // B 出库 4，A 离线再入库 5 @ 20
    const bItem = bItems[0];
    await b.outbound([{ id: 'x', preferredItemId: bItem.id, qty: 4 }], { method: 'quick', actor: 'B', project: '离线项目' });
    await a.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 5, unitCost: 20, location: 'A-01' }], {
      method: 'manual', actor: 'A'
    });
    const aSync = await syncRepo(a, git, { encryption: true, passphrase: 'sync-pass-123', now: () => new Date('2026-03-01T08:03:00.000Z') });
    expect(aSync.pushed).toBe(true);
    const bSync = await syncRepo(b, git, { encryption: true, passphrase: 'sync-pass-123', now: () => new Date('2026-03-01T08:04:00.000Z') });
    expect(bSync.pushed).toBe(true);
    const aSync2 = await syncRepo(a, git, { encryption: true, passphrase: 'sync-pass-123', now: () => new Date('2026-03-01T08:05:00.000Z') });
    expect(aSync2.pushed).toBe(true);

    const sa = await a.loadSyncData();
    const sb = await b.loadSyncData();
    const business = (s: SyncData) => ({
      items: s.items.map((i) => ({ id: i.id, stock: i.stock, unitCost: i.unitCost, notes: i.notes, updatedAt: i.updatedAt })).sort((x, y) => x.id.localeCompare(y.id)),
      movements: s.movements.map((m) => ({ id: m.id, itemId: m.itemId, delta: m.delta, type: m.type, unitCost: m.unitCost, operationId: m.operationId })).sort((x, y) => x.id.localeCompare(y.id)),
      operations: s.operations.map((o) => ({ id: o.id, kind: o.kind, method: o.method, title: o.title })).sort((x, y) => x.id.localeCompare(y.id))
    });
    expect(business(sa)).toEqual(business(sb));
    const item = sa.items[0];
    expect(item.stock).toBe(11);
    // 重放口径：B 离线出库 4 件时记录成本 10 元（当时 B 只知道 10 元/件）；
    // 合并后总入库成本 200 元、已出库成本 40 元，剩余 11 件对应 160 元 -> 14.545455
    expect(item.unitCost).toBeCloseTo(160 / 11, 5);
    expect(sa.devices.length).toBe(2);
    expect(sa.movements.filter((m) => m.isReversal).length).toBe(0);
  });

  it('同步口令错误时拒绝拉取，且不覆盖远端文件', async () => {
    const git = new FakeGit();
    const a = await makeRepo();
    const wrong = await makeRepo();
    await a.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 2, unitCost: 1, location: 'A-01' }], { method: 'manual', actor: 'A' });
    await syncRepo(a, git, { encryption: true, passphrase: 'right-pass-123' });
    const original = git.content;
    await expect(syncRepo(wrong, git, { encryption: true, passphrase: 'wrong-pass-999' })).rejects.toMatchObject({ code: 'WRONG_PASSPHRASE' });
    expect(git.content).toBe(original);
    expect((await wrong.loadSyncData()).items).toHaveLength(0);
  });

  it('远端在提交前被其他设备更新时自动重读重试并保留双方数据', async () => {
    const git = new FakeGit();
    const a = await makeRepo();
    const otherDbRepo = await makeRepo();
    // 先由 A 初始化
    await a.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 10, unitCost: 10, location: 'A-01' }], { method: 'manual', actor: 'A' });
    await syncRepo(a, git, { encryption: false, passphrase: '' });

    // 另一台设备（直接用 repository 造数据）创建它自己的远端快照（含另一条物料）
    await otherDbRepo.inbound([{ lcscCode: 'C25804', mpn: 'CL10B104KB8NNNC', qty: 100, unitCost: 0.01, location: 'B-01' }], { method: 'manual', actor: 'B' });
    const otherSnapshot = await otherDbRepo.loadSyncData();
    const otherGit = new FakeGit();
    await syncRepo(otherDbRepo, otherGit, { encryption: false, passphrase: '' });

    // A 本地在离线期间也新增一条物料
    await a.inbound([{ lcscCode: 'C11111', mpn: 'OFFLINE-PART-A', qty: 3, unitCost: 5, location: 'A-02' }], { method: 'manual', actor: 'A' });

    let injected = false;
    git.beforePut = async () => {
      if (injected) return;
      injected = true;
      await git.inject(otherGit.content);
    };
    git.getCalls = 0;
    git.putCalls = 0;
    const result = await syncRepo(a, git, { encryption: false, passphrase: '' });
    expect(git.getCalls).toBe(2);
    expect(git.putCalls).toBe(2);
    expect(result.stats.itemsAdded).toBeGreaterThanOrEqual(1);
    expect(result.remoteExisted).toBe(true);
    const env = parseSyncEnvelope(git.content);
    expect(env.encrypted).toBe(false);
    if (!env.encrypted) {
      const codes = env.data.items.map((i) => i.lcscCode).sort();
      expect(codes).toEqual(['C11111', 'C25804', 'C8734']);
    }
    expect(otherSnapshot.items.length).toBeGreaterThan(0);
  });

  it('同一仓库多设备使用明文模式也能合并（兼容未加密仓库）', async () => {
    const git = new FakeGit();
    const a = await makeRepo();
    const b = await makeRepo();
    await b.inbound([{ lcscCode: 'C25804', mpn: 'CL10B104KB8NNNC', qty: 50, unitCost: 0.01, location: 'A-01' }], { method: 'manual', actor: 'B' });
    await syncRepo(b, git, { encryption: false, passphrase: '' });
    const r = await syncRepo(a, git, { encryption: false, passphrase: '' });
    expect(r.pushed).toBe(true);
    expect((await a.loadAll()).items[0].stock).toBe(50);
  });
});
