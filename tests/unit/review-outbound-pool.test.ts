import { afterEach, describe, expect, it } from 'vitest';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { seedDemoData } from '@/db/demo';
import { AsyncMutex } from '@/lib/lock';
import { planOutboundForPool } from '@/lib/inventory';
import type { InboundInput, Item } from '@/types';

const openDbs: LanStockDB[] = [];
let seq = 0;

function setup(name = 'review-outbound-pool'): InventoryRepository {
  const db = createDb(`lanstock-${name}-${Date.now()}-${++seq}`);
  openDbs.push(db);
  return createRepository(db, new AsyncMutex());
}

function makeItem(over: Partial<Item> & Pick<Item, 'id'>): Item {
  return {
    lcscCode: 'C7420318',
    mpn: '1N4148W',
    brand: '',
    pkg: 'SOD-123',
    category: '开关二极管',
    description: '',
    params: {},
    datasheetUrl: '',
    productUrl: '',
    imageUrl: '',
    supplier: '',
    location: 'A-01',
    batch: '',
    stock: 10,
    minStock: 0,
    unitCost: 1,
    moq: 0,
    notes: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
    lww: '0000000000001:000000:dev',
    ...over,
  };
}

const DEMO_ITEM = makeItem({ id: 'demo-item', stock: 20, unitCost: 2, isDemo: true });
const REAL_ITEM = makeItem({ id: 'real-item', stock: 5, unitCost: 3 });

afterEach(async () => {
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

describe('出库库存池选择（演示 / 真实隔离）', () => {
  it('只有演示库存时选择演示池，演示 BOM/批量清单仍可出库', () => {
    const selection = planOutboundForPool([DEMO_ITEM], [
      { id: 'line-1', lcscCode: 'C7420318', qty: 4 }
    ]);
    expect(selection.error).toBeNull();
    expect(selection.plan).not.toBeNull();
    expect(selection.isDemo).toBe(true);
    expect(selection.plan!.totalFulfilled).toBe(4);
    expect(selection.plan!.lines[0].allocations).toEqual([
      expect.objectContaining({ itemId: 'demo-item', qty: 4 })
    ]);
  });

  it('真实与演示都有库存时优先真实池，绝不混用或占用演示批次', () => {
    const selection = planOutboundForPool([DEMO_ITEM, REAL_ITEM], [
      { id: 'line-1', lcscCode: 'C7420318', qty: 6 }
    ]);
    expect(selection.error).toBeNull();
    expect(selection.isDemo).toBe(false);
    expect(selection.plan!.totalFulfilled).toBe(5);
    expect(selection.plan!.totalShortage).toBe(1);
    expect(selection.plan!.lines[0].allocations).toEqual([
      expect.objectContaining({ itemId: 'real-item', qty: 5 })
    ]);
  });

  it('真实物料与需求不匹配或无库存时回退演示池', () => {
    const unrelatedReal = makeItem({ id: 'unrelated', lcscCode: 'C99999', mpn: 'OTHER', stock: 100 });
    const zeroReal = makeItem({ id: 'zero-real', stock: 0 });
    for (const real of [unrelatedReal, zeroReal]) {
      const selection = planOutboundForPool([DEMO_ITEM, real], [
        { id: 'line-1', lcscCode: 'C7420318', qty: 4 }
      ]);
      expect(selection.error).toBeNull();
      expect(selection.isDemo).toBe(true);
      expect(selection.plan!.lines[0].allocations).toEqual([
        expect.objectContaining({ itemId: 'demo-item', qty: 4 })
      ]);
    }
  });

  it('手动指定演示条目时整单使用演示池，即使真实条目也有同物料库存', () => {
    const selection = planOutboundForPool([DEMO_ITEM, REAL_ITEM], [
      { id: 'line-1', preferredItemId: 'demo-item', qty: 2 },
      { id: 'line-2', lcscCode: 'C7420318', qty: 3 }
    ]);
    expect(selection.error).toBeNull();
    expect(selection.isDemo).toBe(true);
    expect(selection.plan!.lines[0].matchedBy).toBe('manual');
    expect(selection.plan!.lines.map((line) => line.allocations.map((a) => a.itemId))).toEqual([
      ['demo-item'],
      ['demo-item']
    ]);
  });

  it('同一单据手动混选演示与真实条目时拒绝，不静默改成自动匹配', () => {
    const selection = planOutboundForPool([DEMO_ITEM, REAL_ITEM], [
      { id: 'line-1', preferredItemId: 'demo-item', qty: 2 },
      { id: 'line-2', preferredItemId: 'real-item', qty: 3 }
    ]);
    expect(selection.plan).toBeNull();
    expect(selection.error).toMatch(/不能同时包含演示库存与真实库存/);
  });

  it('手动指定已归档或不存在的条目时返回错误而不是回退到其他批次', () => {
    const archived = makeItem({ id: 'archived', deletedAt: '2026-01-02T00:00:00.000Z' });
    const unknown = planOutboundForPool([DEMO_ITEM, archived], [
      { id: 'line-1', preferredItemId: 'missing', qty: 1 }
    ]);
    expect(unknown.plan).toBeNull();
    expect(unknown.error).toMatch(/不存在或已归档/);
    const archivedSelection = planOutboundForPool([DEMO_ITEM, archived], [
      { id: 'line-1', preferredItemId: 'archived', qty: 1 }
    ]);
    expect(archivedSelection.plan).toBeNull();
    expect(archivedSelection.error).toMatch(/不存在或已归档/);
  });

  it('非法需求数量返回错误而非抛出异常', () => {
    const selection = planOutboundForPool([DEMO_ITEM], [{ id: 'line-1', lcscCode: 'C7420318', qty: 0 }]);
    expect(selection.plan).toBeNull();
    expect(selection.error).toMatch(/正整数/);
  });

  it('页面规划与实际仓储执行使用同一库存池：先演示、出现真实库存后只扣真实', async () => {
    const repo = setup('outbound-pool-integration');
    await repo.init();
    await seedDemoData(repo);

    // 仅演示库存：与 BOM/批量出库页面相同，按选择结果传 isDemo: true。
    let selection = planOutboundForPool((await repo.loadAll()).items, [
      { id: 'line-demo', lcscCode: 'C7420318', qty: 2 }
    ]);
    expect(selection.isDemo).toBe(true);
    const demoAllocation = selection.plan!.lines[0].allocations[0];
    const demoItemBefore = (await repo.db.items.get(demoAllocation.itemId))!;
    expect(demoItemBefore.isDemo).toBe(true);
    const demoStockBefore = demoItemBefore.stock;
    const demoOut = await repo.outbound([{ id: 'line-demo', lcscCode: 'C7420318', qty: 2 }], {
      method: 'bom',
      actor: '测试员',
      allowPartial: true,
      isDemo: selection.isDemo
    });
    expect(demoOut.operation.isDemo).toBe(true);
    expect(demoOut.lines[0].allocations).toEqual([expect.objectContaining({ itemId: demoAllocation.itemId, qty: 2 })]);

    // 真实入库同物料后：即使演示仍有库存，页面也必须优先真实池并传 isDemo: false。
    const realInput: InboundInput = {
      lcscCode: 'C7420318',
      mpn: '1N4148W',
      location: 'REAL-01',
      batch: 'REAL-BATCH',
      qty: 5,
      unitCost: 0.03
    };
    const inbound = await repo.inbound([realInput], { method: 'manual', actor: '测试员' });
    const realId = inbound.results[0].item.id;
    expect(inbound.results[0].item.isDemo).toBeUndefined();
    expect(realId).not.toBe(demoAllocation.itemId);

    selection = planOutboundForPool((await repo.loadAll()).items, [
      { id: 'line-real', lcscCode: 'C7420318', qty: 3 }
    ]);
    expect(selection.isDemo).toBe(false);
    expect(selection.plan!.lines[0].allocations).toEqual([expect.objectContaining({ itemId: realId, qty: 3 })]);
    const realOut = await repo.outbound([{ id: 'line-real', lcscCode: 'C7420318', qty: 3 }], {
      method: 'bulk',
      actor: '测试员',
      isDemo: selection.isDemo
    });
    expect(realOut.operation.isDemo).toBeUndefined();
    expect(realOut.lines[0].allocations).toEqual([expect.objectContaining({ itemId: realId, qty: 3 })]);

    // 演示条目只扣了演示出库的 2 件，真实出库没有触碰它。
    const demoAfter = (await repo.db.items.get(demoAllocation.itemId))!;
    expect(demoAfter.stock).toBe(demoStockBefore - 2);
    const realAfter = (await repo.db.items.get(realId))!;
    expect(realAfter.stock).toBe(2);
  });
});
