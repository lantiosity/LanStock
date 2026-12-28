import { describe, expect, it, vi } from 'vitest';
import type { LcscSearchResponse } from '../../shared/contracts';
import {
  clearLcscCache,
  createLcscService,
  getLcscProduct,
  LCEDA_SEARCH_URL,
  mapLcedaRecord,
  parseLcedaSearchData,
  parseLcedaItemParams,
  searchLcsc,
  type LcscFetchLike
} from '../../server/lcsc';

type FetchCall = { url: string; init?: RequestInit };

function makeFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  const calls: FetchCall[] = [];
  const impl: LcscFetchLike = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { impl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function makeLcedaRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 9243,
    name: '主流增强型ARM Cortex-M3 MCU，具有64 KB Flash、72 MHz CPU',
    catalogName: '单片机(MCU/MPU/SOC)',
    code: 'C8734',
    brandName: 'ST(意法半导体)',
    model: 'STM32F103C8T6',
    stockNumber: '87',
    stockUnit: '个',
    standard: 'LQFP-48(7x7)',
    image: 'https://alimg.szlcsc.com/a.jpg<$>https://alimg.szlcsc.com/b.jpg',
    packageNumber: 250,
    packageUnit: '托盘',
    splitRatio: 1,
    stockStatus: 'yes',
    eciOrMro: null,
    pdfFileUrl: '/upload/public/pdf/source/20220812/A.pdf',
    priceList: [
      { startNumber: 1000, endNumber: -1, price: 5.55 },
      { startNumber: 1, endNumber: 9, price: 8.9 },
      { startNumber: 10, endNumber: 29, price: 7.69 }
    ],
    productParams: null,
    ...over
  };
}

describe('LCEDA 公开搜索接口映射', () => {
  it('映射人民币阶梯价、库存、封装、图片与规格书链接', () => {
    const p = mapLcedaRecord(makeLcedaRecord());
    expect(p).not.toBeNull();
    expect(p).toMatchObject({
      lcscCode: 'C8734',
      mpn: 'STM32F103C8T6',
      brand: 'ST(意法半导体)',
      pkg: 'LQFP-48(7x7)',
      category: '单片机(MCU/MPU/SOC)',
      stock: 87,
      price: 8.9,
      minBuy: 1,
      moq: 1,
      unit: '个',
      stockStatus: 'yes',
      productUrl: 'https://item.szlcsc.com/9243.html',
      imageUrl: 'https://alimg.szlcsc.com/a.jpg',
      datasheetUrl: 'https://atta.szlcsc.com/upload/public/pdf/source/20220812/A.pdf',
      supplier: '立创商城',
      isMro: false,
      minPackageQty: 250,
      minPackageUnit: '托盘'
    });
    expect(p!.priceTiers.map((t) => t.start)).toEqual([1, 10, 1000]);
    expect(p!.priceTiers[2]).toEqual({ start: 1000, end: -1, price: 5.55 });
    expect(p!.price).toBe(8.9);
  });

  it('MOQ 取 splitRatio 与首个价格档的较大值，结束档 -5 归一化为 -1', () => {
    const p = mapLcedaRecord(
      makeLcedaRecord({
        splitRatio: 5,
        stockNumber: '0',
        priceList: [{ startNumber: 5, endNumber: -5, price: 0.6755 }]
      })
    )!;
    expect(p.moq).toBe(5);
    expect(p.priceTiers).toEqual([{ start: 5, end: -1, price: 0.6755 }]);
    expect(p.stockStatus).toBe('no');
    const q = mapLcedaRecord(makeLcedaRecord({ priceList: [{ startNumber: 0, endNumber: 0, price: 1 }], splitRatio: 10 }))!;
    expect(q.moq).toBe(10);
  });

  it('过滤无效记录、空结果正常返回；异常结构抛 LCSC_UPSTREAM', () => {
    const parsed = parseLcedaSearchData({
      code: 200,
      ok: true,
      result: { total: '51', productList: [makeLcedaRecord(), { code: '' }, null, makeLcedaRecord({ code: 'C2', model: 'B' })] }
    });
    expect(parsed.total).toBe(51);
    expect(parsed.items.map((i) => i.lcscCode)).toEqual(['C8734', 'C2']);
    expect(parsed.totalPages).toBe(2);
    expect(parseLcedaSearchData({ code: 200, result: { total: 0, productList: [] } })).toMatchObject({
      items: [],
      total: 0,
      totalPages: 0,
      page: 1,
      pageSize: 30
    });
    expect(() => parseLcedaSearchData({ code: 500, msg: 'bad' })).toThrow(/立创商城/);
    expect(() => parseLcedaSearchData({ code: 200, result: {} })).toThrow(/结构异常/);
    expect(() => parseLcedaSearchData(null)).toThrow(/无法识别/);
  });
});

describe('searchLcsc 默认使用 LCEDA 接口', () => {
  it('发送表单 POST（keyword / currPage / pageSize），并映射分页结果', async () => {
    clearLcscCache();
    const { impl, calls } = makeFetch(() =>
      jsonResponse({ code: 200, ok: true, result: { total: 51, productList: [makeLcedaRecord()] } })
    );
    const res: LcscSearchResponse = await searchLcsc('STM32F103C8T6', 2, { fetchImpl: impl });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(LCEDA_SEARCH_URL);
    expect(calls[0].init?.method).toBe('POST');
    const headers = new Headers(calls[0].init?.headers);
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(headers.get('origin')).toBe('https://lceda.cn');
    const params = new URLSearchParams(String(calls[0].init?.body));
    expect(params.get('keyword')).toBe('STM32F103C8T6');
    expect(params.get('currPage')).toBe('2');
    expect(params.get('pageSize')).toBe('30');
    expect(res).toMatchObject({ page: 2, pageSize: 30, total: 51, totalPages: 2, source: '立创商城' });
    expect(res.items[0]).toMatchObject({ lcscCode: 'C8734', price: 8.9 });
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('非 200、业务码异常、非 JSON 都映射为 502 LCSC_UPSTREAM，且不写缓存', async () => {
    clearLcscCache();
    const cases: Array<() => Response> = [
      () => jsonResponse({ message: 'error' }, 500),
      () => jsonResponse({ code: 500, msg: 'system error', result: null }),
      () => new Response('<html>not json</html>', { status: 200 }),
      () => jsonResponse({ code: 200, ok: true, result: null })
    ];
    for (const response of cases) {
      const service = createLcscService({ fetchImpl: makeFetch(() => response()).impl });
      await expect(service.searchLcsc('C8734', 1)).rejects.toMatchObject({ status: 502, code: 'LCSC_UPSTREAM' });
    }
  });

  it('LCEDA 失败时不会回退请求被 WAF 拦截的 HTML 页面', async () => {
    clearLcscCache();
    const { impl, calls } = makeFetch(() => jsonResponse({ message: 'blocked' }, 403));
    await expect(searchLcsc('C8734', 1, { fetchImpl: impl })).rejects.toMatchObject({ status: 502 });
    expect(calls.every((c) => c.url === LCEDA_SEARCH_URL)).toBe(true);
  });
});

describe('getLcscProduct：LCEDA 精确匹配与详情参数补全', () => {
  const detailHtml = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        webData: {
          paramList: [
            { parameterName: 'CPU内核', parameterDetailValue: 'ARM Cortex-M3' },
            { parameterName: '程序存储容量', parameterDetailValue: '64KB' },
            { parameterName: '空值参数', parameterDetailValue: '' }
          ]
        }
      }
    }
  })}</script></body></html>`;

  it('按编号精确定位，并抓取商品详情页补全参数；参数缓存复用', async () => {
    clearLcscCache();
    const searchSpy = vi.fn();
    const { impl, calls } = makeFetch((url) => {
      if (url === LCEDA_SEARCH_URL) {
        searchSpy();
        return jsonResponse({
          code: 200,
          ok: true,
          result: {
            total: 2,
            productList: [
              makeLcedaRecord({ code: 'C87340', model: 'OTHER' }),
              makeLcedaRecord({ code: 'C8734', model: 'STM32F103C8T6' })
            ]
          }
        });
      }
      if (url === 'https://item.szlcsc.com/9243.html') {
        return new Response(detailHtml, { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      return new Response('not found', { status: 404 });
    });
    const first = await getLcscProduct('C8734', { fetchImpl: impl });
    expect(first).not.toBeNull();
    expect(first!.params).toEqual({ CPU内核: 'ARM Cortex-M3', 程序存储容量: '64KB' });
    expect(searchSpy).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.url)).toEqual([LCEDA_SEARCH_URL, 'https://item.szlcsc.com/9243.html']);
    const second = await getLcscProduct('C8734', { fetchImpl: impl });
    expect(second!.params).toEqual(first!.params);
    expect(searchSpy).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);

    const notFound = await createLcscService({ fetchImpl: impl }).getLcscProduct('C99999');
    expect(notFound).toBeNull();
  });

  it('详情页失败时仍返回搜索结果；非法编号抛 400', async () => {
    clearLcscCache();
    const { impl } = makeFetch((url) => {
      if (url === LCEDA_SEARCH_URL) {
        return jsonResponse({ code: 200, ok: true, result: { total: 1, productList: [makeLcedaRecord()] } });
      }
      return new Response('bad gateway', { status: 502 });
    });
    const product = await createLcscService({ fetchImpl: impl }).getLcscProduct('C8734');
    expect(product?.mpn).toBe('STM32F103C8T6');
    expect(product?.params).toEqual({});
    await expect(searchLcsc('   ', 1, { fetchImpl: impl })).rejects.toMatchObject({ status: 400, code: 'BAD_REQUEST' });
    await expect(createLcscService({ fetchImpl: impl }).getLcscProduct('NOT-A-CODE')).rejects.toMatchObject({
      status: 400,
      code: 'BAD_REQUEST'
    });
  });

  it('parseLcedaItemParams 对缺失或异常结构返回空对象', () => {
    expect(parseLcedaItemParams(null)).toEqual({});
    expect(parseLcedaItemParams({ props: { pageProps: { webData: { paramList: 'bad' } } } })).toEqual({});
  });
});
