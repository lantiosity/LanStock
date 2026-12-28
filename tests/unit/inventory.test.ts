import { describe, expect, it } from 'vitest';
import type { Item, Operation, OutboundRequirement } from '@/types';
import { applyStockCost, stockValue } from '@/lib/cost';
import { findExistingItem, isOperationReversed, planOutbound, sortFifo, validateOutboundPlan } from '@/lib/inventory';
import { inferCategory } from '@/lib/normalize';

function makeItem(over: Partial<Item> & Pick<Item, 'id'>): Item {
  return {
    lcscCode: '',
    mpn: 'PART',
    brand: '',
    pkg: '0603',
    category: '电阻',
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
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
    lww: '0000000000001:000000:dev',
    ...over
  };
}

describe('移动加权平均成本', () => {
  it('入库按数量加权，出库保持均价，清零后保留均价', () => {
    let sc = applyStockCost(0, 0, 10, 1);
    expect(sc).toEqual({ stock: 10, unitCost: 1 });
    sc = applyStockCost(sc.stock, sc.unitCost, 10, 2);
    expect(sc.stock).toBe(20);
    expect(sc.unitCost).toBeCloseTo(1.5, 6);
    sc = applyStockCost(sc.stock, sc.unitCost, -5, 1.5);
    expect(sc.stock).toBe(15);
    expect(sc.unitCost).toBeCloseTo(1.5, 6);
    sc = applyStockCost(sc.stock, sc.unitCost, -15, 1.5);
    expect(sc.stock).toBe(0);
    expect(sc.unitCost).toBeCloseTo(1.5, 6);
    expect(() => applyStockCost(1, 1, -2, 1)).toThrow();
  });

  it('以非均价成本冲减时修正剩余均价', () => {
    // 20 件均价 1.5；冲减 10 件原入库成本 2 -> 剩余应为 10 件、均价 1
    expect(applyStockCost(20, 1.5, -10, 2)).toEqual({ stock: 10, unitCost: 1 });
    expect(stockValue(10, 0.0123)).toBe(0.12);
  });
});

describe('库存条目匹配', () => {
  const items = [
    makeItem({ id: 'a', lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'A-01', batch: '', stock: 10 }),
    makeItem({ id: 'b', lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'B-02', batch: '', stock: 5 }),
    makeItem({ id: 'c', lcscCode: 'C25804', mpn: 'CL10B104KB8NNNC', location: 'A-01', batch: '', stock: 100 }),
    makeItem({ id: 'd', lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'A-01', batch: 'SO1', stock: 2 }),
    makeItem({ id: 'e', lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'A-01', batch: '', deletedAt: '2026-01-02T00:00:00.000Z' })
  ];

  it('按物料 + 库位 + 批次匹配，忽略归档条目', () => {
    expect(findExistingItem(items, { lcscCode: 'c8734', location: 'A-01', batch: '' })?.id).toBe('a');
    expect(findExistingItem(items, { lcscCode: 'C8734', location: 'B-02' })?.id).toBe('b');
    expect(findExistingItem(items, { lcscCode: 'C8734', location: 'A-01', batch: 'SO1' })?.id).toBe('d');
    expect(findExistingItem(items, { lcscCode: 'C8734', location: 'A-03' })).toBeUndefined();
  });

  it('无编号时按型号匹配，型号相同但编号冲突时不合并', () => {
    expect(findExistingItem(items, { mpn: 'cl10b104kb8nnnc', location: 'A-01' })?.id).toBe('c');
    expect(findExistingItem(items, { lcscCode: 'C99999', mpn: 'CL10B104KB8NNNC', location: 'A-01' })).toBeUndefined();
  });
});

describe('FIFO 出库规划', () => {
  const items = [
    makeItem({ id: 'lot1', lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'A-01', stock: 10, unitCost: 1, createdAt: '2026-01-01T00:00:00.000Z' }),
    makeItem({ id: 'lot2', lcscCode: 'C8734', mpn: 'STM32F103C8T6', location: 'A-02', stock: 8, unitCost: 2, createdAt: '2026-01-02T00:00:00.000Z' }),
    makeItem({ id: 'lot3', lcscCode: 'C25804', mpn: 'CL10B104KB8NNNC', location: 'A-01', stock: 100, unitCost: 0.01, createdAt: '2026-01-01T00:00:00.000Z' }),
    makeItem({ id: 'zero', lcscCode: 'C11111', mpn: 'EMPTY', location: 'A-01', stock: 0, unitCost: 3 }),
    makeItem({ id: 'arch', lcscCode: 'C22222', mpn: 'ARCHIVED', location: 'A-01', stock: 5, deletedAt: '2026-01-03T00:00:00.000Z' })
  ];

  it('多批次按入库时间 FIFO 分配，正确计算缺料与成本', () => {
    const reqs: OutboundRequirement[] = [
      { id: 'r1', lcscCode: 'C8734', qty: 15 },
      { id: 'r2', mpn: 'CL10B104KB8NNNC', qty: 50 },
      { id: 'r3', lcscCode: 'C8734', qty: 5 }
    ];
    const plan = planOutbound(items, reqs);
    expect(plan.lines[0].allocations).toEqual([
      expect.objectContaining({ itemId: 'lot1', qty: 10, unitCost: 1 }),
      expect.objectContaining({ itemId: 'lot2', qty: 5, unitCost: 2 })
    ]);
    expect(plan.lines[0].status).toBe('full');
    expect(plan.lines[1].status).toBe('full');
    // 剩余 3 件，需求 5 件 -> 部分可出
    expect(plan.lines[2].allocations).toEqual([expect.objectContaining({ itemId: 'lot2', qty: 3 })]);
    expect(plan.lines[2].status).toBe('partial');
    expect(plan.lines[2].shortage).toBe(2);
    expect(plan.totalRequested).toBe(70);
    expect(plan.totalFulfilled).toBe(68);
    expect(plan.totalShortage).toBe(2);
    expect(plan.totalCost).toBeCloseTo(10 * 1 + 8 * 2 + 50 * 0.01, 5);
  });

  it('无匹配与全部缺货可区分；归档条目不参与出库', () => {
    const plan = planOutbound(items, [
      { id: 'x', lcscCode: 'C99999', mpn: 'NOPE', qty: 3 },
      { id: 'y', lcscCode: 'C11111', mpn: 'EMPTY', qty: 3 },
      { id: 'z', lcscCode: 'C22222', mpn: 'ARCHIVED', qty: 1 }
    ]);
    expect(plan.lines.map((l) => l.status)).toEqual(['unmatched', 'shortage', 'unmatched']);
    expect(plan.lines.map((l) => l.matchedBy)).toEqual(['none', 'lcsc', 'none']);
    expect(plan.totalFulfilled).toBe(0);
    expect(() => validateOutboundPlan(plan, true)).toThrow(/没有任何明细/);
  });

  it('手动指定批次与部分出库校验', () => {
    const plan = planOutbound(items, [{ id: 'm', preferredItemId: 'lot2', mpn: 'WHATEVER', qty: 9 }]);
    expect(plan.lines[0].matchedBy).toBe('manual');
    expect(plan.lines[0].allocations).toEqual([expect.objectContaining({ itemId: 'lot2', qty: 8 })]);
    expect(plan.lines[0].shortage).toBe(1);
    expect(() => validateOutboundPlan(plan, false)).toThrow(/缺料/);
    expect(() => validateOutboundPlan(plan, true)).not.toThrow();
    expect(planOutbound(items, [{ id: 'p', preferredItemId: 'arch', qty: 1 }]).lines[0].status).toBe('unmatched');
  });

  it('FIFO 排序稳定且不修改原数组', () => {
    const copy = [...items];
    const sorted = sortFifo(copy);
    expect(sorted.map((i) => i.id)).toEqual(['arch', 'lot1', 'lot3', 'zero', 'lot2']);
    expect(copy.map((i) => i.id)).toEqual(items.map((i) => i.id));
  });
});

describe('分类推断与冲正判断', () => {
  it('根据描述、型号、封装推断默认分类，显式分类优先', () => {
    expect(inferCategory({ description: '贴片电阻 10kΩ ±1% 0603' })).toBe('电阻');
    expect(inferCategory({ description: 'MLCC 100nF 50V X7R 0603' })).toBe('电容');
    expect(inferCategory({ description: 'ARM Cortex-M3 单片机 64KB Flash' })).toBe('集成电路');
    expect(inferCategory({ description: 'Type-C 16Pin 连接器' })).toBe('连接器');
    expect(inferCategory({ description: '基于 ARM 的高性能 32 位 MCU，具备 USBFS2.0、CAN 接口，主频 72MHz' })).toBe('集成电路');
    expect(inferCategory({ description: '不带固件 通用型 Wi-Fi + 低功耗蓝牙 MCU 模组' })).toBe('开发板');
    expect(inferCategory({ description: 'Type-C 母 卧贴' })).toBe('连接器');
    expect(inferCategory({ description: '3.3V 1A 低压差线性稳压器' })).toBe('电源');
    expect(inferCategory({ description: '8MHz ±10ppm 20pF 贴片无源晶振' })).toBe('晶振');
    expect(inferCategory({ category: '自定义', description: '电阻' })).toBe('自定义');
    expect(inferCategory({ description: '说不清的东西' })).toBe('其他');
  });

  it('通过冲正单引用判断原单是否已撤销', () => {
    const original = { id: 'op1', kind: 'inbound' } as Operation;
    const rev = { id: 'op2', kind: 'reversal', reversesOperationId: 'op1' } as Operation;
    expect(isOperationReversed(original, [original])).toBe(false);
    expect(isOperationReversed(original, [original, rev])).toBe(true);
  });
});
