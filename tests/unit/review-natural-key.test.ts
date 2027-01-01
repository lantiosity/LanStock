import { afterEach, describe, expect, it } from 'vitest';
import type { Item, Movement, Operation, SyncData } from '@/types';
import { emptySyncData, mergeSyncData, replayStockCost } from '@/lib/sync/merge';
import { isActiveItem } from '@/lib/inventory';
import { roundCost } from '@/lib/normalize';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import { normalizeBackupData } from '@/db/repository/backup';
import { validateSyncData } from '@/lib/sync/crypto';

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

/* ------------------------------ 纯合并：离线新建同自然键重复物料 ------------------------------ */

describe('自然键归并：两端离线新建相同自然键的不同 UUID 条目', () => {
  const offlinePair = () => {
    const itemA = makeItem({
      id: 'item-a',
      lww: '0000000000001:000000:dev-a',
      createdAt: T(0),
      updatedAt: T(0),
      datasheetUrl: 'https://example.com/ds.pdf',
      notes: '来自 A 的备注',
      params: { 封装: 'LQFP-48', 内核: 'Cortex-M3' },
      minStock: 5,
      moq: 10
    });
    const itemB = makeItem({
      id: 'item-b',
      lww: '0000000000002:000000:dev-b',
      createdAt: T(2),
      updatedAt: T(3),
      description: '来自 B 的描述',
      category: '',
      pkg: '',
      params: { 封装: 'LQFP-48', 电压: '3.3V' },
      minStock: 0,
      moq: 0
    });
    const mvA = makeMovement({
      id: 'mv-a',
      itemId: 'item-a',
      delta: 10,
      operationId: 'op-a',
      createdAt: T(1, 0),
      unitCost: 10,
      source: 'manual'
    });
    const mvB = makeMovement({
      id: 'mv-b',
      itemId: 'item-b',
      delta: 5,
      operationId: 'op-b',
      createdAt: T(1, 5),
      unitCost: 20,
      source: 'order'
    });
    const local = syncData({
      items: [itemA],
      movements: [mvA],
      operations: [makeOperation({ id: 'op-a', kind: 'inbound', method: 'manual', createdAt: T(1, 0) })]
    });
    const remote = syncData({
      items: [itemB],
      movements: [mvB],
      operations: [makeOperation({ id: 'op-b', kind: 'inbound', method: 'order', createdAt: T(1, 5) })]
    });
    return { local, remote, mvA, mvB };
  };

  it('归并为一个主条目：流水重定向、库存/成本按完整流水重放、字段补齐、单据保留，且双方向一致/幂等/与旧快照再合并收敛', () => {
    const { local, remote } = offlinePair();
    const ab = mergeSyncData(local, remote);
    const ba = mergeSyncData(remote, local);
    expect(ab.merged).toEqual(ba.merged);
    expect(ab.merged.items).toHaveLength(1);

    const item = ab.merged.items[0];
    // 主条目按 lww 较新选 B；B 的空字段由 A 补齐，params 取并集，创建时间取最早、更新时间取最晚。
    expect(item).toMatchObject({
      id: 'item-b',
      lcscCode: 'C8734',
      mpn: 'STM32F103C8T6',
      brand: 'ST',
      pkg: 'LQFP-48',
      category: '集成电路',
      description: '来自 B 的描述',
      notes: '来自 A 的备注',
      datasheetUrl: 'https://example.com/ds.pdf',
      supplier: '立创商城',
      location: 'A-01',
      batch: '',
      minStock: 5,
      moq: 10,
      params: { 封装: 'LQFP-48', 内核: 'Cortex-M3', 电压: '3.3V' },
      createdAt: T(0),
      updatedAt: T(3),
      deletedAt: null
    });
    expect(item.isDemo).toBeUndefined();
    expect(item.lww.startsWith('0000000000002:000000:dev-b')).toBe(true);
    expect(item.lww > '0000000000002:000000:dev-b').toBe(true);

    // 库存与成本由归并后的全部流水重放：10@10 + 5@20。
    const expectedCost = roundCost((10 * 10 + 5 * 20) / 15);
    expect(item.stock).toBe(15);
    expect(item.unitCost).toBe(expectedCost);
    expect(replayStockCost(ab.merged.movements)).toEqual({ stock: 15, unitCost: expectedCost, hasMovements: true });

    // 两条流水都重定向到主条目并更新 itemMeta/itemLabel；两张单据都保留（无重号、无丢单）。
    expect(ab.merged.movements.map((m) => m.id)).toEqual(['mv-a', 'mv-b']);
    for (const m of ab.merged.movements) {
      expect(m.itemId).toBe('item-b');
      expect(m.itemMeta).toEqual({ mpn: 'STM32F103C8T6', lcscCode: 'C8734', pkg: 'LQFP-48', location: 'A-01', batch: '' });
      expect(m.itemLabel).toBe('STM32F103C8T6 · C8734');
    }
    expect(ab.merged.operations.map((o) => o.id)).toEqual(['op-a', 'op-b']);

    // 幂等：自身合并、与仍持有旧重复条目的任一侧快照再合并都收敛。
    expect(mergeSyncData(ab.merged, ab.merged).merged).toEqual(ab.merged);
    expect(mergeSyncData(ab.merged, local).merged).toEqual(ab.merged);
    expect(mergeSyncData(ab.merged, remote).merged).toEqual(ab.merged);
    expect(mergeSyncData(local, ab.merged).merged).toEqual(ab.merged);
  });

  it('主条目确定规则：active 优先于已归档（即使归档方 lww 更新）；双方都归档时有货解除归档、零库存保留最近归档时间', () => {
    const archivedA = makeItem({
      id: 'item-a',
      lww: '0000000000009:000000:dev-a',
      updatedAt: T(3),
      deletedAt: T(3),
      stock: 0
    });
    const activeB = makeItem({
      id: 'item-b',
      lww: '0000000000001:000000:dev-b',
      updatedAt: T(1),
      deletedAt: null,
      stock: 0
    });
    const inB = makeMovement({ id: 'mv-b', itemId: 'item-b', delta: 5, operationId: 'op-b', createdAt: T(1, 0), unitCost: 10 });
    const { merged } = mergeSyncData(
      syncData({ items: [archivedA], operations: [], movements: [] }),
      syncData({
        items: [activeB],
        movements: [inB],
        operations: [makeOperation({ id: 'op-b', kind: 'inbound', createdAt: T(1, 0) })]
      })
    );
    expect(merged.items).toHaveLength(1);
    expect(merged.items[0]).toMatchObject({ id: 'item-b', deletedAt: null, stock: 5 });
    expect(isActiveItem(merged.items[0])).toBe(true);

    // 双方都归档且零库存：保留归档，并取较近一次归档时间；主条目仍按 lww 选主。
    const bothArchived = mergeSyncData(
      syncData({
        items: [makeItem({ id: 'item-x', lww: '0000000000009:000000:dev-x', deletedAt: T(4), updatedAt: T(4) })]
      }),
      syncData({
        items: [makeItem({ id: 'item-y', lww: '0000000000001:000000:dev-y', deletedAt: T(2), updatedAt: T(2) })]
      })
    ).merged;
    expect(bothArchived.items).toHaveLength(1);
    expect(bothArchived.items[0]).toMatchObject({ id: 'item-x', stock: 0, deletedAt: T(4) });
    expect(isActiveItem(bothArchived.items[0])).toBe(false);

    // 双方都归档但归并后流水合计有货：沿用 R07 规则解除归档。
    const archivedWithStock = mergeSyncData(
      syncData({
        items: [makeItem({ id: 'item-m', lww: '0000000000009:000000:dev-m', deletedAt: T(4), updatedAt: T(4) })],
        movements: [makeMovement({ id: 'mv-m', itemId: 'item-m', delta: 5, operationId: 'op-m', createdAt: T(1, 0) })],
        operations: [makeOperation({ id: 'op-m', kind: 'inbound', createdAt: T(1, 0) })]
      }),
      syncData({
        items: [makeItem({ id: 'item-n', lww: '0000000000001:000000:dev-n', deletedAt: T(2), updatedAt: T(2) })],
        movements: [makeMovement({ id: 'mv-n', itemId: 'item-n', delta: 3, operationId: 'op-n', createdAt: T(1, 5) })],
        operations: [makeOperation({ id: 'op-n', kind: 'inbound', createdAt: T(1, 5) })]
      })
    ).merged;
    expect(archivedWithStock.items).toHaveLength(1);
    expect(archivedWithStock.items[0]).toMatchObject({ id: 'item-m', stock: 8, deletedAt: null });
    expect(archivedWithStock.movements.every((m) => m.itemId === 'item-m')).toBe(true);
    expect(isActiveItem(archivedWithStock.items[0])).toBe(true);
  });

  it('lww 相同时按 updatedAt 较新、再按 id 较小确定主条目', () => {
    const sameLww = '0000000000001:000000:dev-same';
    const byUpdated = mergeSyncData(
      syncData({
        items: [makeItem({ id: 'item-a', lww: sameLww, updatedAt: T(1), description: 'A' })],
        movements: [makeMovement({ id: 'mv-a', itemId: 'item-a', delta: 2, operationId: 'op-a', createdAt: T(1, 0) })],
        operations: [makeOperation({ id: 'op-a', kind: 'inbound', createdAt: T(1, 0) })]
      }),
      syncData({
        items: [makeItem({ id: 'item-b', lww: sameLww, updatedAt: T(2), description: 'B' })],
        movements: [makeMovement({ id: 'mv-b', itemId: 'item-b', delta: 3, operationId: 'op-b', createdAt: T(1, 5) })],
        operations: [makeOperation({ id: 'op-b', kind: 'inbound', createdAt: T(1, 5) })]
      })
    ).merged;
    expect(byUpdated.items).toHaveLength(1);
    expect(byUpdated.items[0]).toMatchObject({ id: 'item-b', description: 'B', stock: 5 });
    expect(byUpdated.movements.every((m) => m.itemId === 'item-b')).toBe(true);

    const byId = mergeSyncData(
      syncData({ items: [makeItem({ id: 'item-z', lww: sameLww, updatedAt: T(1) })] }),
      syncData({ items: [makeItem({ id: 'item-a', lww: sameLww, updatedAt: T(1) })] })
    ).merged;
    expect(byId.items).toHaveLength(1);
    expect(byId.items[0].id).toBe('item-a');
  });

  it('规范化自然键：同编号不同型号文本仍归并；不同 isDemo、库位、批次、编号、空键均不合并', () => {
    // 规范化后等价 → 归并。
    const normalized = mergeSyncData(
      syncData({
        items: [makeItem({ id: 'item-1', lcscCode: 'c8734', mpn: ' stm32f103c8t6 ', location: 'A-01  ', batch: ' ' })]
      }),
      syncData({ items: [makeItem({ id: 'item-2', lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'A-01', batch: '' })] })
    ).merged;
    expect(normalized.items).toHaveLength(1);

    // 与单机入库的“编号优先”一致：同一立创编号、同库位/批次，型号文本不同也属于同一物料。
    const sameCodeDifferentMpn = mergeSyncData(
      syncData({
        items: [makeItem({ id: 'item-code-a', lcscCode: 'C8734', mpn: 'C8734' })],
        movements: [makeMovement({ id: 'mv-code-a', itemId: 'item-code-a', delta: 10, operationId: 'op-code-a' })]
      }),
      syncData({
        items: [makeItem({ id: 'item-code-b', lcscCode: 'C8734', mpn: 'STM32F103C8T6' })],
        movements: [makeMovement({ id: 'mv-code-b', itemId: 'item-code-b', delta: 8, operationId: 'op-code-b' })]
      })
    ).merged;
    expect(sameCodeDifferentMpn.items).toHaveLength(1);
    expect(sameCodeDifferentMpn.items[0]).toMatchObject({
      lcscCode: 'C8734',
      mpn: 'STM32F103C8T6',
      stock: 18
    });

    const cases: Array<{ name: string; a: Partial<Item>; b: Partial<Item> }> = [
      { name: '不同库位', a: { location: 'A-01' }, b: { location: 'A-02' } },
      { name: '不同批次', a: { batch: '' }, b: { batch: 'B1' } },
      { name: '不同 lcscCode', a: { lcscCode: 'C8734' }, b: { lcscCode: 'C9999' } },
      { name: '不同 isDemo', a: { isDemo: undefined }, b: { isDemo: true } },
      { name: '空键（lcscCode 与 mpn 均为空）', a: { lcscCode: '', mpn: '' }, b: { lcscCode: '', mpn: '' } }
    ];
    for (const { name, a, b } of cases) {
      const merged = mergeSyncData(
        syncData({
          items: [makeItem({ id: 'item-a', ...a })],
          movements: [makeMovement({ id: 'mv-a', itemId: 'item-a', delta: 2, operationId: 'op-a', createdAt: T(1, 0) })],
          operations: [makeOperation({ id: 'op-a', kind: 'inbound', createdAt: T(1, 0) })]
        }),
        syncData({
          items: [makeItem({ id: 'item-b', ...b })],
          movements: [makeMovement({ id: 'mv-b', itemId: 'item-b', delta: 3, operationId: 'op-b', createdAt: T(1, 5) })],
          operations: [makeOperation({ id: 'op-b', kind: 'inbound', createdAt: T(1, 5) })]
        })
      ).merged;
      expect(merged.items, name).toHaveLength(2);
      expect(merged.items.find((i) => i.id === 'item-a')?.stock, name).toBe(2);
      expect(merged.items.find((i) => i.id === 'item-b')?.stock, name).toBe(3);
      expect(merged.movements.find((m) => m.id === 'mv-a')?.itemId, name).toBe('item-a');
      expect(merged.movements.find((m) => m.id === 'mv-b')?.itemId, name).toBe('item-b');
    }
  });

  it('R06 重复包装去重与自然键归并叠加：保留的最新流水重定向到主条目，被移除条目的旧流水不残留', () => {
    // A 的条目 lww 更高（主条目），但最新扫码流水属于 B 的条目：先按 R06 保留最新流水，再重定向到主条目。
    const itemA = makeItem({ id: 'item-a', lww: '0000000000009:000000:dev-a', pkg: '' });
    const itemB = makeItem({ id: 'item-b', lww: '0000000000001:000000:dev-b' });
    const scanA = makeMovement({
      id: 'mv-scan-a',
      itemId: 'item-a',
      delta: 10,
      operationId: 'op-scan-a',
      createdAt: T(1, 0),
      unitCost: 10,
      source: 'scan',
      sourceKey: 'pdi:PACK-NK'
    });
    const scanB = makeMovement({
      id: 'mv-scan-b',
      itemId: 'item-b',
      delta: 10,
      operationId: 'op-scan-b',
      createdAt: T(1, 5),
      unitCost: 10,
      source: 'scan',
      sourceKey: 'pdi:PACK-NK'
    });
    const local = syncData({
      items: [itemA],
      movements: [scanA],
      operations: [makeOperation({ id: 'op-scan-a', kind: 'inbound', method: 'scan', createdAt: T(1, 0) })]
    });
    const remote = syncData({
      items: [itemB],
      movements: [scanB],
      operations: [makeOperation({ id: 'op-scan-b', kind: 'inbound', method: 'scan', createdAt: T(1, 5) })]
    });

    const ab = mergeSyncData(local, remote);
    expect(ab.merged).toEqual(mergeSyncData(remote, local).merged);
    expect(ab.merged.items).toHaveLength(1);
    expect(ab.merged.items[0]).toMatchObject({ id: 'item-a', stock: 10, unitCost: 10, pkg: 'LQFP-48' });
    expect(ab.merged.movements.map((m) => m.id)).toEqual(['mv-scan-b']);
    expect(ab.merged.movements[0]).toMatchObject({
      itemId: 'item-a',
      itemMeta: { mpn: 'STM32F103C8T6', lcscCode: 'C8734', pkg: 'LQFP-48', location: 'A-01', batch: '' }
    });
    expect(ab.merged.operations.map((o) => o.id)).toEqual(['op-scan-b']);
    expect(ab.merged.movements.reduce((sum, m) => sum + m.delta, 0)).toBe(10);
    expect(mergeSyncData(ab.merged, ab.merged).merged).toEqual(ab.merged);
    expect(mergeSyncData(ab.merged, local).merged).toEqual(ab.merged);
    expect(mergeSyncData(ab.merged, remote).merged).toEqual(ab.merged);
  });

  it('负库存校正基于归并后的完整流水：只生成一条针对主条目的确定性校正', () => {
    const itemA = makeItem({ id: 'item-a', lww: '0000000000002:000000:dev-a' });
    const itemB = makeItem({ id: 'item-b', lww: '0000000000001:000000:dev-b' });
    const local = syncData({
      items: [itemA],
      movements: [makeMovement({ id: 'mv-in-a', itemId: 'item-a', delta: 10, operationId: 'op-in-a', createdAt: T(1, 0) })],
      operations: [makeOperation({ id: 'op-in-a', kind: 'inbound', createdAt: T(1, 0) })]
    });
    const remote = syncData({
      items: [itemB],
      movements: [
        makeMovement({ id: 'mv-in-b', itemId: 'item-b', delta: 4, operationId: 'op-in-b', createdAt: T(1, 5) }),
        makeMovement({
          id: 'mv-out-b',
          itemId: 'item-b',
          delta: -18,
          operationId: 'op-out-b',
          type: 'out',
          createdAt: T(2, 0)
        })
      ],
      operations: [
        makeOperation({ id: 'op-in-b', kind: 'inbound', createdAt: T(1, 5) }),
        makeOperation({ id: 'op-out-b', kind: 'outbound', method: 'quick', createdAt: T(2, 0) })
      ]
    });

    const ab = mergeSyncData(local, remote);
    expect(ab.merged.items).toHaveLength(1);
    expect(ab.merged.items[0]).toMatchObject({ id: 'item-a', stock: 0 });
    expect(ab.merged.items[0].stock).toBeGreaterThanOrEqual(0);
    const fixes = ab.merged.movements.filter((m) => m.id.startsWith('syncfix-mv-'));
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({ itemId: 'item-a', delta: 4, type: 'adjust', source: 'system' });
    expect(ab.merged.movements.filter((m) => m.itemId !== 'item-a')).toHaveLength(0);
    expect(ab.merged.items.filter((i) => i.id === 'item-b')).toHaveLength(0);
    expect(mergeSyncData(remote, local).merged).toEqual(ab.merged);
    expect(mergeSyncData(ab.merged, ab.merged).merged).toEqual(ab.merged);
    expect(ab.stats.corrections).toBe(1);
  });

  it('旧记录缺失/非字符串 lww、时间字段时归并仍确定且不抛错，有效 lww 的新记录优先', () => {
    const legacy = {
      ...makeItem({ id: 'legacy-a', lww: undefined as never, createdAt: undefined as never, updatedAt: 123 as never }),
      mpn: 'LEGACY-DUP',
      lcscCode: '',
      brand: ''
    } as Item;
    const current = makeItem({ id: 'current-b', lww: '0000000000001:000000:dev-b', mpn: 'LEGACY-DUP', lcscCode: '' });
    const merged = mergeSyncData(
      syncData({
        items: [legacy],
        movements: [makeMovement({ id: 'mv-old', itemId: 'legacy-a', delta: 2, operationId: 'op-old', createdAt: undefined as never })],
        operations: [makeOperation({ id: 'op-old', kind: 'inbound', createdAt: undefined as never })]
      }),
      syncData({
        items: [current],
        movements: [makeMovement({ id: 'mv-new', itemId: 'current-b', delta: 5, operationId: 'op-new', createdAt: T(1, 5) })],
        operations: [makeOperation({ id: 'op-new', kind: 'inbound', createdAt: T(1, 5) })]
      })
    ).merged;
    expect(merged.items).toHaveLength(1);
    expect(merged.items[0]).toMatchObject({ id: 'current-b', stock: 7 });
    expect(merged.movements.every((m) => m.itemId === 'current-b')).toBe(true);
    expect(merged.movements.map((m) => m.id).sort()).toEqual(['mv-new', 'mv-old']);
  });
});

/* ------------------------------ 真实仓储端到端 ------------------------------ */

const openDbs: LanStockDB[] = [];
let repoSeq = 0;

async function makeRepo(): Promise<InventoryRepository> {
  const db = createDb(`lanstock-review-natural-key-${Date.now()}-${++repoSeq}`);
  openDbs.push(db);
  const repo = createRepository(db, new AsyncMutex(), {
    resolveSystemIdentity: async () => ({ deviceName: '测试设备', userName: '测试员' })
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

describe('真实仓储：两台设备离线各自入库同自然键物料后合并落库', () => {
  it('手动/订单入库各建不同 UUID 条目：合并后仅剩 1 个活跃物料，库存/成本/流水/单据正确，清理本机重复条目且不删设备', async () => {
    const repoA = await makeRepo();
    const repoB = await makeRepo();

    const inA = await repoA.inbound(
      [{ lcscCode: 'C10001', mpn: 'SHARED-MPN', location: 'A-01', batch: 'B1', qty: 10, unitCost: 10 }],
      { method: 'manual', actor: 'A', createdAt: T(1, 0) }
    );
    const inB = await repoB.inbound(
      [{ lcscCode: 'C10001', mpn: 'SHARED-MPN', location: 'A-01', batch: 'B1', qty: 6, unitCost: 20 }],
      { method: 'order', actor: 'B', createdAt: T(1, 5) }
    );
    const itemA = inA.results[0].item.id;
    const itemB = inB.results[0].item.id;
    expect(itemA).not.toBe(itemB);
    const outB = await repoB.outbound([{ id: 'req-out', preferredItemId: itemB, qty: 2 }], {
      method: 'quick',
      actor: 'B',
      createdAt: T(2, 0)
    });

    const stateA = await repoA.loadSyncData();
    const stateB = await repoB.loadSyncData();
    const deviceA = (await repoA.getSettings()).deviceId;
    const deviceB = (await repoB.getSettings()).deviceId;

    const ab = mergeSyncData(stateA, stateB);
    const ba = mergeSyncData(stateB, stateA);
    expect(ab.merged).toEqual(ba.merged);
    expect(ab.merged.items).toHaveLength(1);

    const mergedItem = ab.merged.items[0];
    const item = mergedItem.id === itemB ? itemB : itemA;
    // HLC 由 createdAt 决定：B 的条目创建更晚，成为主条目；A 的较早条目被归并移除。
    expect(item).toBe(itemB);
    expect(mergedItem).toMatchObject({
      id: itemB,
      lcscCode: 'C10001',
      mpn: 'SHARED-MPN',
      location: 'A-01',
      batch: 'B1',
      createdAt: T(1, 0),
      updatedAt: T(1, 5),
      deletedAt: null
    });

    expect(ab.merged.movements.map((m) => m.id).sort()).toEqual(
      [stateA.movements[0].id, stateB.movements.find((m) => m.delta > 0)!.id, stateB.movements.find((m) => m.delta < 0)!.id].sort()
    );
    expect(ab.merged.movements).toHaveLength(3);
    for (const m of ab.merged.movements) {
      expect(m.itemId).toBe(itemB);
      expect(m.itemMeta).toMatchObject({ mpn: 'SHARED-MPN', lcscCode: 'C10001', location: 'A-01', batch: 'B1' });
    }
    expect(ab.merged.movements.some((m) => m.itemId === itemA)).toBe(false);
    expect(ab.merged.operations.map((o) => o.kind).sort()).toEqual(['inbound', 'inbound', 'outbound']);
    expect(ab.merged.operations.some((o) => o.id === outB.operation.id)).toBe(true);

    // 合并后库存 10 + 6 - 2 = 14；成本按合并流水重放（A 10@10 → B 6@20 → 出库 2@20）。
    expect(mergedItem.stock).toBe(14);
    const expectedCost = roundCost((10 * 10 + 6 * 20 - 2 * 20) / 14);
    expect(expectedCost).toBe(roundCost(180 / 14));
    expect(mergedItem.unitCost).toBe(expectedCost);
    expect(replayStockCost(ab.merged.movements)).toEqual({ stock: 14, unitCost: expectedCost, hasMovements: true });

    // 落库到 A：本机旧的 itemA 被删除，只保留主条目与重定向后的流水/单据；设备记录保留。
    await repoA.runExclusive(() => repoA.applyMergedUnlocked(ab.merged));
    const persistedItems = await repoA.db.items.toArray();
    expect(persistedItems).toHaveLength(1);
    expect(persistedItems[0]).toMatchObject({ id: itemB, stock: 14, unitCost: expectedCost, deletedAt: null });
    expect(await repoA.db.items.get(itemA)).toBeUndefined();
    const persistedMovements = await repoA.db.movements.toArray();
    expect(persistedMovements).toHaveLength(3);
    expect(persistedMovements.every((m) => m.itemId === itemB)).toBe(true);
    expect(await repoA.db.operations.count()).toBe(3);
    expect(await repoA.db.devices.get(deviceA)).toBeTruthy();
    expect(await repoA.db.devices.get(deviceB)).toBeTruthy();

    // 再次读取后与旧快照再合并收敛；自合并幂等。
    const afterA = await repoA.loadSyncData();
    expect(mergeSyncData(afterA, afterA).merged).toEqual(afterA);
    for (const stale of [stateA, stateB]) {
      const remerged = mergeSyncData(afterA, stale).merged;
      expect(remerged.items).toEqual(afterA.items);
      expect(remerged.movements.sort((x, y) => x.id.localeCompare(y.id))).toEqual(
        afterA.movements.slice().sort((x, y) => x.id.localeCompare(y.id))
      );
      expect(remerged.operations.sort((x, y) => x.id.localeCompare(y.id))).toEqual(
        afterA.operations.slice().sort((x, y) => x.id.localeCompare(y.id))
      );
      expect(remerged.items[0]).toMatchObject({ id: itemB, stock: 14, unitCost: expectedCost, deletedAt: null });
    }
  });

  it('不同类型物料（不同库位/批次/演示标记）不被自然键归并，合并后各自保留独立条目与库存', async () => {
    const repoA = await makeRepo();
    const repoB = await makeRepo();
    const base = { lcscCode: 'C20002', mpn: 'MULTI-KEY', qty: 4, unitCost: 5 };
    const a1 = await repoA.inbound([{ ...base, location: 'L-01', batch: '' }], {
      method: 'manual',
      actor: 'A',
      createdAt: T(1, 0)
    });
    const a2 = await repoA.inbound([{ ...base, location: 'L-02', batch: '' }], {
      method: 'manual',
      actor: 'A',
      createdAt: T(1, 1)
    });
    const a3 = await repoA.inbound([{ ...base, location: 'L-01', batch: 'B-1' }], {
      method: 'manual',
      actor: 'A',
      createdAt: T(1, 2)
    });
    const a4 = await repoA.inbound([{ ...base, location: 'L-01', batch: '', qty: 2 }], {
      method: 'manual',
      actor: 'A',
      createdAt: T(1, 3),
      isDemo: true
    });
    const b1 = await repoB.inbound([{ ...base, location: 'L-01', batch: '', qty: 6 }], {
      method: 'manual',
      actor: 'B',
      createdAt: T(1, 5)
    });
    const { merged } = mergeSyncData(await repoA.loadSyncData(), await repoB.loadSyncData());
    // 仅真实 (C20002, MULTI-KEY, L-01, '') 两台设备重复：归并成一条；其余 3 类自然键各自保留。
    expect(merged.items).toHaveLength(4);
    expect(merged.items.filter((i) => !i.isDemo && i.location === 'L-01' && i.batch === '')).toHaveLength(1);
    expect(merged.items.find((i) => !i.isDemo && i.location === 'L-01' && i.batch === '')!.stock).toBe(10);
    expect(merged.items.find((i) => !i.isDemo && i.location === 'L-02')!.stock).toBe(4);
    expect(merged.items.find((i) => !i.isDemo && i.batch === 'B-1')!.stock).toBe(4);
    expect(merged.items.find((i) => i.isDemo)!.stock).toBe(2);
    const survivingReal = merged.items.find((i) => !i.isDemo && i.location === 'L-01' && i.batch === '')!.id;
    expect(survivingReal).toBe(b1.results[0].item.id);
    expect(merged.items.some((i) => i.id === a1.results[0].item.id)).toBe(false);
    expect(merged.items.some((i) => i.id === a2.results[0].item.id)).toBe(true);
    expect(merged.items.some((i) => i.id === a3.results[0].item.id)).toBe(true);
    expect(merged.items.some((i) => i.id === a4.results[0].item.id)).toBe(true);
    expect(merged.movements.filter((m) => m.itemId === survivingReal)).toHaveLength(2);
    expect(merged.movements.every((m) => merged.items.some((i) => i.id === m.itemId))).toBe(true);
  });

  it('归档重建的生存区间不满足传递性时，A/C 归并、B 独立保留', () => {
    // A 生存 [T1,T2]，C 生存 [T1,T5] 重叠；B 在 T3 重建（生存 [T3,∞)）。
    // A 与 B 不重叠，因此不能因 A-C、C-B 相连就把 A/B 合并成同一条。
    const archivedA = makeItem({
      id: 'item-a',
      createdAt: T(1),
      updatedAt: T(2),
      deletedAt: T(2),
      lww: '0000000000001:000000:dev-a'
    });
    const rebuiltB = makeItem({
      id: 'item-b',
      createdAt: T(3),
      updatedAt: T(3),
      deletedAt: null,
      lww: '0000000000003:000000:dev-b'
    });
    const archivedC = makeItem({
      id: 'item-c',
      createdAt: T(1),
      updatedAt: T(5),
      deletedAt: T(5),
      lww: '0000000000009:000000:dev-c'
    });
    const left = syncData({ items: [archivedA, archivedC] });
    const right = syncData({ items: [rebuiltB] });
    const merged = mergeSyncData(left, right).merged;
    expect(merged.items).toHaveLength(2);
    const active = merged.items.find((row) => row.id === 'item-b');
    expect(active).toMatchObject({ deletedAt: null, createdAt: T(3), updatedAt: T(3) });
    const archived = merged.items.find((row) => row.id === 'item-c');
    expect(archived).toMatchObject({ deletedAt: T(5), createdAt: T(1) });
    expect(merged.items.some((row) => row.id === 'item-a')).toBe(false);
    expect(isActiveItem(active!)).toBe(true);
    expect(isActiveItem(archived!)).toBe(false);
    expect(archived!.naturalKeyHistory).toEqual([
      { id: 'item-a', createdAt: T(1), deletedAt: T(2) },
      { id: 'item-c', createdAt: T(1), deletedAt: T(5) }
    ]);
    expect(() => validateSyncData(merged)).not.toThrow();
    const restored = normalizeBackupData({
      items: merged.items,
      movements: merged.movements,
      operations: merged.operations
    });
    expect(restored.items.find((row) => row.id === 'item-c')?.naturalKeyHistory).toEqual(
      archived!.naturalKeyHistory
    );

    // 交换合并方向结果一致；再次合并仍保持两条。
    const reversed = mergeSyncData(right, left).merged;
    expect(reversed.items).toEqual(merged.items);
    expect(mergeSyncData(merged, merged).merged.items).toEqual(merged.items);
  });

  it('别名折叠采纳更晚 lww 修改时仍保留 canonical.naturalKeyHistory，避免旧归档与重建条目再次误合并', () => {
    const canonical = makeItem({
      id: 'item-c',
      createdAt: T(1),
      updatedAt: T(5),
      deletedAt: T(5),
      lww: '0000000000005:000000:dev-c',
      naturalKeyHistory: [
        { id: 'item-a', createdAt: T(1), deletedAt: T(2) },
        { id: 'item-c', createdAt: T(1), deletedAt: T(5) }
      ]
    });
    const aliasExtra = makeItem({
      id: 'item-extra',
      createdAt: T(1),
      updatedAt: T(8),
      deletedAt: null,
      lww: '0000000000008:000000:dev-extra',
      notes: '离线旧别名上的较新修改'
    });
    const local = syncData({ items: [canonical] });
    const remote: SyncData = {
      ...syncData({ items: [aliasExtra] }),
      itemAliases: { 'item-extra': 'item-c' }
    };
    const folded = mergeSyncData(local, remote).merged;
    expect(folded.items).toHaveLength(1);
    const survivor = folded.items[0];
    expect(survivor).toMatchObject({
      id: 'item-c',
      deletedAt: T(5),
      lww: '0000000000008:000000:dev-extra~merged',
      notes: '离线旧别名上的较新修改'
    });
    expect(survivor.naturalKeyHistory).toEqual(canonical.naturalKeyHistory);

    // B 在 [T3,∞) 活跃：与 C 重叠但与历史成员 A 不重叠，必须继续独立保留为第二条。
    const rebuilt = makeItem({
      id: 'item-b',
      createdAt: T(3),
      updatedAt: T(3),
      deletedAt: null,
      lww: '0000000000003:000000:dev-b'
    });
    const merged = mergeSyncData(folded, syncData({ items: [rebuilt] })).merged;
    expect(merged.items).toHaveLength(2);
    expect(merged.items.map((item) => item.id).sort()).toEqual(['item-b', 'item-c']);
  });
});
