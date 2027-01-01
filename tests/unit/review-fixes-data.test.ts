import { afterEach, describe, expect, it } from 'vitest';
import type { Item, Movement, Operation, SyncData } from '@/types';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import { mergeSyncData } from '@/lib/sync/merge';

let seq = 0;
const openDbs: LanStockDB[] = [];
function setupRepo(): InventoryRepository {
  const db = createDb(`review-fixes-${Date.now()}-${++seq}`);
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

const T = (hour: number): string => new Date(Date.UTC(2027, 0, 1, hour)).toISOString();

function makeItem(over: Partial<Item> = {}): Item {
  return {
    id: 'item-1',
    lcscCode: 'C8734',
    mpn: 'STM32F103C8T6',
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
    createdAt: T(0),
    updatedAt: T(0),
    deletedAt: null,
    lww: '0000000000001:000000:dev',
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
    actor: '甲',
    note: '',
    createdAt: T(1),
    ...over
  };
}

function makeMovement(over: Partial<Movement> = {}): Movement {
  return {
    id: 'mv-1',
    operationId: 'op-1',
    itemId: 'item-1',
    itemLabel: 'STM32F103C8T6',
    itemMeta: { mpn: 'STM32F103C8T6', lcscCode: 'C8734', pkg: '', location: 'A-01', batch: '' },
    type: 'in',
    delta: 10,
    unitCost: 1,
    project: '',
    createdAt: T(1),
    actor: '甲',
    note: '',
    source: 'manual',
    ...over
  };
}

function syncData(over: Partial<SyncData> = {}): SyncData {
  return {
    schemaVersion: 1,
    generatedAt: T(2),
    items: [],
    movements: [],
    operations: [],
    devices: [],
    itemAliases: {},
    suppressedMovementIds: [],
    ...over
  };
}

describe('审阅问题回归：核心数据不变量', () => {
  it('撤销盘点单重放后为负库存时拒绝写入，不改变条目与单据', async () => {
    const repo = setupRepo();
    await repo.init();
    const item = makeItem({ stock: 1, unitCost: 2 });
    await repo.db.items.put(item);
    const operations = [
      makeOperation({ id: 'op-in', kind: 'inbound', createdAt: T(1) }),
      makeOperation({ id: 'op-out', kind: 'outbound', method: 'quick', createdAt: T(2) }),
      makeOperation({ id: 'op-count', kind: 'adjust', method: 'count', title: '盘点', createdAt: T(3) })
    ];
    const movements = [
      makeMovement({ id: 'mv-in', operationId: 'op-in', delta: 2, createdAt: T(1) }),
      makeMovement({ id: 'mv-out', operationId: 'op-out', type: 'out', delta: -10, createdAt: T(2) }),
      makeMovement({
        id: 'mv-count',
        operationId: 'op-count',
        itemId: 'item-1',
        type: 'adjust',
        delta: 1,
        stockTarget: 11,
        source: 'count',
        createdAt: T(3)
      })
    ];
    await repo.db.operations.bulkPut(operations);
    await repo.db.movements.bulkPut(movements);

    await expect(repo.undoOperation('op-count', { actor: '甲' })).rejects.toThrow(/不能为负/);
    expect((await repo.db.items.get('item-1'))?.stock).toBe(1);
    expect(await repo.db.operations.get('op-count')).toBeDefined();
    expect(await repo.db.movements.count()).toBe(3);
  });

  it('多包装入库仅一个包装被去重后，离线撤销只中和对应冲正并保留另一包装的撤销', () => {
    const item = makeItem({ stock: 30, unitCost: 1 });
    const opA = makeOperation({ id: 'op-a', kind: 'inbound', createdAt: T(1) });
    const opB = makeOperation({ id: 'op-b', kind: 'inbound', createdAt: T(2) });
    const base = syncData({
      items: [item],
      operations: [opA, opB],
      movements: [
        makeMovement({ id: 'mv-a-2', operationId: 'op-a', delta: 20, sourceKey: 'pdi:2', createdAt: T(1) }),
        makeMovement({ id: 'mv-b-1', operationId: 'op-b', delta: 10, sourceKey: 'pdi:1', createdAt: T(2) })
      ],
      suppressedMovementIds: ['mv-a-1']
    });
    const undoOp = makeOperation({
      id: 'undo-a',
      kind: 'reversal',
      method: 'undo',
      createdAt: T(3),
      reversesOperationId: 'op-a'
    });
    const offline = syncData({
      items: [item],
      operations: [opA, undoOp],
      movements: [
        makeMovement({ id: 'mv-a-1', operationId: 'op-a', delta: 10, sourceKey: 'pdi:1', createdAt: T(1) }),
        makeMovement({ id: 'mv-a-2', operationId: 'op-a', delta: 20, sourceKey: 'pdi:2', createdAt: T(1) }),
        makeMovement({
          id: 'undo-mv-a-1',
          operationId: 'undo-a',
          type: 'out',
          delta: -10,
          createdAt: T(3),
          isReversal: true,
          reversesOperationId: 'op-a',
          source: 'system'
        }),
        makeMovement({
          id: 'undo-mv-a-2',
          operationId: 'undo-a',
          type: 'out',
          delta: -20,
          createdAt: T(3),
          isReversal: true,
          reversesOperationId: 'op-a',
          source: 'system'
        })
      ]
    });

    const merged = mergeSyncData(base, offline).merged;
    expect(merged.movements.map((m) => m.id).sort()).toEqual(['mv-a-2', 'mv-b-1', 'undo-mv-a-2']);
    expect(merged.suppressedMovementIds).toEqual(expect.arrayContaining(['mv-a-1', 'undo-mv-a-1']));
    expect(merged.items.find((i) => i.id === 'item-1')?.stock).toBe(10);
  });

  it('同规格多包装仅一个被去重时只中和一条冲正，有效包装的撤销仍保留', () => {
    const item = makeItem({ stock: 20, unitCost: 1 });
    const opA = makeOperation({ id: 'op-a', kind: 'inbound', createdAt: T(1) });
    const opB = makeOperation({ id: 'op-b', kind: 'inbound', createdAt: T(2) });
    const base = syncData({
      items: [item],
      operations: [opA, opB],
      movements: [
        makeMovement({ id: 'mv-a-2', operationId: 'op-a', delta: 10, unitCost: 1, sourceKey: 'pdi:2', createdAt: T(1) }),
        makeMovement({ id: 'mv-b-1', operationId: 'op-b', delta: 10, unitCost: 1, sourceKey: 'pdi:1', createdAt: T(2) })
      ],
      suppressedMovementIds: ['mv-a-1']
    });
    const undoOp = makeOperation({
      id: 'undo-a',
      kind: 'reversal',
      method: 'undo',
      createdAt: T(3),
      reversesOperationId: 'op-a'
    });
    const undoMovement = (id: string) =>
      makeMovement({
        id,
        operationId: 'undo-a',
        type: 'out',
        delta: -10,
        unitCost: 1,
        createdAt: T(3),
        isReversal: true,
        reversesOperationId: 'op-a',
        source: 'system'
      });
    const offline = syncData({
      items: [item],
      operations: [opA, undoOp],
      movements: [
        makeMovement({ id: 'mv-a-1', operationId: 'op-a', delta: 10, unitCost: 1, sourceKey: 'pdi:1', createdAt: T(1) }),
        makeMovement({ id: 'mv-a-2', operationId: 'op-a', delta: 10, unitCost: 1, sourceKey: 'pdi:2', createdAt: T(1) }),
        undoMovement('undo-mv-a-1'),
        undoMovement('undo-mv-a-2')
      ]
    });

    const merged = mergeSyncData(base, offline).merged;
    const remainingUndo = merged.movements.filter((m) => m.operationId === 'undo-a');
    expect(remainingUndo).toHaveLength(1);
    expect(merged.suppressedMovementIds).toEqual(
      expect.arrayContaining(['mv-a-1', remainingUndo[0].id === 'undo-mv-a-1' ? 'undo-mv-a-2' : 'undo-mv-a-1'])
    );
    expect(merged.items.find((i) => i.id === 'item-1')?.stock).toBe(10);
  });

  it('旧别名条目不会凭未归档状态回滚主条目较新的归档与资料', () => {
    const main = makeItem({
      id: 'item-main',
      description: '新资料',
      stock: 0,
      deletedAt: T(4),
      updatedAt: T(4),
      lww: '0000000000004:000000:dev-new'
    });
    const oldAlias = makeItem({
      id: 'item-old',
      description: '旧资料',
      stock: 0,
      deletedAt: null,
      updatedAt: T(1),
      lww: '0000000000001:000000:dev-old'
    });
    const aliases = { 'item-old': 'item-main' };
    const merged = mergeSyncData(
      syncData({ items: [main], itemAliases: aliases }),
      syncData({ items: [main, oldAlias], itemAliases: aliases })
    ).merged;
    const result = merged.items.find((i) => i.id === 'item-main');
    expect(merged.items.map((i) => i.id)).toEqual(['item-main']);
    expect(result).toMatchObject({ description: '新资料', deletedAt: T(4), lww: main.lww });
  });
});
