import { afterEach, describe, expect, it } from 'vitest';
import type { Item, Movement, Operation, SyncData } from '@/types';
import { emptySyncData, mergeSyncData, replayStockCost } from '@/lib/sync/merge';
import { isActiveItem, planOutbound } from '@/lib/inventory';
import { roundCost } from '@/lib/normalize';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';

/* ------------------------------ 测试夹具 ------------------------------ */

const T = (h: number, m = 0, s = 0): string => new Date(Date.UTC(2026, 0, 1, h, m, s)).toISOString();

function makeItem(over: Partial<Item> & Pick<Item, 'id'>): Item {
  return {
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
    createdAt: T(0),
    updatedAt: T(0),
    deletedAt: null,
    lww: '0000000000001:000000:dev-base',
    ...over
  };
}

function makeMovement(over: Partial<Movement> & Pick<Movement, 'id' | 'itemId' | 'delta' | 'operationId'>): Movement {
  return {
    itemLabel: 'STM32F103C8T6 · C8734',
    itemMeta: { mpn: 'STM32F103C8T6', lcscCode: 'C8734', pkg: 'LQFP-48', location: 'A-01', batch: '' },
    type: 'in',
    unitCost: 10,
    project: '',
    createdAt: T(1),
    actor: '我',
    note: '',
    source: 'manual',
    ...over
  };
}

function makeOperation(over: Partial<Operation> & Pick<Operation, 'id' | 'kind'>): Operation {
  return {
    method: 'manual',
    title: over.id,
    ref: '',
    project: '',
    actor: '我',
    note: '',
    createdAt: T(1),
    ...over
  };
}

function syncData(parts: { items?: Item[]; movements?: Movement[]; operations?: Operation[] }): SyncData {
  return {
    ...emptySyncData(T(9)),
    items: parts.items ?? [],
    movements: parts.movements ?? [],
    operations: parts.operations ?? []
  };
}

/** 构造“入库 → 出库 → 某设备撤销该出库单”的一整套数据；问题 1 的库存为 10 而非 14。 */
function undoOutboundData(device: string, revTime: string): SyncData {
  const item = makeItem({ id: 'item-1', stock: 10, unitCost: 10, lww: '0000000000005:000000:dev-base' });
  const movements: Movement[] = [
    makeMovement({ id: 'mv-in', itemId: 'item-1', delta: 10, operationId: 'op-in', createdAt: T(0), unitCost: 10 }),
    makeMovement({
      id: 'mv-out',
      itemId: 'item-1',
      delta: -4,
      operationId: 'op-out',
      createdAt: T(1),
      unitCost: 10,
      type: 'out'
    }),
    makeMovement({
      id: `mv-rev-${device}`,
      itemId: 'item-1',
      delta: 4,
      operationId: `op-rev-${device}`,
      createdAt: revTime,
      unitCost: 10,
      source: 'system',
      isReversal: true,
      reversesOperationId: 'op-out'
    })
  ];
  const operations: Operation[] = [
    makeOperation({ id: 'op-in', kind: 'inbound', title: '入库', createdAt: T(0) }),
    makeOperation({ id: 'op-out', kind: 'outbound', title: '出库', createdAt: T(1) }),
    makeOperation({
      id: `op-rev-${device}`,
      kind: 'reversal',
      method: 'undo',
      title: `撤销 · 出库-${device}`,
      createdAt: revTime,
      reversesOperationId: 'op-out'
    })
  ];
  return syncData({ items: [item], movements, operations });
}

/* ------------------------------ R05 ------------------------------ */

describe('R05 两端撤销同一出库单：冲正规范化', () => {
  it('同一原操作的多套冲正只保留最新一套，库存为 6+4=10 而非 14；交换律与幂等成立', () => {
    const local = undoOutboundData('a', T(2, 0));
    const remote = undoOutboundData('b', T(2, 5));

    const ab = mergeSyncData(local, remote);
    const ba = mergeSyncData(remote, local);
    const item = ab.merged.items.find((i) => i.id === 'item-1')!;
    expect(item.stock).toBe(10);
    expect(replayStockCost(ab.merged.movements).stock).toBe(10);

    // 仅保留最新（revTime 更晚）的冲正套：mv-rev-b / op-rev-b。
    const reversals = ab.merged.movements.filter((m) => m.isReversal);
    expect(reversals.map((m) => m.id)).toEqual(['mv-rev-b']);
    expect(ab.merged.movements.map((m) => m.id)).toEqual(['mv-in', 'mv-out', 'mv-rev-b']);
    expect(ab.merged.operations.map((o) => o.id)).toEqual(['op-in', 'op-out', 'op-rev-b']);
    expect(ab.stats.movementsAdded).toBe(1);
    expect(ab.stats.operationsAdded).toBe(1);

    expect(ba.merged).toEqual(ab.merged);
    expect(ba.merged.items.find((i) => i.id === 'item-1')!.stock).toBe(10);

    // 幂等：再次合并已规范化的结果不会回退/重复。
    const again = mergeSyncData(ab.merged, ab.merged);
    expect(again.merged).toEqual(ab.merged);
    expect(again.stats.movementsAdded).toBe(0);
    expect(again.stats.operationsAdded).toBe(0);
    expect(again.merged.items.find((i) => i.id === 'item-1')!.stock).toBe(10);

    // 已规范化结果再与旧一端合并，仍保持一套冲正。
    const withOld = mergeSyncData(ab.merged, local);
    expect(withOld.merged.items.find((i) => i.id === 'item-1')!.stock).toBe(10);
    expect(withOld.merged.movements.filter((m) => m.isReversal).map((m) => m.id)).toEqual(['mv-rev-b']);
  });

  it('原操作有多行出库明细时按整套保留，不混搭两条冲正的明细', () => {
    const items = [
      makeItem({ id: 'item-1', stock: 6, unitCost: 10 }),
      makeItem({ id: 'item-2', stock: 8, unitCost: 12, mpn: 'CL10B104KB8NNNC', lcscCode: 'C25804' })
    ];
    const baseMovements: Movement[] = [
      makeMovement({ id: 'mv-in-1', itemId: 'item-1', delta: 10, operationId: 'op-in', createdAt: T(0), unitCost: 10 }),
      makeMovement({
        id: 'mv-in-2',
        itemId: 'item-2',
        delta: 10,
        operationId: 'op-in',
        createdAt: T(0),
        unitCost: 12
      }),
      makeMovement({
        id: 'mv-out-1',
        itemId: 'item-1',
        delta: -4,
        operationId: 'op-out',
        type: 'out',
        createdAt: T(1),
        unitCost: 10
      }),
      makeMovement({
        id: 'mv-out-2',
        itemId: 'item-2',
        delta: -2,
        operationId: 'op-out',
        type: 'out',
        createdAt: T(1),
        unitCost: 12
      })
    ];
    const baseOperations: Operation[] = [
      makeOperation({ id: 'op-in', kind: 'inbound', title: '入库', createdAt: T(0) }),
      makeOperation({ id: 'op-out', kind: 'outbound', title: '两行出库', createdAt: T(1) })
    ];
    const revSet = (device: string, at: string): { movements: Movement[]; operation: Operation } => ({
      movements: [
        makeMovement({
          id: `mv-rev-${device}-1`,
          itemId: 'item-1',
          delta: 4,
          operationId: `op-rev-${device}`,
          createdAt: at,
          unitCost: 10,
          source: 'system',
          isReversal: true,
          reversesOperationId: 'op-out'
        }),
        makeMovement({
          id: `mv-rev-${device}-2`,
          itemId: 'item-2',
          delta: 2,
          operationId: `op-rev-${device}`,
          createdAt: at,
          unitCost: 12,
          source: 'system',
          isReversal: true,
          reversesOperationId: 'op-out'
        })
      ],
      operation: makeOperation({
        id: `op-rev-${device}`,
        kind: 'reversal',
        method: 'undo',
        title: `撤销 · 两行出库-${device}`,
        createdAt: at,
        reversesOperationId: 'op-out'
      })
    });
    const a = revSet('a', T(2, 0));
    const b = revSet('b', T(2, 5));

    const local = syncData({
      items,
      movements: [...baseMovements, ...a.movements],
      operations: [...baseOperations, a.operation]
    });
    const remote = syncData({
      items,
      movements: [...baseMovements, ...b.movements],
      operations: [...baseOperations, b.operation]
    });

    const { merged } = mergeSyncData(local, remote);
    const revs = merged.movements.filter((m) => m.isReversal);
    expect(revs.map((m) => m.id).sort()).toEqual(['mv-rev-b-1', 'mv-rev-b-2']);
    expect(new Set(revs.map((m) => m.operationId))).toEqual(new Set(['op-rev-b']));
    expect(merged.movements.some((m) => m.id === 'mv-rev-a-1' || m.id === 'mv-rev-a-2')).toBe(false);
    expect(merged.operations.some((o) => o.id === 'op-rev-a')).toBe(false);
    expect(merged.operations.some((o) => o.id === 'op-rev-b')).toBe(true);
    expect(merged.items.find((i) => i.id === 'item-1')!.stock).toBe(10);
    expect(merged.items.find((i) => i.id === 'item-2')!.stock).toBe(10);
    expect(mergeSyncData(remote, local).merged).toEqual(merged);
  });

  it('仅合并到冲正流水而缺少冲正操作时，按 operationId 成套保留最新一套（多行整体保留）', () => {
    const items = [
      makeItem({ id: 'item-1', stock: 10, unitCost: 10 }),
      // 自然键不同（不同库位），确保本用例关注的是冲正流水套去重而非物料归并。
      makeItem({ id: 'item-2', stock: 8, unitCost: 12, location: 'A-02' })
    ];
    const baseMovements: Movement[] = [
      makeMovement({ id: 'mv-in-1', itemId: 'item-1', delta: 10, operationId: 'op-in', createdAt: T(0), unitCost: 10 }),
      makeMovement({
        id: 'mv-in-2',
        itemId: 'item-2',
        delta: 8,
        operationId: 'op-in',
        createdAt: T(0),
        unitCost: 12
      }),
      makeMovement({
        id: 'mv-out-1',
        itemId: 'item-1',
        delta: -4,
        operationId: 'op-out',
        type: 'out',
        createdAt: T(1),
        unitCost: 10
      }),
      makeMovement({
        id: 'mv-out-2',
        itemId: 'item-2',
        delta: -2,
        operationId: 'op-out',
        type: 'out',
        createdAt: T(1),
        unitCost: 12
      })
    ];
    const revSet = (device: string, at: string): Movement[] => [
      makeMovement({
        id: `mv-rev-${device}-1`,
        itemId: 'item-1',
        delta: 4,
        operationId: `op-rev-${device}`,
        createdAt: at,
        unitCost: 10,
        source: 'system',
        isReversal: true,
        reversesOperationId: 'op-out'
      }),
      makeMovement({
        id: `mv-rev-${device}-2`,
        itemId: 'item-2',
        delta: 2,
        operationId: `op-rev-${device}`,
        createdAt: at,
        unitCost: 12,
        source: 'system',
        isReversal: true,
        reversesOperationId: 'op-out'
      })
    ];
    const local = syncData({ items, movements: [...baseMovements, ...revSet('a', T(2, 0))], operations: [] });
    const remote = syncData({ items, movements: [...baseMovements, ...revSet('b', T(2, 5))], operations: [] });

    const { merged } = mergeSyncData(local, remote);
    expect(merged.operations).toEqual([]);
    expect(merged.movements.filter((m) => m.isReversal).map((m) => m.id).sort()).toEqual(['mv-rev-b-1', 'mv-rev-b-2']);
    expect(merged.items.find((i) => i.id === 'item-1')!.stock).toBe(10);
    expect(merged.items.find((i) => i.id === 'item-2')!.stock).toBe(8);
    expect(mergeSyncData(remote, local).merged).toEqual(merged);
    expect(mergeSyncData(merged, merged).merged).toEqual(merged);
  });

  it('冲正操作引用存在而流水缺 isReversal/reverses 字段时仍按原操作规范化', () => {
    const item = makeItem({ id: 'item-1', stock: 10, unitCost: 10 });
    const base = [
      makeMovement({ id: 'mv-in', itemId: 'item-1', delta: 10, operationId: 'op-in', createdAt: T(0) }),
      makeMovement({
        id: 'mv-out',
        itemId: 'item-1',
        delta: -4,
        operationId: 'op-out',
        type: 'out',
        createdAt: T(1)
      })
    ];
    const revOp = (device: string, at: string): Operation =>
      makeOperation({
        id: `op-rev-${device}`,
        kind: 'reversal',
        method: 'undo',
        createdAt: at,
        reversesOperationId: 'op-out'
      });
    // 流水上没有 isReversal / reversesOperationId，只能通过 operationId 指向的冲正操作识别。
    const revMv = (device: string, at: string): Movement =>
      makeMovement({
        id: `mv-rev-${device}`,
        itemId: 'item-1',
        delta: 4,
        operationId: `op-rev-${device}`,
        createdAt: at,
        source: 'system'
      });
    const baseOps = [
      makeOperation({ id: 'op-in', kind: 'inbound', createdAt: T(0) }),
      makeOperation({ id: 'op-out', kind: 'outbound', createdAt: T(1) })
    ];
    const local = syncData({
      items: [item],
      movements: [...base, revMv('a', T(2, 0))],
      operations: [...baseOps, revOp('a', T(2, 0))]
    });
    const remote = syncData({
      items: [item],
      movements: [...base, revMv('b', T(2, 5))],
      operations: [...baseOps, revOp('b', T(2, 5))]
    });
    const { merged } = mergeSyncData(local, remote);
    expect(merged.movements.map((m) => m.id)).toEqual(['mv-in', 'mv-out', 'mv-rev-b']);
    expect(merged.operations.map((o) => o.id)).toEqual(['op-in', 'op-out', 'op-rev-b']);
    expect(merged.items[0].stock).toBe(10);
    expect(mergeSyncData(remote, local).merged).toEqual(merged);
  });

  it('不同原操作的冲正不会被互相去重（只在同一原操作内规范化）', () => {
    const baseMovements: Movement[] = [
      makeMovement({ id: 'mv-in', itemId: 'item-1', delta: 10, operationId: 'op-in', createdAt: T(0) }),
      makeMovement({
        id: 'mv-out-1',
        itemId: 'item-1',
        delta: -2,
        operationId: 'op-out-1',
        type: 'out',
        createdAt: T(1, 0)
      }),
      makeMovement({
        id: 'mv-out-2',
        itemId: 'item-1',
        delta: -2,
        operationId: 'op-out-2',
        type: 'out',
        createdAt: T(1, 5)
      })
    ];
    const baseOperations: Operation[] = [
      makeOperation({ id: 'op-in', kind: 'inbound', createdAt: T(0) }),
      makeOperation({ id: 'op-out-1', kind: 'outbound', createdAt: T(1, 0) }),
      makeOperation({ id: 'op-out-2', kind: 'outbound', createdAt: T(1, 5) })
    ];
    const rev = (target: string, at: string): { movement: Movement; operation: Operation } => ({
      movement: makeMovement({
        id: `mv-rev-${target}`,
        itemId: 'item-1',
        delta: 2,
        operationId: `op-rev-${target}`,
        createdAt: at,
        source: 'system',
        isReversal: true,
        reversesOperationId: target
      }),
      operation: makeOperation({
        id: `op-rev-${target}`,
        kind: 'reversal',
        method: 'undo',
        createdAt: at,
        reversesOperationId: target
      })
    });
    const r1 = rev('op-out-1', T(2, 0));
    const r2 = rev('op-out-2', T(2, 5));
    const local = syncData({
      items: [makeItem({ id: 'item-1', stock: 10 })],
      movements: [...baseMovements, r1.movement],
      operations: [...baseOperations, r1.operation]
    });
    const remote = syncData({
      items: [makeItem({ id: 'item-1', stock: 10 })],
      movements: [...baseMovements, r2.movement],
      operations: [...baseOperations, r2.operation]
    });
    const { merged } = mergeSyncData(local, remote);
    expect(merged.movements.filter((m) => m.isReversal).map((m) => m.id).sort()).toEqual([
      'mv-rev-op-out-1',
      'mv-rev-op-out-2'
    ]);
    expect(merged.items[0].stock).toBe(10);
  });
});

/* ------------------------------ R06 ------------------------------ */

describe('R06 跨设备扫描同一包装：sourceKey 有效入库幂等去重', () => {
  it('同一条目被两端各扫同一包装：只保留最新一条入库，库存一份（10）而非两份（20）', () => {
    const item = makeItem({ id: 'item-1', stock: 10, unitCost: 10, lww: '0000000000005:000000:dev-base' });
    const scan = (device: string, at: string): { movement: Movement; operation: Operation } => ({
      movement: makeMovement({
        id: `mv-scan-${device}`,
        itemId: 'item-1',
        delta: 10,
        operationId: `op-scan-${device}`,
        createdAt: at,
        unitCost: 10,
        source: 'scan',
        sourceKey: 'pdi:PACK-001'
      }),
      operation: makeOperation({
        id: `op-scan-${device}`,
        kind: 'inbound',
        method: 'scan',
        title: `扫码入库-${device}`,
        createdAt: at
      })
    });
    const a = scan('a', T(1, 0));
    const b = scan('b', T(1, 5));
    const local = syncData({ items: [item], movements: [a.movement], operations: [a.operation] });
    const remote = syncData({ items: [item], movements: [b.movement], operations: [b.operation] });

    const ab = mergeSyncData(local, remote);
    const ba = mergeSyncData(remote, local);
    expect(ab.merged.items).toHaveLength(1);
    expect(ab.merged.items[0]).toMatchObject({ id: 'item-1', stock: 10, unitCost: 10 });
    expect(ab.merged.movements.map((m) => m.id)).toEqual(['mv-scan-b']);
    expect(ab.merged.movements[0].sourceKey).toBe('pdi:PACK-001');
    expect(ab.merged.operations.map((o) => o.id)).toEqual(['op-scan-b']);
    expect(ab.stats.movementsAdded).toBe(1);
    expect(ab.stats.operationsAdded).toBe(1);
    expect(ba.merged).toEqual(ab.merged);

    const again = mergeSyncData(ab.merged, ab.merged);
    expect(again.merged).toEqual(ab.merged);
    expect(again.stats.movementsAdded).toBe(0);
    expect(again.merged.items[0].stock).toBe(10);
  });

  it('两端离线各自新建了同物料条目（不同 itemId）时，按自然键归并为一个条目，只计一份库存', () => {
    const itemA = makeItem({
      id: 'item-a',
      stock: 10,
      unitCost: 10,
      createdAt: T(0),
      lww: '0000000000001:000000:dev-a'
    });
    const itemB = makeItem({
      id: 'item-b',
      stock: 10,
      unitCost: 10,
      createdAt: T(0),
      lww: '0000000000001:000000:dev-b'
    });
    const scanA = {
      movement: makeMovement({
        id: 'mv-scan-a',
        itemId: 'item-a',
        delta: 10,
        operationId: 'op-scan-a',
        createdAt: T(1, 0),
        source: 'scan',
        sourceKey: 'pdi:PACK-001'
      }),
      operation: makeOperation({ id: 'op-scan-a', kind: 'inbound', method: 'scan', createdAt: T(1, 0) })
    };
    const scanB = {
      movement: makeMovement({
        id: 'mv-scan-b',
        itemId: 'item-b',
        delta: 10,
        operationId: 'op-scan-b',
        createdAt: T(1, 5),
        source: 'scan',
        sourceKey: 'pdi:PACK-001'
      }),
      operation: makeOperation({ id: 'op-scan-b', kind: 'inbound', method: 'scan', createdAt: T(1, 5) })
    };
    const local = syncData({ items: [itemA], movements: [scanA.movement], operations: [scanA.operation] });
    const remote = syncData({ items: [itemB], movements: [scanB.movement], operations: [scanB.operation] });

    const { merged } = mergeSyncData(local, remote);
    // 同自然键的两个条目归并为主条目 item-b（lww 较新）；item-a 及其重复流水被移除。
    expect(merged.items).toHaveLength(1);
    expect(merged.items.find((i) => i.id === 'item-b')).toMatchObject({ stock: 10, unitCost: 10 });
    expect(merged.items.find((i) => i.id === 'item-a')).toBeUndefined();
    expect(merged.items.reduce((sum, i) => sum + i.stock, 0)).toBe(10);
    expect(merged.movements.map((m) => m.id)).toEqual(['mv-scan-b']);
    expect(merged.operations.map((o) => o.id)).toEqual(['op-scan-b']);
    expect(mergeSyncData(remote, local).merged).toEqual(merged);
    expect(mergeSyncData(merged, merged).merged).toEqual(merged);
    // 与仍持有旧重复条目的快照再次合并仍收敛为同一结果。
    expect(mergeSyncData(merged, local).merged).toEqual(merged);
  });

  it('不误合并不带 sourceKey 的正常入库，也不合并不同包装 sourceKey 的入库', () => {
    const item = makeItem({ id: 'item-1', stock: 20, unitCost: 10 });
    const plainA = makeMovement({
      id: 'mv-a',
      itemId: 'item-1',
      delta: 10,
      operationId: 'op-a',
      createdAt: T(1, 0),
      source: 'manual'
    });
    const plainB = makeMovement({
      id: 'mv-b',
      itemId: 'item-1',
      delta: 10,
      operationId: 'op-b',
      createdAt: T(1, 5),
      source: 'manual'
    });
    const plainMerged = mergeSyncData(
      syncData({
        items: [item],
        movements: [plainA],
        operations: [makeOperation({ id: 'op-a', kind: 'inbound', createdAt: T(1, 0) })]
      }),
      syncData({
        items: [item],
        movements: [plainB],
        operations: [makeOperation({ id: 'op-b', kind: 'inbound', createdAt: T(1, 5) })]
      })
    ).merged;
    expect(plainMerged.movements.map((m) => m.id)).toEqual(['mv-a', 'mv-b']);
    expect(plainMerged.items[0].stock).toBe(20);

    const pkgA = makeMovement({
      id: 'mv-pkg-a',
      itemId: 'item-1',
      delta: 10,
      operationId: 'op-pkg-a',
      createdAt: T(1, 0),
      source: 'scan',
      sourceKey: 'pdi:PACK-A'
    });
    const pkgB = makeMovement({
      id: 'mv-pkg-b',
      itemId: 'item-1',
      delta: 10,
      operationId: 'op-pkg-b',
      createdAt: T(1, 5),
      source: 'scan',
      sourceKey: 'pdi:PACK-B'
    });
    // 两个包装均有效：item.stock 为两者合计 20。
    const pkgItem = makeItem({ id: 'item-1', stock: 20, unitCost: 10 });
    const pkgMerged = mergeSyncData(
      syncData({
        items: [pkgItem],
        movements: [pkgA],
        operations: [makeOperation({ id: 'op-pkg-a', kind: 'inbound', method: 'scan', createdAt: T(1, 0) })]
      }),
      syncData({
        items: [pkgItem],
        movements: [pkgB],
        operations: [makeOperation({ id: 'op-pkg-b', kind: 'inbound', method: 'scan', createdAt: T(1, 5) })]
      })
    ).merged;
    expect(pkgMerged.movements.map((m) => m.id)).toEqual(['mv-pkg-a', 'mv-pkg-b']);
    expect(pkgMerged.items[0].stock).toBe(20);
  });

  it('已冲正的入库不占用 sourceKey：另一端同一包装的有效入库不会被误去重，净库存为一份', () => {
    const item = makeItem({ id: 'item-1', stock: 0, unitCost: 10 });
    const inboundA = makeMovement({
      id: 'mv-scan-a',
      itemId: 'item-1',
      delta: 10,
      operationId: 'op-scan-a',
      createdAt: T(1, 0),
      source: 'scan',
      sourceKey: 'pdi:PACK-001'
    });
    const reversalA = makeMovement({
      id: 'mv-rev-a',
      itemId: 'item-1',
      delta: -10,
      operationId: 'op-rev-a',
      createdAt: T(1, 30),
      type: 'out',
      source: 'system',
      isReversal: true,
      reversesOperationId: 'op-scan-a'
    });
    const inboundB = makeMovement({
      id: 'mv-scan-b',
      itemId: 'item-1',
      delta: 10,
      operationId: 'op-scan-b',
      createdAt: T(1, 15),
      source: 'scan',
      sourceKey: 'pdi:PACK-001'
    });
    const local = syncData({
      items: [item],
      movements: [inboundA, reversalA],
      operations: [
        makeOperation({ id: 'op-scan-a', kind: 'inbound', method: 'scan', createdAt: T(1, 0) }),
        makeOperation({
          id: 'op-rev-a',
          kind: 'reversal',
          method: 'undo',
          title: '撤销 · 扫码入库',
          createdAt: T(1, 30),
          reversesOperationId: 'op-scan-a'
        })
      ]
    });
    const remote = syncData({
      items: [makeItem({ id: 'item-1', stock: 10, unitCost: 10 })],
      movements: [inboundB],
      operations: [makeOperation({ id: 'op-scan-b', kind: 'inbound', method: 'scan', createdAt: T(1, 15) })]
    });

    const ab = mergeSyncData(local, remote);
    expect(ab.merged.items[0].stock).toBe(10);
    expect(ab.merged.movements.map((m) => m.id).sort()).toEqual(['mv-rev-a', 'mv-scan-a', 'mv-scan-b']);
    expect(ab.merged.operations.map((o) => o.id).sort()).toEqual(['op-rev-a', 'op-scan-a', 'op-scan-b']);
    expect(mergeSyncData(remote, local).merged).toEqual(ab.merged);

    // 撤销后重新扫码（同一包装新入库）与另一端同一包装有效入库同时存在时，只保留二者中最新一条。
    const rescan = makeMovement({
      id: 'mv-rescan-a',
      itemId: 'item-1',
      delta: 10,
      operationId: 'op-rescan-a',
      createdAt: T(2, 0),
      source: 'scan',
      sourceKey: 'pdi:PACK-001'
    });
    const local2 = syncData({
      items: [makeItem({ id: 'item-1', stock: 10, unitCost: 10 })],
      movements: [inboundA, reversalA, rescan],
      operations: [
        ...local.operations,
        makeOperation({ id: 'op-rescan-a', kind: 'inbound', method: 'scan', createdAt: T(2, 0) })
      ]
    });
    const { merged } = mergeSyncData(local2, remote);
    // 被冲正的旧入库与新扫码都保留；两份有效入库（rescan-a 与 scan-b）只保留较新的 rescan-a。
    expect(merged.items[0].stock).toBe(10);
    expect(merged.movements.map((m) => m.id).sort()).toEqual(['mv-rescan-a', 'mv-rev-a', 'mv-scan-a']);
    expect(merged.operations.map((o) => o.id).sort()).toEqual(['op-rescan-a', 'op-rev-a', 'op-scan-a']);
  });

  it('同一入库单含多个包装时，仅删除重复包装的流水，保留整张单及其它包装', () => {
    const itemA = makeItem({ id: 'item-a', stock: 5, unitCost: 10 });
    const itemB = makeItem({ id: 'item-b', stock: 7, unitCost: 10, mpn: 'CL10B104KB8NNNC', lcscCode: 'C25804' });
    const localMvA = makeMovement({
      id: 'mv-local-pkg-a',
      itemId: 'item-a',
      delta: 5,
      operationId: 'op-local',
      createdAt: T(1, 0),
      source: 'scan',
      sourceKey: 'pdi:PACK-A'
    });
    const localMvB = makeMovement({
      id: 'mv-local-pkg-b',
      itemId: 'item-b',
      delta: 7,
      operationId: 'op-local',
      createdAt: T(1, 0),
      source: 'scan',
      sourceKey: 'pdi:PACK-B'
    });
    const remoteMvA = makeMovement({
      id: 'mv-remote-pkg-a',
      itemId: 'item-a',
      delta: 5,
      operationId: 'op-remote',
      createdAt: T(1, 5),
      source: 'scan',
      sourceKey: 'pdi:PACK-A'
    });
    const local = syncData({
      items: [itemA, itemB],
      movements: [localMvA, localMvB],
      operations: [makeOperation({ id: 'op-local', kind: 'inbound', method: 'scan', createdAt: T(1, 0) })]
    });
    const remote = syncData({
      items: [makeItem({ id: 'item-a', stock: 5, unitCost: 10 }), makeItem({ id: 'item-b', stock: 0, unitCost: 10, mpn: 'CL10B104KB8NNNC', lcscCode: 'C25804' })],
      movements: [remoteMvA],
      operations: [makeOperation({ id: 'op-remote', kind: 'inbound', method: 'scan', createdAt: T(1, 5) })]
    });

    const { merged } = mergeSyncData(local, remote);
    expect(merged.movements.map((m) => m.id).sort()).toEqual(['mv-local-pkg-b', 'mv-remote-pkg-a']);
    // op-local 仍含 PACK-B 的流水，因此不能整单删除；op-remote 是保留的 PACK-A 流水所属单。
    expect(merged.operations.map((o) => o.id).sort()).toEqual(['op-local', 'op-remote']);
    expect(merged.items.find((i) => i.id === 'item-a')!.stock).toBe(5);
    expect(merged.items.find((i) => i.id === 'item-b')!.stock).toBe(7);
    expect(merged.items.reduce((sum, i) => sum + i.stock, 0)).toBe(12);
    expect(mergeSyncData(remote, local).merged).toEqual(merged);
  });
});

/* ------------------------------ R07 ------------------------------ */

describe('R07 归档后另一端补货：合并重算库存后解除归档', () => {
  const archivedItem = (): Item =>
    makeItem({
      id: 'item-1',
      stock: 0,
      unitCost: 10,
      deletedAt: T(2, 0),
      updatedAt: T(2, 0),
      lww: '0000000000110:000000:dev-a'
    });

  it('A 归档零库存条目、B 离线入库 5 件（归档之后）：合并后 stock=5 且解除归档，可正常出库', () => {
    const inboundB = makeMovement({
      id: 'mv-in-b',
      itemId: 'item-1',
      delta: 5,
      operationId: 'op-in-b',
      createdAt: T(3, 0),
      unitCost: 10,
      source: 'manual'
    });
    const archived = archivedItem();
    const activeB = makeItem({
      id: 'item-1',
      stock: 5,
      unitCost: 10,
      updatedAt: T(3, 0),
      lww: '0000000000010:000000:dev-b'
    });
    const local = syncData({ items: [archived], movements: [], operations: [] });
    const remote = syncData({
      items: [activeB],
      movements: [inboundB],
      operations: [makeOperation({ id: 'op-in-b', kind: 'inbound', createdAt: T(3, 0) })]
    });

    const ab = mergeSyncData(local, remote);
    const ba = mergeSyncData(remote, local);
    const item = ab.merged.items[0];
    expect(item.stock).toBe(5);
    expect(item.deletedAt).toBeNull();
    expect(isActiveItem(item)).toBe(true);
    expect(item.unitCost).toBe(10);
    expect(ab.merged).toEqual(ba.merged);

    // 正常出库分配可以使用这 5 件库存。
    const plan = planOutbound(ab.merged.items, [{ id: 'req-1', mpn: 'STM32F103C8T6', lcscCode: 'C8734', qty: 5 }]);
    expect(plan.lines[0]).toMatchObject({ status: 'full', fulfilled: 5, shortage: 0 });
    expect(plan.lines[0].allocations[0]).toMatchObject({ itemId: 'item-1', qty: 5 });

    // 幂等；再与归档旧副本合并仍应解除归档（库存仍为正）。
    expect(mergeSyncData(ab.merged, ab.merged).merged.items[0]).toMatchObject({ stock: 5, deletedAt: null });
    const remerge = mergeSyncData(ab.merged, local);
    expect(remerge.merged.items[0]).toMatchObject({ stock: 5, deletedAt: null });
    expect(isActiveItem(remerge.merged.items[0])).toBe(true);
  });

  it('归档时间晚于另一端入库时间（归档端未看到该入库）时同样以重算后的正库存为准解除归档', () => {
    const archived = makeItem({
      id: 'item-1',
      stock: 0,
      unitCost: 10,
      deletedAt: T(4, 0),
      updatedAt: T(4, 0),
      lww: '0000000000200:000000:dev-a'
    });
    const inboundB = makeMovement({
      id: 'mv-in-b',
      itemId: 'item-1',
      delta: 5,
      operationId: 'op-in-b',
      createdAt: T(3, 0),
      unitCost: 10,
      source: 'manual'
    });
    const activeB = makeItem({
      id: 'item-1',
      stock: 5,
      unitCost: 10,
      updatedAt: T(3, 0),
      lww: '0000000000010:000000:dev-b'
    });
    const { merged } = mergeSyncData(
      syncData({ items: [archived], movements: [], operations: [] }),
      syncData({
        items: [activeB],
        movements: [inboundB],
        operations: [makeOperation({ id: 'op-in-b', kind: 'inbound', createdAt: T(3, 0) })]
      })
    );
    expect(merged.items[0]).toMatchObject({ stock: 5, deletedAt: null });
  });

  it('全零库存的归档保持归档：无入库时，以及入库后又全部冲销净库存为 0 时', () => {
    const archived = archivedItem();
    const zeroB = makeItem({
      id: 'item-1',
      stock: 0,
      unitCost: 10,
      updatedAt: T(3, 0),
      lww: '0000000000010:000000:dev-b'
    });
    const emptyMerge = mergeSyncData(
      syncData({ items: [archived], movements: [], operations: [] }),
      syncData({ items: [zeroB], movements: [], operations: [] })
    );
    expect(emptyMerge.merged.items[0].stock).toBe(0);
    expect(emptyMerge.merged.items[0].deletedAt).toBe(T(2, 0));
    expect(isActiveItem(emptyMerge.merged.items[0])).toBe(false);

    // B 入库 5 后又撤销，净库存为 0；两端合并后条目仍保持归档。
    const inboundB = makeMovement({
      id: 'mv-in-b',
      itemId: 'item-1',
      delta: 5,
      operationId: 'op-in-b',
      createdAt: T(3, 0),
      unitCost: 10,
      source: 'manual'
    });
    const reversalB = makeMovement({
      id: 'mv-rev-b',
      itemId: 'item-1',
      delta: -5,
      operationId: 'op-rev-b',
      createdAt: T(3, 30),
      type: 'out',
      unitCost: 10,
      source: 'system',
      isReversal: true,
      reversesOperationId: 'op-in-b'
    });
    const netZero = mergeSyncData(
      syncData({ items: [archived], movements: [], operations: [] }),
      syncData({
        items: [zeroB],
        movements: [inboundB, reversalB],
        operations: [
          makeOperation({ id: 'op-in-b', kind: 'inbound', createdAt: T(3, 0) }),
          makeOperation({
            id: 'op-rev-b',
            kind: 'reversal',
            method: 'undo',
            createdAt: T(3, 30),
            reversesOperationId: 'op-in-b'
          })
        ]
      })
    );
    expect(netZero.merged.items[0].stock).toBe(0);
    expect(netZero.merged.items[0].deletedAt).toBe(T(2, 0));
    expect(isActiveItem(netZero.merged.items[0])).toBe(false);
  });
});

/* ------------------------------ M-5.4 ------------------------------ */

describe('M-5.4 零差额补价重放不覆盖真实采购成本', () => {
  const pricingMovement = (over: Partial<Movement> = {}): Movement =>
    makeMovement({
      id: 'mv-price-adjust',
      itemId: 'item-1',
      delta: 0,
      operationId: 'op-price-adjust',
      type: 'adjust',
      unitCost: 15,
      costBefore: 0,
      source: 'import',
      note: '补全立创阶梯价：原移动均价 ¥0.0000 → ¥15.0000',
      createdAt: T(3, 0),
      ...over
    });

  it('入库 10 元、离线采购 20 元晚到，零差额补价流水时间更晚时：最终均价为真实采购成本，补价不生效', () => {
    const inTen = makeMovement({
      id: 'mv-in-10',
      itemId: 'item-1',
      delta: 10,
      unitCost: 10,
      operationId: 'op-in',
      createdAt: T(1, 0)
    });
    const inTwenty = makeMovement({
      id: 'mv-in-20',
      itemId: 'item-1',
      delta: 5,
      unitCost: 20,
      operationId: 'op-order',
      createdAt: T(2, 0),
      source: 'order'
    });
    // 时间更晚的后台补价（delta:0，source='import'，带 costBefore）不得覆盖真实采购均价。
    const priced = replayStockCost([inTen, inTwenty, pricingMovement()]);
    expect(priced.stock).toBe(15);
    expect(priced.unitCost).toBe(roundCost((10 * 10 + 5 * 20) / 15));
    expect(priced.unitCost).toBeCloseTo(13.333333, 6);
    expect(priced.unitCost).not.toBe(15);

    // “其前/其后”均不得让纯调价混入真实成本：补价在最早、中间、最晚都得到同一真实成本均价。
    for (const at of [T(0, 30), T(1, 30), T(3, 0)]) {
      const replay = replayStockCost([inTen, inTwenty, pricingMovement({ createdAt: at })]);
      expect(replay.stock).toBe(15);
      expect(replay.unitCost).toBe(roundCost((10 * 10 + 5 * 20) / 15));
    }
  });

  it('零成本库存的补价在真实采购之前：补价作为成本基础参与加权，后续补价仍不覆盖真实成本', () => {
    const zeroCostIn = makeMovement({
      id: 'mv-zero-in',
      itemId: 'item-1',
      delta: 5,
      unitCost: 0,
      operationId: 'op-in',
      createdAt: T(1, 0)
    });
    const pricing = makeMovement({
      id: 'mv-price-early',
      itemId: 'item-1',
      delta: 0,
      operationId: 'op-price-early',
      type: 'adjust',
      unitCost: 10,
      costBefore: 0,
      source: 'import',
      note: '补全立创阶梯价：原移动均价 ¥0.0000 → ¥10.0000',
      createdAt: T(2, 0)
    });
    const realIn = makeMovement({
      id: 'mv-real-in',
      itemId: 'item-1',
      delta: 5,
      unitCost: 20,
      operationId: 'op-order',
      createdAt: T(3, 0),
      source: 'order'
    });
    const replay = replayStockCost([zeroCostIn, pricing, realIn]);
    expect(replay.stock).toBe(10);
    // 先补全的 10 元成为零成本库存的成本基础，再与 20 元采购加权：(5×10 + 5×20) / 10 = 15。
    expect(replay.unitCost).toBe(15);
  });

  it('无真实成本时补价照常生效，撤销补价恢复原成本（正常调价场景保留）', () => {
    const zeroCostIn = makeMovement({
      id: 'mv-in-zero',
      itemId: 'item-1',
      delta: 10,
      unitCost: 0,
      operationId: 'op-in',
      createdAt: T(1, 0)
    });
    const pricing = makeMovement({
      id: 'mv-price',
      itemId: 'item-1',
      delta: 0,
      operationId: 'op-price',
      type: 'adjust',
      unitCost: 2.34,
      costBefore: 0,
      source: 'import',
      note: '补全立创阶梯价：原移动均价 ¥0.0000 → ¥2.3400',
      createdAt: T(2, 0)
    });
    const reversal = makeMovement({
      id: 'mv-price-rev',
      itemId: 'item-1',
      delta: 0,
      operationId: 'op-price-rev',
      type: 'adjust',
      unitCost: 0,
      costBefore: 2.34,
      source: 'system',
      note: '冲正：立创价格补全',
      isReversal: true,
      reversesOperationId: 'op-price',
      createdAt: T(3, 0)
    });
    const beforePricing = replayStockCost([zeroCostIn]);
    expect(beforePricing).toEqual({ stock: 10, unitCost: 0, hasMovements: true });
    expect(replayStockCost([zeroCostIn, pricing])).toEqual({ stock: 10, unitCost: 2.34, hasMovements: true });
    // 撤销补价后恢复补价前成本；库存数量始终不变。
    expect(replayStockCost([zeroCostIn, pricing, reversal])).toEqual({ stock: 10, unitCost: 0, hasMovements: true });
    // 输入数组乱序不影响结果（重放始终按 createdAt/id 确定性排序）。
    expect(replayStockCost([pricing, zeroCostIn, reversal])).toEqual({ stock: 10, unitCost: 0, hasMovements: true });
  });

  it('非零差额的正常盘点调价仍生效；随后真实成本存在时补价仍不覆盖', () => {
    const inTen = makeMovement({
      id: 'mv-in-10',
      itemId: 'item-1',
      delta: 10,
      unitCost: 10,
      operationId: 'op-in',
      createdAt: T(1, 0)
    });
    // 盘点盘盈 2 件（delta!==0，成本 20）：正常参与移动加权。
    const countUp = makeMovement({
      id: 'mv-count-up',
      itemId: 'item-1',
      delta: 2,
      unitCost: 20,
      operationId: 'op-count',
      type: 'adjust',
      source: 'count',
      createdAt: T(2, 0)
    });
    const replay = replayStockCost([inTen, countUp, pricingMovement({ createdAt: T(3, 0) })]);
    expect(replay.stock).toBe(12);
    expect(replay.unitCost).toBe(roundCost((10 * 10 + 2 * 20) / 12));
    expect(replay.unitCost).toBeCloseTo(11.666667, 6);

    // 冲正上述盘点调整不影响“真实成本优先”的结论。
    const countRev = makeMovement({
      id: 'mv-count-rev',
      itemId: 'item-1',
      delta: -2,
      unitCost: 20,
      operationId: 'op-count-rev',
      type: 'out',
      source: 'system',
      isReversal: true,
      reversesOperationId: 'op-count',
      createdAt: T(2, 30)
    });
    const afterUndoCount = replayStockCost([inTen, countUp, countRev, pricingMovement({ createdAt: T(3, 0) })]);
    expect(afterUndoCount.stock).toBe(10);
    expect(afterUndoCount.unitCost).toBe(10);
  });

  it('两端合并：一端补价、另一端离线采购，两个合并方向都得到真实成本且幂等', () => {
    const itemPriced = makeItem({
      id: 'item-1',
      stock: 10,
      unitCost: 15,
      lww: '0000000000010:000000:dev-b'
    });
    const inTen = makeMovement({
      id: 'mv-in-10',
      itemId: 'item-1',
      delta: 10,
      unitCost: 10,
      operationId: 'op-in',
      createdAt: T(1, 0)
    });
    const opIn = makeOperation({ id: 'op-in', kind: 'inbound', createdAt: T(1, 0) });
    const local = syncData({
      items: [itemPriced],
      movements: [inTen, pricingMovement({ createdAt: T(3, 0) })],
      operations: [
        opIn,
        makeOperation({
          id: 'op-price-adjust',
          kind: 'adjust',
          method: 'import',
          title: '立创价格补全',
          createdAt: T(3, 0)
        })
      ]
    });
    const orderMovement = makeMovement({
      id: 'mv-order',
      itemId: 'item-1',
      delta: 5,
      unitCost: 20,
      operationId: 'op-order',
      createdAt: T(2, 0),
      source: 'order'
    });
    const remote = syncData({
      items: [makeItem({ id: 'item-1', stock: 15, unitCost: roundCost(200 / 15), lww: '0000000000020:000000:dev-b' })],
      movements: [inTen, orderMovement],
      operations: [opIn, makeOperation({ id: 'op-order', kind: 'inbound', method: 'order', createdAt: T(2, 0) })]
    });

    const ab = mergeSyncData(local, remote);
    const ba = mergeSyncData(remote, local);
    const expected = roundCost((10 * 10 + 5 * 20) / 15);
    expect(ab.merged.items[0]).toMatchObject({ stock: 15, unitCost: expected });
    expect(ba.merged.items[0]).toMatchObject({ stock: 15, unitCost: expected });
    expect(ab.merged).toEqual(ba.merged);
    expect(mergeSyncData(ab.merged, ab.merged).merged).toEqual(ab.merged);

    // 补价被重放忽略后，补价及其冲正的同步不会改变数量或真实成本。
    const pricingReversal = makeMovement({
      id: 'mv-price-rev-merge',
      itemId: 'item-1',
      delta: 0,
      operationId: 'op-price-rev-merge',
      type: 'adjust',
      unitCost: 0,
      costBefore: 15,
      source: 'system',
      note: '冲正：立创价格补全',
      isReversal: true,
      reversesOperationId: 'op-price-adjust',
      createdAt: T(4, 0)
    });
    const withReversal = syncData({
      items: [itemPriced],
      movements: [inTen, orderMovement, pricingMovement(), pricingReversal],
      operations: [
        ...local.operations,
        makeOperation({
          id: 'op-price-rev-merge',
          kind: 'reversal',
          method: 'undo',
          createdAt: T(4, 0),
          reversesOperationId: 'op-price-adjust'
        })
      ]
    });
    const mergedWithReversal = mergeSyncData(withReversal, remote).merged;
    expect(mergedWithReversal.items[0]).toMatchObject({ stock: 15, unitCost: expected });
  });

  it('零成本补价场景经同步合并（补价前/补价后两端）仍得到一致成本；撤销补价后回到 0', () => {
    const zeroItem = makeItem({ id: 'item-1', stock: 10, unitCost: 0 });
    const pricedItem = makeItem({ id: 'item-1', stock: 10, unitCost: 2.34 });
    const inZero = makeMovement({
      id: 'mv-in-zero',
      itemId: 'item-1',
      delta: 10,
      unitCost: 0,
      operationId: 'op-in',
      createdAt: T(1, 0)
    });
    const opIn = makeOperation({ id: 'op-in', kind: 'inbound', createdAt: T(1, 0) });
    const pricing = makeMovement({
      id: 'mv-price',
      itemId: 'item-1',
      delta: 0,
      operationId: 'op-price',
      type: 'adjust',
      unitCost: 2.34,
      costBefore: 0,
      source: 'import',
      note: '补全立创阶梯价：原移动均价 ¥0.0000 → ¥2.3400',
      createdAt: T(2, 0)
    });
    const opPrice = makeOperation({
      id: 'op-price',
      kind: 'adjust',
      method: 'import',
      title: '立创价格补全',
      createdAt: T(2, 0)
    });
    const before = syncData({ items: [zeroItem], movements: [inZero], operations: [opIn] });
    const after = syncData({ items: [pricedItem], movements: [inZero, pricing], operations: [opIn, opPrice] });
    for (const [l, r] of [
      [before, after],
      [after, before]
    ] as const) {
      const { merged } = mergeSyncData(l, r);
      expect(merged.items[0]).toMatchObject({ stock: 10, unitCost: 2.34 });
    }

    const reversal = makeMovement({
      id: 'mv-price-rev',
      itemId: 'item-1',
      delta: 0,
      operationId: 'op-price-rev',
      type: 'adjust',
      unitCost: 0,
      costBefore: 2.34,
      source: 'system',
      note: '冲正：立创价格补全',
      isReversal: true,
      reversesOperationId: 'op-price',
      createdAt: T(3, 0)
    });
    const opRev = makeOperation({
      id: 'op-price-rev',
      kind: 'reversal',
      method: 'undo',
      createdAt: T(3, 0),
      reversesOperationId: 'op-price'
    });
    const undone = syncData({
      items: [zeroItem],
      movements: [inZero, pricing, reversal],
      operations: [opIn, opPrice, opRev]
    });
    expect(mergeSyncData(undone, after).merged.items[0]).toMatchObject({ stock: 10, unitCost: 0 });
    expect(mergeSyncData(after, undone).merged.items[0]).toMatchObject({ stock: 10, unitCost: 0 });
  });
});

/* ------------------------------ M-5.2（与 M-5.4 联动） ------------------------------ */

describe('M-5.2 零库存改价重放：清零后的 delta:0 改价生效，重新入库后真实成本优先', () => {
  const inFive = (over: Partial<Movement> = {}): Movement =>
    makeMovement({
      id: 'mv-in-5',
      itemId: 'item-1',
      delta: 10,
      unitCost: 5,
      operationId: 'op-in',
      source: 'manual',
      createdAt: T(1, 0),
      ...over
    });
  const repriceAtZero = (over: Partial<Movement> = {}): Movement =>
    makeMovement({
      id: 'mv-reprice-zero',
      itemId: 'item-1',
      delta: 0,
      operationId: 'op-reprice',
      type: 'adjust',
      unitCost: 7.5,
      costBefore: 5,
      source: 'import',
      note: '补全立创阶梯价：原移动均价 ¥5.0000 → ¥7.5000',
      createdAt: T(3, 0),
      ...over
    });
  const outAll = (): Movement =>
    makeMovement({
      id: 'mv-out-all',
      itemId: 'item-1',
      delta: -10,
      unitCost: 5,
      operationId: 'op-out',
      type: 'out',
      source: 'quick',
      createdAt: T(2, 0)
    });

  it('入库 10@5 → 出库清零 → delta:0 改价 7.5：重放 unitCost=7.5；两端合并后成本可同步', () => {
    const inTen = inFive();
    const reprice = repriceAtZero();
    const replay = replayStockCost([inTen, outAll(), reprice]);
    expect(replay).toEqual({ stock: 0, unitCost: 7.5, hasMovements: true });

    // 清零前（库存仍为正）的 delta:0 改价不能覆盖在库真实成本；清零后保留最后均价 5。
    const ignoredWhilePositive = replayStockCost([
      inTen,
      repriceAtZero({ id: 'mv-reprice-early', createdAt: T(1, 30) }),
      outAll()
    ]);
    expect(ignoredWhilePositive).toEqual({ stock: 0, unitCost: 5, hasMovements: true });

    // 一端有零库存改价、另一端没有：合并两方向都应为 7.5（M-5.2 成本可同步、可与 M-5.4 共存）。
    const operations: Operation[] = [
      makeOperation({ id: 'op-in', kind: 'inbound', createdAt: T(1, 0) }),
      makeOperation({ id: 'op-out', kind: 'outbound', method: 'quick', createdAt: T(2, 0) }),
      makeOperation({
        id: 'op-reprice',
        kind: 'adjust',
        method: 'import',
        title: '立创价格补全',
        createdAt: T(3, 0)
      })
    ];
    const local = syncData({
      items: [makeItem({ id: 'item-1', stock: 0, unitCost: 5, lww: '0000000000010:000000:dev-a' })],
      movements: [inTen, outAll(), reprice],
      operations
    });
    const remote = syncData({
      items: [makeItem({ id: 'item-1', stock: 0, unitCost: 7.5, lww: '0000000000010:000000:dev-a' })],
      movements: [inTen, outAll()],
      operations: operations.slice(0, 2)
    });
    for (const [l, r] of [
      [local, remote],
      [remote, local]
    ] as const) {
      const { merged } = mergeSyncData(l, r);
      expect(merged.items[0]).toMatchObject({ stock: 0, unitCost: 7.5 });
      expect(replayStockCost(merged.movements)).toEqual({ stock: 0, unitCost: 7.5, hasMovements: true });
    }
    const merged = mergeSyncData(local, remote).merged;
    expect(mergeSyncData(merged, merged).merged).toEqual(merged);
    expect(merged.movements.reduce((sum, m) => sum + m.delta, 0)).toBe(0);
  });

  it('冲正或盘点使库存清零后，delta:0 改价同样生效', () => {
    const inTen = inFive();
    const reversalClears = makeMovement({
      id: 'mv-rev-all',
      itemId: 'item-1',
      delta: -10,
      unitCost: 5,
      operationId: 'op-rev',
      type: 'out',
      source: 'system',
      isReversal: true,
      reversesOperationId: 'op-in',
      createdAt: T(2, 0)
    });
    const countClears = makeMovement({
      id: 'mv-count-zero',
      itemId: 'item-1',
      delta: -10,
      unitCost: 5,
      operationId: 'op-count',
      type: 'adjust',
      source: 'count',
      createdAt: T(2, 0)
    });
    for (const clearing of [reversalClears, countClears]) {
      expect(replayStockCost([inTen, clearing, repriceAtZero()])).toEqual({
        stock: 0,
        unitCost: 7.5,
        hasMovements: true
      });
    }
  });

  it('清零后重新入库 5@6：成本按 6 重置，叠加更晚的 delta:0 补价仍为 6（真实成本优先）', () => {
    const inTen = inFive();
    const repriceZero = repriceAtZero(); // T3：清零后的 7.5 改价
    const reIn = makeMovement({
      id: 'mv-re-in',
      itemId: 'item-1',
      delta: 5,
      unitCost: 6,
      operationId: 'op-re-in',
      source: 'order',
      createdAt: T(4, 0)
    });
    const laterPricing = repriceAtZero({
      id: 'mv-reprice-later',
      operationId: 'op-reprice-later',
      unitCost: 12,
      costBefore: 6,
      createdAt: T(5, 0)
    });

    // 清零、改价 7.5、重新真实入库 5@6、更晚补价 12：新入库按 6 重置，补价不能覆盖真实成本。
    expect(replayStockCost([inTen, outAll(), repriceZero, reIn, laterPricing])).toEqual({
      stock: 5,
      unitCost: 6,
      hasMovements: true
    });
    // 不经清零后的改价，直接重新入库 5@6 再叠加更晚补价：同样为 6。
    expect(replayStockCost([inTen, outAll(), reIn, laterPricing])).toEqual({
      stock: 5,
      unitCost: 6,
      hasMovements: true
    });
    // 清零后仅改价为 7.5、尚未重新入库时展示 7.5；新入库不会与旧改价加权。
    expect(replayStockCost([inTen, outAll(), repriceZero])).toEqual({
      stock: 0,
      unitCost: 7.5,
      hasMovements: true
    });
    // 只保留新入库与补价（更早的归零历史在另一台设备上）时也按真实成本 6。
    expect(replayStockCost([reIn, laterPricing])).toEqual({
      stock: 5,
      unitCost: 6,
      hasMovements: true
    });
  });
});

/* ------------------------------ 真实仓储端到端 ------------------------------ */

const openDbs: LanStockDB[] = [];
let repoSeq = 0;

async function makeRepo(): Promise<InventoryRepository> {
  const db = createDb(`lanstock-review-merge-${Date.now()}-${++repoSeq}`);
  openDbs.push(db);
  const repo = createRepository(db, new AsyncMutex(), {
    resolveSystemIdentity: async () => ({ deviceName: '测试设备', username: '测试员' })
  });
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

describe('真实仓储生成流水经 mergeSyncData 合并（字段兼容验证）', () => {
  it('R05：两端分别 undoOperation 同一出库单（确定性冲正 ID），并集库存 10、仅一套冲正，落库后可继续出库', async () => {
    const repoA = await makeRepo();
    const repoB = await makeRepo();
    const first = await repoA.inbound(
      [{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'A-01', qty: 10, unitCost: 10 }],
      { method: 'manual', actor: 'A', createdAt: T(1, 0) }
    );
    const itemId = first.results[0].item.id;
    await repoB.applyMergedUnlocked(await repoA.loadSyncData());

    const out = await repoA.outbound(
      [{ id: 'req-out', preferredItemId: itemId, qty: 4 }],
      { method: 'quick', actor: 'A', createdAt: T(2, 0) }
    );
    // 让 B 先收到该出库单，再各自离线撤销（看不到对方撤销）。
    await repoB.applyMergedUnlocked(await repoA.loadSyncData());
    await repoA.undoOperation(out.operation.id, { actor: 'A', createdAt: T(3, 0) });
    await repoB.undoOperation(out.operation.id, { actor: 'B', createdAt: T(3, 5) });

    const stateA = await repoA.loadSyncData();
    const stateB = await repoB.loadSyncData();
    // 当前 repository 由原操作/原流水派生确定性冲正 ID：两端离线撤销生成相同 ID，
    // 按 ID 取并集已不会重复回补（原始并集合计 10）。老数据/其它客户端生成不同冲正 ID
    // 的重复回补场景由上方 R05 纯合并用例覆盖（原始并集 14 -> 规范化后 10）。
    const rawUnion = new Map<string, Movement>();
    for (const m of [...stateA.movements, ...stateB.movements]) rawUnion.set(m.id, m);
    const rawBalance = Array.from(rawUnion.values()).reduce((sum, m) => sum + m.delta, 0);
    expect(rawBalance).toBe(10);
    expect(stateA.movements.filter((m) => m.isReversal)).toHaveLength(1);
    expect(stateB.movements.filter((m) => m.isReversal)).toHaveLength(1);
    expect(stateA.movements.find((m) => m.isReversal)!.id).toBe(stateB.movements.find((m) => m.isReversal)!.id);
    expect(stateA.operations.find((o) => o.kind === 'reversal')!.id).toBe(
      stateB.operations.find((o) => o.kind === 'reversal')!.id
    );

    const { merged } = mergeSyncData(stateA, stateB);
    expect(merged.items.find((i) => i.id === itemId)!.stock).toBe(10);
    expect(merged.movements.filter((m) => m.isReversal)).toHaveLength(1);
    expect(merged.operations.filter((o) => o.kind === 'reversal')).toHaveLength(1);
    expect(merged.movements.reduce((sum, m) => sum + m.delta, 0)).toBe(10);
    expect(mergeSyncData(stateB, stateA).merged).toEqual(merged);

    // 合并结果落回本地后，条目仍可正常出库。
    await repoA.applyMergedUnlocked(merged);
    await repoA.outbound([{ id: 'req-after', preferredItemId: itemId, qty: 3 }], { method: 'quick', actor: 'A' });
    expect((await repoA.db.items.get(itemId))!.stock).toBe(7);
  });

  it('R06：两台设备各自用真实 inbound 扫同一个包装 sourceKey，合并后只有一条有效入库、库存合计 10', async () => {
    const repoA = await makeRepo();
    const repoB = await makeRepo();
    const input = {
      lcscCode: 'C25804',
      mpn: 'CL10B104KB8NNNC',
      location: 'B-01',
      batch: 'PACK',
      qty: 10,
      unitCost: 2,
      sourceKey: 'pdi:PACK-001'
    };
    await repoA.inbound([input], { method: 'scan', actor: 'A', createdAt: T(1, 0) });
    await repoB.inbound([input], { method: 'scan', actor: 'B', createdAt: T(1, 5) });

    const stateA = await repoA.loadSyncData();
    const stateB = await repoB.loadSyncData();
    expect(stateA.movements[0]).toMatchObject({ type: 'in', source: 'scan', sourceKey: 'pdi:PACK-001', delta: 10 });
    expect(stateB.movements[0]).toMatchObject({ type: 'in', source: 'scan', sourceKey: 'pdi:PACK-001', delta: 10 });
    // 两台设备离线新建了不同 UUID 的条目。
    expect(stateA.items[0].id).not.toBe(stateB.items[0].id);

    const { merged } = mergeSyncData(stateA, stateB);
    const withKey = merged.movements.filter((m) => m.sourceKey === 'pdi:PACK-001');
    expect(withKey).toHaveLength(1);
    expect(withKey[0].id).toBe(stateB.movements[0].id);
    expect(merged.movements.reduce((sum, m) => sum + m.delta, 0)).toBe(10);
    expect(merged.items.reduce((sum, i) => sum + i.stock, 0)).toBe(10);
    expect(merged.operations.filter((o) => o.kind === 'inbound')).toHaveLength(1);
    // 同自然键的重复条目被归并：只保留 lww 较新的 B 条目（库存 10），A 的旧条目从合并结果中移除。
    expect(merged.items).toHaveLength(1);
    expect(merged.items.find((i) => i.id === stateA.items[0].id)).toBeUndefined();
    expect(merged.items.find((i) => i.id === stateB.items[0].id)).toMatchObject({ stock: 10 });
    expect(mergeSyncData(stateB, stateA).merged).toEqual(merged);
  });

  it('R07：A 对真实零库存条目 archiveItem、B 不知情时真实入库 5 件，合并后 stock=5 且解除归档，落库后可出库', async () => {
    const repoA = await makeRepo();
    const repoB = await makeRepo();
    const first = await repoA.inbound(
      [{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'A-01', qty: 10, unitCost: 10 }],
      { method: 'manual', actor: 'A', createdAt: T(1, 0) }
    );
    const itemId = first.results[0].item.id;
    await repoA.outbound(
      [{ id: 'req-zero', preferredItemId: itemId, qty: 10 }],
      { method: 'quick', actor: 'A', createdAt: T(2, 0) }
    );
    // B 先拿到零库存、未归档的基线；之后 B 未收到归档状态。
    await repoB.applyMergedUnlocked(await repoA.loadSyncData());
    const archived = await repoA.archiveItem(itemId);
    expect(archived.deletedAt).toBeTruthy();
    expect(archived.stock).toBe(0);

    const restocked = await repoB.inbound(
      [{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'A-01', qty: 5, unitCost: 20 }],
      { method: 'manual', actor: 'B', createdAt: T(3, 0) }
    );
    expect(restocked.results[0].item.stock).toBe(5);
    expect(restocked.results[0].item.deletedAt).toBeNull();

    const stateA = await repoA.loadSyncData();
    const stateB = await repoB.loadSyncData();
    const { merged } = mergeSyncData(stateA, stateB);
    const item = merged.items.find((i) => i.id === itemId)!;
    expect(item.stock).toBe(5);
    expect(item.deletedAt).toBeNull();
    expect(isActiveItem(item)).toBe(true);
    const plan = planOutbound(merged.items, [{ id: 'req-plan', preferredItemId: itemId, qty: 5 }]);
    expect(plan.lines[0]).toMatchObject({ status: 'full', fulfilled: 5 });

    await repoA.applyMergedUnlocked(merged);
    const used = await repoA.outbound(
      [{ id: 'req-use', preferredItemId: itemId, qty: 2 }],
      { method: 'quick', actor: 'A' }
    );
    expect(used.operation.kind).toBe('outbound');
    expect((await repoA.db.items.get(itemId))!.stock).toBe(3);
  });

  it('M-5.4：真实 applyCostBasisUpdates 补价与另一端离线真实采购合并后按真实成本重放，落库成本一致', async () => {
    const repoA = await makeRepo();
    const repoB = await makeRepo();
    const first = await repoA.inbound(
      [{ lcscCode: 'C2001', mpn: 'ZERO-COST', location: 'Z-01', qty: 10, unitCost: 0 }],
      { method: 'import', actor: 'A', createdAt: T(1, 0) }
    );
    const itemId = first.results[0].item.id;
    expect(first.results[0].item.unitCost).toBe(0);
    // B 在补价前拿到基线；A 后台补价；B 之后离线真实采购入库 5 件 @20。
    await repoB.applyMergedUnlocked(await repoA.loadSyncData());
    const baseB = await repoB.loadSyncData();
    const priced = await repoA.applyCostBasisUpdates([{ itemId, unitCost: 12 }], {
      actor: 'A',
      createdAt: T(3, 0)
    });
    expect(priced.updated).toBe(1);
    expect(priced.movements[0]).toMatchObject({ delta: 0, unitCost: 12, costBefore: 0, source: 'import' });
    await repoB.inbound(
      [{ lcscCode: 'C2001', mpn: 'ZERO-COST', location: 'Z-01', qty: 5, unitCost: 20 }],
      { method: 'order', actor: 'B', createdAt: T(2, 0) }
    );

    const stateA = await repoA.loadSyncData();
    const stateB = await repoB.loadSyncData();
    // 交易前只有零成本入库 + 补价：补价生效为 12（正常调价场景）。
    const pricingOnly = mergeSyncData(stateA, baseB).merged;
    expect(pricingOnly.items.find((i) => i.id === itemId)).toMatchObject({ stock: 10, unitCost: 12 });

    const { merged } = mergeSyncData(stateA, stateB);
    const expected = roundCost((10 * 0 + 5 * 20) / 15);
    expect(expected).toBe(roundCost(100 / 15));
    const item = merged.items.find((i) => i.id === itemId)!;
    expect(item.stock).toBe(15);
    expect(item.unitCost).toBe(expected);
    expect(item.unitCost).not.toBe(12);
    // 补价流水仍保留在审计流水中（delta:0 不改变库存），只是重放成本时不覆盖真实采购成本。
    expect(merged.movements.some((m) => m.delta === 0 && m.source === 'import' && m.unitCost === 12)).toBe(true);
    expect(merged.movements.reduce((sum, m) => sum + m.delta, 0)).toBe(15);
    expect(mergeSyncData(stateB, stateA).merged).toEqual(merged);

    // 落回本地后，条目成本与合并结果一致（不是 A 本地的 12，也不是 B 本地的 6.666667）。
    await repoA.applyMergedUnlocked(merged);
    const persisted = await repoA.db.items.get(itemId);
    expect(persisted).toMatchObject({ stock: 15, unitCost: expected });
  });
});
