import { afterEach, describe, expect, it } from 'vitest';
import type { LcscProduct } from '@shared/contracts';
import type { InboundInput, Item, ServerStorageConfig, SyncData } from '@/types';
import type { ParsedInventoryRow } from '@/lib/parsers/inventory-import';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import { formatHlc } from '@/lib/sync/hlc';
import { emptySyncData, mergeSyncData, replayStockCost } from '@/lib/sync/merge';
import { findItemByIdentity } from '@/lib/sync/aliases';
import { parseQrPayload } from '@/lib/parsers/qr';
import { enrichInventoryLcscInfo } from '@/lib/lcsc-inventory-enrichment';

let seq = 0;
const openDbs: LanStockDB[] = [];

function setupRepo(prefix = 'core'): InventoryRepository {
  const db = createDb(`lanstock-${prefix}-${Date.now()}-${++seq}`);
  openDbs.push(db);
  return createRepository(db, new AsyncMutex());
}

afterEach(async () => {
  while (openDbs.length) {
    const db = openDbs.pop()!;
    db.close();
    await db.delete();
  }
});

const T = (hour: number, minute = 0, second = 0): string =>
  new Date(Date.UTC(2026, 0, 1, hour, minute, second)).toISOString();

function input(over: Partial<InboundInput> = {}): InboundInput {
  return {
    lcscCode: 'C8734',
    mpn: 'STM32F103C8T6',
    brand: 'ST(意法半导体)',
    pkg: 'LQFP-48',
    category: '集成电路',
    description: '测试物料',
    params: {},
    datasheetUrl: '',
    productUrl: '',
    imageUrl: '',
    supplier: '立创商城',
    location: 'A-01',
    batch: '',
    qty: 10,
    unitCost: 2,
    ...over
  };
}

function makeRow(over: Partial<ParsedInventoryRow> & { rowNo: number }): ParsedInventoryRow {
  return {
    lcscCode: 'C8734',
    mpn: 'STM32F103C8T6',
    brand: '',
    pkg: '',
    category: '',
    description: '',
    params: {},
    qty: 18,
    qtyProvided: true,
    unitCost: 0,
    location: 'A-01',
    batch: '',
    minStock: 0,
    supplier: '',
    moq: 0,
    datasheetUrl: '',
    productUrl: '',
    notes: '',
    ...over
  };
}

type RemoteBox = { data: SyncData | null };

/** 用内存远端模拟一次 Git 同步：读取本地 → 合并远端 → 落库 → 更新远端。 */
async function syncThrough(repo: InventoryRepository, remote: RemoteBox): Promise<SyncData> {
  return repo.runExclusive(async () => {
    const local = await repo.loadSyncData();
    const merged = remote.data ? mergeSyncData(local, remote.data).merged : local;
    const next: SyncData = { ...merged, generatedAt: new Date().toISOString() };
    await repo.applyMergedUnlocked(next);
    remote.data = next;
    return next;
  });
}

async function expectLedgerConsistent(repo: InventoryRepository): Promise<void> {
  const all = await repo.loadAll();
  for (const item of all.items) {
    const movements = all.movements.filter((movement) => movement.itemId === item.id);
    const replay = replayStockCost(movements);
    expect(item.stock, `${item.id} stock`).toBe(replay.stock);
    expect(item.unitCost, `${item.id} cost`).toBeCloseTo(replay.unitCost, 6);
  }
}

function teamConfig(over: Partial<ServerStorageConfig> = {}): ServerStorageConfig {
  return {
    enabled: true,
    serverUrl: 'https://team.example.com',
    token: 'team-token',
    serverName: '团队库存服务器',
    lastSyncAt: T(0),
    lastStatus: 'success',
    lastError: '',
    lastRevision: 'rev-1',
    ...over
  };
}

async function runRelocationCase(retainFirst: 'A' | 'B'): Promise<void> {
  const repoA = setupRepo(`relocate-${retainFirst}-a`);
  const repoB = setupRepo(`relocate-${retainFirst}-b`);
  await repoA.init();
  await repoB.init();
  const first = await repoA.inbound([input({ qty: 10, location: 'A' })], {
    method: 'manual',
    actor: '甲',
    createdAt: T(0)
  });
  const second = await repoB.inbound([input({ qty: 8, location: 'A' })], {
    method: 'manual',
    actor: '乙',
    createdAt: T(1)
  });
  const firstId = first.results[0].item.id;
  const secondId = second.results[0].item.id;
  if (retainFirst === 'A') {
    const row = await repoA.db.items.get(firstId);
    await repoA.db.items.put({ ...row!, lww: formatHlc(Date.UTC(2026, 0, 1, 5), 0, 'dev-a') });
  }

  const remote: RemoteBox = { data: null };
  if (retainFirst === 'A') {
    await syncThrough(repoB, remote);
    await syncThrough(repoA, remote);
  } else {
    await syncThrough(repoA, remote);
    await syncThrough(repoB, remote);
  }
  expect(remote.data!.items).toHaveLength(1);
  expect(remote.data!.items[0]).toMatchObject({ stock: 18, location: 'A' });
  const retainedId = remote.data!.items[0].id;
  expect(retainedId).toBe(retainFirst === 'A' ? firstId : secondId);

  const mergedRepo = retainFirst === 'A' ? repoA : repoB;
  const staleRepo = retainFirst === 'A' ? repoB : repoA;
  await mergedRepo.updateItem(retainedId, { location: 'B' }, { createdAt: T(6) });
  await syncThrough(mergedRepo, remote);

  // 旧设备仍持有已经被归并移除的旧 ID 与旧库位记录。
  const staleData = await staleRepo.loadAll();
  expect(staleData.items.map((item) => item.id)).toEqual([retainFirst === 'A' ? secondId : firstId]);
  expect(staleData.items[0]).toMatchObject({ stock: retainFirst === 'A' ? 8 : 10, location: 'A' });

  await syncThrough(staleRepo, remote);
  await syncThrough(mergedRepo, remote);

  for (const repo of [repoA, repoB]) {
    const all = await repo.loadAll();
    expect(all.items).toHaveLength(1);
    expect(all.items[0]).toMatchObject({ id: retainedId, stock: 18, location: 'B' });
    expect(all.items.reduce((sum, item) => sum + (item.deletedAt ? 0 : item.stock), 0)).toBe(18);
    await expectLedgerConsistent(repo);
  }

  const staleOldId = retainFirst === 'A' ? secondId : firstId;
  const aliases = await staleRepo.getItemAliases();
  const items = (await staleRepo.loadAll()).items;
  expect(findItemByIdentity(items, staleOldId, aliases)?.id).toBe(retainedId);
}

/* ------------------------------ F01 ------------------------------ */

describe('F01 改库位后旧设备再同步仍收敛为单条库存', () => {
  it.each(['A', 'B'] as const)('首次归并保留 %s，随后仅移动库位，旧设备同步不拆分、不增库存', async (retainFirst) => {
    await runRelocationCase(retainFirst);
  });
});

/* ------------------------------ F02 ------------------------------ */

describe('F02 同编号不同型号的归并与盘点歧义保护', () => {
  it('跨端合并与单机一致：同编号不同型号归并为 18 件，盘点 18 件仍为 18 而非 26', async () => {
    const repoA = setupRepo('f02-a');
    const repoB = setupRepo('f02-b');
    await repoA.init();
    await repoB.init();
    await repoA.inbound([input({ lcscCode: 'C8734', mpn: 'C8734', qty: 10, location: 'A1' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(0)
    });
    await repoB.inbound([input({ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 8, location: 'A1' })], {
      method: 'manual',
      actor: '乙',
      createdAt: T(1)
    });

    const remote: RemoteBox = { data: null };
    await syncThrough(repoA, remote);
    await syncThrough(repoB, remote);
    expect(remote.data!.items).toHaveLength(1);
    expect(remote.data!.items[0]).toMatchObject({
      lcscCode: 'C8734',
      mpn: 'STM32F103C8T6',
      stock: 18,
      location: 'A1'
    });

    const summary = await repoB.stocktakeRows(
      [makeRow({ rowNo: 2, lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 18, location: 'A1' })],
      { actor: '盘点员' }
    );
    expect(summary.adjusted).toBe(0);
    const all = await repoB.loadAll();
    expect(all.items).toHaveLength(1);
    expect(all.items[0].stock).toBe(18);
    await expectLedgerConsistent(repoB);
  });

  it('同编号仍有多个候选条目时盘点行被跳过并提示核对，不向任一条目写入实盘总数', async () => {
    const repo = setupRepo('f02-ambiguous');
    await repo.init();
    const first = await repo.inbound([input({ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 10, location: 'A1' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(0)
    });
    const existing = (await repo.db.items.get(first.results[0].item.id))!;
    await repo.db.items.put({
      ...existing,
      id: 'second-same-code',
      mpn: 'SECOND-MPN',
      stock: 5,
      lww: formatHlc(Date.UTC(2026, 0, 1, 2), 0, 'dev-other')
    });

    const summary = await repo.stocktakeRows(
      [makeRow({ rowNo: 2, lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 18, location: 'A1' })],
      { actor: '盘点员' }
    );
    expect(summary.skipped).toBe(1);
    expect(summary.messages?.join('\n')).toContain('无法唯一');
    const all = await repo.loadAll();
    expect(all.items.map((item) => item.stock).sort((a, b) => a - b)).toEqual([5, 10]);
  });
});

/* ------------------------------ F03 ------------------------------ */

describe('F03 包装去重后撤销唯一入库，旧快照不能复活已去重入库', () => {
  it('旧设备携带被去重流水再同步仍为 0；确有新扫码可重新入库并按包装去重', async () => {
    const repoA = setupRepo('f03-a');
    const repoB = setupRepo('f03-b');
    await repoA.init();
    await repoB.init();
    const scan = (live: InventoryRepository, at: string) =>
      live.inbound([input({ lcscCode: 'C1111', mpn: 'PACK-TEST', qty: 10, location: 'A', sourceKey: 'pdi:111' })], {
        method: 'scan',
        actor: '扫码',
        createdAt: at
      });
    await scan(repoA, T(0));
    await scan(repoB, T(1));
    const dataA = await repoA.loadSyncData();
    const oldMovementId = dataA.movements[0].id;
    const oldOperationId = dataA.operations[0].id;

    const remote: RemoteBox = { data: null };
    await syncThrough(repoA, remote);
    await syncThrough(repoB, remote);
    expect(remote.data!.items.reduce((sum, item) => sum + item.stock, 0)).toBe(10);
    expect(remote.data!.suppressedMovementIds).toContain(oldMovementId);
    const keptOp = remote.data!.operations.find((operation) => operation.kind === 'inbound')!;

    await repoB.undoOperation(keptOp.id, { actor: '乙', createdAt: T(5) });
    await syncThrough(repoB, remote);
    expect(remote.data!.items.reduce((sum, item) => sum + item.stock, 0)).toBe(0);

    // 甲仍持有最初的 10 件快照（含被去重掉的入库与单据），重新上线同步。
    await syncThrough(repoA, remote);
    const afterOldSnapshot = remote.data!;
    expect(afterOldSnapshot.items.reduce((sum, item) => sum + item.stock, 0)).toBe(0);
    expect(afterOldSnapshot.movements.map((movement) => movement.id)).not.toContain(oldMovementId);
    expect(afterOldSnapshot.operations.map((operation) => operation.id)).not.toContain(oldOperationId);
    await syncThrough(repoB, remote);
    expect(remote.data!.items.reduce((sum, item) => sum + item.stock, 0)).toBe(0);

    // 撤销后确有新扫码：允许重新入库，新流水不被旧墓碑误伤。
    const fresh = await repoA.inbound(
      [input({ lcscCode: 'C1111', mpn: 'PACK-TEST', qty: 2, location: 'A', sourceKey: 'pdi:111' })],
      { method: 'scan', actor: '甲', createdAt: T(6) }
    );
    expect(fresh.results).toHaveLength(1);
    await syncThrough(repoA, remote);
    await syncThrough(repoB, remote);
    expect(remote.data!.items.reduce((sum, item) => sum + item.stock, 0)).toBe(2);
    await syncThrough(repoA, remote);
    for (const repo of [repoA, repoB]) await expectLedgerConsistent(repo);
  });
});

/* ------------------------------ F04 ------------------------------ */

describe('F04 排队等待写锁期间切换团队模式', () => {
  it('先排队启用团队连接再恢复备份：取得写锁后复核并拒绝恢复，保留原库存', async () => {
    const db = createDb(`lanstock-f04-enable-${Date.now()}-${++seq}`);
    openDbs.push(db);
    const lock = new AsyncMutex();
    const repoA = createRepository(db, lock);
    const repoB = createRepository(db, lock);
    await repoA.init();
    await repoA.inbound([input({ lcscCode: 'C4001', mpn: 'ORIGINAL', qty: 3, location: 'A' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(0)
    });

    let release!: () => void;
    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    const blocker = lock.run(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
          markHeld();
        })
    );
    await held;
    const before = await repoA.loadSyncData();
    const enabling = repoA.saveServerStorageConfig(teamConfig());
    const restoring = repoB.restoreBackup({
      items: before.items,
      movements: before.movements,
      operations: before.operations
    });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    release();
    await blocker;
    await enabling;
    await expect(restoring).rejects.toThrow('团队服务器');

    const config = await repoA.getServerStorageConfig();
    expect(config?.enabled).toBe(true);
    const after = await repoA.loadAll();
    expect(after.items).toHaveLength(1);
    expect(after.items[0]).toMatchObject({ mpn: 'ORIGINAL', stock: 3 });
  });

  it('先排队退出团队连接再执行旧服务器重载：重载被取消并保留本机库存', async () => {
    const db = createDb(`lanstock-f04-disable-${Date.now()}-${++seq}`);
    openDbs.push(db);
    const lock = new AsyncMutex();
    const repoA = createRepository(db, lock);
    const repoB = createRepository(db, lock);
    await repoA.init();
    await repoA.inbound([input({ lcscCode: 'C4002', mpn: 'LOCAL-KEEP', qty: 4, location: 'A' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(0)
    });
    const config = teamConfig();
    await repoA.saveServerStorageConfig(config);

    const serverItem: Item = {
      ...(await repoA.loadAll()).items[0],
      id: 'server-item',
      mpn: 'SERVER-SAMPLE',
      stock: 9,
      lww: formatHlc(Date.UTC(2026, 0, 1, 4), 0, 'server')
    };
    const serverData: SyncData = {
      ...emptySyncData(T(4)),
      items: [serverItem]
    };

    let release!: () => void;
    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    const blocker = lock.run(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
          markHeld();
        })
    );
    await held;
    const disconnecting = repoA.saveServerStorageConfig(null);
    const reloading = repoB.replaceLocalWithServerData(serverData, config);
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    release();
    await blocker;
    await disconnecting;
    await expect(reloading).rejects.toMatchObject({ code: 'SYNC_ABORTED' });

    expect(await repoA.getServerStorageConfig()).toBeNull();
    const after = await repoA.loadAll();
    expect(after.items).toHaveLength(1);
    expect(after.items[0]).toMatchObject({ mpn: 'LOCAL-KEEP', stock: 4 });
  });
});

/* ------------------------------ F05 ------------------------------ */

describe('F05 完整备份恢复保留归档条目与后建条目的区分', () => {
  it('归档后重建的两条记录及其历史单据归属、撤销条件在备份往返后保持', async () => {
    const repoA = setupRepo('f05-a');
    const repoB = setupRepo('f05-b');
    await repoA.init();
    await repoB.init();
    const first = await repoA.inbound(
      [input({ lcscCode: 'C5001', mpn: 'ARCHIVE-TEST', brand: '旧品牌', notes: '旧备注', qty: 10, location: 'A1' })],
      { method: 'manual', actor: '甲', createdAt: T(0) }
    );
    const oldId = first.results[0].item.id;
    const outbound = await repoA.outbound([{ id: 'out-old', preferredItemId: oldId, qty: 10 }], {
      method: 'quick',
      actor: '甲',
      createdAt: T(1)
    });
    const archived = await repoA.archiveItem(oldId);
    if (!archived.deletedAt) throw new Error('archive did not set deletedAt');
    const rebuiltAt = new Date(Date.parse(archived.deletedAt) + 1000).toISOString();
    const second = await repoA.inbound(
      [input({ lcscCode: 'C5001', mpn: 'ARCHIVE-TEST', brand: '', notes: '', qty: 7, location: 'A1' })],
      { method: 'manual', actor: '甲', createdAt: rebuiltAt }
    );
    const activeId = second.results[0].item.id;
    expect(activeId).not.toBe(oldId);

    const before = await repoA.loadSyncData();
    expect(before.items).toHaveLength(2);
    // 离线合并同样必须区分“先归档后重建”：归档条目与归档之后新建的同自然键条目不归并。
    const mergedWithoutPeer = mergeSyncData(before, emptySyncData(T(9))).merged;
    expect(mergedWithoutPeer.items).toHaveLength(2);
    expect(mergedWithoutPeer.items.find((item) => item.id === oldId)?.deletedAt).toBe(archived.deletedAt);
    expect(mergedWithoutPeer.items.find((item) => item.id === activeId)).toMatchObject({
      deletedAt: null,
      stock: 7
    });
    const restored = await repoB.restoreBackup({
      items: before.items,
      movements: before.movements,
      operations: before.operations,
      itemAliases: before.itemAliases,
      suppressedMovementIds: before.suppressedMovementIds
    });
    expect(restored.items).toBe(2);

    const all = await repoB.loadAll();
    const oldItem = all.items.find((item) => item.id === oldId)!;
    const newItem = all.items.find((item) => item.id === activeId)!;
    expect(oldItem).toMatchObject({ deletedAt: archived.deletedAt, stock: 0, brand: '旧品牌', notes: '旧备注' });
    expect(newItem).toMatchObject({ deletedAt: null, stock: 7, brand: '', notes: '' });
    expect(all.movements.some((movement) => movement.operationId === outbound.operation.id && movement.itemId === oldId)).toBe(true);
    await expect(repoB.undoOperation(outbound.operation.id, { actor: '盘点员', createdAt: T(4) })).rejects.toThrow(/归档/);
    expect((await repoB.db.items.get(activeId))?.stock).toBe(7);
    await expectLedgerConsistent(repoB);
  });
});

/* ------------------------------ N04 ------------------------------ */

describe('N04 备份恢复保持移动加权均价', () => {
  it('零成本库存补价后再采购、出库，恢复后均价与剩余库存估值不改变', async () => {
    const repoA = setupRepo('n04-a');
    await repoA.init();
    const first = await repoA.inbound([input({ lcscCode: 'C5002', mpn: 'COST-TEST', qty: 10, unitCost: 0, location: 'A1' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(0)
    });
    const itemId = first.results[0].item.id;
    await repoA.applyCostBasisUpdates([{ itemId, unitCost: 2 }], { actor: '甲', createdAt: T(1) });
    await repoA.inbound([input({ lcscCode: 'C5002', mpn: 'COST-TEST', qty: 10, unitCost: 4, location: 'A1' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(2)
    });
    expect(await repoA.db.items.get(itemId)).toMatchObject({ stock: 20, unitCost: 3 });
    const moves = await repoA.db.movements.where('itemId').equals(itemId).toArray();
    expect(replayStockCost(moves)).toMatchObject({ stock: 20, unitCost: 3 });

    const repoB = setupRepo('n04-b');
    await repoB.init();
    const beforeOutbound = await repoA.loadSyncData();
    await repoB.restoreBackup({
      items: beforeOutbound.items,
      movements: beforeOutbound.movements,
      operations: beforeOutbound.operations
    });
    expect(await repoB.db.items.get(itemId)).toMatchObject({ stock: 20, unitCost: 3 });

    await repoA.outbound([{ id: 'out-15', preferredItemId: itemId, qty: 15 }], {
      method: 'quick',
      actor: '甲',
      createdAt: T(3)
    });
    expect(await repoA.db.items.get(itemId)).toMatchObject({ stock: 5, unitCost: 3 });
    const afterOutbound = await repoA.loadSyncData();
    const repoC = setupRepo('n04-c');
    await repoC.init();
    await repoC.restoreBackup({
      items: afterOutbound.items,
      movements: afterOutbound.movements,
      operations: afterOutbound.operations
    });
    expect(await repoC.db.items.get(itemId)).toMatchObject({ stock: 5, unitCost: 3 });
  });
});

/* ------------------------------ N05 ------------------------------ */

describe('N05 跨库位重复扫码与已出库库存', () => {
  it.each(['same', 'cross'] as const)('同包装先在 A 出库 4 件，再在 %s 库位扫码，合并总数为 6 且无校正单', async (mode) => {
    const repoA = setupRepo(`n05-${mode}-a`);
    const repoB = setupRepo(`n05-${mode}-b`);
    await repoA.init();
    await repoB.init();
    const first = await repoA.inbound(
      [input({ lcscCode: 'C5003', mpn: 'PACKAGE-PART', qty: 10, location: 'A', sourceKey: 'pdi:555' })],
      { method: 'scan', actor: '甲', createdAt: T(0) }
    );
    await repoA.outbound([{ id: 'out-4', preferredItemId: first.results[0].item.id, qty: 4 }], {
      method: 'quick',
      actor: '甲',
      createdAt: T(1)
    });
    await repoB.inbound(
      [input({ lcscCode: 'C5003', mpn: 'PACKAGE-PART', qty: 10, location: mode === 'same' ? 'A' : 'B', sourceKey: 'pdi:555' })],
      { method: 'scan', actor: '乙', createdAt: T(2) }
    );

    const remote: RemoteBox = { data: null };
    const firstSync = await syncThrough(repoA, remote);
    expect(firstSync.items.reduce((sum, item) => sum + item.stock, 0)).toBe(6);
    const merged = await syncThrough(repoB, remote);
    expect(merged.items.reduce((sum, item) => sum + item.stock, 0)).toBe(6);
    expect(merged.movements.some((movement) => movement.id.startsWith('syncfix-'))).toBe(false);
    await syncThrough(repoA, remote);
    for (const repo of [repoA, repoB]) {
      const all = await repo.loadAll();
      expect(all.items.reduce((sum, item) => sum + (item.deletedAt ? 0 : item.stock), 0)).toBe(6);
      await expectLedgerConsistent(repo);
    }
  });
});

/* ------------------------------ N06 ------------------------------ */

describe('N06 损坏备份的流水引用校验', () => {
  it('流水指向不存在物料或单据时整份备份被拒绝，现有库存与可恢复备份不受影响', async () => {
    const repo = setupRepo('n06-a');
    await repo.init();
    const inbound = await repo.inbound([input({ lcscCode: 'C5004', mpn: 'BACKUP-REF', qty: 12, location: 'A1' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(0)
    });
    const itemId = inbound.results[0].item.id;
    await repo.outbound([{ id: 'out-1', preferredItemId: itemId, qty: 1 }], {
      method: 'quick',
      actor: '甲',
      createdAt: T(1)
    });
    const snapshot = await repo.loadSyncData();
    expect(snapshot.items[0].stock).toBe(11);

    const damaged = {
      items: JSON.parse(JSON.stringify(snapshot.items)),
      movements: JSON.parse(JSON.stringify(snapshot.movements)),
      operations: JSON.parse(JSON.stringify(snapshot.operations))
    } as { items: any[]; movements: any[]; operations: any[] };
    const ghostMovement = {
      ...damaged.movements[0],
      id: 'mv-ghost',
      itemId: 'missing-item',
      operationId: 'op-ghost'
    };
    const ghostOperation = {
      ...damaged.operations[0],
      id: 'op-ghost',
      title: 'ghost'
    };
    damaged.movements.push(ghostMovement);
    damaged.operations.push(ghostOperation);
    await expect(repo.restoreBackup(damaged)).rejects.toThrow(/不存在的物料/);
    expect(await repo.db.items.get(itemId)).toMatchObject({ stock: 11 });

    const repoB = setupRepo('n06-b');
    await repoB.init();
    await repoB.restoreBackup({
      items: snapshot.items,
      movements: snapshot.movements,
      operations: snapshot.operations
    });
    expect(await repoB.db.items.get(itemId)).toMatchObject({ stock: 11 });
  });
});

/* ------------------------------ N08 ------------------------------ */

describe('N08 后台补全期间修改立创编号', () => {
  it('旧编号的资料与价格响应均被丢弃，不覆盖当前手填字段与成本', async () => {
    const repo = setupRepo('n08');
    await repo.init();
    const created = await repo.inbound(
      [
        input({
          lcscCode: 'C7593',
          mpn: 'NE555DR',
          brand: 'ST(意法半导体)',
          pkg: 'LQFP-48',
          category: '555定时器/计时器',
          description: '手填描述',
          params: { 测试: '1' },
          datasheetUrl: 'https://datasheet.example/manual.pdf',
          productUrl: 'https://item.szlcsc.com/8070.html',
          imageUrl: '',
          supplier: '立创商城',
          qty: 10,
          unitCost: 0,
          location: 'A1'
        })
      ],
      { method: 'manual', actor: '甲', createdAt: T(0) }
    );
    const item = created.results[0].item;
    const oldProduct: LcscProduct = {
      lcscCode: 'C7593',
      mpn: 'NE555DR',
      brand: 'TI(德州仪器)',
      pkg: 'SOIC-8',
      category: '555定时器/计时器',
      description: '旧编号商品',
      stock: 100,
      price: 0,
      priceTiers: [{ start: 1, end: -1, price: 0.38 }],
      minBuy: 1,
      moq: 1,
      unit: '个',
      stockStatus: 'yes',
      productUrl: 'https://item.szlcsc.com/8070.html',
      imageUrl: 'https://img.example/old.png',
      datasheetUrl: 'https://datasheet.example/old.pdf',
      params: { 封装: 'SOIC-8' },
      isMro: false,
      supplier: '立创商城',
      minPackageQty: 1,
      minPackageUnit: '个'
    };

    let releaseDetail!: (value: LcscProduct) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const pending = enrichInventoryLcscInfo({
      repository: repo,
      items: [item],
      importPrice: true,
      actor: '补全任务',
      concurrency: 1,
      priceConcurrency: 1,
      detailLookup: () => {
        markStarted();
        return new Promise<LcscProduct>((resolve) => {
          releaseDetail = resolve;
        });
      },
      priceLookup: async () => oldProduct
    });
    await started;
    await repo.updateItem(item.id, { lcscCode: 'C8734' }, { createdAt: T(1) });
    releaseDetail(oldProduct);
    const result = await pending;

    expect(result.metadataUpdated).toBe(0);
    expect(result.priceUpdated).toBe(0);
    const after = (await repo.db.items.get(item.id))!;
    expect(after).toMatchObject({
      lcscCode: 'C8734',
      brand: 'ST(意法半导体)',
      pkg: 'LQFP-48',
      unitCost: 0,
      stock: 10
    });
    const movements = await repo.db.movements.where('itemId').equals(item.id).toArray();
    expect(movements).toHaveLength(1);
    expect(movements[0].delta).toBe(10);
  });
});

/* ------------------------------ N09 ------------------------------ */

describe('N09 并发盘点冲突按绝对目标重放', () => {
  async function mergeTwoCounts(targetA: number, targetB: number): Promise<SyncData> {
    const repoA = setupRepo('n09-a');
    const repoB = setupRepo('n09-b');
    await repoA.init();
    await repoB.init();
    const inbound = await repoA.inbound([input({ lcscCode: 'C5009', mpn: 'COUNT-TEST', qty: 10, location: 'A1' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(0)
    });
    const itemId = inbound.results[0].item.id;
    const base = await repoA.loadSyncData();
    await repoB.runExclusive(() => repoB.applyMergedUnlocked(base));
    await repoA.adjustStock(itemId, targetA, { actor: '甲', createdAt: T(1) });
    await repoB.adjustStock(itemId, targetB, { actor: '乙', createdAt: T(2) });
    const dataA = await repoA.loadSyncData();
    const dataB = await repoB.loadSyncData();
    expect(dataA.movements.find((movement) => movement.stockTarget === targetA)).toBeTruthy();
    const ab = mergeSyncData(dataA, dataB).merged;
    const ba = mergeSyncData(dataB, dataA).merged;
    expect(ab).toEqual(ba);
    return ab;
  }

  it('两端都盘点为 8 件：合并为 8 而非 6，不生成超卖校正', async () => {
    const merged = await mergeTwoCounts(8, 8);
    expect(merged.items[0]).toMatchObject({ stock: 8 });
    expect(merged.movements.some((movement) => movement.id.startsWith('syncfix-'))).toBe(false);
  });

  it('两端盘点为 0 与 8 件：按时间较后的绝对目标 8 重放，不因原始 delta 之和为负而补库存', async () => {
    const merged = await mergeTwoCounts(0, 8);
    expect(merged.items[0]).toMatchObject({ stock: 8 });
    expect(merged.movements.some((movement) => movement.id.startsWith('syncfix-'))).toBe(false);
  });
});

/* ------------------------------ N10 ------------------------------ */

describe('N10 历史物料标签在归并后仍可定位主条目', () => {
  it('归并映射随同步落库到另一设备，旧标签 ID 解析到保留条目', async () => {
    const repoA = setupRepo('n10-a');
    const repoB = setupRepo('n10-b');
    await repoA.init();
    await repoB.init();
    const first = await repoA.inbound([input({ lcscCode: 'C5010', mpn: 'LABEL-TEST', qty: 10, location: 'A1' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(0)
    });
    await repoB.inbound([input({ lcscCode: 'C5010', mpn: 'LABEL-TEST', qty: 8, location: 'A1' })], {
      method: 'manual',
      actor: '乙',
      createdAt: T(1)
    });
    const oldId = first.results[0].item.id;
    const remote: RemoteBox = { data: null };
    await syncThrough(repoA, remote);
    await syncThrough(repoB, remote);
    await syncThrough(repoA, remote);
    const retainedId = remote.data!.items[0].id;
    expect(retainedId).not.toBe(oldId);
    expect(remote.data!.itemAliases?.[oldId]).toBe(retainedId);

    const repoAItems = (await repoA.loadAll()).items;
    const repoAAliases = await repoA.getItemAliases();
    const parsed = parseQrPayload(`lanstock://item/${oldId}`);
    expect(parsed.kind).toBe('item-label');
    if (parsed.kind !== 'item-label') throw new Error('unexpected label');
    const found = findItemByIdentity(repoAItems, parsed.itemId, repoAAliases);
    expect(found?.id).toBe(retainedId);
    expect(found?.stock).toBe(18);
    expect((await repoB.loadSyncData()).itemAliases?.[oldId]).toBe(retainedId);
    await expectLedgerConsistent(repoA);
  });
});
