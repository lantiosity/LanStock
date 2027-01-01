import { afterEach, describe, expect, it } from 'vitest';
import type { Item, Movement, Operation, SyncData } from '@/types';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import { validateSyncData } from '@/lib/sync/crypto';
import { planHistoryCompaction, HistoryCompactionError } from '@/lib/sync/compaction';
import { mergeSyncData, replayStockCost } from '@/lib/sync/merge';
import { normalizeBackupData } from '@/db/repository/backup';
import { shortHash } from '@/lib/utils';
import { syncDataContentSignature } from '@/lib/sync/engine';

const T = (day: number, hour = 0): string => new Date(Date.UTC(2026, 0, day, hour)).toISOString();
const CUTOFF = T(15);
const NOW = new Date(T(31));

function item(id: string, mpn: string, over: Partial<Item> = {}): Item {
  return {
    id,
    lcscCode: '',
    mpn,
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
    createdAt: T(1),
    updatedAt: T(1),
    deletedAt: null,
    lww: `0000000000001:000001:${id}`,
    ...over
  };
}

function op(id: string, kind: Operation['kind'], createdAt: string, method: Operation['method'] = 'manual', over: Partial<Operation> = {}): Operation {
  return { id, kind, method, title: id, ref: '', project: '', actor: '甲', note: '', createdAt, ...over };
}

function mv(
  id: string,
  operationId: string,
  itemId: string,
  type: Movement['type'],
  delta: number,
  unitCost: number,
  createdAt: string,
  over: Partial<Movement> = {}
): Movement {
  return {
    id,
    operationId,
    itemId,
    itemLabel: itemId,
    itemMeta: { mpn: itemId, lcscCode: '', pkg: '', location: 'A-01', batch: '' },
    type,
    delta,
    unitCost,
    project: '',
    createdAt,
    actor: '甲',
    note: '',
    source: 'manual',
    ...over
  };
}

function baseSyncData(): SyncData {
  const items = [
    item('item-a', 'A', { stock: 11, unitCost: 2.909091 }),
    item('item-b', 'B', { stock: 2, unitCost: 7 })
  ];
  const operations: Operation[] = [
    op('op-a-in', 'inbound', T(1)),
    op('op-a-out', 'outbound', T(2), 'quick'),
    op('op-b-in', 'inbound', T(3)),
    op('op-b-out', 'outbound', T(4), 'quick'),
    op('op-a-late', 'inbound', T(20)),
    op('op-b-late', 'inbound', T(21))
  ];
  const movements: Movement[] = [
    mv('m-a-in', 'op-a-in', 'item-a', 'in', 10, 2, T(1)),
    mv('m-a-out', 'op-a-out', 'item-a', 'out', -4, 2, T(2)),
    mv('m-b-in', 'op-b-in', 'item-b', 'in', 5, 10, T(3)),
    mv('m-b-out', 'op-b-out', 'item-b', 'out', -5, 10, T(4)),
    mv('m-a-late', 'op-a-late', 'item-a', 'in', 5, 4, T(20)),
    mv('m-b-late', 'op-b-late', 'item-b', 'in', 2, 7, T(21))
  ];
  return {
    schemaVersion: 1,
    generatedAt: T(1),
    items,
    movements,
    operations,
    devices: [{ id: 'dev-1', name: '测试设备', createdAt: T(1), lastSeenAt: T(1) }],
    itemAliases: {},
    suppressedMovementIds: []
  };
}

function expectReplayEqual(before: SyncData, after: SyncData): void {
  for (const itemRow of before.items) {
    const a = replayStockCost(before.movements.filter((m) => m.itemId === itemRow.id));
    const b = replayStockCost(after.movements.filter((m) => m.itemId === itemRow.id));
    expect({ stock: b.stock, unitCost: b.unitCost }).toEqual({ stock: a.stock, unitCost: a.unitCost });
  }
}

describe('历史流水压缩（期初结转）规划', () => {
  it('结转时间之前的流水为各物料生成期初余额，保留之后流水并清除旧单据', () => {
    const before = baseSyncData();
    const plan = planHistoryCompaction(before, {
      cutoffAt: CUTOFF,
      actor: '测试员',
      now: NOW,
      compactionId: 'compact-a'
    });
    expect(plan.summary).toMatchObject({
      compactedMovements: 4,
      retainedMovements: 2,
      openingMovements: 2,
      removedOperations: 4,
      suppressedMovementIds: 4
    });
    expect(plan.data.movements.map((m) => m.id).sort()).toEqual(
      ['m-a-late', 'm-b-late', ...plan.data.movements.filter((m) => m.isOpening).map((m) => m.id)].sort()
    );
    expect(plan.data.operations.map((o) => o.id)).toContain(plan.compaction.openingOperationId);
    expect(plan.data.operations.some((o) => o.id === 'op-a-in' || o.id === 'op-a-out')).toBe(false);
    expect(plan.data.suppressedMovementIds).toEqual(['m-a-in', 'm-a-out', 'm-b-in', 'm-b-out']);
    expect(plan.compaction.lineage).toEqual(['compact-a']);
    expect(plan.compaction.cutoffAt).toBe(CUTOFF);
    expectReplayEqual(before, plan.data);
    expect(() => validateSyncData(plan.data)).not.toThrow();

    const openings = plan.data.movements.filter((m) => m.isOpening);
    expect(openings.find((m) => m.itemId === 'item-a')).toMatchObject({
      type: 'in',
      delta: 6,
      unitCost: 2,
      operationId: plan.compaction.openingOperationId,
      createdAt: new Date(Date.parse(CUTOFF) - 1).toISOString()
    });
    // 零库存但保留原移动均价：用 delta=0 的调整流水保持成本展示口径。
    expect(openings.find((m) => m.itemId === 'item-b')).toMatchObject({
      type: 'adjust',
      delta: 0,
      unitCost: 10
    });
    const op = plan.data.operations.find((o) => o.id === plan.compaction.openingOperationId);
    expect(op).toMatchObject({ kind: 'adjust', method: 'system', actor: '测试员' });
  });

  it('用压缩后的快照合并旧快照：旧流水与旧单据被清理，库存/成本保持且合并幂等', () => {
    const original = baseSyncData();
    const compacted = planHistoryCompaction(original, {
      cutoffAt: CUTOFF,
      now: NOW,
      compactionId: 'compact-a'
    }).data;
    const merged = mergeSyncData(compacted, original).merged;
    expectReplayEqual(original, merged);
    expect(merged.movements.map((m) => m.id).sort()).toEqual(compacted.movements.map((m) => m.id).sort());
    expect(merged.operations.map((o) => o.id).sort()).toEqual(compacted.operations.map((o) => o.id).sort());
    expect(merged.historyCompaction?.id).toBe('compact-a');

    const mergedAgain = mergeSyncData(compacted, merged).merged;
    expect(mergedAgain.movements.map((m) => m.id).sort()).toEqual(compacted.movements.map((m) => m.id).sort());
    expect(mergedAgain.suppressedMovementIds).toEqual(compacted.suppressedMovementIds);
  });

  it('结转后新产生的业务流水正常累加，但未同步的旧时间流水会阻止合并', () => {
    const original = baseSyncData();
    const compacted = planHistoryCompaction(original, {
      cutoffAt: CUTOFF,
      now: NOW,
      compactionId: 'compact-a'
    }).data;
    const newer: SyncData = {
      ...compacted,
      operations: [...compacted.operations, op('op-new', 'inbound', T(25))],
      movements: [...compacted.movements, mv('m-new', 'op-new', 'item-a', 'in', 3, 5, T(25))]
    };
    const mergedNew = mergeSyncData(compacted, newer).merged;
    expect(replayStockCost(mergedNew.movements.filter((m) => m.itemId === 'item-a'))).toMatchObject({
      stock: 14,
      unitCost: 3.357143
    });

    const oldLate = mv('m-old-late', 'op-old-late', 'item-a', 'in', 1, 2, T(5));
    const stale: SyncData = {
      ...original,
      operations: [...original.operations, op('op-old-late', 'inbound', T(5))],
      movements: [...original.movements, oldLate]
    };
    expect(() => mergeSyncData(compacted, stale)).toThrow(/早于最近结转时间的新流水/);
  });

  it('连续结转携带 lineage，后继压缩在合并时替换前一代并继续保留正确余额', () => {
    const original = baseSyncData();
    const first = planHistoryCompaction(original, {
      cutoffAt: CUTOFF,
      now: NOW,
      compactionId: 'compact-a'
    });
    const second = planHistoryCompaction(first.data, {
      cutoffAt: T(22),
      now: NOW,
      compactionId: 'compact-b'
    });
    expect(second.compaction.lineage).toEqual(['compact-a', 'compact-b']);
    expectReplayEqual(original, second.data);
    expect(mergeSyncData(second.data, first.data).merged.historyCompaction?.id).toBe('compact-b');
    const mergedOld = mergeSyncData(second.data, original).merged;
    expectReplayEqual(original, mergedOld);
    expect(mergedOld.movements.every((m) => m.isOpening)).toBe(true);
    expect(mergedOld.movements).toHaveLength(2);
  });

  it('拒绝两台设备各自独立压缩的历史合并，避免期初余额叠加', () => {
    const original = baseSyncData();
    const sideA = planHistoryCompaction(original, {
      cutoffAt: CUTOFF,
      now: NOW,
      compactionId: 'compact-a'
    }).data;
    const sideB = planHistoryCompaction(original, {
      cutoffAt: CUTOFF,
      now: NOW,
      compactionId: 'compact-b'
    }).data;
    expect(() => mergeSyncData(sideA, sideB)).toThrow(/分别执行了历史流水压缩/);
  });

  it('结转后的离线撤销保留有效冲正与原单引用；跨结转撤销盘点原单被明确拒绝', () => {
    const inboundBase: SyncData = {
      schemaVersion: 1,
      generatedAt: T(1),
      items: [item('item-a', 'A', { stock: 10, unitCost: 2 })],
      operations: [op('op1', 'inbound', T(1))],
      movements: [mv('m1', 'op1', 'item-a', 'in', 10, 2, T(1))],
      devices: [],
      itemAliases: {},
      suppressedMovementIds: []
    };
    const compacted = planHistoryCompaction(inboundBase, {
      cutoffAt: CUTOFF,
      now: NOW,
      compactionId: 'compact-inbound'
    }).data;
    const undoOp = op('undo-op1', 'reversal', T(20), 'undo', { reversesOperationId: 'op1' });
    const undoMove = mv('undo-mv1', 'undo-op1', 'item-a', 'out', -10, 2, T(20), {
      isReversal: true,
      reversesOperationId: 'op1',
      source: 'system'
    });
    const offline: SyncData = {
      ...inboundBase,
      generatedAt: T(20),
      operations: [...inboundBase.operations, undoOp],
      movements: [...inboundBase.movements, undoMove]
    };
    const merged = mergeSyncData(compacted, offline).merged;
    expect(replayStockCost(merged.movements).stock).toBe(0);
    expect(merged.operations.map((operation) => operation.id)).toEqual(
      expect.arrayContaining(['op1', 'undo-op1', compacted.historyCompaction!.openingOperationId])
    );
    expect(merged.suppressedMovementIds).toEqual(expect.arrayContaining(['m1']));
    expect(merged.movements.some((movement) => movement.id === 'undo-mv1')).toBe(true);
    expect(() => validateSyncData(merged)).not.toThrow();
    expect(() =>
      normalizeBackupData({
        items: merged.items,
        movements: merged.movements,
        operations: merged.operations,
        itemAliases: merged.itemAliases,
        suppressedMovementIds: merged.suppressedMovementIds,
        historyCompaction: merged.historyCompaction
      })
    ).not.toThrow();

    const countBase: SyncData = {
      schemaVersion: 1,
      generatedAt: T(1),
      items: [item('item-a', 'A', { stock: 11, unitCost: 2 })],
      operations: [op('op-count', 'adjust', T(1), 'count')],
      movements: [
        mv('m-count', 'op-count', 'item-a', 'adjust', 1, 2, T(1), { stockTarget: 11, source: 'count' })
      ],
      devices: [],
      itemAliases: {},
      suppressedMovementIds: []
    };
    const compactedCount = planHistoryCompaction(countBase, {
      cutoffAt: CUTOFF,
      now: NOW,
      compactionId: 'compact-count'
    }).data;
    const offlineCount: SyncData = {
      ...countBase,
      generatedAt: T(20),
      operations: [
        ...countBase.operations,
        op('undo-count', 'reversal', T(20), 'undo', { reversesOperationId: 'op-count' })
      ],
      movements: [
        ...countBase.movements,
        mv('undo-count-mv', 'undo-count', 'item-a', 'out', -1, 2, T(20), {
          isReversal: true,
          reversesOperationId: 'op-count',
          source: 'system'
        })
      ]
    };
    expect(() => mergeSyncData(compactedCount, offlineCount)).toThrow(/已压缩的盘点或成本调整单据/);
  });

  it('拒绝跨越结转时间的撤销/冲正与同一单据两侧拆分', () => {
    const inboundOp = op('op-in', 'inbound', T(10));
    const reversalOp = op('op-rev', 'reversal', T(20), 'undo', { reversesOperationId: 'op-in' });
    const cross: SyncData = {
      ...baseSyncData(),
      items: [item('item-a', 'A', { stock: 0 })],
      operations: [inboundOp, reversalOp],
      movements: [
        mv('m-in', 'op-in', 'item-a', 'in', 10, 2, T(10)),
        mv('m-rev', 'op-rev', 'item-a', 'out', -10, 2, T(20), {
          isReversal: true,
          reversesOperationId: 'op-in',
          source: 'system'
        })
      ]
    };
    expect(() =>
      planHistoryCompaction(cross, { cutoffAt: CUTOFF, now: NOW, compactionId: 'compact-cross' })
    ).toThrow(HistoryCompactionError);

    const mixed: SyncData = {
      ...baseSyncData(),
      items: [item('item-a', 'A', { stock: 0 })],
      operations: [op('op-mixed', 'inbound', T(10))],
      movements: [
        mv('m-mix-1', 'op-mixed', 'item-a', 'in', 5, 2, T(10)),
        mv('m-mix-2', 'op-mixed', 'item-a', 'out', -5, 2, T(20))
      ]
    };
    expect(() =>
      planHistoryCompaction(mixed, { cutoffAt: CUTOFF, now: NOW, compactionId: 'compact-mixed' })
    ).toThrow(/跨越所选结转时间/);
  });

  it('拒绝演示数据、未来结转时间、倒退结转时间与无可压缩流水', () => {
    const base = baseSyncData();
    const withDemo: SyncData = { ...base, items: [...base.items, item('demo', 'DEMO', { isDemo: true })] };
    expect(() =>
      planHistoryCompaction(withDemo, { cutoffAt: CUTOFF, now: NOW, compactionId: 'compact-demo' })
    ).toThrow(/演示数据/);
    expect(() =>
      planHistoryCompaction(base, { cutoffAt: T(31, 1), now: NOW, compactionId: 'compact-future' })
    ).toThrow(/不能晚于当前时间/);
    expect(() =>
      planHistoryCompaction(base, { cutoffAt: T(1), now: NOW, compactionId: 'compact-empty' })
    ).toThrow(/没有早于/);
    const first = planHistoryCompaction(base, {
      cutoffAt: CUTOFF,
      now: NOW,
      compactionId: 'compact-1'
    });
    expect(() =>
      planHistoryCompaction(first.data, { cutoffAt: CUTOFF, now: NOW, compactionId: 'compact-2' })
    ).toThrow(/必须晚于上次结转时间/);
  });

  it('期初结转标识使用 64 位确定性哈希，并拒绝与已有流水/单据或重复输入冲突', () => {
    const base = baseSyncData();
    const plan = planHistoryCompaction(base, {
      cutoffAt: CUTOFF,
      now: NOW,
      compactionId: 'compact-hash'
    });
    const openings = plan.data.movements.filter((movement) => movement.isOpening);
    expect(plan.compaction.openingOperationId).toMatch(/^opening-op-[0-9a-f]{16}$/);
    expect(openings).toHaveLength(2);
    for (const movement of openings) {
      expect(movement.id).toMatch(/^opening-mv-[0-9a-f]{16}$/);
      expect(movement.operationId).toBe(plan.compaction.openingOperationId);
    }
    expect(new Set(openings.map((movement) => movement.id)).size).toBe(2);

    // 期初流水 ID 与同一结转批次绑定的已有留存流水冲突时必须失败，不能静默覆盖。
    const openingId = openings.find((movement) => movement.itemId === 'item-a')!.id;
    const collisionMovement: SyncData = {
      ...base,
      movements: base.movements.map((movement) => (movement.id === 'm-a-late' ? { ...movement, id: openingId } : movement))
    };
    expect(() =>
      planHistoryCompaction(collisionMovement, { cutoffAt: CUTOFF, now: NOW, compactionId: 'compact-hash' })
    ).toThrow(/期初结转流水标识冲突/);

    const collisionOperation: SyncData = {
      ...base,
      operations: base.operations.map((operation) =>
        operation.id === 'op-a-late' ? { ...operation, id: plan.compaction.openingOperationId } : operation
      ),
      movements: base.movements.map((movement) =>
        movement.operationId === 'op-a-late' ? { ...movement, operationId: plan.compaction.openingOperationId } : movement
      )
    };
    expect(() =>
      planHistoryCompaction(collisionOperation, { cutoffAt: CUTOFF, now: NOW, compactionId: 'compact-hash' })
    ).toThrow(/期初结转单据标识冲突/);

    const duplicateMovement: SyncData = {
      ...base,
      movements: [...base.movements, { ...base.movements[0] }]
    };
    expect(() =>
      planHistoryCompaction(duplicateMovement, { cutoffAt: CUTOFF, now: NOW, compactionId: 'compact-duplicate' })
    ).toThrow(/流水 ID 重复/);
  });

  it('结转前已被 sourceKey 去重的原入库单，在结转后被旧设备撤销时不会扣减期初库存', () => {
    const stockItem = item('item-s', 'SHARED-PART', { stock: 10, unitCost: 10 });
    const opA = op('op-scan-a', 'inbound', T(1), 'scan');
    const opB = op('op-scan-b', 'inbound', T(1, 5), 'scan');
    const mvA = mv('mv-scan-a', 'op-scan-a', 'item-s', 'in', 10, 10, T(1), {
      source: 'scan',
      sourceKey: 'pdi:PACK-1'
    });
    const mvB = mv('mv-scan-b', 'op-scan-b', 'item-s', 'in', 10, 10, T(1, 5), {
      source: 'scan',
      sourceKey: 'pdi:PACK-1'
    });
    const dataA: SyncData = {
      schemaVersion: 1,
      generatedAt: T(2),
      items: [stockItem],
      movements: [mvA],
      operations: [opA],
      devices: [],
      itemAliases: {},
      suppressedMovementIds: []
    };
    const dataB: SyncData = {
      ...dataA,
      movements: [mvB],
      operations: [opB]
    };
    const deduped = mergeSyncData(dataA, dataB).merged;
    expect(deduped.movements.map((movement) => movement.id)).toEqual(['mv-scan-b']);
    expect(deduped.sourceKeySuppressedMovementIds).toEqual(['mv-scan-a']);
    expect(deduped.suppressedMovementIds).toEqual(['mv-scan-a']);

    const compacted = planHistoryCompaction(deduped, {
      cutoffAt: T(5),
      now: NOW,
      compactionId: 'compact-source-key'
    }).data;
    expect(compacted.movements.filter((movement) => movement.isOpening)).toHaveLength(1);
    expect(replayStockCost(compacted.movements).stock).toBe(10);
    expect(compacted.sourceKeySuppressedMovementIds).toEqual(['mv-scan-a']);

    const undoOp = op('op-undo-a', 'reversal', T(6), 'undo', { reversesOperationId: 'op-scan-a' });
    const undoMv = mv('mv-undo-a', 'op-undo-a', 'item-s', 'out', -10, 10, T(6), {
      source: 'system',
      isReversal: true,
      reversesOperationId: 'op-scan-a'
    });
    const oldDeviceUndo: SyncData = {
      schemaVersion: 1,
      generatedAt: T(7),
      items: [stockItem],
      movements: [mvA, undoMv],
      operations: [opA, undoOp],
      devices: []
    };
    const merged = mergeSyncData(compacted, oldDeviceUndo).merged;
    expect(merged.movements.some((movement) => movement.isReversal || movement.id === 'mv-undo-a')).toBe(false);
    expect(merged.items.find((row) => row.id === 'item-s')?.stock).toBe(10);
    expect(replayStockCost(merged.movements).stock).toBe(10);
    expect(merged.suppressedMovementIds).toEqual(expect.arrayContaining(['mv-scan-a', 'mv-undo-a']));
    expect(merged.sourceKeySuppressedMovementIds).toEqual(['mv-scan-a']);
    expect(() => validateSyncData(merged)).not.toThrow();

    // 已清理的旧快照再次传来仍保持同样结果，不会重新引入冲正。
    const again = mergeSyncData(merged, oldDeviceUndo).merged;
    expect(again.items.find((row) => row.id === 'item-s')?.stock).toBe(10);
    expect(again.movements.some((movement) => movement.isReversal || movement.id === 'mv-undo-a')).toBe(false);
  });

  it('多包装入库单仅部分包装被 sourceKey 去重并结转后撤销：只中和被去重包装冲正，保留有效包装扣减', () => {
    const itemS = item('item-pack', 'PACK-PART', { stock: 20, unitCost: 10 });
    const opA = op('op-pack-a', 'inbound', T(1), 'scan');
    const opB = op('op-pack-b', 'inbound', T(1), 'scan');
    const mvB1 = mv('mv-pack-b1', 'op-pack-b', 'item-pack', 'in', 10, 10, T(1), {
      source: 'scan',
      sourceKey: 'pdi:PACK-SAME'
    });
    const mvA = mv('mv-pack-a', 'op-pack-a', 'item-pack', 'in', 10, 10, T(1, 5), {
      source: 'scan',
      sourceKey: 'pdi:PACK-SAME'
    });
    const mvB2 = mv('mv-pack-b2', 'op-pack-b', 'item-pack', 'in', 10, 10, T(1, 10), {
      source: 'scan',
      sourceKey: 'pdi:PACK-OTHER'
    });
    const packageData: SyncData = {
      schemaVersion: 1,
      generatedAt: T(2),
      items: [itemS],
      movements: [mvB1, mvA, mvB2],
      operations: [opB, opA],
      devices: [],
      itemAliases: {},
      suppressedMovementIds: []
    };
    const deduped = mergeSyncData(packageData, packageData).merged;
    expect(deduped.movements.map((movement) => movement.id).sort()).toEqual(['mv-pack-a', 'mv-pack-b2']);
    expect(deduped.sourceKeySuppressedMovementIds).toEqual(['mv-pack-b1']);
    expect(replayStockCost(deduped.movements).stock).toBe(20);

    const compacted = planHistoryCompaction(deduped, {
      cutoffAt: T(5),
      now: NOW,
      compactionId: 'compact-partial-pack'
    }).data;
    expect(replayStockCost(compacted.movements).stock).toBe(20);

    const reversalId = (opId: string, mvId: string) =>
      `undo-mv-${shortHash(`undo-mv|${opId}|${mvId}`)}${shortHash(`undo-mv-v2|${opId}|${mvId}`)}`;
    const undoOp = op('undo-pack-b', 'reversal', T(6), 'undo', { reversesOperationId: 'op-pack-b' });
    const undoB1 = mv(reversalId('op-pack-b', 'mv-pack-b1'), 'undo-pack-b', 'item-pack', 'out', -10, 10, T(6), {
      source: 'system',
      isReversal: true,
      reversesOperationId: 'op-pack-b'
    });
    const undoB2 = mv(reversalId('op-pack-b', 'mv-pack-b2'), 'undo-pack-b', 'item-pack', 'out', -10, 10, T(6), {
      source: 'system',
      isReversal: true,
      reversesOperationId: 'op-pack-b'
    });
    const offlineUndo: SyncData = {
      schemaVersion: 1,
      generatedAt: T(7),
      items: [itemS],
      movements: [mvB1, mvB2, undoB1, undoB2],
      operations: [opB, undoOp],
      devices: []
    };
    const merged = mergeSyncData(compacted, offlineUndo).merged;
    const movementIds = merged.movements.map((movement) => movement.id);
    expect(movementIds).toContain(undoB2.id);
    expect(movementIds).not.toContain(undoB1.id);
    expect(merged.items.find((row) => row.id === 'item-pack')?.stock).toBe(10);
    expect(replayStockCost(merged.movements).stock).toBe(10);
    expect(merged.suppressedMovementIds).toEqual(expect.arrayContaining(['mv-pack-b1', undoB1.id]));
    expect(() => validateSyncData(merged)).not.toThrow();

    const again = mergeSyncData(merged, offlineUndo).merged;
    expect(again.items.find((row) => row.id === 'item-pack')?.stock).toBe(10);
    expect(again.movements.map((movement) => movement.id)).not.toContain(undoB1.id);
  });
});

/* ------------------------------ 仓储持久化 ------------------------------ */

const openDbs: LanStockDB[] = [];
let seq = 0;
async function setupRepo(): Promise<InventoryRepository> {
  const db = createDb(`lanstock-compaction-${Date.now()}-${++seq}`);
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

describe('仓储层历史流水压缩与备份', () => {
  it('在事务内替换流水/单据、保存压缩元数据，并在备份往返与清空后保持正确状态', async () => {
    const repo = await setupRepo();
    const inboundInput = {
      lcscCode: 'C1001',
      mpn: 'COMPACT-1',
      brand: '',
      pkg: '',
      category: '',
      description: '',
      params: {},
      datasheetUrl: '',
      productUrl: '',
      imageUrl: '',
      supplier: '',
      location: 'A-01',
      batch: '',
      qty: 10,
      unitCost: 2,
      minStock: 0,
      moq: 0,
      notes: ''
    };
    const inbound = await repo.inbound([inboundInput], { method: 'manual', actor: '甲', createdAt: T(1) });
    const itemId = inbound.results[0].item.id;
    await repo.outbound([{ id: 'out-1', preferredItemId: itemId, qty: 4 }], {
      method: 'quick',
      actor: '甲',
      createdAt: T(2)
    });
    await repo.inbound(
      [
        {
          ...inboundInput,
          qty: 5,
          unitCost: 4
        }
      ],
      { method: 'manual', actor: '甲', createdAt: T(20) }
    );
    const before = await repo.loadSyncData();
    const expectedReplay = replayStockCost(before.movements);
    expect(before.movements).toHaveLength(3);

    const result = await repo.compactHistory({
      cutoffAt: CUTOFF,
      actor: '测试员',
      now: NOW
    });
    expect(result.compactedMovements).toBe(2);
    expect(result.removedOperations).toBe(2);
    expect(result.openingMovements).toBe(1);
    const after = await repo.loadSyncData();
    expect(after.historyCompaction?.id).toBe(result.compaction.id);
    expect(after.suppressedMovementIds).toEqual(
      expect.arrayContaining(
        before.movements.filter((m) => Date.parse(m.createdAt) < Date.parse(CUTOFF)).map((m) => m.id)
      )
    );
    expect(after.movements).toHaveLength(2);
    expect(after.operations).toHaveLength(2);
    expect(replayStockCost(after.movements)).toEqual(expectedReplay);
    expect((await repo.db.items.get(itemId))?.stock).toBe(11);
    expect(() => validateSyncData(after)).not.toThrow();
    await expect(repo.undoOperation(result.compaction.openingOperationId, { actor: '甲' })).rejects.toThrow(
      /期初结转单据不能撤销/
    );

    const restored = await setupRepo();
    await restored.restoreBackup({
      items: after.items,
      movements: after.movements,
      operations: after.operations,
      itemAliases: after.itemAliases,
      suppressedMovementIds: after.suppressedMovementIds,
      historyCompaction: after.historyCompaction
    });
    const restoredData = await restored.loadSyncData();
    expect(restoredData.historyCompaction).toEqual(after.historyCompaction);
    expect(replayStockCost(restoredData.movements)).toEqual(expectedReplay);

    await repo.clearAllInventory();
    const cleared = await repo.loadSyncData();
    expect(cleared.historyCompaction).toBeUndefined();
    expect(cleared.suppressedMovementIds).toEqual([]);
    expect(cleared.movements).toEqual([]);
  });

  it('备份快照签名不匹配时取消压缩，期间新增的旧时间流水不会被压平丢失', async () => {
    const repo = await setupRepo();
    const base = {
      lcscCode: 'C1002',
      mpn: 'COMPACT-CONCURRENT',
      brand: '',
      pkg: '',
      category: '',
      description: '',
      params: {},
      datasheetUrl: '',
      productUrl: '',
      imageUrl: '',
      supplier: '',
      location: 'A-01',
      batch: '',
      qty: 10,
      unitCost: 2,
      minStock: 0,
      moq: 0,
      notes: ''
    };
    await repo.inbound([base], { method: 'manual', actor: '甲', createdAt: T(1) });
    await repo.inbound([{ ...base, qty: 5, unitCost: 4 }], { method: 'manual', actor: '甲', createdAt: T(20) });
    const exported = await repo.runExclusive(() => repo.loadSyncData());
    const exportedSignature = syncDataContentSignature(exported);
    const beforeCount = exported.movements.length;

    // 备份导出后、压缩开始前，另一路径又写入一条结转时间之前的流水。
    await repo.inbound([{ ...base, qty: 2, unitCost: 3 }], { method: 'manual', actor: '乙', createdAt: T(3) });
    const beforeReject = await repo.loadSyncData();
    await expect(
      repo.compactHistory({
        cutoffAt: CUTOFF,
        actor: '测试员',
        now: NOW,
        expectedSnapshotSignature: exportedSignature
      })
    ).rejects.toThrow(/备份生成后本机数据已发生变化/);
    const afterReject = await repo.loadSyncData();
    expect(afterReject.movements).toHaveLength(beforeReject.movements.length);
    expect(afterReject.movements).toHaveLength(beforeCount + 1);
    expect(afterReject.historyCompaction).toBeUndefined();
    expect(afterReject.items.find((row) => row.mpn === 'COMPACT-CONCURRENT')?.stock).toBe(17);

    const refreshed = await repo.loadSyncData();
    await expect(
      repo.compactHistory({
        cutoffAt: CUTOFF,
        actor: '测试员',
        now: NOW,
        expectedSnapshotSignature: syncDataContentSignature(refreshed)
      })
    ).resolves.toMatchObject({ compactedMovements: 2, openingMovements: 1 });
  });
});
