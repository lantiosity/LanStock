import { beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LcscError,
  LCEDA_SEARCH_URL,
  LCSC_QUERY_PRODUCT_URL,
  clearLcscCache,
  createLcscService,
  extractNextData,
  getLcscPrice,
  getLcscProduct,
  mapQueryProduct,
  mapLcscRecord,
  parseQueryProductResponse,
  parseLcscSearchData,
  searchLcsc,
  type LcscFetchLike,
  type LcscServiceOptions
} from '../../server/lcsc';
import type { LcscProduct, LcscSearchResponse } from '../../shared/contracts';

const FIXTURE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/lcsc');

/** 夹具裁剪自真实立创搜索页（2026-12 抓取），见 tests/fixtures/lcsc/README 注释在测试内的说明。 */
function fixtureHtml(name: string): string {
  return fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
}

type FetchCall = { url: string; init: RequestInit | undefined };

function makeFetch(
  handler: (url: string, init: RequestInit | undefined, callIndex: number) => Response | Promise<Response>
): { impl: LcscFetchLike; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const impl: LcscFetchLike = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init, calls.length);
  };
  return { impl, calls };
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

function headersOf(init: RequestInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = init?.headers;
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && !(raw instanceof Headers)) {
    for (const [key, value] of Object.entries(raw)) out[key.toLowerCase()] = String(value);
  }
  return out;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function catchSyncLcscError(fn: () => unknown): LcscError {
  try {
    fn();
  } catch (error) {
    if (error instanceof LcscError) return error;
    throw error;
  }
  throw new Error('期望抛出 LcscError，但没有抛出');
}

async function catchAsyncLcscError(fn: () => Promise<unknown>): Promise<LcscError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof LcscError) return error;
    throw error;
  }
  throw new Error('期望抛出 LcscError，但没有抛出');
}

type AnyRecord = Record<string, any>;

/** 构造一条最小可用的原始 productRecordList 记录。 */
function makeRecord(overrides: AnyRecord = {}, pvOverrides: AnyRecord = {}): AnyRecord {
  const productVO: AnyRecord = {
    productId: '100001',
    productCode: 'C100001',
    productModel: 'TEST-MPN',
    productGradePlateName: 'TestBrand',
    encapsulationModel: '0603',
    productType: '电阻',
    productName: '测试电阻',
    stockNumber: 10,
    productPriceList: [
      { startPurchasedNumber: 1, endPurchasedNumber: 9, productPrice: 0.1 },
      { startPurchasedNumber: 10, endPurchasedNumber: -1, productPrice: 0.05 }
    ],
    minBuyNumber: 1,
    productUnit: '个',
    productStockStatus: 'yes',
    breviaryImageUrl: 'https://img.example.com/a.jpg',
    bigImageUrl: 'https://img.example.com/b.jpg',
    fileTypeVOList: [],
    productMinEncapsulationNumber: 50,
    productMinEncapsulationUnit: '编带',
    ...pvOverrides
  };
  return { productVO, paramLinkedMap: { 精度: '1%' }, isMro: false, ...overrides };
}

/** 构造一份只含必要结构的 NEXT_DATA 对象。 */
function nextDataWith(
  records: unknown[],
  pagination?: Record<string, unknown>,
  searchResultExtra: Record<string, unknown> = {}
): AnyRecord {
  return {
    props: {
      pageProps: {
        soData: { searchResult: { productRecordList: records, ...searchResultExtra } },
        ...(pagination !== undefined ? { paginationInfo: pagination } : {})
      }
    },
    page: '/global'
  };
}

function htmlWithNextData(data: unknown, attrs = 'id="__NEXT_DATA__" type="application/json"'): string {
  const json = JSON.stringify(data).replace(/<\//g, '<\\/');
  return `<!DOCTYPE html><html lang="zh-CN"><head><title>fixture</title></head><body><div id="__next"></div><script ${attrs}>${json}</script></body></html>`;
}

const EXPECTED_C8734: LcscProduct = {
  lcscCode: 'C8734',
  mpn: 'STM32F103C8T6',
  brand: 'ST(意法半导体)',
  pkg: 'LQFP-48(7x7)',
  category: '单片机(MCU/MPU/SOC)',
  description: '主流增强型ARM Cortex-M3 MCU，具有64 KB Flash、72 MHz CPU、电机控制、USB和CAN',
  stock: 87,
  price: 8.9,
  priceTiers: [
    { start: 1, end: 9, price: 8.9 },
    { start: 10, end: 29, price: 7.69 },
    { start: 30, end: 249, price: 6.84 },
    { start: 250, end: 499, price: 6.06 },
    { start: 500, end: 999, price: 5.7 },
    { start: 1000, end: -1, price: 5.55 }
  ],
  minBuy: 1,
  moq: 1,
  unit: '个',
  stockStatus: 'yes',
  productUrl: 'https://item.szlcsc.com/9243.html',
  imageUrl:
    'https://alimg.szlcsc.com/upload/public/product/breviary/20221228/D3008A398FA06367EA3460DD1D7FAEF0.jpg',
  datasheetUrl:
    'https://atta.szlcsc.com/upload/public/pdf/source/20220812/8363ACEC51AD55ECEB84799464F7CB85.pdf',
  params: {
    CPU内核: 'ARM Cortex-M3',
    CPU最大主频: '72MHz',
    CPU位数: '32 Bit',
    程序存储容量: '64KB'
  },
  isMro: false,
  supplier: '立创商城',
  minPackageQty: 250,
  minPackageUnit: '托盘'
};

const EXPECTED_MRO_FIRST: LcscProduct = {
  lcscCode: 'C2973620',
  mpn: 'SD014705',
  brand: 'TOPLIA(拓利亚)',
  pkg: '-',
  category: '六角螺丝刀',
  description: 'TOPLIA(拓利亚)异形螺丝刀起子异形改锥 精密六角型螺丝批 2.0*50mm',
  stock: 9,
  price: 7.83,
  priceTiers: [{ start: 1, end: -1, price: 7.83 }],
  minBuy: 1,
  moq: 1,
  unit: '个',
  stockStatus: 'yes',
  productUrl: 'https://item.szlcsc.com/3370699.html',
  imageUrl:
    'https://alimg.szlcsc.com/upload/public/product/breviary/20230812/DE15FBC4EA2F3A21A6AFD99C7ABD1F98.jpg',
  datasheetUrl: '',
  params: {
    材质: '刀杆：CR-V，手柄：PP+TPR',
    表面处理: '砂丁哑光',
    '规格(mm)': '2.0*50mm',
    全长: '152mm'
  },
  isMro: true,
  supplier: '立创商城',
  minPackageQty: 20,
  minPackageUnit: '盒'
};

beforeEach(() => {
  clearLcscCache();
});

/* ========================================================================== */

describe('真实夹具：extractNextData + parseLcscSearchData', () => {
  it('C8734 夹具解析出的首条商品与契约字段逐项一致', () => {
    const data = extractNextData(fixtureHtml('c8734-page1.html'));
    const parsed = parseLcscSearchData(data, 1);

    expect(parsed.items).toHaveLength(14);
    expect(parsed.items[0]).toEqual(EXPECTED_C8734);
    expect(parsed.page).toBe(1);
    expect(parsed.pageSize).toBe(30);
    expect(parsed.total).toBe(14);
    expect(parsed.totalPages).toBe(1);
    expect(parsed.items.map((item) => item.lcscCode)).toContain('C8734');
  });

  it('规格书：相对 fileUrl 拼 https://atta.szlcsc.com，绝对 linkAddress 原样使用，缺失为空', () => {
    const parsed = parseLcscSearchData(extractNextData(fixtureHtml('c8734-page1.html')), 1);
    const byCode = new Map(parsed.items.map((item) => [item.lcscCode, item]));

    // 第 1 条：linkAddress 为 null，fileUrl 为相对路径 -> 拼接 atta.szlcsc.com
    expect(byCode.get('C8734')?.datasheetUrl).toBe(
      'https://atta.szlcsc.com/upload/public/pdf/source/20220812/8363ACEC51AD55ECEB84799464F7CB85.pdf'
    );
    // 第 2 条：linkAddress 为完整外链 -> 原样使用
    expect(byCode.get('C1555661')?.datasheetUrl).toBe('https://www.ti.com/cn/lit/ds/symlink/dac8734.pdf');
    // 第 5 条：没有可用的 pdf 地址 -> 空字符串
    expect(byCode.get('C20652313')?.datasheetUrl).toBe('');
    // 所有非空规格书地址都必须是完整 https URL
    for (const item of parsed.items) {
      if (item.datasheetUrl) expect(item.datasheetUrl).toMatch(/^https:\/\//);
    }
  });

  it('MRO 夹具：isMro=true、无规格书、封装为 "-"，分页来自 paginationInfo', () => {
    const parsed = parseLcscSearchData(extractNextData(fixtureHtml('mro-page1.html')), 1);

    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]).toEqual(EXPECTED_MRO_FIRST);
    expect(parsed.items.every((item) => item.isMro)).toBe(true);
    expect(parsed.page).toBe(1);
    expect(parsed.pageSize).toBe(30);
    expect(parsed.total).toBe(1500);
    expect(parsed.totalPages).toBe(50);
  });

  it('STM32 分页夹具：total=48、totalPages=2、pageSize=30', () => {
    const parsed = parseLcscSearchData(extractNextData(fixtureHtml('stm32-page1.html')), 1);

    expect(parsed.items).toHaveLength(4);
    expect(parsed.items[0]).toEqual(EXPECTED_C8734);
    expect(parsed.page).toBe(1);
    expect(parsed.pageSize).toBe(30);
    expect(parsed.total).toBe(48);
    expect(parsed.totalPages).toBe(2);
  });

  it('空结果夹具：items=[]、total=0、totalPages=0（countPage 为 0）', () => {
    const parsed = parseLcscSearchData(extractNextData(fixtureHtml('empty-page1.html')), 1);

    expect(parsed).toEqual({ items: [], page: 1, pageSize: 30, total: 0, totalPages: 0 });
  });
});

/* ========================================================================== */

describe('extractNextData', () => {
  it('兼容带额外属性、属性顺序不同、单引号与空格写法的 __NEXT_DATA__ 脚本标签', () => {
    const payload = { props: { pageProps: { hello: '世界' } } };
    const json = JSON.stringify(payload);
    const variants = [
      `<script id="__NEXT_DATA__" type="application/json" crossorigin="anonymous">${json}</script>`,
      `<script type="application/json" id="__NEXT_DATA__" crossorigin="anonymous">${json}</script>`,
      `<script data-x="1" id='__NEXT_DATA__' type='application/json'>${json}</script>`,
      `<SCRIPT ID = "__NEXT_DATA__" TYPE="application/json">${json}</SCRIPT>`,
      `<script id=__NEXT_DATA__ type=application/json>${json}</script>`
    ];
    for (const variant of variants) {
      expect(extractNextData(`<html><body>${variant}</body></html>`)).toEqual(payload);
    }
  });

  it('忽略其它 script 标签，只取 __NEXT_DATA__ 中的数据', () => {
    const html = [
      '<html><head><script>window.__OTHER__ = {"a":1};</script>',
      '<script type="application/ld+json">{"@type":"ItemList"}</script></head>',
      '<body><script id="__NEXT_DATA__" type="application/json">{"props":{"ok":true}}</script>',
      '<script src="https://static.szlcsc.com/x.js" defer=""></script></body></html>'
    ].join('');
    expect(extractNextData(html)).toEqual({ props: { ok: true } });
  });

  it('页面没有 __NEXT_DATA__ 时抛 502 LCSC_UPSTREAM，中文消息不泄露技术细节', () => {
    const error = catchSyncLcscError(() => extractNextData('<html><body><h1>请稍后再试</h1></body></html>'));
    expect(error).toBeInstanceOf(LcscError);
    expect(error.status).toBe(502);
    expect(error.code).toBe('LCSC_UPSTREAM');
    expect(error.message).toMatch(/[\u4e00-\u9fa5]/);
    expect(error.message).not.toMatch(/SyntaxError|JSON\.parse|\bat\s+\w+\.|NEXT_DATA/);
  });

  it('内嵌 JSON 解析失败时抛 502 LCSC_UPSTREAM，而不是原生 SyntaxError', () => {
    const error = catchSyncLcscError(() =>
      extractNextData('<html><script id="__NEXT_DATA__" type="application/json">{"props": {broken</script></html>')
    );
    expect(error.status).toBe(502);
    expect(error.code).toBe('LCSC_UPSTREAM');
    expect(error.message).toContain('解析失败');
    expect(error).not.toBeInstanceOf(SyntaxError);
  });

  it('空 HTML 或空的脚本内容同样抛 502 LCSC_UPSTREAM', () => {
    for (const html of ['', '<html></html>', '<script id="__NEXT_DATA__" type="application/json">   </script>']) {
      const error = catchSyncLcscError(() => extractNextData(html));
      expect(error.status).toBe(502);
      expect(error.code).toBe('LCSC_UPSTREAM');
    }
  });
});

/* ========================================================================== */

describe('parseLcscSearchData：结构校验与分页兜底', () => {
  it.each([
    ['null', null],
    ['空对象', {}],
    ['缺少 pageProps', { props: {} }],
    ['缺少 soData', { props: { pageProps: {} } }],
    ['缺少 searchResult', { props: { pageProps: { soData: {} } } }],
    ['productRecordList 不是数组', nextDataWith(undefined as unknown as unknown[])],
    ['productRecordList 为对象', nextDataWith({} as unknown as unknown[])]
  ])('%s -> 502 LCSC_UPSTREAM', (_label, data) => {
    if (_label === 'productRecordList 不是数组' || _label === 'productRecordList 为对象') {
      // 直接构造一份 searchResult 中 productRecordList 类型错误的 NEXT_DATA
      const broken = {
        props: { pageProps: { soData: { searchResult: { productRecordList: _label.includes('对象') ? {} : null } } } }
      };
      const error = catchSyncLcscError(() => parseLcscSearchData(broken));
      expect(error).toBeInstanceOf(LcscError);
      expect(error.status).toBe(502);
      expect(error.code).toBe('LCSC_UPSTREAM');
      expect(error.message).toMatch(/数据结构异常/);
      return;
    }
    const error = catchSyncLcscError(() => parseLcscSearchData(data));
    expect(error).toBeInstanceOf(LcscError);
    expect(error.status).toBe(502);
    expect(error.code).toBe('LCSC_UPSTREAM');
    expect(error.message).toMatch(/数据结构异常/);
  });

  it('过滤缺少 productVO / productCode 的脏记录，保留有效记录', () => {
    const good = makeRecord({}, { productCode: 'C100001' });
    const good2 = makeRecord({}, { productCode: 'C100002' });
    const parsed = parseLcscSearchData(
      nextDataWith([null, 'oops', {}, { productVO: null }, { productVO: { productModel: 'X' } }, good, good2])
    );
    expect(parsed.items.map((item) => item.lcscCode)).toEqual(['C100001', 'C100002']);
  });

  it('total 优先 paginationInfo.total，其次 searchResult.totalCount，再其次 items.length', () => {
    const records = [makeRecord()];
    expect(parseLcscSearchData(nextDataWith(records, { total: 14 }, { totalCount: 99 })).total).toBe(14);
    expect(parseLcscSearchData(nextDataWith(records, { total: 'n/a' }, { totalCount: '99' })).total).toBe(99);
    expect(parseLcscSearchData(nextDataWith(records, { total: null }, { totalCount: null })).total).toBe(1);
    expect(parseLcscSearchData(nextDataWith(records)).total).toBe(1);
    // total 为 0 是合法值，不能被当成缺失
    expect(parseLcscSearchData(nextDataWith([], { total: 0 }, { totalCount: 99 })).total).toBe(0);
  });

  it('pageSize 优先 paginationInfo.pageSize，否则 30（含缺失 / 非法 / 非正数）', () => {
    const records = [makeRecord()];
    expect(parseLcscSearchData(nextDataWith(records, { pageSize: 50 })).pageSize).toBe(50);
    expect(parseLcscSearchData(nextDataWith(records, { pageSize: '20' })).pageSize).toBe(20);
    expect(parseLcscSearchData(nextDataWith(records, {})).pageSize).toBe(30);
    expect(parseLcscSearchData(nextDataWith(records, { pageSize: 0 })).pageSize).toBe(30);
    expect(parseLcscSearchData(nextDataWith(records, { pageSize: 'abc' })).pageSize).toBe(30);
    expect(parseLcscSearchData(nextDataWith(records)).pageSize).toBe(30);
    // 即使 searchResult.pageSize 存在，也按规范以 paginationInfo 为准
    expect(parseLcscSearchData(nextDataWith(records, {}, { pageSize: 15 })).pageSize).toBe(30);
  });

  it('totalPages 优先 paginationInfo.countPage，否则按 ceil(total / pageSize) 且至少 1', () => {
    expect(parseLcscSearchData(nextDataWith([], { total: 48, pageSize: 30, countPage: 2 })).totalPages).toBe(2);
    expect(parseLcscSearchData(nextDataWith([], { total: 48, pageSize: 30 })).totalPages).toBe(2);
    expect(parseLcscSearchData(nextDataWith([], { total: 65, pageSize: 30 })).totalPages).toBe(3);
    expect(parseLcscSearchData(nextDataWith([], { total: 0, pageSize: 30 })).totalPages).toBe(1);
    expect(parseLcscSearchData(nextDataWith([], { total: 0, pageSize: 30, countPage: 0 })).totalPages).toBe(0);
    expect(parseLcscSearchData(nextDataWith([], { pageSize: 10 })).totalPages).toBe(1);
  });

  it('page 取站点 currentPage，缺失或非法时回落到调用方请求的页码', () => {
    expect(parseLcscSearchData(nextDataWith([], { currentPage: 3 }), 1).page).toBe(3);
    expect(parseLcscSearchData(nextDataWith([], {}), 2).page).toBe(2);
    expect(parseLcscSearchData(nextDataWith([], { currentPage: 0 }), 2).page).toBe(2);
    expect(parseLcscSearchData(nextDataWith([]), 2).page).toBe(2);
    expect(parseLcscSearchData(nextDataWith([]), 0).page).toBe(1);
    expect(parseLcscSearchData(nextDataWith([], { currentPage: '4' }), 1).page).toBe(4);
  });

  it('paginationInfo 不是对象时使用默认分页值', () => {
    const data = nextDataWith([makeRecord()], undefined, { totalCount: 7 });
    (data.props.pageProps as AnyRecord).paginationInfo = 'broken';
    const parsed = parseLcscSearchData(data, 1);
    expect(parsed).toMatchObject({ page: 1, pageSize: 30, total: 7, totalPages: 1 });
  });
});

/* ========================================================================== */

describe('mapLcscRecord：字段映射与边界处理', () => {
  it('缺少可选字段时使用安全默认值', () => {
    const item = mapLcscRecord({ productVO: { productCode: 'C100001', productModel: 'MIN' } });
    expect(item).toEqual({
      lcscCode: 'C100001',
      mpn: 'MIN',
      brand: '',
      pkg: '',
      category: '',
      description: '',
      stock: 0,
      price: 0,
      priceTiers: [],
      minBuy: 0,
      moq: 0,
      unit: '个',
      stockStatus: 'no',
      productUrl: '',
      imageUrl: '',
      datasheetUrl: '',
      params: {},
      isMro: false,
      supplier: '立创商城',
      minPackageQty: 0,
      minPackageUnit: ''
    });
  });

  it('非对象 / 缺少 productVO / 缺少 productCode 的记录返回 null', () => {
    expect(mapLcscRecord(null)).toBeNull();
    expect(mapLcscRecord('x')).toBeNull();
    expect(mapLcscRecord([])).toBeNull();
    expect(mapLcscRecord({})).toBeNull();
    expect(mapLcscRecord({ productVO: null })).toBeNull();
    expect(mapLcscRecord({ productVO: { productModel: 'X' } })).toBeNull();
    expect(mapLcscRecord({ productVO: { productCode: '   ', productModel: 'X' } })).toBeNull();
  });

  it('默认记录完整映射（阶梯价、moq、封装、图片、参数）', () => {
    const item = mapLcscRecord(makeRecord());
    expect(item).not.toBeNull();
    expect(item).toMatchObject({
      lcscCode: 'C100001',
      mpn: 'TEST-MPN',
      brand: 'TestBrand',
      pkg: '0603',
      category: '电阻',
      description: '测试电阻',
      stock: 10,
      price: 0.1,
      priceTiers: [
        { start: 1, end: 9, price: 0.1 },
        { start: 10, end: -1, price: 0.05 }
      ],
      minBuy: 1,
      moq: 1,
      unit: '个',
      stockStatus: 'yes',
      productUrl: 'https://item.szlcsc.com/100001.html',
      imageUrl: 'https://img.example.com/a.jpg',
      datasheetUrl: '',
      params: { 精度: '1%' },
      isMro: false,
      supplier: '立创商城',
      minPackageQty: 50,
      minPackageUnit: '编带'
    });
  });

  it('价格阶梯：按 start 升序排序、过滤非有限数、end 缺省为 -1、price 取第一档', () => {
    const item = mapLcscRecord(
      makeRecord(
        {},
        {
          productPriceList: [
            { startPurchasedNumber: 100, endPurchasedNumber: 499, productPrice: 0.05 },
            { startPurchasedNumber: '1', endPurchasedNumber: null, productPrice: '0.12' },
            { startPurchasedNumber: 10, productPrice: 0.08 },
            { startPurchasedNumber: 50, endPurchasedNumber: 99, productPrice: 'abc' },
            { startPurchasedNumber: 'x', endPurchasedNumber: 2, productPrice: 1 },
            { startPurchasedNumber: 500, endPurchasedNumber: -1, productPrice: 0.04 },
            { startPurchasedNumber: 1000, endPurchasedNumber: 1999, productPrice: Infinity },
            null,
            'bad'
          ]
        }
      )
    );
    expect(item?.priceTiers).toEqual([
      { start: 1, end: -1, price: 0.12 },
      { start: 10, end: -1, price: 0.08 },
      { start: 100, end: 499, price: 0.05 },
      { start: 500, end: -1, price: 0.04 }
    ]);
    // 排序后第一档是 start=1 的 0.12（原始数组里它排在第二）
    expect(item?.price).toBe(0.12);
  });

  it('价格阶梯为空 / 非数组时 price=0、priceTiers=[]', () => {
    const empty = mapLcscRecord(makeRecord({}, { productPriceList: [] }));
    expect(empty?.priceTiers).toEqual([]);
    expect(empty?.price).toBe(0);
    const notArray = mapLcscRecord(makeRecord({}, { productPriceList: 'oops' }));
    expect(notArray?.priceTiers).toEqual([]);
    expect(notArray?.price).toBe(0);
  });

  it('数值字段兼容字符串并兜底非法值；stockStatus 回退规则', () => {
    const stringy = mapLcscRecord(
      makeRecord(
        {},
        {
          stockNumber: '42',
          minBuyNumber: '5',
          productMinEncapsulationNumber: '100',
          productUnit: '盘',
          productStockStatus: ''
        }
      )
    );
    expect(stringy).toMatchObject({ stock: 42, minBuy: 5, moq: 5, minPackageQty: 100, unit: '盘', stockStatus: 'yes' });

    const broken = mapLcscRecord(
      makeRecord(
        {},
        {
          stockNumber: 'abc',
          minBuyNumber: null,
          productMinEncapsulationNumber: 'x',
          productUnit: '',
          productStockStatus: undefined
        }
      )
    );
    expect(broken).toMatchObject({ stock: 0, minBuy: 0, moq: 0, minPackageQty: 0, unit: '个', stockStatus: 'no' });

    // 站点显式给出 stockStatus 时优先于库存推断（即使 stock>0 也可以为 no）
    const explicitNo = mapLcscRecord(makeRecord({}, { stockNumber: 10, productStockStatus: 'no' }));
    expect(explicitNo?.stockStatus).toBe('no');
    // 缺省 stock=0 且无状态 -> no
    const missing = mapLcscRecord(makeRecord({}, { stockNumber: undefined, productStockStatus: '' }));
    expect(missing?.stockStatus).toBe('no');
  });

  it('图片：breviaryImageUrl 为空时回退 bigImageUrl，都缺失为空字符串', () => {
    const fallback = mapLcscRecord(makeRecord({}, { breviaryImageUrl: '', bigImageUrl: 'https://img.example.com/big.jpg' }));
    expect(fallback?.imageUrl).toBe('https://img.example.com/big.jpg');
    const none = mapLcscRecord(makeRecord({}, { breviaryImageUrl: null, bigImageUrl: undefined }));
    expect(none?.imageUrl).toBe('');
  });

  it('productId 缺失时不生成商品链接', () => {
    expect(mapLcscRecord(makeRecord({}, { productId: null }))?.productUrl).toBe('');
    expect(mapLcscRecord(makeRecord({}, { productId: '' }))?.productUrl).toBe('');
    expect(mapLcscRecord(makeRecord({}, { productId: 987654 }))?.productUrl).toBe(
      'https://item.szlcsc.com/987654.html'
    );
  });

  it('品牌、描述、参数值去除 HTML 标签并解码实体', () => {
    const item = mapLcscRecord(
      makeRecord(
        {
          paramLinkedMap: {
            '精度<b></b>': '<b>1%</b>',
            耐压: '&lt;50V&nbsp;&amp;&nbsp;≥10V',
            数值: 100,
            布尔: true,
            空值: null,
            结构化: { a: 1 }
          }
        },
        {
          productGradePlateName: '<span class="hl">TI</span>(德州仪器)&nbsp;',
          productName: '&lt;10kΩ&gt; <b>1%</b> &#x8010;&#21069; 电阻&nbsp;&nbsp;0603<br/>厚膜<p>第二行</p>'
        }
      )
    );
    expect(item?.brand).toBe('TI(德州仪器)');
    // &#x8010;&#21069; 解码为 "耐前"；<br/> 与 <p> 等块级标签转为空格
    expect(item?.description).toBe('<10kΩ> 1% 耐前 电阻 0603 厚膜 第二行');
    expect(item?.params).toEqual({
      精度: '1%',
      耐压: '<50V & ≥10V',
      数值: '100',
      布尔: 'true',
      空值: '',
      结构化: '{"a":1}'
    });
  });

  it('paramLinkedMap 不是对象（缺失 / null / 数组 / 字符串）时 params 为空对象', () => {
    expect(mapLcscRecord(makeRecord({ paramLinkedMap: undefined }))?.params).toEqual({});
    expect(mapLcscRecord(makeRecord({ paramLinkedMap: null }))?.params).toEqual({});
    expect(mapLcscRecord(makeRecord({ paramLinkedMap: ['a', 'b'] }))?.params).toEqual({});
    expect(mapLcscRecord(makeRecord({ paramLinkedMap: 'CPU: ARM' }))?.params).toEqual({});
  });

  it('规格书地址解析：linkAddress 优先、其次 fileUrl；相对路径补全 atta 基址', () => {
    const build = (fileTypeVOList: unknown) => mapLcscRecord(makeRecord({}, { fileTypeVOList }))?.datasheetUrl;

    // linkAddress 优先于 fileUrl
    expect(
      build([
        { fileType: 'certification_data_property', detailVOList: [{ linkAddress: 'https://wrong.example/cert.pdf' }] },
        {
          fileType: 'pdf_property',
          detailVOList: [{ linkAddress: 'https://cdn.example.com/ds.pdf', fileUrl: '/upload/ignored.pdf' }]
        }
      ])
    ).toBe('https://cdn.example.com/ds.pdf');

    // linkAddress 为 null -> 使用 fileUrl 相对路径
    expect(
      build([{ fileType: 'pdf_property', detailVOList: [{ linkAddress: null, fileUrl: '/upload/public/pdf/a.pdf' }] }])
    ).toBe('https://atta.szlcsc.com/upload/public/pdf/a.pdf');

    // 没有前导斜杠的相对路径同样拼接基址
    expect(
      build([{ fileType: 'pdf_property', detailVOList: [{ fileUrl: 'upload/public/pdf/b.pdf' }] }])
    ).toBe('https://atta.szlcsc.com/upload/public/pdf/b.pdf');

    // 协议相对地址补全 https:
    expect(
      build([{ fileType: 'pdf_property', detailVOList: [{ linkAddress: '//atta.szlcsc.com/c.pdf' }] }])
    ).toBe('https://atta.szlcsc.com/c.pdf');

    // 同一分组第一项没有地址时继续找下一项
    expect(
      build([
        {
          fileType: 'pdf_property',
          detailVOList: [{ fileName: 'empty' }, { linkAddress: '', fileUrl: '/upload/d.pdf' }]
        }
      ])
    ).toBe('https://atta.szlcsc.com/upload/d.pdf');

    // 没有 pdf_property 分组 -> 空字符串（即使其它分组有链接）
    expect(
      build([{ fileType: 'certification_data_property', detailVOList: [{ linkAddress: 'https://x.example/c.pdf' }] }])
    ).toBe('');
    expect(build(undefined)).toBe('');
    expect(build('oops')).toBe('');
    // 取第一个 pdf_property 分组
    expect(
      build([
        { fileType: 'pdf_property', detailVOList: [{ fileUrl: '/first.pdf' }] },
        { fileType: 'pdf_property', detailVOList: [{ fileUrl: '/second.pdf' }] }
      ])
    ).toBe('https://atta.szlcsc.com/first.pdf');
  });

  it('isMro 以 Boolean 归一化，supplier 固定为立创商城', () => {
    expect(mapLcscRecord(makeRecord({ isMro: true }))?.isMro).toBe(true);
    expect(mapLcscRecord(makeRecord({ isMro: 0 }))?.isMro).toBe(false);
    expect(mapLcscRecord(makeRecord({ isMro: undefined }))?.isMro).toBe(false);
    expect(mapLcscRecord(makeRecord())?.supplier).toBe('立创商城');
  });
});

/* ========================================================================== */

describe('searchLcsc：请求形状、分页与校验', () => {
  it('第 1 页 URL 不带 page 参数，携带桌面浏览器请求头与中止信号', async () => {
    const { impl, calls } = makeFetch(() => htmlResponse(fixtureHtml('stm32-page1.html')));
    const before = Date.now();
    const result: LcscSearchResponse = await searchLcsc('STM32F103C8T6', 1, { upstream: 'html' as const, fetchImpl: impl });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://so.szlcsc.com/global.html?k=STM32F103C8T6');
    expect(calls[0].init?.method).toBe('GET');
    const headers = headersOf(calls[0].init);
    expect(headers.accept).toBe('text/html');
    expect(headers['accept-language']).toBe('zh-CN,zh;q=0.9');
    expect(headers['user-agent']).toMatch(/^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\)/);
    expect(headers['user-agent']).toMatch(/Chrome\/\d+/);
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);

    expect(result.items).toHaveLength(4);
    expect(result.items[0]).toEqual(EXPECTED_C8734);
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(30);
    expect(result.total).toBe(48);
    expect(result.totalPages).toBe(2);
    expect(result.source).toBe('立创商城');
    expect(result.fetchedAt).toBe(new Date(result.fetchedAt).toISOString());
    expect(new Date(result.fetchedAt).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(new Date(result.fetchedAt).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('page 省略时默认为 1；显式第 2 页时 URL 带 &page=2 且响应保留站点分页', async () => {
    const page2 = nextDataWith(
      [makeRecord({}, { productCode: 'C200002', productModel: 'PAGE2-MPN' })],
      { currentPage: 2, countPage: 2, pageSize: 30, total: 48 }
    );
    const { impl, calls } = makeFetch((url) =>
      htmlResponse(url.includes('page=2') ? htmlWithNextData(page2) : fixtureHtml('stm32-page1.html'))
    );

    const first = await searchLcsc('STM32F103C8T6', undefined as unknown as number, { upstream: 'html' as const, fetchImpl: impl });
    expect(first.page).toBe(1);
    expect(calls[0].url).toBe('https://so.szlcsc.com/global.html?k=STM32F103C8T6');

    const second = await searchLcsc('STM32F103C8T6', 2, { upstream: 'html' as const, fetchImpl: impl });
    expect(calls[1].url).toBe('https://so.szlcsc.com/global.html?k=STM32F103C8T6&page=2');
    expect(second.page).toBe(2);
    expect(second.pageSize).toBe(30);
    expect(second.total).toBe(48);
    expect(second.totalPages).toBe(2);
    expect(second.items.map((item) => item.lcscCode)).toEqual(['C200002']);
  });

  it('query 先 trim 再 encodeURIComponent 编码，中文 / 空格 / 特殊字符均可', async () => {
    const { impl, calls } = makeFetch(() => htmlResponse(fixtureHtml('empty-page1.html')));
    await searchLcsc('  10k 电阻/1%  ', 1, { upstream: 'html' as const, fetchImpl: impl });
    expect(calls[0].url).toBe(
      `https://so.szlcsc.com/global.html?k=${encodeURIComponent('10k 电阻/1%')}`
    );
    expect(calls[0].url).toContain('k=10k%20%E7%94%B5%E9%98%BB%2F1%25');
  });

  it('空结果正常返回 items=[] 并填入 fetchedAt / source，不视为错误', async () => {
    const { impl } = makeFetch(() => htmlResponse(fixtureHtml('empty-page1.html')));
    const result = await searchLcsc('zzzqqqxxxnonexistent9999', 1, { upstream: 'html' as const, fetchImpl: impl });
    expect(result).toMatchObject({
      items: [],
      page: 1,
      pageSize: 30,
      total: 0,
      totalPages: 0,
      source: '立创商城'
    });
    expect(Number.isNaN(Date.parse(result.fetchedAt))).toBe(false);
  });

  it('query 为空白、超长（>80）或非字符串时抛 400 BAD_REQUEST，且不发起请求', async () => {
    const { impl, calls } = makeFetch(() => htmlResponse(fixtureHtml('empty-page1.html')));
    const invalidQueries: unknown[] = ['', '   ', '\t\n', 'x'.repeat(81), '中'.repeat(81), undefined, null, 123, {}, ['C8734']];
    for (const query of invalidQueries) {
      const error = await catchAsyncLcscError(() => searchLcsc(query as string, 1, { upstream: 'html' as const, fetchImpl: impl }));
      expect(error).toBeInstanceOf(LcscError);
      expect(error.status).toBe(400);
      expect(error.code).toBe('BAD_REQUEST');
      expect(error.message).toMatch(/[\u4e00-\u9fa5]/);
    }
    expect(calls).toHaveLength(0);
  });

  it('query 恰好 80 个字符（trim 后）是合法边界', async () => {
    const { impl, calls } = makeFetch(() => htmlResponse(fixtureHtml('empty-page1.html')));
    const q = `  ${'a'.repeat(80)}  `;
    await expect(searchLcsc(q, 1, { upstream: 'html' as const, fetchImpl: impl })).resolves.toMatchObject({ items: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain(`k=${'a'.repeat(80)}`);
    expect(calls[0].url).not.toContain('+');
  });

  it('page 不是 1..50 的整数时抛 400 BAD_REQUEST，且不发起请求', async () => {
    const { impl, calls } = makeFetch(() => htmlResponse(fixtureHtml('empty-page1.html')));
    const invalidPages: unknown[] = [0, -1, 51, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', {}];
    for (const page of invalidPages) {
      const error = await catchAsyncLcscError(() => searchLcsc('C8734', page as number, { upstream: 'html' as const, fetchImpl: impl }));
      expect(error).toBeInstanceOf(LcscError);
      expect(error.status).toBe(400);
      expect(error.code).toBe('BAD_REQUEST');
      expect(error.message).toContain('1-50');
    }
    expect(calls).toHaveLength(0);

    // 边界值 1 与 50 合法
    await searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl });
    await searchLcsc('C8734', 50, { upstream: 'html' as const, fetchImpl: impl });
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toContain('&page=50');
  });
});

/* ========================================================================== */

describe('searchLcsc：上游异常统一为 502 LCSC_UPSTREAM', () => {
  it('非 200 响应（500 / 404 / 403）抛 502 LCSC_UPSTREAM，消息带状态码但不含 HTML 或堆栈', async () => {
    for (const status of [500, 404, 403]) {
      const { impl } = makeFetch(() => new Response('<html><body>upstream error secret-trace</body></html>', { status }));
      const error = await catchAsyncLcscError(() => searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl }));
      expect(error.status).toBe(502);
      expect(error.code).toBe('LCSC_UPSTREAM');
      expect(error.message).toContain(`HTTP ${status}`);
      expect(error.message).not.toContain('secret-trace');
      expect(error.message).not.toContain('<');
    }
  });

  it('网络异常（fetch 抛 TypeError）-> 502 LCSC_UPSTREAM，中文提示', async () => {
    const { impl } = makeFetch(() => {
      throw new TypeError('fetch failed: ECONNRESET at 10.0.0.1');
    });
    const error = await catchAsyncLcscError(() => searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl }));
    expect(error.status).toBe(502);
    expect(error.code).toBe('LCSC_UPSTREAM');
    expect(error.message).toContain('无法连接立创商城');
    expect(error.message).not.toContain('ECONNRESET');
    expect(error.message).not.toContain('TypeError');
  });

  it('读取响应体时抛错 -> 502 LCSC_UPSTREAM', async () => {
    const brokenResponse = {
      ok: true,
      status: 200,
      text: () => Promise.reject(new Error('stream closed'))
    } as unknown as Response;
    const { impl } = makeFetch(() => brokenResponse);
    const error = await catchAsyncLcscError(() => searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl }));
    expect(error.status).toBe(502);
    expect(error.code).toBe('LCSC_UPSTREAM');
    expect(error.message).toContain('读取立创商城响应失败');
  });

  it('超时（fetch 一直不返回）-> 502 LCSC_UPSTREAM 超时提示，并中止 signal', async () => {
    let aborted = false;
    const { impl, calls } = makeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        })
    );
    const started = Date.now();
    const error = await catchAsyncLcscError(() => searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl, timeoutMs: 30 }));
    expect(error.status).toBe(502);
    expect(error.code).toBe('LCSC_UPSTREAM');
    expect(error.message).toContain('超时');
    expect(aborted).toBe(true);
    expect(calls).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('无 __NEXT_DATA__ / JSON 解析失败 / 缺少搜索结构 -> 502 LCSC_UPSTREAM', async () => {
    const bodies = [
      '<html><body>nothing useful</body></html>',
      '<script id="__NEXT_DATA__" type="application/json">{not json</script>',
      htmlWithNextData({ props: { pageProps: { soData: {} } } }),
      htmlWithNextData({ props: {} })
    ];
    for (const body of bodies) {
      const { impl } = makeFetch(() => htmlResponse(body));
      const error = await catchAsyncLcscError(() => searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl }));
      expect(error).toBeInstanceOf(LcscError);
      expect(error.status).toBe(502);
      expect(error.code).toBe('LCSC_UPSTREAM');
      expect(error.message).toMatch(/[\u4e00-\u9fa5]/);
    }
  });

  it('失败响应不写入缓存：随后成功请求会重新抓取', async () => {
    const { impl, calls } = makeFetch((_url, _init, index) =>
      index === 1 ? new Response('oops', { status: 500 }) : htmlResponse(fixtureHtml('c8734-page1.html'))
    );
    await catchAsyncLcscError(() => searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl }));
    const result = await searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl });
    expect(calls).toHaveLength(2);
    expect(result.items[0]).toEqual(EXPECTED_C8734);
  });
});

/* ========================================================================== */

describe('searchLcsc：缓存、TTL、LRU 与并发去重', () => {
  it('相同 query+page 在 5 分钟内命中缓存（只抓取一次），到期后重新抓取', async () => {
    let nowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const now = () => nowMs;
    const { impl, calls } = makeFetch(() => htmlResponse(fixtureHtml('c8734-page1.html')));
    const options: LcscServiceOptions = { upstream: 'html' as const, fetchImpl: impl, now };

    const first = await searchLcsc('C8734', 1, options);
    const second = await searchLcsc('C8734', 1, options);
    expect(calls).toHaveLength(1);
    expect(second).toBe(first);
    expect(first.fetchedAt).toBe(new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString());

    // 4 分 59 秒后仍命中
    nowMs += 5 * 60 * 1000 - 1000;
    const third = await searchLcsc('C8734', 1, options);
    expect(third).toBe(first);
    expect(calls).toHaveLength(1);

    // 恰好到 5 分钟 -> 过期重新抓取
    nowMs += 1000;
    const fourth = await searchLcsc('C8734', 1, options);
    expect(calls).toHaveLength(2);
    expect(fourth).not.toBe(first);
    expect(fourth.fetchedAt).toBe(new Date(nowMs).toISOString());
    expect(fourth.items).toEqual(first.items);
  });

  it('query 做 trim 后作为缓存 key（前后空白不产生新请求）', async () => {
    const { impl, calls } = makeFetch(() => htmlResponse(fixtureHtml('c8734-page1.html')));
    await searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl });
    await searchLcsc('  C8734  ', 1, { upstream: 'html' as const, fetchImpl: impl });
    expect(calls).toHaveLength(1);
  });

  it('不同 query 或不同 page 使用不同的缓存条目', async () => {
    const { impl, calls } = makeFetch(() => htmlResponse(fixtureHtml('c8734-page1.html')));
    await searchLcsc('STM32F103C8T6', 1, { upstream: 'html' as const, fetchImpl: impl });
    await searchLcsc('STM32F103C8T6', 2, { upstream: 'html' as const, fetchImpl: impl });
    await searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl });
    expect(calls).toHaveLength(3);
    // 再各请求一次都命中缓存
    await searchLcsc('STM32F103C8T6', 1, { upstream: 'html' as const, fetchImpl: impl });
    await searchLcsc('STM32F103C8T6', 2, { upstream: 'html' as const, fetchImpl: impl });
    await searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl });
    expect(calls).toHaveLength(3);
  });

  it('相同 key 的并发请求只抓取一次，并共享同一响应', async () => {
    const gate = deferred<Response>();
    const { impl, calls } = makeFetch(() => gate.promise);
    const options: LcscServiceOptions = { upstream: 'html' as const, fetchImpl: impl };

    const p1 = searchLcsc('C8734', 1, options);
    const p2 = searchLcsc('C8734', 1, options);
    const p3 = searchLcsc(' C8734 ', 1, options);
    expect(calls).toHaveLength(1);

    gate.resolve(htmlResponse(fixtureHtml('c8734-page1.html')));
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(calls).toHaveLength(1);
    expect(r2).toBe(r1);
    expect(r3).toBe(r1);
    expect(r1.items[0]).toEqual(EXPECTED_C8734);

    // 完成后再请求直接走缓存
    const r4 = await searchLcsc('C8734', 1, options);
    expect(r4).toBe(r1);
    expect(calls).toHaveLength(1);
  });

  it('不同 key 的并发请求互不阻塞，各自抓取一次', async () => {
    const gates: Array<ReturnType<typeof deferred<Response>>> = [];
    const { impl, calls } = makeFetch((_url, _init, index) => {
      const gate = deferred<Response>();
      gates[index - 1] = gate;
      return gate.promise;
    });
    const p1 = searchLcsc('AAA111', 1, { upstream: 'html' as const, fetchImpl: impl });
    const p2 = searchLcsc('BBB222', 1, { upstream: 'html' as const, fetchImpl: impl });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain('k=AAA111');
    expect(calls[1].url).toContain('k=BBB222');

    gates[1].resolve(htmlResponse(fixtureHtml('empty-page1.html')));
    gates[0].resolve(htmlResponse(fixtureHtml('empty-page1.html')));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.items).toEqual([]);
    expect(r2.items).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it('并发请求失败时所有等待者都收到 502，且 in-flight 记录被清除以便重试', async () => {
    const gate = deferred<Response>();
    const { impl, calls } = makeFetch((_url, _init, index) => (index === 1 ? gate.promise : htmlResponse(fixtureHtml('c8734-page1.html'))));
    const options: LcscServiceOptions = { upstream: 'html' as const, fetchImpl: impl };

    const p1 = catchAsyncLcscError(() => searchLcsc('C8734', 1, options));
    const p2 = catchAsyncLcscError(() => searchLcsc('C8734', 1, options));
    expect(calls).toHaveLength(1);

    gate.reject(new TypeError('socket hang up'));
    const [e1, e2] = await Promise.all([p1, p2]);
    expect(e1.status).toBe(502);
    expect(e1.code).toBe('LCSC_UPSTREAM');
    expect(e2.status).toBe(502);
    expect(e1.message).toContain('无法连接立创商城');

    // 失败不会被缓存：下一次调用重新抓取并成功
    const retried = await searchLcsc('C8734', 1, options);
    expect(calls).toHaveLength(2);
    expect(retried.items[0]).toEqual(EXPECTED_C8734);
  });

  it('LRU：超过 cacheMaxEntries 时淘汰最久未使用的条目', async () => {
    const { impl, calls } = makeFetch(() => htmlResponse(fixtureHtml('empty-page1.html')));
    const options: LcscServiceOptions = { upstream: 'html' as const, fetchImpl: impl, cacheMaxEntries: 2 };

    await searchLcsc('A', 1, options); // fetch 1 -> [A]
    await searchLcsc('B', 1, options); // fetch 2 -> [A, B]
    await searchLcsc('A', 1, options); // hit -> [B, A]
    await searchLcsc('C', 1, options); // fetch 3 -> 淘汰 B -> [A, C]
    expect(calls).toHaveLength(3);

    await searchLcsc('B', 1, options); // 未命中 fetch 4 -> 淘汰 A -> [C, B]
    expect(calls).toHaveLength(4);

    await searchLcsc('C', 1, options); // 命中（未被淘汰）-> [B, C]
    expect(calls).toHaveLength(4);

    await searchLcsc('A', 1, options); // 已被淘汰 -> fetch 5
    expect(calls).toHaveLength(5);
  });

  it('默认上限为 100 条：写入第 101 个不同 key 时淘汰最早的一条', async () => {
    const { impl, calls } = makeFetch(() => htmlResponse(fixtureHtml('empty-page1.html')));
    const options: LcscServiceOptions = { upstream: 'html' as const, fetchImpl: impl };
    for (let i = 0; i < 101; i += 1) {
      await searchLcsc(`KEY-${i}`, 1, options);
    }
    expect(calls).toHaveLength(101);
    // 最早的 KEY-0 被淘汰 -> 重新抓取；插入时再淘汰当前最久未使用的 KEY-1
    await searchLcsc('KEY-0', 1, options);
    expect(calls).toHaveLength(102);
    // 仍在缓存内的 KEY-2、KEY-100 以及刚抓取的 KEY-0 都命中
    await searchLcsc('KEY-2', 1, options);
    await searchLcsc('KEY-100', 1, options);
    await searchLcsc('KEY-0', 1, options);
    expect(calls).toHaveLength(102);
    // KEY-1 已被淘汰 -> 重新抓取
    await searchLcsc('KEY-1', 1, options);
    expect(calls).toHaveLength(103);
  });

  it('clearLcscCache 清空模块级缓存后重新抓取', async () => {
    const { impl, calls } = makeFetch(() => htmlResponse(fixtureHtml('c8734-page1.html')));
    await searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl });
    await searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl });
    expect(calls).toHaveLength(1);

    clearLcscCache();
    await searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl });
    expect(calls).toHaveLength(2);
  });

  it('createLcscService 的每个实例拥有独立缓存与清空方法', async () => {
    const first = makeFetch(() => htmlResponse(fixtureHtml('c8734-page1.html')));
    const second = makeFetch(() => htmlResponse(fixtureHtml('c8734-page1.html')));
    const serviceA = createLcscService({ upstream: 'html' as const, fetchImpl: first.impl });
    const serviceB = createLcscService({ upstream: 'html' as const, fetchImpl: second.impl });

    await serviceA.searchLcsc('C8734', 1);
    await serviceA.searchLcsc('C8734', 1);
    await serviceB.searchLcsc('C8734', 1);
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);

    serviceA.clearCache();
    await serviceA.searchLcsc('C8734', 1);
    expect(first.calls).toHaveLength(2);
    expect(second.calls).toHaveLength(1);

    // 实例缓存与模块级默认缓存互不影响
    await searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: first.impl });
    expect(first.calls).toHaveLength(3);
    await serviceA.searchLcsc('C8734', 1);
    expect(first.calls).toHaveLength(3);
  });
});

/* ========================================================================== */

describe('getLcscProduct：编号校验与精确匹配', () => {
  it('搜索第一页并在结果中精确匹配编号（忽略大小写），跳过仅包含该串的其它编号', async () => {
    const records = [
      makeRecord({}, { productCode: 'C999999', productModel: 'OTHER' }),
      makeRecord({}, { productCode: 'C8734', productModel: 'STM32F103C8T6' })
    ];
    const html = htmlWithNextData(nextDataWith(records, { currentPage: 1, countPage: 1, pageSize: 30, total: 2 }));
    const { impl, calls } = makeFetch(() => htmlResponse(html));
    const service = createLcscService({ upstream: 'html' as const, fetchImpl: impl });

    const found = await service.getLcscProduct('c8734');
    expect(found).toMatchObject({ lcscCode: 'C8734', mpn: 'STM32F103C8T6' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://so.szlcsc.com/global.html?k=c8734');
    expect(calls[0].url).not.toContain('page=');

    // 前后空白会被 trim
    const trimmed = await service.getLcscProduct('  C8734  ');
    expect(trimmed?.lcscCode).toBe('C8734');
    // 与直接搜索共享同一缓存 key（大写 C8734 尚未请求过 -> 第 2 次抓取；再查小写走缓存）
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe('https://so.szlcsc.com/global.html?k=C8734');
    await service.getLcscProduct('C8734');
    await service.getLcscProduct('c8734');
    expect(calls).toHaveLength(2);
  });

  it('编号合法但结果中没有精确匹配时返回 null', async () => {
    const { impl } = makeFetch(() => htmlResponse(fixtureHtml('stm32-page1.html')));
    const service = createLcscService({ upstream: 'html' as const, fetchImpl: impl });
    await expect(service.getLcscProduct('C1234567')).resolves.toBeNull();
    // 结果里只有相关型号（如 C1555661），不会模糊匹配
    await expect(service.getLcscProduct('C1555')).resolves.toBeNull();
  });

  it('空结果时返回 null', async () => {
    const { impl } = makeFetch(() => htmlResponse(fixtureHtml('empty-page1.html')));
    const service = createLcscService({ upstream: 'html' as const, fetchImpl: impl });
    await expect(service.getLcscProduct('C8734')).resolves.toBeNull();
  });

  it('非法编号抛 400 BAD_REQUEST 且不发起上游请求', async () => {
    const { impl, calls } = makeFetch(() => htmlResponse(fixtureHtml('c8734-page1.html')));
    const service = createLcscService({ upstream: 'html' as const, fetchImpl: impl });
    const invalid: unknown[] = ['', '   ', 'ABC', 'C12', 'C', 'C-123', 'C123x', 'C 1234', 'X8734', '8734', 'C１２３４', 123, null, undefined, {}];
    for (const code of invalid) {
      const error = await catchAsyncLcscError(() => service.getLcscProduct(code as string));
      expect(error).toBeInstanceOf(LcscError);
      expect(error.status).toBe(400);
      expect(error.code).toBe('BAD_REQUEST');
      expect(error.message).toContain('立创编号格式不正确');
    }
    expect(calls).toHaveLength(0);
  });

  it('最少 3 位数字的编号（如 C123）是合法边界', async () => {
    const html = htmlWithNextData(nextDataWith([makeRecord({}, { productCode: 'C123' })]));
    const { impl, calls } = makeFetch(() => htmlResponse(html));
    const service = createLcscService({ upstream: 'html' as const, fetchImpl: impl });
    await expect(service.getLcscProduct('C123')).resolves.toMatchObject({ lcscCode: 'C123' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://so.szlcsc.com/global.html?k=C123');
  });

  it('模块级 getLcscProduct 与 searchLcsc 共享缓存，上游错误原样抛 502', async () => {
    const { impl, calls } = makeFetch((_url, _init, index) =>
      index === 1 ? htmlResponse(fixtureHtml('c8734-page1.html')) : new Response('bad gateway', { status: 502 })
    );
    const fromProduct = await getLcscProduct('C8734', { upstream: 'html' as const, fetchImpl: impl });
    expect(fromProduct).toEqual(EXPECTED_C8734);
    const fromSearch = await searchLcsc('C8734', 1, { upstream: 'html' as const, fetchImpl: impl });
    expect(fromSearch.items[0]).toEqual(EXPECTED_C8734);
    expect(calls).toHaveLength(1);

    const error = await catchAsyncLcscError(() => getLcscProduct('C999999', { upstream: 'html' as const, fetchImpl: impl }));
    expect(error.status).toBe(502);
    expect(error.code).toBe('LCSC_UPSTREAM');
    expect(error.message).toContain('HTTP 502');
    expect(calls).toHaveLength(2);
  });
});

describe('立创 query/product 快速价格接口', () => {
  function makeProductVO(overrides: AnyRecord = {}): AnyRecord {
    return {
      productId: '8070',
      productCode: 'C7593',
      productModel: 'NE555DR',
      productName: '精密定时器',
      productType: '555定时器/计时器',
      productGradePlateName: 'TI(德州仪器)',
      encapsulationModel: 'SOIC-8',
      productUnit: '个',
      productMinEncapsulationNumber: 2500,
      productMinEncapsulationUnit: '圆盘',
      convesionRatio: 5,
      theRatio: 5,
      minBuyNumber: 1,
      stockNumber: 183144,
      hasStockNow: 'yes',
      remark: '精密定时器 NE555',
      bigImageUrl: 'https://alimg.szlcsc.com/upload/public/product/source/ne555.jpg',
      pdfFileDetailVO: null,
      fileTypeVOList: [
        {
          fileType: 'pdf_property',
          detailVOList: [{ fileUrl: '/upload/public/pdf/source/ne555.pdf', fileName: 'ne555.pdf' }]
        }
      ],
      productPriceList: [
        { startPurchasedNumber: 10, endPurchasedNumber: 29, productPrice: 0.5403 },
        { startPurchasedNumber: 1, endPurchasedNumber: 9, productPrice: 0.6755 },
        { startPurchasedNumber: 30, endPurchasedNumber: -1, productPrice: 0.4708 }
      ],
      ...overrides
    };
  }

  function queryResponse(productVO: AnyRecord | null = makeProductVO()): AnyRecord {
    return {
      code: 200,
      msg: null,
      result: { searchResult: { productRecordList: productVO ? [{ productVO }] : [] } }
    };
  }

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  it('按包装倍数换算阶梯价起止数量为“个”，价格本身不变并映射资料', () => {
    const product = mapQueryProduct(makeProductVO());
    expect(product).not.toBeNull();
    expect(product).toMatchObject({
      lcscCode: 'C7593',
      mpn: 'NE555DR',
      brand: 'TI(德州仪器)',
      pkg: 'SOIC-8',
      category: '555定时器/计时器',
      stock: 183144,
      price: 0.6755,
      minBuy: 5,
      moq: 5,
      unit: '个',
      stockStatus: 'yes',
      productUrl: 'https://item.szlcsc.com/8070.html',
      imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/ne555.jpg',
      datasheetUrl: 'https://atta.szlcsc.com/upload/public/pdf/source/ne555.pdf',
      minPackageQty: 2500,
      minPackageUnit: '圆盘',
      supplier: '立创商城'
    });
    expect(product!.priceTiers).toEqual([
      { start: 5, end: 45, price: 0.6755 },
      { start: 50, end: 145, price: 0.5403 },
      { start: 150, end: -1, price: 0.4708 }
    ]);

    // convesionRatio 缺失时回退 theRatio；spNumber/epNumber/thePrice 同义字段兼容。
    const alt = mapQueryProduct(
      makeProductVO({
        convesionRatio: null,
        theRatio: 100,
        minBuyNumber: 2,
        productPriceList: [{ spNumber: 1, epNumber: 9, thePrice: 0.01 }]
      })
    )!;
    expect(alt.minBuy).toBe(200);
    expect(alt.priceTiers).toEqual([{ start: 100, end: 900, price: 0.01 }]);
    expect(alt.price).toBe(0.01);
  });

  it('仅接受编号完全匹配的记录，忽略无效档位；空结果或非 200 响应按规则处理', () => {
    expect(mapQueryProduct(makeProductVO({ productCode: 'C999999' }), 'C7593')).toBeNull();
    const filtered = mapQueryProduct(
      makeProductVO({
        productPriceList: [
          { startPurchasedNumber: 1, endPurchasedNumber: 9, productPrice: 0.5 },
          { startPurchasedNumber: null, productPrice: 0.4 },
          { startPurchasedNumber: 10, endPurchasedNumber: 20, productPrice: -1 },
          { startPurchasedNumber: 10, endPurchasedNumber: 20, productPrice: 'bad' }
        ]
      })
    )!;
    expect(filtered.priceTiers).toEqual([{ start: 5, end: 45, price: 0.5 }]);

    const wrapped = parseQueryProductResponse(queryResponse(), 'C7593');
    expect(wrapped?.priceTiers).toHaveLength(3);
    expect(parseQueryProductResponse(queryResponse(), 'C8734')).toBeNull();
    expect(parseQueryProductResponse({ code: 200, result: { searchResult: { productRecordList: [] } } }, 'C8734')).toBeNull();
    expect(parseQueryProductResponse({ code: 200, result: {} }, 'C8734')).toBeNull();
    expect(catchSyncLcscError(() => parseQueryProductResponse(null))).toMatchObject({ status: 502, code: 'LCSC_UPSTREAM' });
    expect(catchSyncLcscError(() => parseQueryProductResponse({ code: 500, msg: 'busy' }))).toMatchObject({
      status: 502,
      code: 'LCSC_UPSTREAM'
    });
    // 直接传入 productVO 也可解析
    expect(parseQueryProductResponse(makeProductVO(), 'C7593')?.lcscCode).toBe('C7593');
  });

  it('查询使用 query/product POST 请求、缓存与并发单飞，非法编号不发起请求', async () => {
    let now = 1_000_000;
    const { impl, calls } = makeFetch(async () => jsonResponse(queryResponse()));
    const service = createLcscService({ fetchImpl: impl, now: () => now, cacheTtlMs: 60_000 });

    const [first, second] = await Promise.all([service.getLcscPrice('c7593'), service.getLcscPrice('C7593')]);
    expect(first?.priceTiers).toHaveLength(3);
    expect(second?.lcscCode).toBe('C7593');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(LCSC_QUERY_PRODUCT_URL);
    expect(calls[0].init).toMatchObject({ method: 'POST' });
    const headers = headersOf(calls[0].init);
    expect(headers.origin).toBe('https://so.szlcsc.com');
    expect(headers.referer).toBe('https://so.szlcsc.com/global.html?k=C7593');
    expect(headers['content-type']).toBe('application/json');
    const body = JSON.parse(String(calls[0].init?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      currentPage: 1,
      keyword: 'C7593',
      spotFilter: 1,
      discountFilter: 1,
      hasDataFile: false
    });

    // 缓存命中
    await service.getLcscPrice('C7593');
    expect(calls).toHaveLength(1);
    // 过期后重新请求
    now += 60_001;
    await service.getLcscPrice('C7593');
    expect(calls).toHaveLength(2);

    const error = await catchAsyncLcscError(() => service.getLcscPrice('NOT-A-CODE'));
    expect(error.status).toBe(400);
    expect(calls).toHaveLength(2);
  });

  it('快速接口异常或返回非 200 时回退旧搜索接口，并保留限流错误供客户端冷却', async () => {
    const lcedaBody = {
      code: 200,
      ok: true,
      result: {
        total: 1,
        productList: [
          {
            code: 'C8734',
            model: 'STM32F103C8T6',
            brandName: 'ST(意法半导体)',
            catalogName: '单片机(MCU/MPU/SOC)',
            standard: 'LQFP-48(7x7)',
            stockNumber: '87',
            splitRatio: 1,
            priceList: [{ startNumber: 10, endNumber: -1, price: 7.8 }]
          }
        ]
      }
    };
    const { impl, calls } = makeFetch(async (url) => {
      if (url === LCSC_QUERY_PRODUCT_URL) return jsonResponse({ error: 'bad gateway' }, 502);
      if (url === LCEDA_SEARCH_URL) return jsonResponse(lcedaBody);
      return jsonResponse({}, 404);
    });
    const service = createLcscService({ fetchImpl: impl });
    const fallback = await service.getLcscPrice('C8734');
    expect(fallback).toMatchObject({ lcscCode: 'C8734', mpn: 'STM32F103C8T6' });
    expect(fallback?.priceTiers).toEqual([{ start: 10, end: -1, price: 7.8 }]);
    expect(calls.map((call) => call.url)).toEqual([LCSC_QUERY_PRODUCT_URL, LCEDA_SEARCH_URL]);

    // 快速接口与旧搜索均限流时抛出旧搜索的 418 错误
    const rateLimit = makeFetch(async (url) => {
      if (url === LCSC_QUERY_PRODUCT_URL) return jsonResponse({ error: 'waf' }, 418);
      return htmlResponse('<html><title>访问被拦截！</title>CloudWAF</html>', 418);
    });
    const limited = createLcscService({ fetchImpl: rateLimit.impl });
    const error = await catchAsyncLcscError(() => limited.getLcscPrice('C8734'));
    expect(error.status).toBe(502);
    expect(error.message).toContain('HTTP 418');

    // 快速接口限流且旧搜索返回普通错误时，保留快速接口的 418 信息
    const primary418 = makeFetch(async (url) => {
      if (url === LCSC_QUERY_PRODUCT_URL) return jsonResponse({ error: 'waf' }, 418);
      return htmlResponse('server error', 500);
    });
    const primaryLimited = createLcscService({ fetchImpl: primary418.impl });
    const primaryError = await catchAsyncLcscError(() => primaryLimited.getLcscPrice('C8734'));
    expect(primaryError.message).toContain('HTTP 418');
  });

  it('模块级 getLcscPrice 使用共享缓存，未命中精确编号返回 null', async () => {
    clearLcscCache();
    const { impl, calls } = makeFetch(async () => jsonResponse(queryResponse(makeProductVO({ productCode: 'C1001' }))));
    const missing = await getLcscPrice('C9999', { fetchImpl: impl });
    expect(missing).toBeNull();
    await getLcscPrice('C1001', { fetchImpl: impl });
    await getLcscPrice('C1001', { fetchImpl: impl });
    expect(calls).toHaveLength(2);
    clearLcscCache();
  });
});
