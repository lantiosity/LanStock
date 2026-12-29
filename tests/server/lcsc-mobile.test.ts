import { describe, expect, it, vi } from 'vitest';
import {
  createLcscService,
  getLcscDetail,
  getLcscItem,
  mapMobileLcscProduct,
  type LcscFetchLike
} from '../../server/lcsc';

const DETAIL = {
  id: 54645995,
  name: '0603 粉红 高亮',
  model: 'GL0603UP01',
  code: 'C51933299',
  brandName: 'Guiguang light(桂光光电)',
  catalogName: '发光二极管/LED',
  image:
    'https://alimg.szlcsc.com/upload/public/product/source/a.jpg<$>https://alimg.szlcsc.com/upload/public/product/source/b.jpg',
  standard: '0603',
  stockNumber: 45000,
  stockUnit: '个',
  minBuyNumber: 1,
  productMinEncapsulationNumber: 18000,
  packageUnit: '圆盘',
  productStockStatus: 'yes',
  isMro: false,
  pdfUrl: 'upload/public/pdf/source/a.pdf',
  param: { 工作电压: '3.2V', 发光颜色: '粉色' },
  priceList: []
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

describe('立创移动端商品详情', () => {
  it('映射主图、完整参数、类目与数据手册链接，价格保持为空以等待搜索接口补充', () => {
    const product = mapMobileLcscProduct({ code: 200, ok: true, result: DETAIL });
    expect(product).toMatchObject({
      lcscCode: 'C51933299',
      mpn: 'GL0603UP01',
      brand: 'Guiguang light(桂光光电)',
      pkg: '0603',
      category: '发光二极管/LED',
      description: '0603 粉红 高亮',
      imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/a.jpg',
      datasheetUrl: 'https://atta.szlcsc.com/upload/public/pdf/source/a.pdf',
      productUrl: 'https://item.szlcsc.com/54645995.html',
      stock: 45000,
      price: 0,
      priceTiers: [],
      minBuy: 1,
      moq: 1,
      minPackageQty: 18000,
      minPackageUnit: '圆盘',
      unit: '个',
      supplier: '立创商城'
    });
    expect(product?.params).toEqual({ 工作电压: '3.2V', 发光颜色: '粉色' });
    expect(mapMobileLcscProduct({ code: 402, msg: '商品不存在' })).toBeNull();
    expect(mapMobileLcscProduct(null)).toBeNull();
  });

  it('按编号解析商品 ID 后获取详情，并缓存编号、ID 与详情结果', async () => {
    const calls: string[] = [];
    const fetchImpl: LcscFetchLike = vi.fn(async (url) => {
      calls.push(url);
      if (url.includes('/phone/product/id/by/code?productCode=C51933299')) {
        return jsonResponse({ code: 200, result: '54645995', ok: true });
      }
      if (url.endsWith('/phone/p/54645995')) {
        return jsonResponse({ code: 200, result: DETAIL, ok: true });
      }
      if (url.includes('productCode=C000001')) {
        return jsonResponse({ code: 402, msg: '商品编号获取id为空！', result: null, ok: false });
      }
      return jsonResponse({ code: 404, msg: '未找到' }, 404);
    });
    const service = createLcscService({ fetchImpl });

    const first = await service.getLcscDetail('c51933299');
    expect(first).toMatchObject({
      lcscCode: 'C51933299',
      imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/a.jpg',
      params: { 工作电压: '3.2V', 发光颜色: '粉色' }
    });
    expect(calls).toEqual([
      'https://item.szlcsc.com/phone/product/id/by/code?productCode=C51933299',
      'https://item.szlcsc.com/phone/p/54645995'
    ]);

    const again = await service.getLcscDetail('C51933299');
    expect(again?.imageUrl).toBe(first?.imageUrl);
    expect(calls).toHaveLength(2);

    const byId = await service.getLcscItem('54645995');
    expect(byId?.params).toEqual({ 工作电压: '3.2V', 发光颜色: '粉色' });
    expect(calls).toHaveLength(2);

    await expect(service.getLcscDetail('C000001')).resolves.toBeNull();
    await expect(service.getLcscDetail('NOT-A-CODE')).rejects.toMatchObject({ status: 400, code: 'BAD_REQUEST' });
    await expect(service.getLcscItem('abc')).rejects.toMatchObject({ status: 400, code: 'BAD_REQUEST' });

    service.clearCache();
    await service.getLcscDetail('C51933299');
    expect(calls).toHaveLength(5);
  });

  it('上游异常映射为 502，未完成的并发详情请求合并为一次抓取', async () => {
    let resolveDetail!: (value: Response) => void;
    const detailPromise = new Promise<Response>((resolve) => {
      resolveDetail = resolve;
    });
    const fetchImpl: LcscFetchLike = vi.fn(async (url) => {
      if (url.endsWith('/phone/p/54645995')) return detailPromise;
      if (url.includes('/phone/p/999')) return jsonResponse({}, 500);
      return jsonResponse({ code: 200, result: '54645995', ok: true });
    });
    const service = createLcscService({ fetchImpl });

    const a = service.getLcscItem('54645995');
    const b = service.getLcscItem('54645995');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    resolveDetail(jsonResponse({ code: 200, result: DETAIL, ok: true }));
    const [first, second] = await Promise.all([a, b]);
    expect(first?.lcscCode).toBe('C51933299');
    expect(second?.lcscCode).toBe('C51933299');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await expect(service.getLcscItem('999')).rejects.toMatchObject({ status: 502, code: 'LCSC_UPSTREAM' });
  });

  it('模块级 getLcscDetail / getLcscItem 可用共享缓存', async () => {
    const fetchImpl: LcscFetchLike = vi.fn(async (url) => {
      if (url.includes('/phone/product/id/by/code')) {
        return jsonResponse({ code: 200, result: '54645995', ok: true });
      }
      return jsonResponse({ code: 200, result: DETAIL, ok: true });
    });
    const detail = await getLcscDetail('C51933299', { fetchImpl, cacheTtlMs: 60_000 });
    expect(detail?.lcscCode).toBe('C51933299');
    const item = await getLcscItem('54645995', { fetchImpl, cacheTtlMs: 60_000 });
    expect(item?.mpn).toBe('GL0603UP01');
  });
});
