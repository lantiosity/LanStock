import { afterEach, describe, expect, it } from 'vitest';
import type { LcscProduct } from '@shared/contracts';
import type { InboundInput, Item, SyncData } from '@/types';
import type { ParsedInventoryRow } from '@/lib/parsers/inventory-import';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import { mergeSyncData, replayStockCost } from '@/lib/sync/merge';
import { applyInventoryMapping, parseInventoryText } from '@/lib/parsers/inventory-import';
import { enrichInventoryLcscInfo } from '@/lib/lcsc-inventory-enrichment';

let seq = 0;
const openDbs: LanStockDB[] = [];
function setupRepo(prefix = 'review020'): InventoryRepository {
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
  new Date(Date.UTC(2027, 0, 1, hour, minute, second)).toISOString();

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
    unitCost: 1,
    ...over
  };
}

type RemoteBox = { data: SyncData | null };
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

async function expectLedger(repo: InventoryRepository): Promise<void> {
  const all = await repo.loadAll();
  for (const item of all.items) {
    const replay = replayStockCost(all.movements.filter((m) => m.itemId === item.id));
    expect(item.stock, item.id).toBe(replay.stock);
    expect(item.unitCost, item.id).toBeCloseTo(replay.unitCost, 6);
  }
}

function row(over: Partial<ParsedInventoryRow> & { rowNo: number }): ParsedInventoryRow {
  return {
    lcscCode: '',
    mpn: 'TEST',
    brand: '',
    pkg: '',
    category: '',
    description: '',
    params: {},
    qty: 10,
    qtyProvided: true,
    unitCost: 0,
    location: 'A',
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

/* ------------------------------ G02 ------------------------------ */

describe('G02 旧设备撤销已被去重的包装入库', () => {
  it('旧端撤销被移除的重复入库后，保留有效包装 10 件且合并结果可直接备份恢复', async () => {
    const repoA = setupRepo('g02-a');
    const repoB = setupRepo('g02-b');
    await repoA.init();
    await repoB.init();
    const scan = (repo: InventoryRepository, at: string) =>
      repo.inbound([input({ lcscCode: 'C1111', mpn: 'PACK-TEST', qty: 10, location: 'A', sourceKey: 'pdi:111' })], {
        method: 'scan',
        actor: '扫码',
        createdAt: at
      });
    await scan(repoA, T(0));
    await scan(repoB, T(1));
    const oldOp = (await repoA.loadSyncData()).operations[0];
    const remote: RemoteBox = { data: null };
    await syncThrough(repoA, remote);
    await syncThrough(repoB, remote);
    expect(remote.data!.items.reduce((sum, item) => sum + item.stock, 0)).toBe(10);

    // 甲尚未收到去重结果，直接在旧快照上撤销自己的入库。
    await repoA.undoOperation(oldOp.id, { actor: '甲', createdAt: T(2) });
    const merged = await syncThrough(repoA, remote);
    await syncThrough(repoB, remote);
    expect(merged.items.reduce((sum, item) => sum + item.stock, 0)).toBe(10);
    expect(merged.movements.some((m) => m.id.startsWith('sourcetransfer'))).toBe(false);

    const repoC = setupRepo('g02-c');
    await repoC.init();
    const snapshot = await repoB.loadSyncData();
    const restored = await repoC.restoreBackup({
      items: snapshot.items,
      movements: snapshot.movements,
      operations: snapshot.operations,
      itemAliases: snapshot.itemAliases,
      suppressedMovementIds: snapshot.suppressedMovementIds
    });
    expect(restored.items).toBe(1);
    const all = await repoC.loadAll();
    expect(all.items[0].stock).toBe(10);
    // 原入库与冲正单据仍可追溯，无效冲正流水不再扣减另一条有效入库。
    const opIds = new Set(all.operations.map((operation) => operation.id));
    expect(all.operations.some((operation) => operation.id === oldOp.id)).toBe(true);
    expect(all.operations.some((operation) => operation.reversesOperationId === oldOp.id)).toBe(true);
    for (const operation of all.operations) {
      if (operation.reversesOperationId) expect(opIds.has(operation.reversesOperationId)).toBe(true);
    }
    await expectLedger(repoC);
  });

  it('先上传旧端撤销再合并另一端的新扫码：有效包装只计一次，备份可恢复', async () => {
    const repoA = setupRepo('g02-order-a');
    const repoB = setupRepo('g02-order-b');
    await repoA.init();
    await repoB.init();
    const scan = (repo: InventoryRepository, at: string) =>
      repo.inbound([input({ lcscCode: 'C1112', mpn: 'PACK-ORDER', qty: 10, location: 'A', sourceKey: 'pdi:112' })], {
        method: 'scan',
        actor: '扫码',
        createdAt: at
      });
    await scan(repoA, T(0));
    const oldOp = (await repoA.loadSyncData()).operations[0];
    const remote: RemoteBox = { data: null };
    await syncThrough(repoA, remote);
    await repoA.undoOperation(oldOp.id, { actor: '甲', createdAt: T(1) });
    await syncThrough(repoA, remote);
    await scan(repoB, T(2));
    const merged = await syncThrough(repoB, remote);
    await syncThrough(repoA, remote);
    expect(merged.movements.length).toBeGreaterThan(0);
    expect(merged.items.reduce((sum, item) => sum + item.stock, 0)).toBe(10);
    const snapshot = await repoB.loadSyncData();
    const repoC = setupRepo('g02-order-c');
    await repoC.init();
    await expect(
      repoC.restoreBackup({
        items: snapshot.items,
        movements: snapshot.movements,
        operations: snapshot.operations,
        itemAliases: snapshot.itemAliases,
        suppressedMovementIds: snapshot.suppressedMovementIds
      })
    ).resolves.toMatchObject({ items: 1 });
    await expectLedger(repoC);
  });
});

/* ------------------------------ G03 ------------------------------ */

describe('G03 并发盘点逐张撤销恢复有效实盘结果', () => {
  async function setupCounts(targetA: number, targetB: number) {
    const repoA = setupRepo('g03-a');
    const repoB = setupRepo('g03-b');
    await repoA.init();
    await repoB.init();
    const first = await repoA.inbound([input({ lcscCode: 'C3001', mpn: 'COUNT-ITEM', qty: 10, location: 'A' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(0)
    });
    const itemId = first.results[0].item.id;
    const base = await repoA.loadSyncData();
    await repoB.runExclusive(() => repoB.applyMergedUnlocked(base));
    const countA = await repoA.adjustStock(itemId, targetA, { actor: '甲', createdAt: T(1) });
    const countB = await repoB.adjustStock(itemId, targetB, { actor: '乙', createdAt: T(2) });
    const remote: RemoteBox = { data: null };
    await syncThrough(repoA, remote);
    await syncThrough(repoB, remote);
    await syncThrough(repoA, remote);
    return { repoA, repoB, itemId, opA: countA.operation.id, opB: countB.operation.id };
  }

  it('两端都盘为 8 件：先撤较晚一张仍为 8，全部撤销回到 10', async () => {
    const { repoA, itemId, opA, opB } = await setupCounts(8, 8);
    await repoA.undoOperation(opB, { actor: '甲', createdAt: T(3) });
    expect((await repoA.db.items.get(itemId))?.stock).toBe(8);
    await repoA.undoOperation(opA, { actor: '甲', createdAt: T(4) });
    expect((await repoA.db.items.get(itemId))?.stock).toBe(10);
    expect((await repoA.loadSyncData()).items.find((item) => item.id === itemId)?.unitCost).toBe(1);
    await expectLedger(repoA);
  });

  it('两端盘为 0 与 8 件：撤销较晚 8 保留 0，全部撤销回到 10；先撤 0 则保留 8', async () => {
    const first = await setupCounts(0, 8);
    await first.repoA.undoOperation(first.opB, { actor: '甲', createdAt: T(3) });
    expect((await first.repoA.db.items.get(first.itemId))?.stock).toBe(0);
    await first.repoA.undoOperation(first.opA, { actor: '甲', createdAt: T(4) });
    expect((await first.repoA.db.items.get(first.itemId))?.stock).toBe(10);
    await expectLedger(first.repoA);

    const second = await setupCounts(0, 8);
    await second.repoA.undoOperation(second.opA, { actor: '甲', createdAt: T(3) });
    expect((await second.repoA.db.items.get(second.itemId))?.stock).toBe(8);
    await second.repoA.undoOperation(second.opB, { actor: '甲', createdAt: T(4) });
    expect((await second.repoA.db.items.get(second.itemId))?.stock).toBe(10);
    await expectLedger(second.repoA);
  });
});

/* ------------------------------ G04 ------------------------------ */

describe('G04 不同标识最终命中同一条目的盘点表', () => {
  it('按型号与按编号两行分别命中同一库存条目时整次导入被拒绝且库存不变', async () => {
    const repo = setupRepo('g04');
    await repo.init();
    const first = await repo.inbound([input({ lcscCode: 'C8734', mpn: 'TEST', qty: 10, location: 'A' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(0)
    });
    const itemId = first.results[0].item.id;
    const before = await repo.loadAll();
    await expect(
      repo.stocktakeRows(
        [
          row({ rowNo: 2, lcscCode: '', mpn: 'TEST', qty: 20, location: 'A' }),
          row({ rowNo: 3, lcscCode: 'C8734', mpn: 'TEST-V2', qty: 5, location: 'A' })
        ],
        { actor: '盘点员' }
      )
    ).rejects.toThrow(/最终指向同一库存条目/);
    expect((await repo.db.items.get(itemId))?.stock).toBe(10);
    const after = await repo.loadAll();
    expect(after.movements).toHaveLength(before.movements.length);
    expect(after.operations).toHaveLength(before.operations.length);
  });
});

/* ------------------------------ G05 ------------------------------ */

describe('G05 同一包装跨库位且双方都已出库', () => {
  it('两笔实际消耗都被计入，总库存为 3 而非 7，且不产生净增校正', async () => {
    const repoA = setupRepo('g05-a');
    const repoB = setupRepo('g05-b');
    await repoA.init();
    await repoB.init();
    const first = await repoA.inbound(
      [input({ lcscCode: 'C5005', mpn: 'SPLIT-PACK', qty: 10, location: 'A', sourceKey: 'pdi:semi' })],
      { method: 'scan', actor: '甲', createdAt: T(0) }
    );
    await repoA.outbound([{ id: 'out-a', preferredItemId: first.results[0].item.id, qty: 4 }], {
      method: 'quick',
      actor: '甲',
      createdAt: T(1)
    });
    const second = await repoB.inbound(
      [input({ lcscCode: 'C5005', mpn: 'SPLIT-PACK', qty: 10, location: 'B', sourceKey: 'pdi:semi' })],
      { method: 'scan', actor: '乙', createdAt: T(2) }
    );
    await repoB.outbound([{ id: 'out-b', preferredItemId: second.results[0].item.id, qty: 3 }], {
      method: 'quick',
      actor: '乙',
      createdAt: T(3)
    });
    const remote: RemoteBox = { data: null };
    await syncThrough(repoA, remote);
    const merged = await syncThrough(repoB, remote);
    expect(merged.items.reduce((sum, item) => sum + item.stock, 0)).toBe(3);
    expect(merged.movements.some((m) => m.id.startsWith('syncfix-'))).toBe(false);
    expect(merged.movements.some((m) => m.id.startsWith('sourcetransfer-'))).toBe(true);
    await syncThrough(repoA, remote);
    await expectLedger(repoA);
    await expectLedger(repoB);
  });
});

/* ------------------------------ G07 ------------------------------ */

describe('G07 旧设备对已归并物料的后续资料更新', () => {
  it('旧 ID 上更晚的库位与备注更新在再次合并后保留', async () => {
    const repoA = setupRepo('g07-a');
    const repoB = setupRepo('g07-b');
    await repoA.init();
    await repoB.init();
    const first = await repoA.inbound([input({ lcscCode: 'C7007', mpn: 'ALIAS-UPDATE', qty: 10, location: 'A' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(0)
    });
    const oldId = first.results[0].item.id;
    await repoB.inbound([input({ lcscCode: 'C7007', mpn: 'ALIAS-UPDATE', qty: 8, location: 'A' })], {
      method: 'manual',
      actor: '乙',
      createdAt: T(1)
    });
    const remote: RemoteBox = { data: null };
    await syncThrough(repoA, remote);
    await syncThrough(repoB, remote);
    expect(remote.data!.items[0]).toMatchObject({ stock: 18, location: 'A' });
    const retainedId = remote.data!.items[0].id;
    expect(retainedId).not.toBe(oldId);

    await repoA.updateItem(oldId, { location: 'Z', notes: '甲离线备注' }, { createdAt: T(6) });
    await repoA.inbound([input({ lcscCode: 'C7007', mpn: 'ALIAS-UPDATE', qty: 3, location: 'Z' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(7)
    });
    expect(await repoA.db.items.get(oldId)).toMatchObject({ location: 'Z', notes: '甲离线备注', stock: 13 });

    const merged = await syncThrough(repoA, remote);
    await syncThrough(repoB, remote);
    expect(merged.items).toHaveLength(1);
    expect(merged.items[0]).toMatchObject({
      id: retainedId,
      location: 'Z',
      notes: '甲离线备注',
      stock: 21
    });
    await syncThrough(repoA, remote);
    expect((await repoA.loadAll()).items).toHaveLength(1);
    await expectLedger(repoA);
  });
});

/* ------------------------------ G08 ------------------------------ */

describe('G08 备份库存缓存与流水一致性', () => {
  it('只篡改库存缓存时拒绝恢复并保留现有工作区', async () => {
    const repo = setupRepo('g08');
    await repo.init();
    const inbound = await repo.inbound([input({ lcscCode: 'C8008', mpn: 'BACKUP-CACHE', qty: 10, location: 'A' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(0)
    });
    const itemId = inbound.results[0].item.id;
    const snapshot = await repo.loadSyncData();
    const tampered = JSON.parse(
      JSON.stringify({
        items: snapshot.items,
        movements: snapshot.movements,
        operations: snapshot.operations,
        itemAliases: snapshot.itemAliases,
        suppressedMovementIds: snapshot.suppressedMovementIds
      })
    ) as {
      items: Array<Record<string, unknown>>;
      movements: unknown;
      operations: unknown;
      itemAliases?: unknown;
      suppressedMovementIds?: unknown;
    };
    tampered.items[0].stock = 900;
    await expect(repo.restoreBackup(tampered)).rejects.toThrow(/库存缓存为 900.*重算结果 10/);
    expect((await repo.db.items.get(itemId))?.stock).toBe(10);
  });

  it('无流水且正库存的条目被拒绝，无流水零库存历史占位条目仍可恢复', async () => {
    const repo = setupRepo('g08-empty');
    await repo.init();
    await repo.inbound([input({ lcscCode: 'C8009', mpn: 'NO-MOVES', qty: 10, location: 'A' })], {
      method: 'manual',
      actor: '甲',
      createdAt: T(0)
    });
    const snapshot = await repo.loadSyncData();
    const orphanItem = { ...snapshot.items[0], id: 'orphan-in-stock', stock: 5, lww: `${snapshot.items[0].lww}x` };
    const invalid = { items: [...snapshot.items, orphanItem], movements: snapshot.movements, operations: snapshot.operations };
    await expect(repo.restoreBackup(invalid)).rejects.toThrow(/没有流水依据/);

    const emptyItem: Item = {
      ...snapshot.items[0],
      id: 'empty-placeholder',
      stock: 0,
      unitCost: 0,
      deletedAt: T(1),
      lww: `${snapshot.items[0].lww}y`
    };
    await expect(
      repo.restoreBackup({ items: [...snapshot.items, emptyItem], movements: snapshot.movements, operations: snapshot.operations })
    ).resolves.toMatchObject({ items: 2 });
    expect((await repo.db.items.get(snapshot.items[0].id))?.stock).toBe(10);
    expect(await repo.db.items.get('empty-placeholder')).toMatchObject({ stock: 0 });
  });
});

/* ------------------------------ G09 ------------------------------ */

describe('G09 撤销早期成本补价后的估值一致性', () => {
  it('补价后再采购，撤销补价在本机、备份恢复与同步重放中均得到同一估值', async () => {
    const repoA = setupRepo('g09-a');
    await repoA.init();
    const first = await repoA.inbound(
      [input({ lcscCode: 'C9009', mpn: 'COST-UNDO', qty: 10, unitCost: 0, location: 'A' })],
      { method: 'manual', actor: '甲', createdAt: T(0) }
    );
    const itemId = first.results[0].item.id;
    const pricing = await repoA.applyCostBasisUpdates([{ itemId, unitCost: 2 }], { actor: '甲', createdAt: T(1) });
    await repoA.inbound([input({ lcscCode: 'C9009', mpn: 'COST-UNDO', qty: 10, unitCost: 4, location: 'A' })], {
      method: 'manual', actor: '甲', createdAt: T(2)
    });
    expect(await repoA.db.items.get(itemId)).toMatchObject({ stock: 20, unitCost: 3 });
    await repoA.undoOperation(pricing.operation!.id, { actor: '甲', createdAt: T(3) });
    const afterUndo = await repoA.db.items.get(itemId);
    expect(afterUndo).toMatchObject({ stock: 20, unitCost: 2 });
    const snapshot = await repoA.loadSyncData();
    const replay = replayStockCost(snapshot.movements.filter((m) => m.itemId === itemId));
    expect(replay).toMatchObject({ stock: 20, unitCost: 2 });

    const repoB = setupRepo('g09-b');
    await repoB.init();
    await repoB.restoreBackup({
      items: snapshot.items,
      movements: snapshot.movements,
      operations: snapshot.operations,
      itemAliases: snapshot.itemAliases,
      suppressedMovementIds: snapshot.suppressedMovementIds
    });
    expect(await repoB.db.items.get(itemId)).toMatchObject({ stock: 20, unitCost: 2 });
    const merged = mergeSyncData(snapshot, snapshot).merged;
    expect(merged.items.find((item) => item.id === itemId)).toMatchObject({ stock: 20, unitCost: 2 });
  });
});

/* ------------------------------ G10 ------------------------------ */

describe('G10 后台补全等待期间的资料与库存变化', () => {
  it('保留用户等待期间手填的品牌/封装，并按提交时剩余库存选择最新阶梯价', async () => {
    const repo = setupRepo('g10');
    await repo.init();
    const created = await repo.inbound(
      [
        input({
          lcscCode: 'C7593',
          mpn: 'NE555DR',
          brand: '',
          pkg: '',
          category: '555定时器/计时器',
          description: '',
          params: {},
          datasheetUrl: '',
          productUrl: '',
          imageUrl: '',
          supplier: '',
          qty: 10,
          unitCost: 0,
          location: 'A-01'
        })
      ],
      { method: 'manual', actor: '甲', createdAt: T(0) }
    );
    const item = created.results[0].item;
    const product: LcscProduct = {
      lcscCode: 'C7593',
      mpn: 'NE555DR',
      brand: 'TI(德州仪器)',
      pkg: 'SOIC-8',
      category: '555定时器/计时器',
      description: '产品描述',
      stock: 100,
      price: 0,
      priceTiers: [
        { start: 1, end: 9, price: 0.5 },
        { start: 10, end: -1, price: 0.38 }
      ],
      minBuy: 1,
      moq: 1,
      unit: '个',
      stockStatus: 'yes',
      productUrl: 'https://item.szlcsc.com/8070.html',
      imageUrl: 'https://img.example/ne555.png',
      datasheetUrl: 'https://datasheet.example/ne555.pdf',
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
      priceLookup: async () => product
    });
    await started;
    await repo.updateItem(item.id, { brand: '手填品牌', pkg: '手填封装' }, { createdAt: T(1) });
    await repo.outbound([{ id: 'consume-9', preferredItemId: item.id, qty: 9 }], {
      method: 'quick',
      actor: '甲',
      createdAt: T(2)
    });
    releaseDetail(product);
    const result = await pending;
    expect(result.priceUpdated).toBe(1);
    const after = await repo.db.items.get(item.id);
    expect(after).toMatchObject({
      stock: 1,
      unitCost: 0.5,
      brand: '手填品牌',
      pkg: '手填封装'
    });
    const movements = await repo.db.movements.where('itemId').equals(item.id).toArray();
    const priceMovement = movements.find((m) => m.delta === 0 && m.source === 'import');
    expect(priceMovement).toMatchObject({ delta: 0, unitCost: 0.5 });
  });
});

/* ------------------------------ G11 ------------------------------ */

describe('G11 重复导入错误信息随行数线性增长', () => {
  it('100/200/400 行同目标重复示例的消息总长度保持近似线性', () => {
    const defaults = { defaultLocation: 'A-01', defaultSupplier: '立创商城', defaultMinStock: 10 };
    const sizes = [100, 200, 400];
    const totals: number[] = [];
    for (const count of sizes) {
      const lines = ['mpn,qty', ...Array.from({ length: count }, () => 'TEST,10')];
      const table = parseInventoryText(lines.join('\n'));
      const parsed = applyInventoryMapping(table, table.mapping, defaults);
      const chars = parsed.errors.reduce((sum, error) => sum + error.message.length, 0);
      totals.push(chars);
      expect(parsed.errors.some((error) => error.rowNo === 0 && error.message.includes('重复目标行'))).toBe(true);
      expect(parsed.rows).toHaveLength(0);
    }
    // 平方增长时 400 行应为 200 行的约 4 倍；线性优化后应接近 2 倍。
    expect(totals[2]).toBeLessThan(totals[1] * 2.6);
    expect(totals[1]).toBeLessThan(totals[0] * 2.6);
    expect(totals[2]).toBeLessThan(120_000);
  });
});
