import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { seedDemoData } from '@/db/demo';
import {
  AsyncMutex,
  DATA_CHANGE_CHANNEL,
  DATA_CHANGE_MESSAGE_TYPE,
  computeAppDataSignature,
  crossTabWriteLockName,
  notifyOtherTabsDataChanged,
  subscribeOtherTabDataChanges,
  withCrossTabWriteLock
} from '@/lib/lock';
import { mergeSyncData, replayStockCost } from '@/lib/sync/merge';
import {
  findExistingItem,
  findStockCandidates,
  safeText,
  sortFifo,
  sortInventoryItems,
  type InventorySortKey
} from '@/lib/inventory';
import type { ParsedInventoryRow } from '@/lib/parsers/inventory-import';
import type { AppSettings, InboundInput, Item, Movement, Operation, SyncConfig, SyncData } from '@/types';

const openDbs: LanStockDB[] = [];
let seq = 0;

function setup(name = 'review-inventory'): InventoryRepository {
  const db = createDb(`lanstock-${name}-${Date.now()}-${++seq}`);
  openDbs.push(db);
  return createRepository(db, new AsyncMutex());
}

const baseInput = (over: Partial<InboundInput> = {}): InboundInput => ({
  lcscCode: 'C8734',
  mpn: 'STM32F103C8T6',
  brand: 'ST(意法半导体)',
  pkg: 'LQFP-48',
  description: '主流增强型 ARM Cortex-M3 MCU 64KB Flash',
  category: '集成电路',
  location: 'A-01',
  qty: 10,
  unitCost: 10,
  minStock: 5,
  ...over
});

const importRow = (over: Partial<ParsedInventoryRow> = {}): ParsedInventoryRow => ({
  rowNo: 2,
  lcscCode: 'C25804',
  mpn: 'CL10B104KB8NNNC',
  brand: '三星',
  pkg: '0603',
  category: '电容',
  description: '100nF 50V X7R',
  qty: 100,
  unitCost: 0.01,
  location: 'A-01',
  batch: 'B1',
  minStock: 20,
  supplier: '立创商城',
  moq: 4000,
  datasheetUrl: '',
  productUrl: '',
  notes: '',
  ...over
});

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

class FakeBroadcastChannel {
  static instances: FakeBroadcastChannel[] = [];
  name: string;
  onmessage: ((event: MessageEvent) => void) | null = null;
  posted: unknown[] = [];
  closed = false;
  constructor(name: string) {
    this.name = name;
    FakeBroadcastChannel.instances.push(this);
  }
  postMessage(message: unknown): void {
    this.posted.push(message);
  }
  close(): void {
    this.closed = true;
  }
}

afterEach(async () => {
  vi.unstubAllGlobals();
  FakeBroadcastChannel.instances = [];
  while (openDbs.length) {
    const db = openDbs.pop()!;
    try {
      db.close();
    } catch {
      // ignore
    }
    await db.delete();
  }
});

/* ------------------------------ R03：演示数据与真实库存隔离 ------------------------------ */

describe('R03 演示数据隔离：演示操作不改变真实库存，清除不删除真实记录', () => {
  it('真实出库与演示出库只消耗各自物料池：同料号/同批次也不串用', async () => {
    const repo = setup('demo-isolation');
    await repo.init();

    // 先录入真实料号 C7420318（与演示数据同料号、同库位、同批次）200 件。
    const realIn = await repo.inbound(
      [
        baseInput({
          lcscCode: 'C7420318',
          mpn: '1N4148W',
          location: 'C-01',
          batch: 'SO20261128001',
          qty: 200,
          unitCost: 0.03
        })
      ],
      { method: 'manual', actor: '我', createdAt: '2026-11-01T00:00:00.000Z' }
    );
    const realId = realIn.results[0].item.id;
    expect(realIn.results[0].created).toBe(true);

    const seed = await seedDemoData(repo);
    expect(seed.seeded).toBe(true);
    const allSeeded = await repo.loadAll();
    const demoDiode = allSeeded.items.find((i) => i.isDemo && i.lcscCode === 'C7420318')!;
    expect(demoDiode).toBeTruthy();
    expect(demoDiode.id).not.toBe(realId);
    expect((await repo.db.items.get(realId))!.stock).toBe(200);
    const demoStockBefore = demoDiode.stock;

    // 真实出库相同料号：只扣真实条目，演示条目分文不动。
    const realOut = await repo.outbound([{ id: 'real-out', lcscCode: 'C7420318', qty: 50 }], {
      method: 'quick',
      actor: '我'
    });
    expect(realOut.lines[0].allocations).toEqual([
      expect.objectContaining({ itemId: realId, qty: 50 })
    ]);
    expect((await repo.db.items.get(realId))!.stock).toBe(150);
    expect((await repo.db.items.get(demoDiode.id))!.stock).toBe(demoStockBefore);

    // 真实出库即使手动指定演示条目也不能消耗演示库存。
    await expect(
      repo.outbound([{ id: 'steal-demo', preferredItemId: demoDiode.id, qty: 10 }], { method: 'quick', actor: '我' })
    ).rejects.toThrow(/库存不足/);
    expect((await repo.db.items.get(demoDiode.id))!.stock).toBe(demoStockBefore);

    // 演示出库相同料号：只扣演示条目，真实条目不变。
    const demoOut = await repo.outbound([{ id: 'demo-out', lcscCode: 'C7420318', qty: 20 }], {
      method: 'quick',
      actor: '我',
      isDemo: true
    });
    expect(demoOut.lines[0].allocations).toEqual([
      expect.objectContaining({ itemId: demoDiode.id, qty: 20 })
    ]);
    expect((await repo.db.items.get(demoDiode.id))!.stock).toBe(demoStockBefore - 20);
    expect((await repo.db.items.get(realId))!.stock).toBe(150);

    // 演示出库不能消耗只存在于真实库存的物料。
    const realOnly = await repo.inbound(
      [baseInput({ lcscCode: 'C99999', mpn: 'REAL-ONLY', location: 'R-01', batch: '', qty: 5 })],
      { method: 'manual', actor: '我' }
    );
    const realOnlyId = realOnly.results[0].item.id;
    await expect(
      repo.outbound([{ id: 'demo-real-only', lcscCode: 'C99999', qty: 1 }], { method: 'quick', actor: '我', isDemo: true })
    ).rejects.toThrow(/库存不足/);
    expect((await repo.db.items.get(realOnlyId))!.stock).toBe(5);
  });

  it('真实入库不会合并到演示批次；清除演示数据后真实条目、流水与单据完整且账实一致', async () => {
    const repo = setup('demo-inbound-isolation');
    await repo.init();
    const seed = await seedDemoData(repo);
    expect(seed.seeded).toBe(true);

    const before = await repo.loadAll();
    const demoDiode = before.items.find(
      (i) => i.isDemo && i.lcscCode === 'C7420318' && i.batch === 'SO20261128001'
    )!;
    expect(demoDiode).toBeTruthy();
    const demoItemsBefore = before.items.filter((i) => i.isDemo).length;
    const demoMovementsBefore = before.movements.filter((m) => m.isDemo).length;
    const demoOperationsBefore = before.operations.filter((o) => o.isDemo).length;

    // 真实入库，物料 + 库位 + 批次与演示条目完全相同：必须新建真实条目，不能并入演示条目。
    const realIn = await repo.inbound(
      [baseInput({ lcscCode: 'C7420318', mpn: '1N4148W', location: 'C-01', batch: 'SO20261128001', qty: 200, unitCost: 0.02 })],
      { method: 'order', actor: '我', createdAt: '2026-12-29T08:00:00.000Z' }
    );
    const realItem = realIn.results[0].item;
    expect(realIn.results[0].created).toBe(true);
    expect(realItem.id).not.toBe(demoDiode.id);
    expect(realItem.isDemo).toBeUndefined();
    expect(realItem).toMatchObject({ stock: 200, unitCost: 0.02 });

    const cleared = await repo.clearDemoData();
    expect(cleared).toEqual({
      items: demoItemsBefore,
      movements: demoMovementsBefore,
      operations: demoOperationsBefore
    });

    const after = await repo.loadAll();
    expect(after.items.some((i) => i.isDemo)).toBe(false);
    expect(after.movements.some((m) => m.isDemo)).toBe(false);
    expect(after.operations.some((o) => o.isDemo)).toBe(false);
    expect(after.items.map((i) => i.id)).toEqual([realItem.id]);
    expect(after.operations).toHaveLength(1);
    expect(after.operations[0]).toMatchObject({ kind: 'inbound', createdAt: '2026-12-29T08:00:00.000Z' });
    expect(after.movements).toHaveLength(1);
    expect(after.movements[0]).toMatchObject({ itemId: realItem.id, delta: 200, unitCost: 0.02 });
    expect(after.items[0]).toMatchObject({ id: realItem.id, stock: 200, unitCost: 0.02 });

    // 账实一致：剩余每个条目的库存/成本都等于其真实流水重放结果。
    for (const item of after.items) {
      const moves = after.movements.filter((m) => m.itemId === item.id);
      expect(moves.length).toBeGreaterThan(0);
      const replay = replayStockCost(moves);
      expect(item.stock).toBe(replay.stock);
      expect(item.unitCost).toBeCloseTo(replay.unitCost, 6);
    }
  });

  it('历史脏数据：清除演示数据时保留并重算被演示流水污染的真实/演示条目，不删除真实流水', async () => {
    const repo = setup('demo-legacy');
    await repo.init();

    const item = (over: Partial<Item> & Pick<Item, 'id'>): Item => ({
      lcscCode: '',
      mpn: over.id,
      brand: '',
      pkg: '',
      category: '其他',
      description: '',
      params: {},
      datasheetUrl: '',
      productUrl: '',
      imageUrl: '',
      supplier: '',
      location: 'A-01',
      batch: '',
      stock: 0,
      minStock: 0,
      unitCost: 0,
      moq: 0,
      notes: '',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      deletedAt: null,
      lww: '0000000000001:000000:legacy',
      ...over
    });
    const op = (over: Partial<Operation> & Pick<Operation, 'id'>): Operation => ({
      kind: 'inbound',
      method: 'manual',
      title: '历史单据',
      ref: '',
      project: '',
      actor: '我',
      note: '',
      createdAt: '2026-12-01T00:00:00.000Z',
      ...over
    });
    const move = (over: Partial<Movement> & Pick<Movement, 'id' | 'operationId' | 'itemId' | 'delta'>): Movement => ({
      itemLabel: over.itemId,
      itemMeta: { mpn: over.itemId, lcscCode: '', pkg: '', location: 'A-01', batch: '' },
      type: 'in',
      unitCost: 0,
      project: '',
      createdAt: '2026-12-01T00:00:00.000Z',
      actor: '我',
      note: '',
      source: 'manual',
      ...over
    });

    // 场景 A：演示条目上曾合并了真实入库流水（真实流水 5 件，演示流水 10 件）。
    // 场景 B：真实条目上曾合并了演示入库流水（真实流水 10 件，演示流水 5 件）。
    await repo.db.items.bulkPut([
      item({ id: 'legacy-demo-item', mpn: 'LEGACY-DEMO', stock: 15, unitCost: 2, isDemo: true }),
      item({ id: 'legacy-real-item', mpn: 'LEGACY-REAL', stock: 15, unitCost: 1 })
    ]);
    await repo.db.operations.bulkPut([
      op({ id: 'legacy-demo-op-a', isDemo: true }),
      op({ id: 'legacy-real-op-a' }),
      op({ id: 'legacy-demo-op-b', isDemo: true }),
      op({ id: 'legacy-real-op-b' })
    ]);
    await repo.db.movements.bulkPut([
      move({
        id: 'legacy-demo-mv-a',
        operationId: 'legacy-demo-op-a',
        itemId: 'legacy-demo-item',
        delta: 10,
        unitCost: 1,
        isDemo: true
      }),
      move({
        id: 'legacy-real-mv-a',
        operationId: 'legacy-real-op-a',
        itemId: 'legacy-demo-item',
        delta: 5,
        unitCost: 2,
        createdAt: '2026-12-02T00:00:00.000Z'
      }),
      move({
        id: 'legacy-real-mv-b',
        operationId: 'legacy-real-op-b',
        itemId: 'legacy-real-item',
        delta: 10,
        unitCost: 1
      }),
      move({
        id: 'legacy-demo-mv-b',
        operationId: 'legacy-demo-op-b',
        itemId: 'legacy-real-item',
        delta: 5,
        unitCost: 5,
        isDemo: true,
        createdAt: '2026-12-02T00:00:00.000Z'
      })
    ]);

    const cleared = await repo.clearDemoData();
    // 两个演示条目都承载了真实流水，因此都不能删除；只删除演示流水与演示单据。
    expect(cleared).toEqual({ items: 0, movements: 2, operations: 2 });

    const all = await repo.loadAll();
    expect(all.items.map((i) => i.id).sort()).toEqual(['legacy-demo-item', 'legacy-real-item']);
    // 真实流水与真实单据原样保留。
    expect(all.movements.map((m) => m.id).sort()).toEqual(['legacy-real-mv-a', 'legacy-real-mv-b']);
    expect(all.operations.map((o) => o.id).sort()).toEqual(['legacy-real-op-a', 'legacy-real-op-b']);

    const demoItem = all.items.find((i) => i.id === 'legacy-demo-item')!;
    expect(demoItem.isDemo).toBeUndefined();
    expect(demoItem).toMatchObject({ stock: 5, unitCost: 2 });
    const realItem = all.items.find((i) => i.id === 'legacy-real-item')!;
    expect(realItem.isDemo).toBeUndefined();
    expect(realItem).toMatchObject({ stock: 10, unitCost: 1 });

    for (const row of all.items) {
      const replay = replayStockCost(all.movements.filter((m) => m.itemId === row.id));
      expect(row.stock).toBe(replay.stock);
      expect(row.unitCost).toBeCloseTo(replay.unitCost, 6);
    }
  });
});

/* ------------------------------ M-5.2：零库存改价与重放一致 ------------------------------ */

describe('M-5.2 零库存元数据改价：写入 delta:0 成本调整流水，重放/合并/撤销后均价保持', () => {
  it('零成本流水清零后改价生成 delta:0 调整单；同步合并与撤销后成本正确', async () => {
    const repo = setup('zero-stock-cost');
    await repo.init();
    const inbound = await repo.inbound(
      [baseInput({ lcscCode: 'C50001', mpn: 'ZERO-PRICE', location: 'Z-01', batch: '', qty: 10, unitCost: 0 })],
      { method: 'manual', actor: '测试', createdAt: '2026-12-01T00:00:00.000Z' }
    );
    const itemId = inbound.results[0].item.id;
    await repo.outbound([{ id: 'drain', preferredItemId: itemId, qty: 10 }], {
      method: 'quick',
      actor: '测试',
      createdAt: '2026-12-02T00:00:00.000Z'
    });
    expect(await repo.db.items.get(itemId)).toMatchObject({ stock: 0, unitCost: 0 });

    const summary = await repo.importRows(
      [importRow({ lcscCode: 'C50001', mpn: 'ZERO-PRICE', location: 'Z-01', batch: '', qty: 0, unitCost: 7.5 })],
      'metadata',
      { actor: '测试', sourceFile: 'prices.csv', createdAt: '2026-12-03T00:00:00.000Z' }
    );
    expect(summary).toMatchObject({ created: 0, updated: 1, adjusted: 0 });
    expect(summary.operation).toBeNull();
    const op = summary.metadataOperation!;
    expect(op).toMatchObject({ kind: 'adjust', method: 'import', actor: '测试', createdAt: '2026-12-03T00:00:00.000Z' });

    const itemAfter = (await repo.db.items.get(itemId))!;
    expect(itemAfter).toMatchObject({ stock: 0, unitCost: 7.5 });

    const moves = await repo.db.movements.where('itemId').equals(itemId).toArray();
    const priceMove = moves.find((m) => m.delta === 0)!;
    expect(priceMove).toBeTruthy();
    // 按现有成本调整单语义：记录来源/时间/costBefore，供重放与撤销使用。
    expect(priceMove).toMatchObject({
      operationId: op.id,
      type: 'adjust',
      delta: 0,
      unitCost: 7.5,
      costBefore: 0,
      source: 'import',
      createdAt: '2026-12-03T00:00:00.000Z'
    });
    expect(priceMove.isReversal).toBeUndefined();
    expect(priceMove.isDemo).toBeUndefined();
    expect(replayStockCost(moves)).toEqual({ stock: 0, unitCost: 7.5, hasMovements: true });

    // 合并：对端只持有旧成本（无 delta:0 流水），两端按流水并集重放后均价都应保持 7.5。
    const local: SyncData = await repo.loadSyncData();
    const localItem = local.items.find((i) => i.id === itemId)!;
    const remote: SyncData = {
      schemaVersion: 1,
      generatedAt: '2026-12-03T01:00:00.000Z',
      items: [{ ...localItem, stock: 0, unitCost: 0, lww: '0000000000001:000000:other' }],
      movements: local.movements.filter((m) => m.operationId !== op.id),
      operations: local.operations.filter((o) => o.id !== op.id),
      devices: []
    };
    for (const [left, right] of [
      [remote, local],
      [local, remote]
    ] as const) {
      const { merged } = mergeSyncData(left, right);
      expect(merged.items.find((i) => i.id === itemId)).toMatchObject({ stock: 0, unitCost: 7.5 });
    }

    // 撤销改价：恢复改价前均价 0，并追加可重放的冲正流水。
    const undo = await repo.undoOperation(op.id, { actor: '测试', createdAt: '2026-12-04T00:00:00.000Z' });
    expect(undo.operation).toMatchObject({ kind: 'reversal', reversesOperationId: op.id });
    expect(undo.reverseMovements).toHaveLength(1);
    expect(undo.reverseMovements[0]).toMatchObject({
      delta: 0,
      unitCost: 0,
      costBefore: 7.5,
      isReversal: true,
      reversesOperationId: op.id
    });
    expect(await repo.db.items.get(itemId)).toMatchObject({ stock: 0, unitCost: 0 });
    const afterUndo = await repo.db.movements.where('itemId').equals(itemId).toArray();
    expect(replayStockCost(afterUndo)).toEqual({ stock: 0, unitCost: 0, hasMovements: true });
  });

  it('非零库存条目在元数据导入中仍不改价，也不产生 delta:0 流水', async () => {
    const repo = setup('keep-cost');
    await repo.init();
    const inbound = await repo.inbound(
      [baseInput({ lcscCode: 'C50002', mpn: 'KEEP-PRICE', location: 'Z-02', batch: '', qty: 10, unitCost: 5 })],
      { method: 'manual', actor: '测试', createdAt: '2026-12-01T00:00:00.000Z' }
    );
    const itemId = inbound.results[0].item.id;
    const summary = await repo.importRows(
      [importRow({ lcscCode: 'C50002', mpn: 'KEEP-PRICE', location: 'Z-02', batch: '', qty: 0, unitCost: 9 })],
      'metadata',
      { actor: '测试' }
    );
    expect(summary.metadataOperation).toBeNull();
    expect(await repo.db.items.get(itemId)).toMatchObject({ stock: 10, unitCost: 5 });
    const moves = await repo.db.movements.where('itemId').equals(itemId).toArray();
    expect(moves).toHaveLength(1);
    expect(moves.some((m) => m.delta === 0)).toBe(false);
    expect(replayStockCost(moves)).toEqual({ stock: 10, unitCost: 5, hasMovements: true });
  });

  it('有真实采购流水且已盘点清零的条目改价，在重放/合并/撤销后仍保持', async () => {
    const repo = setup('zero-stock-real-cost');
    await repo.init();
    const inbound = await repo.inbound(
      [baseInput({ lcscCode: 'C50003', mpn: 'REAL-HISTORY', location: 'Z-03', batch: '', qty: 10, unitCost: 5 })],
      { method: 'manual', actor: '测试', createdAt: '2026-12-01T00:00:00.000Z' }
    );
    const itemId = inbound.results[0].item.id;
    await repo.outbound([{ id: 'drain', preferredItemId: itemId, qty: 10 }], {
      method: 'quick',
      actor: '测试',
      createdAt: '2026-12-02T00:00:00.000Z'
    });
    expect(await repo.db.items.get(itemId)).toMatchObject({ stock: 0, unitCost: 5 });

    const summary = await repo.importRows(
      [importRow({ lcscCode: 'C50003', mpn: 'REAL-HISTORY', location: 'Z-03', batch: '', qty: 0, unitCost: 7.5 })],
      'metadata',
      { actor: '测试', sourceFile: 'prices.csv', createdAt: '2026-12-03T00:00:00.000Z' }
    );
    expect(summary).toMatchObject({ created: 0, updated: 1, adjusted: 0 });
    const op = summary.metadataOperation!;
    expect(op).toMatchObject({ kind: 'adjust', method: 'import' });
    expect(await repo.db.items.get(itemId)).toMatchObject({ stock: 0, unitCost: 7.5 });

    const moves = await repo.db.movements.where('itemId').equals(itemId).toArray();
    expect(moves.find((m) => m.delta === 0)).toMatchObject({
      unitCost: 7.5,
      costBefore: 5,
      source: 'import'
    });
    expect(replayStockCost(moves)).toEqual({ stock: 0, unitCost: 7.5, hasMovements: true });

    const local = await repo.loadSyncData();
    const localItem = local.items.find((i) => i.id === itemId)!;
    const remote: SyncData = {
      schemaVersion: 1,
      generatedAt: '2026-12-03T01:00:00.000Z',
      items: [{ ...localItem, stock: 0, unitCost: 5, lww: '0000000000001:000000:other' }],
      movements: local.movements.filter((m) => m.operationId !== op.id),
      operations: local.operations.filter((o) => o.id !== op.id),
      devices: []
    };
    for (const [left, right] of [
      [remote, local],
      [local, remote]
    ] as const) {
      const { merged } = mergeSyncData(left, right);
      expect(merged.items.find((i) => i.id === itemId)).toMatchObject({ stock: 0, unitCost: 7.5 });
    }

    await repo.undoOperation(op.id, { actor: '测试', createdAt: '2026-12-04T00:00:00.000Z' });
    expect(await repo.db.items.get(itemId)).toMatchObject({ stock: 0, unitCost: 5 });
    const afterUndo = await repo.db.movements.where('itemId').equals(itemId).toArray();
    expect(replayStockCost(afterUndo)).toEqual({ stock: 0, unitCost: 5, hasMovements: true });
  });

  it('无任何历史流水的零库存条目改价后撤销，恢复改价前成本且同步合并重放仍为 5', async () => {
    const repo = setup('zero-stock-no-history');
    await repo.init();
    const imported = await repo.importRows(
      [importRow({ lcscCode: 'C50004', mpn: 'NO-HISTORY', location: 'Z-04', batch: '', qty: 0, unitCost: 5 })],
      'merge',
      { actor: '测试', createdAt: '2026-12-01T00:00:00.000Z' }
    );
    expect(imported.created).toBe(1);
    const item = (await repo.db.items.toArray()).find((row) => row.lcscCode === 'C50004')!;
    expect(item).toMatchObject({ stock: 0, unitCost: 5 });
    expect(await repo.db.movements.where('itemId').equals(item.id).count()).toBe(0);

    const summary = await repo.importRows(
      [importRow({ lcscCode: 'C50004', mpn: 'NO-HISTORY', location: 'Z-04', batch: '', qty: 0, unitCost: 8 })],
      'metadata',
      { actor: '测试', createdAt: '2026-12-02T00:00:00.000Z' }
    );
    const op = summary.metadataOperation!;
    expect(op).toBeTruthy();
    expect(await repo.db.items.get(item.id)).toMatchObject({ stock: 0, unitCost: 8 });

    await repo.undoOperation(op.id, { actor: '测试', createdAt: '2026-12-03T00:00:00.000Z' });
    expect(await repo.db.items.get(item.id)).toMatchObject({ stock: 0, unitCost: 5 });
    const afterUndo = await repo.db.movements.where('itemId').equals(item.id).toArray();
    expect(afterUndo).toHaveLength(2);
    expect(replayStockCost(afterUndo)).toEqual({ stock: 0, unitCost: 5, hasMovements: true });

    // 同步合并重放口径一致；对端仅有旧成本、没有这两条调价/冲正流水时也不会被清零。
    const local = await repo.loadSyncData();
    const localItem = local.items.find((row) => row.id === item.id)!;
    const remote: SyncData = {
      schemaVersion: 1,
      generatedAt: '2026-12-04T00:00:00.000Z',
      items: [{ ...localItem, unitCost: 5, lww: '0000000000001:000000:other' }],
      movements: [],
      operations: [],
      devices: []
    };
    for (const [left, right] of [[remote, local], [local, remote]] as const) {
      const { merged } = mergeSyncData(left, right);
      expect(merged.items.find((row) => row.id === item.id)).toMatchObject({ stock: 0, unitCost: 5 });
    }
  });

  it('先盘点 10→20、再盘点 20→5 后撤销第一次盘点仍保持 5，不误报库存不足', async () => {
    const repo = setup('undo-first-count');
    await repo.init();
    const inbound = await repo.inbound(
      [baseInput({ lcscCode: 'C50005', mpn: 'MULTI-COUNT', location: 'Z-05', batch: '', qty: 10, unitCost: 5 })],
      { method: 'manual', actor: '测试', createdAt: '2026-12-01T00:00:00.000Z' }
    );
    const itemId = inbound.results[0].item.id;
    const firstCount = await repo.adjustStock(itemId, 20, {
      actor: '测试',
      title: '第一次盘点',
      createdAt: '2026-12-02T00:00:00.000Z'
    });
    const secondCount = await repo.adjustStock(itemId, 5, {
      actor: '测试',
      title: '第二次盘点',
      createdAt: '2026-12-03T00:00:00.000Z'
    });
    expect(firstCount.item.stock).toBe(20);
    expect(secondCount.item.stock).toBe(5);

    const undo = await repo.undoOperation(firstCount.operation.id, {
      actor: '测试',
      createdAt: '2026-12-04T00:00:00.000Z'
    });
    expect(undo.reverseMovements[0]).toMatchObject({ delta: -10, isReversal: true });
    expect(await repo.db.items.get(itemId)).toMatchObject({ stock: 5 });
    const moves = await repo.db.movements.where('itemId').equals(itemId).toArray();
    expect(replayStockCost(moves).stock).toBe(5);
  });

  it('无先序入库流水的零库存条目盘点后撤销恢复初始单价，连续调价乱序撤销恢复最早原价', async () => {
    const repo = setup('initial-cost-replay');
    await repo.init();
    const imported = await repo.importRows(
      [
        importRow({ lcscCode: 'C50006', mpn: 'INITIAL-COUNT', location: 'Z-06', batch: '', qty: 0, unitCost: 5 }),
        importRow({ lcscCode: 'C50007', mpn: 'TWO-PRICES', location: 'Z-07', batch: '', qty: 0, unitCost: 5 })
      ],
      'merge',
      { actor: '测试', createdAt: '2026-12-01T00:00:00.000Z' }
    );
    expect(imported.created).toBe(2);
    const items = await repo.db.items.toArray();
    const countItem = items.find((row) => row.lcscCode === 'C50006')!;
    const priceItem = items.find((row) => row.lcscCode === 'C50007')!;
    {
      const count = await repo.adjustStock(countItem.id, 10, {
        actor: '测试',
        title: '盘点',
        createdAt: '2026-12-02T00:00:00.000Z'
      });
      expect(count.item).toMatchObject({ stock: 10, unitCost: 5 });
      await repo.undoOperation(count.operation.id, { actor: '测试', createdAt: '2026-12-03T00:00:00.000Z' });
      expect(await repo.db.items.get(countItem.id)).toMatchObject({ stock: 0, unitCost: 5 });
      const countMoves = await repo.db.movements.where('itemId').equals(countItem.id).toArray();
      expect(replayStockCost(countMoves)).toEqual({ stock: 0, unitCost: 5, hasMovements: true });
    }
    {
      const first = await repo.importRows(
        [importRow({ lcscCode: 'C50007', mpn: 'TWO-PRICES', location: 'Z-07', batch: '', qty: 0, unitCost: 8 })],
        'metadata',
        { actor: '测试', createdAt: '2026-12-02T00:00:00.000Z' }
      );
      const second = await repo.importRows(
        [importRow({ lcscCode: 'C50007', mpn: 'TWO-PRICES', location: 'Z-07', batch: '', qty: 0, unitCost: 12 })],
        'metadata',
        { actor: '测试', createdAt: '2026-12-03T00:00:00.000Z' }
      );
      await repo.undoOperation(first.metadataOperation!.id, { actor: '测试', createdAt: '2026-12-04T00:00:00.000Z' });
      await repo.undoOperation(second.metadataOperation!.id, { actor: '测试', createdAt: '2026-12-05T00:00:00.000Z' });
      expect(await repo.db.items.get(priceItem.id)).toMatchObject({ stock: 0, unitCost: 5 });
      const priceMoves = await repo.db.movements.where('itemId').equals(priceItem.id).toArray();
      expect(replayStockCost(priceMoves)).toEqual({ stock: 0, unitCost: 5, hasMovements: true });
    }
  });

  it('syncfix 系统校正单禁止撤销，避免生成悬空冲正单', async () => {
    const repo = setup('undo-syncfix');
    await repo.init();
    const syncfixId = 'syncfix-op-test';
    await repo.db.operations.put({
      id: syncfixId,
      kind: 'adjust',
      method: 'system',
      title: '同步冲突校正',
      ref: '',
      project: '',
      actor: '系统',
      note: '',
      createdAt: '2026-12-01T00:00:00.000Z'
    });
    await expect(repo.undoOperation(syncfixId, { actor: '测试' })).rejects.toThrow(/同步冲突校正|不能撤销/);
    expect(await repo.db.operations.count()).toBe(1);
  });
});

/* ------------------------------ M-5.3：合并导入单一事务 ------------------------------ */

describe('M-5.3 合并导入原子性：中途异常不留下部分写入', () => {
  it('入库行已处理、元数据行抛错时整体回滚；随后可正常重试', async () => {
    const repo = setup('import-atomic');
    await repo.init();

    const badRow: ParsedInventoryRow = {
      ...importRow({ lcscCode: 'C70002', mpn: 'MID-FAIL', location: 'Z-02', batch: '', qty: 0, unitCost: 1 })
    };
    Object.defineProperty(badRow, 'mpn', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('模拟导入中途异常');
      }
    });

    await expect(
      repo.importRows(
        [
          importRow({ lcscCode: 'C70001', mpn: 'ATOMIC-STOCK', location: 'Z-01', batch: '', qty: 5, unitCost: 2 }),
          badRow
        ],
        'merge',
        { actor: '测试', createdAt: '2026-12-05T00:00:00.000Z' }
      )
    ).rejects.toThrow('模拟导入中途异常');

    const rolledBack = await repo.loadAll();
    expect(rolledBack.items).toHaveLength(0);
    expect(rolledBack.movements).toHaveLength(0);
    expect(rolledBack.operations).toHaveLength(0);

    // 同一个事务化的导入路径在异常后仍可正常使用。
    const retry = await repo.importRows(
      [
        importRow({ lcscCode: 'C70001', mpn: 'ATOMIC-STOCK', location: 'Z-01', batch: '', qty: 5, unitCost: 2 }),
        importRow({ lcscCode: 'C70002', mpn: 'META-OK', location: 'Z-02', batch: '', qty: 0, unitCost: 1 })
      ],
      'merge',
      { actor: '测试', createdAt: '2026-12-05T01:00:00.000Z' }
    );
    expect(retry).toMatchObject({ created: 2, updated: 0, adjusted: 1, skipped: 0 });
    const after = await repo.loadAll();
    expect(after.items).toHaveLength(2);
    expect(after.movements).toHaveLength(1);
    expect(after.operations).toHaveLength(1);
    expect(after.items.find((i) => i.mpn === 'ATOMIC-STOCK')).toMatchObject({ stock: 5, unitCost: 2 });
    expect(after.items.find((i) => i.mpn === 'META-OK')).toMatchObject({ stock: 0, unitCost: 1 });
  });
});

/* ------------------------------ R05：撤销的确定性冲正 ID ------------------------------ */

describe('R05 撤销冲正：两设备离线分别撤销同一出库单，合并后只回补一次', () => {
  it('冲正单与冲正流水 ID 确定性生成，合并后库存恢复一次且不重复', async () => {
    const repoA = setup('undo-a');
    const repoB = setup('undo-b');
    await repoA.init();
    await repoB.init();

    const inbound = await repoA.inbound([baseInput({ qty: 10, unitCost: 2, location: 'U-01', batch: '' })], {
      method: 'manual',
      actor: '测试',
      createdAt: '2026-12-06T00:00:00.000Z'
    });
    const itemId = inbound.results[0].item.id;
    const outbound = await repoA.outbound([{ id: 'o', preferredItemId: itemId, qty: 4 }], {
      method: 'quick',
      actor: '测试',
      createdAt: '2026-12-06T01:00:00.000Z'
    });
    expect(await repoA.db.items.get(itemId)).toMatchObject({ stock: 6 });

    // 模拟同步：B 在 A 撤销前获得同一份快照。
    const snapshot = await repoA.loadSyncData();
    await repoB.runExclusive(() => repoB.applyMergedUnlocked(snapshot));

    // 两台设备在未看到对方撤销操作的情况下，分别撤销同一张出库单。
    const undoA = await repoA.undoOperation(outbound.operation.id, {
      actor: '设备A',
      createdAt: '2026-12-06T02:00:00.000Z'
    });
    const undoB = await repoB.undoOperation(outbound.operation.id, {
      actor: '设备B',
      createdAt: '2026-12-06T03:00:00.000Z'
    });
    expect(undoA.operation.id).toBe(undoB.operation.id);
    expect(undoA.reverseMovements.map((m) => m.id).sort()).toEqual(undoB.reverseMovements.map((m) => m.id).sort());
    expect(await repoA.db.items.get(itemId)).toMatchObject({ stock: 10 });
    expect(await repoB.db.items.get(itemId)).toMatchObject({ stock: 10 });

    const dataA = await repoA.loadSyncData();
    const dataB = await repoB.loadSyncData();
    const { merged } = mergeSyncData(dataA, dataB);
    expect(merged.items.find((i) => i.id === itemId)?.stock).toBe(10);
    expect(
      merged.operations.filter((o) => o.kind === 'reversal' && o.reversesOperationId === outbound.operation.id)
    ).toHaveLength(1);
    expect(
      merged.movements.filter((m) => m.isReversal && m.reversesOperationId === outbound.operation.id)
    ).toHaveLength(1);
    expect(replayStockCost(merged.movements.filter((m) => m.itemId === itemId)).stock).toBe(10);
  });
});

/* ------------------------------ 合并结果落库：清理本机被规范化移除的残留 ------------------------------ */

describe('同步合并落库：清理本机残留的重复流水/单据/重复物料，保留主条目', () => {
  it('R06 两端离线同包装扫码：流水去重并按自然键归并物料，本机残留流水、空单据与旧条目一并删除', async () => {
    const repoA = setup('apply-merge-a');
    const repoB = setup('apply-merge-b');
    await repoA.init();
    await repoB.init();
    const scan = (): InboundInput[] => [
      baseInput({
        lcscCode: 'C60001',
        mpn: 'SAME-PACKAGE',
        location: 'P-01',
        batch: '',
        qty: 10,
        unitCost: 1,
        sourceKey: 'pdi:SAME-PACKAGE-0001'
      })
    ];
    // 两台设备在同步前分别扫描同一包装：各自生成不同的条目、流水与单据 ID。
    const first = await repoA.inbound(scan(), {
      method: 'scan',
      actor: '设备A',
      createdAt: '2026-12-07T00:00:00.000Z'
    });
    const second = await repoB.inbound(scan(), {
      method: 'scan',
      actor: '设备B',
      createdAt: '2026-12-07T00:00:01.000Z'
    });
    const itemA = first.results[0].item.id;
    const itemB = second.results[0].item.id;
    const dataA = await repoA.loadSyncData();
    const dataB = await repoB.loadSyncData();
    expect(dataA.movements).toHaveLength(1);
    expect(dataB.movements).toHaveLength(1);
    expect(dataA.operations).toHaveLength(1);
    expect(dataB.operations).toHaveLength(1);

    const { merged } = mergeSyncData(dataA, dataB);
    // 同一包装只保留最新一条入库流水与对应单据；同自然键的两条目归并为 B 的主条目（库存 10）。
    expect(merged.movements).toHaveLength(1);
    expect(merged.operations).toHaveLength(1);
    expect(merged.items).toHaveLength(1);
    expect(merged.items[0]).toMatchObject({ id: itemB, stock: 10, unitCost: 1 });
    const keptMovementId = merged.movements[0].id;
    expect(keptMovementId).toBe(dataB.movements[0].id);
    expect(merged.operations[0].id).toBe(dataB.operations[0].id);

    // 将合并结果应用到 A：A 本地被规范化移除的流水与单据必须被清理。
    await repoA.runExclusive(() => repoA.applyMergedUnlocked(merged));
    const applied = await repoA.loadAll();
    expect(applied.movements.map((m) => m.id)).toEqual([keptMovementId]);
    expect(applied.operations.map((o) => o.id)).toEqual([dataB.operations[0].id]);
    expect(applied.movements.some((m) => m.id === dataA.movements[0].id)).toBe(false);
    expect(applied.operations.some((o) => o.id === dataA.operations[0].id)).toBe(false);
    expect(applied.movements.some((m) => m.sourceKey !== 'pdi:SAME-PACKAGE-0001')).toBe(false);

    // 被自然键归并移除的 A 条目在本机同步清理，仅保留 B 的主条目 10 件。
    expect(applied.items).toHaveLength(1);
    expect(applied.items.find((i) => i.id === itemA)).toBeUndefined();
    expect(applied.items.find((i) => i.id === itemB)).toMatchObject({ stock: 10, unitCost: 1 });

    // 再次合并结果稳定，本机不再有重复流水/空单据被反复规范化。
    const dataAAfter = await repoA.loadSyncData();
    const { merged: mergedAgain } = mergeSyncData(dataAAfter, dataB);
    expect(mergedAgain.movements.map((m) => m.id)).toEqual([keptMovementId]);
    expect(mergedAgain.operations.map((o) => o.id)).toEqual([dataB.operations[0].id]);
    expect(mergedAgain.items).toHaveLength(1);
    expect(mergedAgain.items[0]).toMatchObject({ id: itemB, stock: 10 });
  });

  it('本机残留的旧冲正单/冲正流水在合并结果中不存在时被删除，正常单据与物料保持不变', async () => {
    const repo = setup('apply-stale-reversal');
    await repo.init();
    const inbound = await repo.inbound(
      [baseInput({ lcscCode: 'C60002', mpn: 'STALE-REVERSAL', location: 'S-01', batch: '', qty: 10, unitCost: 2 })],
      { method: 'manual', actor: '测试', createdAt: '2026-12-08T00:00:00.000Z' }
    );
    const itemId = inbound.results[0].item.id;
    const outbound = await repo.outbound([{ id: 'o', preferredItemId: itemId, qty: 4 }], {
      method: 'quick',
      actor: '测试',
      createdAt: '2026-12-08T01:00:00.000Z'
    });

    // 模拟旧版遗留：本地多出一套随机 ID 的重复冲正单/冲正流水。
    const staleOp: Operation = {
      id: 'legacy-rev-op',
      kind: 'reversal',
      method: 'undo',
      title: '撤销 · 旧冲正',
      ref: '',
      project: '',
      actor: '旧设备',
      note: '',
      createdAt: '2026-12-08T02:00:00.000Z',
      reversesOperationId: outbound.operation.id
    };
    const staleMovement: Movement = {
      id: 'legacy-rev-mv',
      operationId: staleOp.id,
      itemId,
      itemLabel: 'STALE-REVERSAL 旧冲正',
      itemMeta: { mpn: 'STALE-REVERSAL', lcscCode: 'C60002', pkg: '', location: 'S-01', batch: '' },
      type: 'in',
      delta: 4,
      unitCost: 2,
      project: '',
      createdAt: '2026-12-08T02:00:00.000Z',
      actor: '旧设备',
      note: '',
      source: 'system',
      isReversal: true,
      reversesOperationId: outbound.operation.id
    };
    await repo.db.operations.put(staleOp);
    await repo.db.movements.put(staleMovement);

    // 合并规范化后只保留正确的一套流水/单据，不再包含旧冲正残留，库存为 6。
    const snapshot = await repo.loadSyncData();
    const normalized: SyncData = {
      ...snapshot,
      items: snapshot.items.map((item) => (item.id === itemId ? { ...item, stock: 6, unitCost: 2 } : item)),
      movements: snapshot.movements.filter((m) => m.id !== staleMovement.id),
      operations: snapshot.operations.filter((o) => o.id !== staleOp.id)
    };
    await repo.runExclusive(() => repo.applyMergedUnlocked(normalized));

    const applied = await repo.loadAll();
    expect(applied.movements.some((m) => m.id === staleMovement.id)).toBe(false);
    expect(applied.operations.some((o) => o.id === staleOp.id)).toBe(false);
    expect(applied.movements.map((m) => m.id).sort()).toEqual(
      normalized.movements.map((m) => m.id).sort()
    );
    expect(applied.operations.map((o) => o.id).sort()).toEqual(
      normalized.operations.map((o) => o.id).sort()
    );
    expect(applied.items).toHaveLength(1);
    expect(applied.items[0]).toMatchObject({ id: itemId, stock: 6, unitCost: 2 });
    expect(applied.devices.length).toBeGreaterThan(0);
  });
});

/* ------------------------------ 旧损坏本地记录：页面/匹配/加载容错 ------------------------------ */

describe('旧损坏本地记录容错：缺失/非字符串时间与 lww 不导致排序、匹配、加载崩溃', () => {
  const legacyItem = (over: Partial<Item> & Pick<Item, 'id'>): Item =>
    ({
      lcscCode: 'C8734',
      mpn: 'STM32F103C8T6',
      brand: 'ST',
      pkg: 'LQFP-48',
      category: '集成电路',
      description: '',
      params: {},
      datasheetUrl: '',
      productUrl: '',
      imageUrl: '',
      supplier: '立创商城',
      location: 'A-01',
      batch: '',
      stock: 0,
      minStock: 0,
      unitCost: 0,
      moq: 0,
      notes: '',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null,
      lww: '0000000000001:000000:legacy',
      ...over
    }) as Item;

  it('safeText 统一安全转字符串，缺失/非字符串字段不再抛 TypeError', () => {
    expect(safeText(undefined)).toBe('');
    expect(safeText(null)).toBe('');
    expect(safeText('abc')).toBe('abc');
    expect(safeText(123)).toBe('123');
    expect(safeText(false)).toBe('false');
  });

  it('findExistingItem / sortFifo / findStockCandidates / planOutbound 对旧记录缺失时间字段不崩溃且顺序确定', () => {
    const missing = [
      legacyItem({ id: 'b', stock: 5, createdAt: undefined as never, updatedAt: 42 as never, lww: undefined as never }),
      legacyItem({ id: 'a', stock: 3, createdAt: undefined as never, updatedAt: undefined as never, lww: null as never })
    ];
    expect(() =>
      findExistingItem(missing, { lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'A-01', batch: '' })
    ).not.toThrow();
    // 缺失 createdAt 时按空字符串比较，再以 id 升序确定，不抛 localeCompare 错误。
    expect(findExistingItem(missing, { lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'A-01', batch: '' })?.id).toBe('a');
    expect(sortFifo(missing).map((i) => i.id)).toEqual(['a', 'b']);
    expect(findStockCandidates(missing, { lcscCode: 'C8734' }).map((i) => i.id)).toEqual(['a', 'b']);

    // 存在有效 createdAt 时仍按原语义取最早条目（正常数据语义不变）。
    const mixed = [
      legacyItem({ id: 'no-time', createdAt: undefined as never }),
      legacyItem({ id: 'later', createdAt: '2026-01-02T00:00:00.000Z' }),
      legacyItem({ id: 'earlier', createdAt: '2025-12-31T00:00:00.000Z' })
    ];
    expect(sortFifo(mixed).map((i) => i.id)).toEqual(['no-time', 'earlier', 'later']);
    expect(
      findExistingItem(mixed, { lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'A-01', batch: '' })?.id
    ).toBe('no-time');
    const validOnly = mixed.filter((i) => i.id !== 'no-time');
    expect(
      findExistingItem(validOnly, { lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'A-01', batch: '' })?.id
    ).toBe('earlier');

    expect(() =>
      findExistingItem(
        [legacyItem({ id: 'bad', createdAt: 123 as never, updatedAt: {} as never, lww: 7 as never })],
        { lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'A-01', batch: '' }
      )
    ).not.toThrow();
  });

  it('sortInventoryItems 覆盖全部排序方式：缺失/非字符串 createdAt、updatedAt、mpn、category、location 均不崩溃', () => {
    const corrupt: Item[] = [
      legacyItem({
        id: 'x',
        mpn: undefined as never,
        category: undefined as never,
        location: 5 as never,
        createdAt: undefined as never,
        updatedAt: undefined as never,
        lww: undefined as never,
        stock: 3,
        minStock: 2,
        unitCost: 1.5
      }),
      legacyItem({
        id: 'y',
        mpn: 123 as never,
        category: 5 as never,
        location: null as never,
        createdAt: 123 as never,
        updatedAt: {} as never,
        lww: 42 as never,
        deletedAt: '2026-01-01T00:00:00.000Z',
        stock: 0,
        minStock: 0,
        unitCost: 2
      })
    ];
    const sorts: InventorySortKey[] = ['category', 'smart', 'updated', 'stock-asc', 'stock-desc', 'value-desc', 'name'];
    for (const sort of sorts) {
      for (const archived of [false, true]) {
        expect(() => sortInventoryItems(corrupt, sort, archived)).not.toThrow();
        const sorted = sortInventoryItems(corrupt, sort, archived);
        expect(sorted).toHaveLength(2);
        expect(sorted.map((i) => i.id).sort()).toEqual(['x', 'y']);
      }
    }
    // 正常数据仍保持原排序语义：name 按型号 A→Z、updated 按更新时间倒序、smart 缺货优先。
    const normal = [
      legacyItem({ id: 'n2', mpn: 'B-MPN', stock: 5, updatedAt: '2026-01-02T00:00:00.000Z', createdAt: '2026-01-02T00:00:00.000Z' }),
      legacyItem({ id: 'n1', mpn: 'A-MPN', stock: 0, updatedAt: '2026-01-03T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' })
    ];
    expect(sortInventoryItems(normal, 'name').map((i) => i.id)).toEqual(['n1', 'n2']);
    expect(sortInventoryItems(normal, 'updated').map((i) => i.id)).toEqual(['n1', 'n2']);
    expect(sortInventoryItems(normal, 'smart').map((i) => i.id)).toEqual(['n1', 'n2']);
    expect(sortInventoryItems(normal, 'stock-desc').map((i) => i.id)).toEqual(['n2', 'n1']);

    // 类目排序：先按类目，再按型号；缺失类目按“其他”归并在末尾。
    const categorized = [
      legacyItem({ id: 'b2', mpn: 'Z-MPN', category: 'Beta' }),
      legacyItem({ id: 'a2', mpn: 'B-MPN', category: 'Alpha' }),
      legacyItem({ id: 'a1', mpn: 'A-MPN', category: 'Alpha' }),
      legacyItem({ id: 'b1', mpn: 'A-MPN', category: 'Beta' }),
      legacyItem({ id: 'c1', mpn: 'A-MPN', category: undefined as never })
    ];
    expect(sortInventoryItems(categorized, 'category').map((i) => i.id)).toEqual(['a1', 'a2', 'b1', 'b2', 'c1']);
  });

  it('仓储 loadAll / loadSyncData / mergeSyncData / applyMergedUnlocked 对缺失时间与 lww 的旧记录不崩溃', async () => {
    const repo = setup('legacy-corrupt-records');
    await repo.init();
    await repo.db.items.bulkPut([
      { id: 'legacy-missing-time', mpn: 'LEGACY-A', lcscCode: '', location: 'A-01', batch: '', stock: 0, unitCost: 0 } as never,
      {
        id: 'legacy-bad-time',
        mpn: 123,
        lcscCode: '',
        location: 'A-01',
        batch: '',
        createdAt: 123,
        updatedAt: {},
        lww: 42,
        stock: 0,
        unitCost: 0
      } as never
    ]);
    await repo.db.movements.bulkPut([{ id: 'legacy-mv', itemId: 'legacy-missing-time', delta: 0 } as never]);
    await repo.db.operations.bulkPut([{ id: 'legacy-op' } as never]);

    const all = await repo.loadAll();
    expect(all.items.map((i) => i.id).sort()).toEqual(['legacy-bad-time', 'legacy-missing-time']);
    expect(all.movements.map((m) => m.id)).toEqual(['legacy-mv']);
    expect(all.operations.map((o) => o.id)).toEqual(['legacy-op']);

    const snapshot = await repo.loadSyncData();
    expect(snapshot.items.map((i) => i.id).sort()).toEqual(['legacy-bad-time', 'legacy-missing-time']);
    const empty: SyncData = {
      schemaVersion: 1,
      generatedAt: '2026-01-02T00:00:00.000Z',
      items: [],
      movements: [],
      operations: [],
      devices: []
    };
    const merged = mergeSyncData(snapshot, empty).merged;
    expect(merged.items.map((i) => i.id).sort()).toEqual(['legacy-bad-time', 'legacy-missing-time']);
    expect(merged.movements.map((m) => m.id)).toEqual(['legacy-mv']);
    expect(merged.operations.map((o) => o.id)).toEqual(['legacy-op']);

    await expect(repo.runExclusive(() => repo.applyMergedUnlocked(merged))).resolves.toBeUndefined();
    const after = await repo.loadAll();
    expect(after.items.map((i) => i.id).sort()).toEqual(['legacy-bad-time', 'legacy-missing-time']);
    expect(after.movements.map((m) => m.id)).toEqual(['legacy-mv']);
    expect(after.operations.map((o) => o.id)).toEqual(['legacy-op']);
  });
});

/* ------------------------------ M-5.1：跨标签互斥与广播 ------------------------------ */

describe('M-5.1 Web 多标签：Web Locks 跨标签互斥', () => {
  it('navigator.locks 可用时以数据库命名的排他锁串行化两个标签页实例的写操作', async () => {
    const waiters: Array<() => void> = [];
    let held = false;
    const calls: Array<{ name: string; mode: string }> = [];
    const locks = {
      request: vi.fn(
        async (name: string, options: { mode: string }, callback: () => Promise<unknown> | unknown) => {
          calls.push({ name, mode: options.mode });
          if (held) await new Promise<void>((resolve) => { waiters.push(resolve); });
          held = true;
          try {
            return await callback();
          } finally {
            held = false;
            const next = waiters.shift();
            if (next) next();
          }
        }
      )
    };
    vi.stubGlobal('navigator', { locks });

    const dbName = `lanstock-review-lock-${Date.now()}`;
    const dbA = createDb(dbName);
    const dbB = createDb(dbName);
    openDbs.push(dbA, dbB);
    // 两个独立仓储实例模拟两个标签页：各自只有进程内 AsyncMutex，跨标签全靠 Web Locks。
    const repoA = createRepository(dbA, new AsyncMutex());
    const repoB = createRepository(dbB, new AsyncMutex());
    const events: string[] = [];

    const first = repoA.runExclusive(async () => {
      events.push('A:start');
      await sleep(25);
      events.push('A:end');
    });
    await sleep(5);
    const second = repoB.runExclusive(async () => {
      events.push('B:start');
      await sleep(5);
      events.push('B:end');
    });
    await Promise.all([first, second]);

    expect(events).toEqual(['A:start', 'A:end', 'B:start', 'B:end']);
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.name === crossTabWriteLockName(dbName) && c.mode === 'exclusive')).toBe(true);
  });

  it('无 navigator.locks 时保持原有进程内 AsyncMutex 路径，不破坏 Node 测试', async () => {
    vi.stubGlobal('navigator', {});
    const repo = setup('lock-fallback');
    const events: string[] = [];
    const first = repo.runExclusive(async () => {
      events.push('1:start');
      await sleep(20);
      events.push('1:end');
    });
    const second = repo.runExclusive(async () => {
      events.push('2:start');
      events.push('2:end');
    });
    await Promise.all([first, second]);
    expect(events).toEqual(['1:start', '1:end', '2:start', '2:end']);
    await expect(withCrossTabWriteLock('no-locks', async () => 42)).resolves.toBe(42);
  });

  it('Web Locks 请求在回调开始前失败时回退执行，不丢写操作', async () => {
    vi.stubGlobal('navigator', {
      locks: { request: vi.fn(() => Promise.reject(new Error('SecurityError'))) }
    });
    const fn = vi.fn(async () => 'done');
    await expect(withCrossTabWriteLock('denied', fn)).resolves.toBe('done');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('M-5.1 Web 多标签：BroadcastChannel 写后通知', () => {
  function installFakeBroadcast(): void {
    vi.stubGlobal('window', {});
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
  }

  it('写后通知带类型与来源；其它标签页订阅后忽略自身/无效消息，取消订阅会关闭通道', () => {
    installFakeBroadcast();

    notifyOtherTabsDataChanged();
    const outbound = FakeBroadcastChannel.instances[0];
    expect(outbound.name).toBe(DATA_CHANGE_CHANNEL);
    expect(outbound.posted).toHaveLength(1);
    const message = outbound.posted[0] as { type: string; source: string; at: number };
    expect(message.type).toBe(DATA_CHANGE_MESSAGE_TYPE);
    expect(typeof message.source).toBe('string');
    expect(message.source.length).toBeGreaterThan(0);

    let calls = 0;
    const unsubscribe = subscribeOtherTabDataChanges(() => {
      calls += 1;
    });
    const inboundChannel = FakeBroadcastChannel.instances[FakeBroadcastChannel.instances.length - 1];
    expect(inboundChannel).not.toBe(outbound);
    expect(inboundChannel.name).toBe(DATA_CHANGE_CHANNEL);

    // 其它标签页（不同 source）的通知触发回调。
    inboundChannel.onmessage?.({ data: { ...message, source: 'other-tab' } } as MessageEvent);
    expect(calls).toBe(1);
    // 自己发出的来源与非法消息类型被忽略，避免循环广播。
    inboundChannel.onmessage?.({ data: message } as MessageEvent);
    inboundChannel.onmessage?.({ data: { type: 'unexpected', source: 'other-tab' } } as MessageEvent);
    inboundChannel.onmessage?.({ data: null } as unknown as MessageEvent);
    expect(calls).toBe(1);

    // 同标签页的后续写入复用同一个出站通道，不会重复创建。
    notifyOtherTabsDataChanged();
    expect(FakeBroadcastChannel.instances.filter((c) => c === outbound)).toHaveLength(1);
    expect(outbound.posted).toHaveLength(2);

    unsubscribe();
    expect(inboundChannel.closed).toBe(true);
    inboundChannel.onmessage?.({ data: { ...message, source: 'other-tab' } } as MessageEvent);
    expect(calls).toBe(1);
  });

  it('无 window / BroadcastChannel 时静默降级，不抛错', () => {
    vi.stubGlobal('window', undefined);
    vi.stubGlobal('BroadcastChannel', undefined);
    expect(() => notifyOtherTabsDataChanged()).not.toThrow();
    let calls = 0;
    const unsubscribe = subscribeOtherTabDataChanges(() => {
      calls += 1;
    });
    expect(typeof unsubscribe).toBe('function');
    expect(() => unsubscribe()).not.toThrow();
    expect(calls).toBe(0);
  });

  it('应用数据签名：数据未变时稳定，设置或同步状态变化时改变', () => {
    const settings: AppSettings = {
      workspaceName: '我的元件库',
      actorName: '我',
      deviceId: 'dev-1',
      deviceName: '测试机',
      defaultLocation: '默认库位',
      defaultSupplier: '立创商城',
      defaultMinStock: 10,
      onboardingDismissed: false
    };
    const base = {
      settings,
      items: [] as Item[],
      movements: [] as Movement[],
      operations: [] as Operation[],
      devices: [],
      syncConfig: null,
      syncLogs: [],
      serverStorage: null
    };
    const signature = computeAppDataSignature(base);
    expect(computeAppDataSignature({ ...base, settings: { ...settings } })).toBe(signature);
    expect(computeAppDataSignature({ ...base, settings: { ...settings, workspaceName: '团队库存' } })).not.toBe(signature);
    expect(
      computeAppDataSignature({
        ...base,
        syncLogs: [
          {
            id: 'log-1',
            at: '2026-12-01T00:00:00.000Z',
            status: 'success',
            direction: '双向合并',
            message: '新增 1 条'
          }
        ]
      })
    ).not.toBe(signature);
  });

  it('应用数据签名覆盖同步/团队令牌、刷新令牌与到期时间：同长度替换也会改变签名且不泄露原文', () => {
    const settings: AppSettings = {
      workspaceName: '我的元件库',
      actorName: '我',
      deviceId: 'dev-1',
      deviceName: '测试机',
      defaultLocation: '默认库位',
      defaultSupplier: '立创商城',
      defaultMinStock: 10,
      onboardingDismissed: false
    };
    const syncConfig: SyncConfig = {
      provider: 'github',
      token: 'ghu-token-aaaa',
      refreshToken: 'ghr-refresh-aaaa',
      tokenExpiresAt: 1_800_000_000_000,
      refreshTokenExpiresAt: 1_810_000_000_000,
      oauthClientId: 'client-a',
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
      passphrase: 'pass-1234',
      autoSync: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      lastSyncAt: null,
      lastStatus: 'idle',
      lastMessage: '',
      lastError: '',
      lastRemoteVersion: null,
      lastRemoteRevision: null,
      lastSummary: ''
    };
    const base = {
      settings,
      items: [] as Item[],
      movements: [] as Movement[],
      operations: [] as Operation[],
      devices: [],
      syncConfig,
      syncLogs: [],
      serverStorage: {
        enabled: false,
        serverUrl: 'https://inventory.example.com',
        serverName: '团队库存',
        token: 'team-token-aaaa',
        lastSyncAt: null,
        lastStatus: 'idle' as const,
        lastError: '',
        lastRevision: null
      }
    };
    const signature = computeAppDataSignature(base);
    expect(signature).not.toContain('ghu-token-aaaa');
    expect(signature).not.toContain('ghr-refresh-aaaa');
    expect(signature).not.toContain('team-token-aaaa');
    // 同长度不同令牌（刷新后替换）必须改变签名；否则各标签页会误以为本地数据未变。
    expect(
      computeAppDataSignature({ ...base, syncConfig: { ...syncConfig, token: 'ghu-token-bbbb' } })
    ).not.toBe(signature);
    expect(
      computeAppDataSignature({
        ...base,
        syncConfig: { ...syncConfig, refreshToken: 'ghr-refresh-bbbb' }
      })
    ).not.toBe(signature);
    expect(
      computeAppDataSignature({
        ...base,
        syncConfig: { ...syncConfig, tokenExpiresAt: 1_800_000_000_001 }
      })
    ).not.toBe(signature);
    expect(
      computeAppDataSignature({
        ...base,
        syncConfig: { ...syncConfig, refreshTokenExpiresAt: 1_810_000_000_001 }
      })
    ).not.toBe(signature);
    expect(
      computeAppDataSignature({
        ...base,
        serverStorage: { ...base.serverStorage, token: 'team-token-bbbb' }
      })
    ).not.toBe(signature);
    expect(
      computeAppDataSignature({ ...base, syncConfig: { ...syncConfig, passphrase: 'pass-5678' } })
    ).not.toBe(signature);
  });
});
