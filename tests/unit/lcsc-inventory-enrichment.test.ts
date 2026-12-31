import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LcscProduct } from '@shared/contracts';
import type { Item } from '@/types';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import {
  enrichInventoryLcscInfo,
  findLcscEnrichmentCandidates,
  missingLcscFields,
  summarizeLcscEnrichment
} from '@/lib/lcsc-inventory-enrichment';

let seq = 0;
const openDbs: LanStockDB[] = [];

async function setupRepo(): Promise<InventoryRepository> {
  const db = createDb(`lanstock-inventory-enrichment-test-${Date.now()}-${++seq}`);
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

function makeProduct(over: Partial<LcscProduct> = {}): LcscProduct {
  return {
    lcscCode: 'C7593',
    mpn: 'NE555DR',
    brand: 'TI(德州仪器)',
    pkg: 'SOIC-8',
    category: '555定时器/计时器',
    description: '精密定时器 NE555，4.5V~16V',
    stock: 120,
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
    imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/ne555.jpg',
    datasheetUrl: 'https://datasheet.example/ne555.pdf',
    params: { 工作电压: '4.5V~16V', 输出电流: '200mA' },
    isMro: false,
    supplier: '立创商城',
    minPackageQty: 1,
    minPackageUnit: '个',
    ...over
  };
}

function makeItem(over: Partial<Item> = {}): Item {
  return {
    id: 'item-1',
    lcscCode: 'C7593',
    mpn: 'NE555DR',
    brand: 'TI(德州仪器)',
    pkg: 'SOIC-8',
    category: '555定时器/计时器',
    description: '精密定时器',
    params: { 工作电压: '4.5V~16V', 输出电流: '200mA' },
    datasheetUrl: 'https://datasheet.example/ne555.pdf',
    productUrl: 'https://item.szlcsc.com/8070.html',
    imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/ne555.jpg',
    iconMode: 'auto',
    supplier: '立创商城',
    location: 'A-01',
    batch: 'B1',
    stock: 10,
    minStock: 2,
    unitCost: 0,
    moq: 1,
    notes: '首批备注',
    createdAt: '2026-12-29T01:00:00.000Z',
    updatedAt: '2026-12-29T02:00:00.000Z',
    deletedAt: null,
    lww: '000000000000002',
    ...over
  };
}

describe('库存立创信息补全：字段缺失与候选统计', () => {
  it('识别缺失字段、旧版粗分类，并跳过演示、归档与无编号条目', () => {
    const complete = makeItem();
    expect(missingLcscFields(complete)).toEqual([]);

    const coarse = makeItem({ id: 'coarse', category: '集成电路' });
    expect(missingLcscFields(coarse)).toEqual(['分类']);
    const empty = makeItem({
      id: 'empty',
      imageUrl: '',
      params: {},
      brand: '',
      pkg: '',
      description: '',
      datasheetUrl: '',
      productUrl: '',
      supplier: ''
    });
    expect(missingLcscFields(empty)).toEqual(['主图', '参数', '品牌', '封装', '描述', '数据手册', '商品链接', '供应商']);

    const items: Item[] = [
      complete,
      coarse,
      makeItem({ id: 'demo', isDemo: true, imageUrl: '', params: {} }),
      makeItem({ id: 'archived', deletedAt: '2026-12-29T03:00:00.000Z', imageUrl: '' }),
      makeItem({ id: 'no-code', lcscCode: '', imageUrl: '' }),
      makeItem({ id: 'zero', unitCost: 0 }),
      makeItem({ id: 'nonzero', unitCost: 3.2 })
    ];
    expect(findLcscEnrichmentCandidates(items).map((i) => i.id)).toEqual(['coarse']);
    expect(summarizeLcscEnrichment(items)).toEqual({
      codeItems: 4,
      toComplete: 1,
      zeroPrice: 3,
      nonzeroPrice: 1
    });
  });
});

describe('库存立创信息补全：资料与零价格阶梯价', () => {
  it('补全缺失资料、保留已有参数与备注、按各条目库存数量补零价格并跳过已有非 0 单价', async () => {
    const repo = await setupRepo();
    const inbound = await repo.inbound(
      [
        {
          lcscCode: 'C7593',
          mpn: 'NE555DR',
          brand: '',
          pkg: '',
          category: '',
          description: '',
          params: {},
          datasheetUrl: '',
          productUrl: '',
          imageUrl: '',
          supplier: '',
          location: 'E-01',
          batch: 'ZERO',
          qty: 10,
          unitCost: 0,
          minStock: 0,
          notes: '零价格条目'
        },
        {
          lcscCode: 'C8734',
          mpn: 'STM32F103C8T6',
          brand: '手工品牌',
          pkg: 'LQFP-48',
          category: '集成电路',
          description: '手工描述',
          params: { 工作电压: '3.3V 手工', 备注: '自定义参数' },
          datasheetUrl: '',
          productUrl: '',
          imageUrl: '',
          supplier: '',
          location: 'E-02',
          batch: 'ZERO-2',
          qty: 50,
          unitCost: 0,
          minStock: 0,
          notes: '不得覆盖的备注'
        },
        {
          lcscCode: 'C1001',
          mpn: 'KEEP-PRICE',
          brand: '已有品牌',
          pkg: 'SOP-8',
          category: '555定时器/计时器',
          description: '已有描述',
          params: { 已有参数: '1' },
          datasheetUrl: '',
          productUrl: '',
          imageUrl: '',
          supplier: '',
          location: 'E-03',
          batch: 'KEEP',
          qty: 5,
          unitCost: 4.5,
          minStock: 0,
          notes: '价格不补'
        }
      ],
      { method: 'manual', actor: '测试员', title: '初始库存', createdAt: '2026-12-29T01:00:00.000Z' }
    );
    const demoInbound = await repo.inbound(
      [{ lcscCode: 'C9999', mpn: 'DEMO-PART', qty: 3, unitCost: 0, location: 'D-01' }],
      { method: 'manual', actor: '测试员', isDemo: true, createdAt: '2026-12-29T01:01:00.000Z' }
    );
    const archivedInbound = await repo.inbound(
      [
        {
          lcscCode: 'C8888',
          mpn: 'ARCHIVED-PART',
          qty: 1,
          unitCost: 0,
          location: 'D-02',
          brand: '',
          description: ''
        }
      ],
      { method: 'manual', actor: '测试员', createdAt: '2026-12-29T01:02:00.000Z' }
    );
    await repo.adjustStock(archivedInbound.results[0].item.id, 0, { actor: '测试员' });
    await repo.archiveItem(archivedInbound.results[0].item.id);
    const noCode = await repo.inbound(
      [{ lcscCode: '', mpn: 'NO-CODE', qty: 2, unitCost: 0, location: 'D-03' }],
      { method: 'manual', actor: '测试员', createdAt: '2026-12-29T01:03:00.000Z' }
    );

    const [zeroNe555, zeroStm, keepPrice] = inbound.results.map((r) => r.item);
    const demo = demoInbound.results[0].item;
    const archived = archivedInbound.results[0].item;
    const noCodeItem = noCode.results[0].item;
    const before = await repo.loadAll();

    const products: Record<string, LcscProduct> = {
      C7593: makeProduct(),
      C8734: makeProduct({
        lcscCode: 'C8734',
        mpn: 'STM32F103C8T6',
        brand: 'ST(意法半导体)',
        pkg: 'LQFP-48',
        category: '微控制器(MCU)',
        description: '主流增强型 ARM Cortex-M3 MCU',
        productUrl: 'https://item.szlcsc.com/7454.html',
        imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/stm32.jpg',
        datasheetUrl: 'https://datasheet.example/stm32.pdf',
        params: { 工作电压: '2.0V~3.6V', 内核: 'Cortex-M3', 备注: '立创备注' },
        priceTiers: [
          { start: 1, end: 9, price: 9.5 },
          { start: 10, end: 99, price: 8.2 },
          { start: 100, end: -1, price: 7.8 }
        ]
      }),
      C1001: makeProduct({
        lcscCode: 'C1001',
        mpn: 'KEEP-PRICE',
        category: '555定时器/计时器',
        imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/keep.jpg',
        datasheetUrl: 'https://datasheet.example/keep.pdf'
      })
    };
    const detailLookup = vi.fn(async (target: { lcscCode?: string }) => {
      return products[target.lcscCode ?? ''] ?? null;
    });
    const priceLookup = vi.fn(async (code: string) => {
      if (code === 'C7593') return products.C7593;
      if (code === 'C8734') return products.C8734;
      return null;
    });

    const result = await enrichInventoryLcscInfo({
      repository: repo,
      items: before.items,
      importPrice: true,
      actor: '测试员',
      detailLookup,
      priceLookup,
      priceSleep: async () => {},
      priceNow: () => 0
    });

    expect(result).toMatchObject({
      metadataCandidates: 3,
      metadataUpdated: 3,
      metadataMissing: 0,
      priceCandidates: 2,
      priceUpdated: 2,
      priceMissing: 0,
      priceSkippedExisting: 1,
      stopped: false
    });
    expect([...result.attemptedItemIds].sort()).toEqual(
      [zeroNe555.id, zeroStm.id, keepPrice.id].sort()
    );
    expect(detailLookup.mock.calls.map(([target]) => target.lcscCode).sort()).toEqual(['C1001', 'C7593', 'C8734']);
    expect(priceLookup.mock.calls.map(([code]) => code).sort()).toEqual(['C7593', 'C8734']);

    const after = await repo.loadAll();
    const byId = new Map(after.items.map((item) => [item.id, item]));
    const ne555 = byId.get(zeroNe555.id)!;
    expect(ne555).toMatchObject({
      brand: 'TI(德州仪器)',
      pkg: 'SOIC-8',
      category: '555定时器/计时器',
      description: '精密定时器 NE555，4.5V~16V',
      imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/ne555.jpg',
      datasheetUrl: 'https://datasheet.example/ne555.pdf',
      productUrl: 'https://item.szlcsc.com/8070.html',
      params: { 工作电压: '4.5V~16V', 输出电流: '200mA' },
      stock: 10,
      unitCost: 0.38,
      notes: '零价格条目'
    });
    const stm = byId.get(zeroStm.id)!;
    expect(stm).toMatchObject({
      brand: '手工品牌',
      pkg: 'LQFP-48',
      category: '微控制器(MCU)',
      description: '手工描述',
      imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/stm32.jpg',
      datasheetUrl: 'https://datasheet.example/stm32.pdf',
      productUrl: 'https://item.szlcsc.com/7454.html',
      params: { 工作电压: '3.3V 手工', 内核: 'Cortex-M3', 备注: '自定义参数' },
      stock: 50,
      unitCost: 8.2,
      notes: '不得覆盖的备注'
    });
    const kept = byId.get(keepPrice.id)!;
    expect(kept).toMatchObject({
      brand: '已有品牌',
      pkg: 'SOP-8',
      description: '已有描述',
      imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/keep.jpg',
      datasheetUrl: 'https://datasheet.example/keep.pdf',
      params: { 已有参数: '1', 工作电压: '4.5V~16V', 输出电流: '200mA' },
      stock: 5,
      unitCost: 4.5,
      notes: '价格不补'
    });
    // 演示数据、已归档与无立创编号条目保持原样。
    expect(byId.get(demo.id)!.imageUrl).toBe('');
    expect(byId.get(demo.id)!.unitCost).toBe(0);
    expect(byId.get(archived.id)!.imageUrl).toBe('');
    expect(byId.get(archived.id)!.unitCost).toBe(0);
    expect(byId.get(noCodeItem.id)!.imageUrl).toBe('');

    const op = after.operations.find((o) => o.title === '立创价格补全')!;
    expect(op).toMatchObject({ kind: 'adjust', method: 'import', actor: '测试员' });
    const costMovements = after.movements.filter((m) => m.operationId === op.id);
    expect(costMovements).toHaveLength(2);
    expect(costMovements.map((m) => ({ itemId: m.itemId, delta: m.delta, unitCost: m.unitCost, costBefore: m.costBefore }))).toEqual(
      expect.arrayContaining([
        { itemId: zeroNe555.id, delta: 0, unitCost: 0.38, costBefore: 0 },
        { itemId: zeroStm.id, delta: 0, unitCost: 8.2, costBefore: 0 }
      ])
    );
    expect(costMovements.every((m) => m.type === 'adjust' && m.source === 'import')).toBe(true);
  });
});

describe('库存立创信息补全：取消与跳过剩余价格', () => {
  it('跳过剩余价格时保留已获取的阶梯价，不再查询后续编号', async () => {
    const items: Item[] = [
      makeItem({ id: 'item-c7593', lcscCode: 'C7593', stock: 10, unitCost: 0 }),
      makeItem({ id: 'item-c8734', lcscCode: 'C8734', mpn: 'STM32F103C8T6', stock: 50, unitCost: 0 }),
      makeItem({ id: 'item-c1001', lcscCode: 'C1001', unitCost: 4.5 })
    ];
    const updateItemMetadataBatch = vi.fn();
    const applyCostBasisUpdates = vi.fn(async (updates: Array<{ itemId: string; unitCost: number }>) => ({
      updated: updates.length,
      skipped: 0,
      operation: null,
      movements: [],
      captured: updates
    }));
    const repository = {
      updateItemMetadataBatch,
      applyCostBasisUpdates
    } as unknown as Pick<InventoryRepository, 'updateItemMetadataBatch' | 'applyCostBasisUpdates'>;

    let stop = false;
    const priceLookup = vi.fn(async (code: string) => {
      if (code === 'C7593') return makeProduct();
      throw Object.assign(new Error('HTTP 418 接口限流'), { status: 418 });
    });
    const result = await enrichInventoryLcscInfo({
      repository,
      items,
      importPrice: true,
      actor: '测试员',
      shouldStop: () => stop,
      priceLookup,
      priceConcurrency: 1,
      priceCooldownMs: 60_000,
      priceSleep: async () => {
        stop = true;
      },
      priceNow: () => 0
    });

    expect(result).toMatchObject({
      metadataCandidates: 0,
      metadataUpdated: 0,
      priceCandidates: 2,
      priceUpdated: 1,
      priceMissing: 1,
      priceSkippedExisting: 1,
      stopped: true
    });
    expect(updateItemMetadataBatch).not.toHaveBeenCalled();
    expect(priceLookup.mock.calls.map(([code]) => code)).toEqual(['C7593', 'C8734']);
    expect(applyCostBasisUpdates).toHaveBeenCalledTimes(1);
    const updates = applyCostBasisUpdates.mock.calls[0][0] as unknown as Array<{ itemId: string; unitCost: number }>;
    expect(updates).toEqual([
      {
        itemId: 'item-c7593',
        unitCost: 0.38,
        expectedLcscCode: 'C7593',
        pricing: {
          price: 0,
          priceTiers: [
            { start: 1, end: 9, price: 0.5 },
            { start: 10, end: -1, price: 0.38 }
          ]
        }
      }
    ]);
    // 两个条目的价格查询都已实际发起（第二个触发 418 后停止），因此都标记为已尝试。
    expect([...result.attemptedItemIds].sort()).toEqual(['item-c7593', 'item-c8734']);
  });

  it('开始前已取消则不查询资料与价格', async () => {
    const items = [makeItem({ id: 'item-zero', imageUrl: '', params: {}, unitCost: 0 })];
    const updateItemMetadataBatch = vi.fn();
    const applyCostBasisUpdates = vi.fn();
    const repository = { updateItemMetadataBatch, applyCostBasisUpdates } as unknown as Pick<
      InventoryRepository,
      'updateItemMetadataBatch' | 'applyCostBasisUpdates'
    >;
    const detailLookup = vi.fn();
    const priceLookup = vi.fn();

    const result = await enrichInventoryLcscInfo({
      repository,
      items,
      importPrice: true,
      shouldStop: () => true,
      detailLookup,
      priceLookup
    });

    expect(result).toMatchObject({
      metadataCandidates: 1,
      metadataUpdated: 0,
      metadataMissing: 1,
      priceCandidates: 1,
      priceUpdated: 0,
      stopped: true
    });
    expect(detailLookup).not.toHaveBeenCalled();
    expect(priceLookup).not.toHaveBeenCalled();
    expect(updateItemMetadataBatch).not.toHaveBeenCalled();
    expect(applyCostBasisUpdates).not.toHaveBeenCalled();
    expect(result.attemptedItemIds).toEqual([]);
  });

  it('并发查询时一个编号触发限流，其他编号完成的进度不会覆盖等待提示', async () => {
    const items: Item[] = [
      makeItem({ id: 'item-c7593', lcscCode: 'C7593', stock: 10, unitCost: 0 }),
      makeItem({ id: 'item-c8734', lcscCode: 'C8734', mpn: 'STM32F103C8T6', stock: 50, unitCost: 0 })
    ];
    const updateItemMetadataBatch = vi.fn();
    const applyCostBasisUpdates = vi.fn(async (updates: Array<{ itemId: string; unitCost: number }>) => ({
      updated: updates.length,
      skipped: 0,
      operation: null,
      movements: []
    }));
    const repository = {
      updateItemMetadataBatch,
      applyCostBasisUpdates
    } as unknown as Pick<InventoryRepository, 'updateItemMetadataBatch' | 'applyCostBasisUpdates'>;

    let stop = false;
    const progress: Array<{ phase: string; priceDone: number; priceTotal: number; waitSeconds?: number }> = [];
    const priceLookup = vi.fn(async (code: string) => {
      if (code === 'C8734') {
        throw Object.assign(new Error('立创商城返回异常响应（HTTP 418）'), { status: 418 });
      }
      await new Promise((resolve) => { setTimeout(resolve, 25); });
      return makeProduct();
    });
    const result = await enrichInventoryLcscInfo({
      repository,
      items,
      importPrice: true,
      actor: '测试员',
      shouldStop: () => stop,
      priceLookup,
      priceConcurrency: 2,
      priceCooldownMs: 60_000,
      priceSleep: async () => {
        await new Promise((resolve) => { setTimeout(resolve, 5); });
      },
      priceNow: () => 1000,
      onProgress: (item) => {
        progress.push(item);
        // 在“另一个编号完成”的进度回调里停止，验证此时仍保留等待提示。
        if (item.phase === 'price' && item.priceDone === 1 && item.priceTotal === 2 && (item.waitSeconds ?? 0) > 0) {
          stop = true;
        }
      }
    });

    expect(
      progress.some(
        (item) => item.phase === 'price' && item.priceDone === 1 && item.priceTotal === 2 && (item.waitSeconds ?? 0) > 0
      )
    ).toBe(true);
    expect(result).toMatchObject({
      priceUpdated: 1,
      priceMissing: 1,
      stopped: true
    });
    expect(applyCostBasisUpdates).toHaveBeenCalledTimes(1);
    const updates = applyCostBasisUpdates.mock.calls[0][0] as unknown as Array<{ itemId: string; unitCost: number }>;
    expect(updates).toEqual([
      {
        itemId: 'item-c7593',
        unitCost: 0.38,
        expectedLcscCode: 'C7593',
        pricing: {
          price: 0,
          priceTiers: [
            { start: 1, end: 9, price: 0.5 },
            { start: 10, end: -1, price: 0.38 }
          ]
        }
      }
    ]);
    expect([...result.attemptedItemIds].sort()).toEqual(['item-c7593', 'item-c8734']);
  });
});

describe('库存立创信息补全：中断后仅标记实际处理过的条目', () => {
  it('资料查询被中断时只标记已发起查询的条目，未轮到的条目保留待重试', async () => {
    const items: Item[] = [
      makeItem({ id: 'm1', lcscCode: 'C2001', imageUrl: '', unitCost: 1 }),
      makeItem({ id: 'm2', lcscCode: 'C2002', imageUrl: '', unitCost: 1 }),
      makeItem({ id: 'm3', lcscCode: 'C2003', imageUrl: '', unitCost: 1 })
    ];
    let stop = false;
    const detailLookup = vi.fn(async (target: { lcscCode?: string }) => {
      if (target.lcscCode === 'C2001') stop = true;
      return makeProduct({
        lcscCode: target.lcscCode,
        imageUrl: `https://alimg.szlcsc.com/${target.lcscCode ?? 'x'}.jpg`
      });
    });
    const priceLookup = vi.fn();
    const updateItemMetadataBatch = vi.fn(async (updates: Array<{ itemId: string }>) => ({
      updated: updates.length,
      unchanged: 0,
      items: []
    }));
    const applyCostBasisUpdates = vi.fn();
    const repository = {
      updateItemMetadataBatch,
      applyCostBasisUpdates
    } as unknown as Pick<InventoryRepository, 'updateItemMetadataBatch' | 'applyCostBasisUpdates'>;

    const result = await enrichInventoryLcscInfo({
      repository,
      items,
      importPrice: true,
      concurrency: 1,
      detailLookup,
      priceLookup,
      shouldStop: () => stop
    });

    expect(result).toMatchObject({
      metadataCandidates: 3,
      metadataUpdated: 1,
      metadataMissing: 2,
      priceCandidates: 0,
      priceSkippedExisting: 3,
      stopped: true
    });
    expect(result.attemptedItemIds).toEqual(['m1']);
    expect(detailLookup).toHaveBeenCalledTimes(1);
    expect(detailLookup.mock.calls[0][0]).toMatchObject({ lcscCode: 'C2001' });
    expect(updateItemMetadataBatch).toHaveBeenCalledTimes(1);
    expect(priceLookup).not.toHaveBeenCalled();
  });

  it('价格查询在中途被中断时只标记已查询的条目，未查询的条目可继续重试', async () => {
    const items: Item[] = [
      makeItem({ id: 'p1', lcscCode: 'C3001', stock: 10, unitCost: 0 }),
      makeItem({ id: 'p2', lcscCode: 'C3002', stock: 10, unitCost: 0 }),
      makeItem({ id: 'p3', lcscCode: 'C3003', stock: 10, unitCost: 0 })
    ];
    let stop = false;
    const priceLookup = vi.fn(async (code: string) => {
      if (code === 'C3001') stop = true;
      return makeProduct({ lcscCode: code });
    });
    const applyCostBasisUpdates = vi.fn(async (updates: Array<{ itemId: string; unitCost: number }>) => ({
      updated: updates.length,
      skipped: 0,
      operation: null,
      movements: []
    }));
    const portfolio = {
      updateItemMetadataBatch: vi.fn(),
      applyCostBasisUpdates
    } as unknown as Pick<InventoryRepository, 'updateItemMetadataBatch' | 'applyCostBasisUpdates'>;

    const result = await enrichInventoryLcscInfo({
      repository: portfolio,
      items,
      importPrice: true,
      priceLookup,
      priceConcurrency: 1,
      shouldStop: () => stop
    });

    expect(result).toMatchObject({
      metadataCandidates: 0,
      priceCandidates: 3,
      priceUpdated: 1,
      priceMissing: 2,
      stopped: true
    });
    expect(result.attemptedItemIds).toEqual(['p1']);
    expect(priceLookup).toHaveBeenCalledTimes(1);
    const updates = applyCostBasisUpdates.mock.calls[0][0] as unknown as Array<{ itemId: string }>;
    expect(updates).toEqual([
      {
        itemId: 'p1',
        unitCost: 0.38,
        expectedLcscCode: 'C3001',
        pricing: {
          price: 0,
          priceTiers: [
            { start: 1, end: 9, price: 0.5 },
            { start: 10, end: -1, price: 0.38 }
          ]
        }
      }
    ]);
  });

  it('资料阶段后因中断未执行价格阶段时，不把该条目视为已处理', async () => {
    const items: Item[] = [
      makeItem({ id: 'both1', lcscCode: 'C4001', imageUrl: '', stock: 10, unitCost: 0 }),
      makeItem({ id: 'both2', lcscCode: 'C4002', imageUrl: '', stock: 10, unitCost: 0 })
    ];
    let stop = false;
    const detailLookup = vi.fn(async (target: { lcscCode?: string }) => {
      if (target.lcscCode === 'C4001') stop = true;
      return makeProduct({
        lcscCode: target.lcscCode,
        imageUrl: `https://alimg.szlcsc.com/${target.lcscCode ?? 'x'}.jpg`
      });
    });
    const priceLookup = vi.fn();
    const updateItemMetadataBatch = vi.fn(async (updates: Array<{ itemId: string }>) => ({
      updated: updates.length,
      unchanged: 0,
      items: []
    }));
    const applyCostBasisUpdates = vi.fn();
    const repository = {
      updateItemMetadataBatch,
      applyCostBasisUpdates
    } as unknown as Pick<InventoryRepository, 'updateItemMetadataBatch' | 'applyCostBasisUpdates'>;

    const result = await enrichInventoryLcscInfo({
      repository,
      items,
      importPrice: true,
      concurrency: 1,
      detailLookup,
      priceLookup,
      shouldStop: () => stop
    });

    expect(result).toMatchObject({
      metadataCandidates: 2,
      metadataUpdated: 1,
      priceCandidates: 2,
      priceUpdated: 0,
      stopped: true
    });
    // 两个条目都还缺少价格阶段的处理，因此都不应被标记为已处理。
    expect(result.attemptedItemIds).toEqual([]);
    expect(priceLookup).not.toHaveBeenCalled();
    expect(applyCostBasisUpdates).not.toHaveBeenCalled();
  });
});
