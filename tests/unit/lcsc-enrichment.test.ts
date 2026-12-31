import { describe, expect, it, vi } from 'vitest';
import type { LcscProduct } from '@shared/contracts';
import type { ParsedInventoryRow } from '@/lib/parsers/inventory-import';
import {
  applyLcscMetadata,
  enrichInventoryRows,
  lcscEnrichmentOf,
  lookupLcscBatch,
  lookupLcscPrices
} from '@/lib/lcsc-enrichment';

function makeProduct(over: Partial<LcscProduct> = {}): LcscProduct {
  return {
    lcscCode: 'C7593',
    mpn: 'NE555DR',
    brand: 'TI(德州仪器)',
    pkg: 'SOIC-8',
    category: '555定时器/计时器',
    description: '精密定时器 NE555，4.5V~16V',
    stock: 120,
    price: 0.38,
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

function makeRow(over: Partial<ParsedInventoryRow> = {}): ParsedInventoryRow {
  return {
    rowNo: 2,
    lcscCode: 'C7593',
    mpn: 'NE555DR',
    brand: '',
    pkg: '',
    category: '',
    description: '',
    imageUrl: '',
    params: {},
    qty: 10,
    unitCost: 9.99,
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

describe('立创主图 / 参数补全', () => {
  it('提取标准化的立创主图、参数、类目与商品资料', () => {
    const meta = lcscEnrichmentOf(
      makeProduct({
        lcscCode: ' c7593 ',
        imageUrl: ' https://alimg.szlcsc.com/main.jpg ',
        datasheetUrl: 'javascript:alert(1)',
        productUrl: 'https://item.szlcsc.com/8070.html'
      })
    );
    expect(meta).toMatchObject({
      lcscCode: 'C7593',
      imageUrl: 'https://alimg.szlcsc.com/main.jpg',
      category: '555定时器/计时器',
      brand: 'TI(德州仪器)',
      pkg: 'SOIC-8',
      supplier: '立创商城',
      datasheetUrl: '',
      productUrl: 'https://item.szlcsc.com/8070.html'
    });
    expect(meta.params).toEqual({ 工作电压: '4.5V~16V', 输出电流: '200mA' });
  });

  it('合并资料时主图以立创为准、参数保留已有值、其余字段只补空', () => {
    const merged = applyLcscMetadata(
      {
        lcscCode: 'c7593',
        mpn: '',
        brand: '手工品牌',
        pkg: '',
        category: '集成电路',
        description: '',
        params: { 输出电流: '自定义 200mA', 备注: '手工参数' },
        datasheetUrl: 'javascript:alert(1)',
        productUrl: '',
        imageUrl: 'https://old.example/old.jpg',
        supplier: ''
      },
      makeProduct()
    );
    expect(merged).toMatchObject({
      lcscCode: 'C7593',
      imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/ne555.jpg',
      category: '555定时器/计时器',
      brand: '手工品牌',
      pkg: 'SOIC-8',
      description: '精密定时器 NE555，4.5V~16V',
      datasheetUrl: 'https://datasheet.example/ne555.pdf',
      productUrl: 'https://item.szlcsc.com/8070.html',
      supplier: '立创商城'
    });
    expect(merged.params).toEqual({
      工作电压: '4.5V~16V',
      输出电流: '自定义 200mA',
      备注: '手工参数'
    });
  });

  it('批量查询会去重、限制并发、区分未找到与失败并回报进度', async () => {
    let active = 0;
    let maxActive = 0;
    const progress: Array<[number, number]> = [];
    const lookup = vi.fn(async (code: string): Promise<LcscProduct | null> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => { setTimeout(resolve, 8); });
      active -= 1;
      if (code === 'C0001') return null;
      if (code === 'C0002') throw new Error('network down');
      return makeProduct({ lcscCode: code, mpn: `MPN-${code}` });
    });

    const result = await lookupLcscBatch(
      ['C7593', ' c7593 ', 'C8734', 'C0001', 'C0002', 'C0002', '', 'not-a-code'],
      {
        lookup,
        concurrency: 2,
        onProgress: (done, total) => progress.push([done, total])
      }
    );

    expect(result.total).toBe(4);
    expect(lookup).toHaveBeenCalledTimes(4);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(maxActive).toBeGreaterThanOrEqual(2);
    expect(Array.from(result.products.keys()).sort()).toEqual(['C7593', 'C8734']);
    expect(result.products.get('C8734')?.mpn).toBe('MPN-C8734');
    expect(result.notFound).toEqual(['C0001']);
    expect(result.failed).toEqual(['C0002']);
    expect(progress[progress.length - 1]).toEqual([4, 4]);
  });

  it('连续失败达到阈值后跳过剩余编号，仍统计完整失败数量与进度', async () => {
    const codes = ['C1001', 'C1002', 'C1003', 'C1004', 'C1005', 'C1006'];
    const lookup = vi.fn(async (): Promise<LcscProduct | null> => {
      throw new Error('offline');
    });
    const progress: Array<[number, number]> = [];
    const result = await lookupLcscBatch(codes, {
      lookup,
      concurrency: 2,
      failureLimit: 2,
      onProgress: (done, total) => progress.push([done, total])
    });

    expect(result.products.size).toBe(0);
    expect(result.failed).toHaveLength(6);
    expect(new Set(result.failed)).toEqual(new Set(codes));
    expect(lookup.mock.calls.length).toBeLessThan(6);
    expect(progress[progress.length - 1]).toEqual([6, 6]);
  });

  it('库存导入默认保留原价，补全主图、参数与类目', async () => {
    const rows = [
      makeRow({ qty: 10 }),
      makeRow({ rowNo: 3, lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 100, unitCost: 8.9 }),
      makeRow({ rowNo: 4, lcscCode: 'C0001', mpn: 'NOT-FOUND', qty: 5, unitCost: 2.5 }),
      makeRow({ rowNo: 5, lcscCode: '', mpn: 'NO-CODE', qty: 3, unitCost: 1.2 })
    ];
    const lookup = vi.fn(async (code: string) => {
      if (code === 'C0001') return null;
      if (code === 'C8734') {
        return makeProduct({
          lcscCode: code,
          mpn: 'STM32F103C8T6',
          category: '单片机(MCU/MPU/SOC)',
          imageUrl: 'https://alimg.szlcsc.com/stm32.jpg',
          params: { CPU内核: 'ARM Cortex-M3' }
        });
      }
      return makeProduct();
    });

    const { rows: enriched, stats } = await enrichInventoryRows(rows, { lookup });

    expect(stats).toMatchObject({
      priceRequested: false,
      requestedCodes: 3,
      foundCodes: 2,
      notFoundCodes: 1,
      failedCodes: 0,
      enrichedRows: 2,
      priceRows: 0,
      priceMissingRows: 0
    });
    expect(enriched[0]).toMatchObject({
      imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/ne555.jpg',
      category: '555定时器/计时器',
      brand: 'TI(德州仪器)',
      pkg: 'SOIC-8',
      unitCost: 9.99
    });
    expect(enriched[0].params).toEqual({ 工作电压: '4.5V~16V', 输出电流: '200mA' });
    expect(enriched[1]).toMatchObject({
      imageUrl: 'https://alimg.szlcsc.com/stm32.jpg',
      category: '单片机(MCU/MPU/SOC)',
      unitCost: 8.9
    });
    expect(enriched[1].params).toEqual({ CPU内核: 'ARM Cortex-M3' });
    expect(enriched[2]).toBe(rows[2]);
    expect(enriched[3]).toBe(rows[3]);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it('库存导入开启价格选项时按数量匹配阶梯价，未查到价格的行保留原价', async () => {
    const rows = [
      makeRow({ rowNo: 2, lcscCode: 'C7593', qty: 10, unitCost: 0 }),
      makeRow({ rowNo: 3, lcscCode: 'c7593', mpn: 'NE555DR', qty: 1, unitCost: 0 }),
      makeRow({ rowNo: 4, lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 100, unitCost: 0 }),
      makeRow({ rowNo: 5, lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 500, unitCost: 3.33 }),
      makeRow({ rowNo: 6, lcscCode: 'C0001', mpn: 'NOT-FOUND', qty: 5, unitCost: 2.5 }),
      makeRow({ rowNo: 7, lcscCode: '', mpn: 'NO-CODE', qty: 3, unitCost: 1.2 })
    ];
    const lookup = vi.fn(async (code: string) => {
      if (code === 'C0001') return null;
      if (code === 'C8734') return makeProduct({ lcscCode: code, priceTiers: [{ start: 100, end: -1, price: 7.8 }] });
      return makeProduct();
    });
    const progress: Array<[number, number]> = [];

    const { rows: enriched, stats } = await enrichInventoryRows(rows, {
      importPrice: true,
      lookup,
      onProgress: (done, total) => progress.push([done, total])
    });

    expect(stats).toMatchObject({
      priceRequested: true,
      requestedCodes: 3,
      foundCodes: 2,
      notFoundCodes: 1,
      failedCodes: 0,
      enrichedRows: 4,
      priceRows: 3,
      priceMissingRows: 2
    });
    expect(enriched[0].unitCost).toBe(0.38);
    expect(enriched[1].unitCost).toBe(0.5);
    expect(enriched[2].unitCost).toBe(7.8);
    // 已有非 0 单价的导入行不导入立创价格。
    expect(enriched[3].unitCost).toBe(3.33);
    expect(enriched[4].unitCost).toBe(2.5);
    expect(enriched[5].unitCost).toBe(1.2);
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(progress[progress.length - 1]).toEqual([3, 3]);
  });

  it('匹配到的现有库存条目已有非 0 移动均价时，同样不导入立创价格', async () => {
    const rows = [
      makeRow({ rowNo: 2, lcscCode: 'C7593', qty: 10, unitCost: 0 }),
      makeRow({ rowNo: 3, lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 100, unitCost: 0 })
    ];
    const lookup = vi.fn(async (code: string) => {
      if (code === 'C8734') {
        return makeProduct({
          lcscCode: 'C8734',
          mpn: 'STM32F103C8T6',
          priceTiers: [{ start: 100, end: -1, price: 7.8 }]
        });
      }
      return makeProduct();
    });

    const { rows: enriched, stats } = await enrichInventoryRows(rows, {
      importPrice: true,
      lookup,
      existingUnitCosts: [2.5, 0]
    });

    expect(enriched[0].unitCost).toBe(0);
    expect(enriched[1].unitCost).toBe(7.8);
    expect(stats).toMatchObject({
      priceRequested: true,
      requestedCodes: 2,
      foundCodes: 2,
      enrichedRows: 2,
      priceRows: 1,
      priceMissingRows: 1
    });
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('主图/参数走详情查询、阶梯价单独走搜索查询时仍按编号去重并支持仅链接行', async () => {
    const rows = [
      makeRow({ rowNo: 2, lcscCode: 'C7593', qty: 10, unitCost: 0 }),
      makeRow({ rowNo: 3, lcscCode: 'C7593', qty: 1, unitCost: 0 }),
      makeRow({ rowNo: 4, lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 100, unitCost: 0 }),
      makeRow({
        rowNo: 5,
        lcscCode: '',
        mpn: 'URL-ONLY',
        productUrl: 'https://item.szlcsc.com/54645995.html',
        qty: 5,
        unitCost: 0
      }),
      makeRow({ rowNo: 6, lcscCode: 'C0001', mpn: 'NOT-FOUND', qty: 5, unitCost: 0 })
    ];
    const detailLookup = vi.fn(async (target: { lcscCode?: string; productUrl?: string }) => {
      if (target.productUrl?.includes('/54645995.html')) {
        return makeProduct({
          lcscCode: 'C51933299',
          mpn: 'GL0603UP01',
          imageUrl: 'https://alimg.szlcsc.com/source-url-only.jpg',
          params: { 发光颜色: '粉色' },
          price: 0,
          priceTiers: []
        });
      }
      if (target.lcscCode === 'C7593') {
        return makeProduct({ price: 0, priceTiers: [] });
      }
      if (target.lcscCode === 'C8734') {
        return makeProduct({
          lcscCode: 'C8734',
          mpn: 'STM32F103C8T6',
          imageUrl: 'https://alimg.szlcsc.com/stm32-source.jpg',
          params: { CPU内核: 'ARM Cortex-M3' },
          price: 0,
          priceTiers: []
        });
      }
      return null;
    });
    const priceLookup = vi.fn(async (code: string) => {
      if (code === 'C7593') return makeProduct();
      if (code === 'C8734') {
        return makeProduct({
          lcscCode: 'C8734',
          price: 7.8,
          priceTiers: [{ start: 100, end: -1, price: 7.8 }]
        });
      }
      if (code === 'C51933299') {
        return makeProduct({
          lcscCode: 'C51933299',
          price: 0.2,
          priceTiers: [{ start: 1, end: -1, price: 0.2 }]
        });
      }
      return null;
    });

    const { rows: enriched, stats } = await enrichInventoryRows(rows, {
      importPrice: true,
      detailLookup,
      priceLookup
    });

    expect(stats).toMatchObject({
      requestedCodes: 4,
      foundCodes: 3,
      notFoundCodes: 1,
      failedCodes: 0,
      enrichedRows: 4,
      priceRows: 4,
      priceMissingRows: 1
    });
    expect(detailLookup).toHaveBeenCalledTimes(4);
    expect(priceLookup).toHaveBeenCalledTimes(3);
    expect(enriched[0].unitCost).toBe(0.38);
    expect(enriched[1].unitCost).toBe(0.5);
    expect(enriched[2].unitCost).toBe(7.8);
    expect(enriched[2]).toMatchObject({
      imageUrl: 'https://alimg.szlcsc.com/stm32-source.jpg',
      params: { CPU内核: 'ARM Cortex-M3' }
    });
    expect(enriched[3]).toMatchObject({
      lcscCode: 'C51933299',
      unitCost: 0.2,
      imageUrl: 'https://alimg.szlcsc.com/source-url-only.jpg',
      params: { 发光颜色: '粉色' }
    });
    expect(enriched[4].unitCost).toBe(0);
  });

  it('阶梯价查询遇限流会共享冷却等待后重试，并支持用户跳过剩余价格', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const waits: Array<{ waitMs: number; done: number; total: number }> = [];
    const progress: Array<[number, number]> = [];
    let c2Attempts = 0;
    const lookup = vi.fn(async (code: string) => {
      if (code === 'C1002') {
        c2Attempts += 1;
        if (c2Attempts === 1) throw new Error('立创商城返回异常响应（HTTP 418），请稍后重试');
      }
      return makeProduct({ lcscCode: code, price: 0.1, priceTiers: [{ start: 1, end: -1, price: 0.1 }] });
    });

    const result = await lookupLcscPrices(['C1001', 'C1002', 'C1003'], {
      lookup,
      concurrency: 1,
      cooldownMs: 1000,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      onWait: (info) => waits.push(info),
      onProgress: (done, total) => progress.push([done, total])
    });
    expect(result).toMatchObject({ total: 3, stopped: false });
    expect(Array.from(result.products.keys())).toEqual(['C1001', 'C1002', 'C1003']);
    expect(result.failed).toEqual([]);
    expect(c2Attempts).toBe(2);
    expect(lookup).toHaveBeenCalledTimes(4);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toEqual({ waitMs: 1000, done: 1, total: 3 });
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(1000);
    expect(progress[progress.length - 1]).toEqual([3, 3]);

    let stoppedCall = 0;
    const stopLookup = vi.fn(async (code: string) => {
      stoppedCall += 1;
      return makeProduct({ lcscCode: code, price: 0.1 });
    });
    let stop = false;
    const stopped = await lookupLcscPrices(['C2001', 'C2002', 'C2003'], {
      lookup: async (code: string) => {
        stop = true;
        return stopLookup(code);
      },
      concurrency: 1,
      shouldStop: () => stop,
      now: () => now,
      sleep: async () => {}
    });
    expect(stopped.stopped).toBe(true);
    expect(stoppedCall).toBe(1);
    expect(stopped.products.size).toBe(1);
    expect(stopped.failed).toEqual(['C2002', 'C2003']);
  });
});
