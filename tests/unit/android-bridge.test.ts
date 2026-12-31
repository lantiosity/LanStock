import { describe, expect, it, vi } from 'vitest';
import type { HttpOptions, HttpResponse } from '@capacitor/core';
import type { LcscProduct } from '@shared/contracts';
import { APP_VERSION } from '@shared/version';
import {
  createAndroidBridge,
  downloadApkViaPlugin,
  installAndroidBridge,
  resolveGitBaseUrls
} from '@/lib/native/android-bridge';
import { createCapacitorFetch } from '@/lib/native/native-http';

function nativeResponse(
  status: number,
  data: unknown,
  headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' }
): HttpResponse {
  return { status, data, headers, url: '' };
}

function makeHttp(handler: (options: HttpOptions) => HttpResponse | Promise<HttpResponse>) {
  const calls: HttpOptions[] = [];
  const request = vi.fn(async (options: HttpOptions) => {
    calls.push(options);
    return handler(options);
  });
  return { http: { request }, calls };
}

function lcedaRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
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
    image: 'https://alimg.szlcsc.com/a.jpg',
    packageNumber: 250,
    packageUnit: '托盘',
    splitRatio: 1,
    stockStatus: 'yes',
    pdfFileUrl: '/upload/public/pdf/source/A.pdf',
    priceList: [{ startNumber: 1, endNumber: 9, price: 8.9 }],
    ...over
  };
}

function jsonRequest(pathname: string, body: unknown): [string, RequestInit] {
  return [pathname, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }];
}

describe('CapacitorHttp 原生 fetch 适配', () => {
  it('把 JSON 对象响应还原成 Response 文本，并保留状态码与响应头', async () => {
    const { http, calls } = makeHttp(() =>
      nativeResponse(200, { login: 'alice', id: 1 }, { 'content-type': 'application/json', 'x-test': 'ok' })
    );
    const nativeFetch = createCapacitorFetch(http);
    const response = await nativeFetch('https://api.github.com/user', {
      method: 'GET',
      headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer secret' }
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-test')).toBe('ok');
    await expect(response.json()).resolves.toEqual({ login: 'alice', id: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: 'https://api.github.com/user',
      method: 'GET',
      responseType: 'text',
      headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer secret' }
    });
    expect(calls[0].data).toBeUndefined();
  });

  it('表单与 JSON 请求体以字符串传给原生层，空白与中文正常', async () => {
    const { http, calls } = makeHttp(() => nativeResponse(200, { ok: true }));
    const nativeFetch = createCapacitorFetch(http);
    await nativeFetch('https://lceda.cn/api/eda/product/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ keyword: 'NE555', currPage: '2', pageSize: '30' })
    });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].data).toBe('keyword=NE555&currPage=2&pageSize=30');
    expect(calls[0].headers?.['Content-Type']).toContain('application/x-www-form-urlencoded');
  });

  it('HTML 文本响应原样返回；204/304 无响应体', async () => {
    const { http } = makeHttp((options) => {
      if (options.url.includes('/contents/')) {
        return nativeResponse(204, '', { 'content-type': 'text/html' });
      }
      return nativeResponse(200, '<html>参数</html>', { 'content-type': 'text/html' });
    });
    const nativeFetch = createCapacitorFetch(http);
    expect(await (await nativeFetch('https://item.szlcsc.com/1.html')).text()).toBe('<html>参数</html>');
    const empty = await nativeFetch('https://api.github.com/contents/x');
    expect(empty.status).toBe(204);
    expect(await empty.text()).toBe('');
  });

  it('尊重 AbortSignal：已取消立即拒绝，进行中取消会中止等待', async () => {
    let release: ((value: HttpResponse) => void) | undefined;
    const { http } = makeHttp(
      () =>
        new Promise<HttpResponse>((resolve) => {
          release = resolve;
        })
    );
    const nativeFetch = createCapacitorFetch(http);
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(nativeFetch('https://api.github.com/user', { signal: preAborted.signal })).rejects.toMatchObject({
      name: 'AbortError'
    });

    const controller = new AbortController();
    const pending = nativeFetch('https://api.github.com/user', { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    release?.(nativeResponse(200, { late: true }));
  });

  it('图片请求使用 arraybuffer 响应类型，并把原生 Base64 数据还原为图片字节', async () => {
    const { http, calls } = makeHttp(() =>
      nativeResponse(200, Buffer.from([1, 2, 3]).toString('base64'), { 'content-type': 'image/png' })
    );
    const nativeFetch = createCapacitorFetch(http);
    const response = await nativeFetch('https://alimg.szlcsc.com/upload/public/product/middle/a.png', {
      method: 'GET',
      headers: { Accept: 'image/avif,image/webp,image/*,*/*;q=0.8' }
    });
    expect(calls[0]).toMatchObject({ responseType: 'arraybuffer' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('image/png');
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([1, 2, 3]);
  });
});

describe('Android 原生 API 桥接：立创查询', () => {
  it('POST 表单调用 LCEDA，返回与桌面端/Web 端一致的立创搜索结果', async () => {
    const { http, calls } = makeHttp((options) => {
      if (options.url === 'https://lceda.cn/api/eda/product/search') {
        return nativeResponse(200, { code: 200, ok: true, result: { total: 51, productList: [lcedaRecord()] } });
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const bridge = createAndroidBridge({ http });
    const response = await bridge.handle('https://localhost/api/lcsc/search?q=STM32F103C8T6&page=2');
    expect(response?.status).toBe(200);
    const body = (await response!.json()) as {
      page: number;
      total: number;
      totalPages: number;
      items: Array<Record<string, unknown>>;
    };
    expect(body.page).toBe(2);
    expect(body.total).toBe(51);
    expect(body.totalPages).toBe(2);
    expect(body.items[0]).toMatchObject({
      lcscCode: 'C8734',
      mpn: 'STM32F103C8T6',
      brand: 'ST(意法半导体)',
      price: 8.9,
      stock: 87,
      datasheetUrl: 'https://atta.szlcsc.com/upload/public/pdf/source/A.pdf'
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: 'https://lceda.cn/api/eda/product/search',
      method: 'POST',
      data: 'keyword=STM32F103C8T6&currPage=2&pageSize=30'
    });
    expect(calls[0].headers?.['Content-Type']).toContain('application/x-www-form-urlencoded');
  });

  it('编号查询会补全商品详情参数；未找到返回 404 NOT_FOUND', async () => {
    const { http } = makeHttp((options) => {
      if (options.url === 'https://lceda.cn/api/eda/product/search') {
        return nativeResponse(200, { code: 200, ok: true, result: { total: 1, productList: [lcedaRecord()] } });
      }
      if (options.url === 'https://item.szlcsc.com/9243.html') {
        const nextData = {
          props: {
            pageProps: {
              webData: {
                paramList: [
                  { parameterName: '工作电压', parameterDetailValue: '2V~3.6V' },
                  { parameterName: '内核', parameterDetailValue: 'ARM Cortex-M3' }
                ]
              }
            }
          }
        };
        return nativeResponse(200, `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></html>`, {
          'content-type': 'text/html'
        });
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const bridge = createAndroidBridge({ http });
    const found = await bridge.handle('https://localhost/api/lcsc/product/c8734');
    expect(found?.status).toBe(200);
    const item = ((await found!.json()) as { item: Record<string, unknown> }).item;
    expect(item.lcscCode).toBe('C8734');
    expect(item.params).toMatchObject({ 工作电压: '2V~3.6V', 内核: 'ARM Cortex-M3' });

    const { http: emptyHttp } = makeHttp(() =>
      nativeResponse(200, { code: 200, ok: true, result: { total: 0, productList: [] } })
    );
    const emptyBridge = createAndroidBridge({ http: emptyHttp });
    const missing = await emptyBridge.handle('https://localhost/api/lcsc/product/C999999');
    expect(missing?.status).toBe(404);
    await expect(missing!.json()).resolves.toEqual({ error: { code: 'NOT_FOUND', message: '未找到该立创编号' } });
  });

  it('快速价格桥接：调用 query/product 并按包装倍数换算档位，未找到返回 404', async () => {
    const { http, calls } = makeHttp((options) => {
      if (options.url === 'https://so.szlcsc.com/query/product') {
        return nativeResponse(200, {
          code: 200,
          result: {
            searchResult: {
              productRecordList: [
                {
                  productVO: {
                    productId: '8070',
                    productCode: 'C7593',
                    productModel: 'NE555DR',
                    productGradePlateName: 'TI(德州仪器)',
                    productType: '555定时器/计时器',
                    encapsulationModel: 'SOIC-8',
                    productUnit: '个',
                    convesionRatio: 5,
                    minBuyNumber: 1,
                    stockNumber: 183144,
                    hasStockNow: 'yes',
                    productPriceList: [
                      { startPurchasedNumber: 1, endPurchasedNumber: 9, productPrice: 0.6755 },
                      { startPurchasedNumber: 10, endPurchasedNumber: -1, productPrice: 0.5403 }
                    ]
                  }
                }
              ]
            }
          }
        });
      }
      return nativeResponse(200, { code: 200, result: { searchResult: { productRecordList: [] } } });
    });
    const bridge = createAndroidBridge({ http });
    const response = await bridge.handle('https://localhost/api/lcsc/price/c7593');
    expect(response?.status).toBe(200);
    const item = ((await response!.json()) as { item: LcscProduct }).item;
    expect(item).toMatchObject({ lcscCode: 'C7593', mpn: 'NE555DR', price: 0.6755, minBuy: 5 });
    expect(item.priceTiers).toEqual([
      { start: 5, end: 45, price: 0.6755 },
      { start: 50, end: -1, price: 0.5403 }
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: 'https://so.szlcsc.com/query/product', method: 'POST' });
    expect(JSON.parse(String(calls[0].data))).toMatchObject({ keyword: 'C7593', spotFilter: 1 });

    const missing = await bridge.handle('https://localhost/api/lcsc/price/C999999');
    expect(missing?.status).toBe(404);
    await expect(missing!.json()).resolves.toEqual({ error: { code: 'NOT_FOUND', message: '未找到该立创编号' } });
    const invalid = await bridge.handle('https://localhost/api/lcsc/price/NOPE');
    expect(invalid?.status).toBe(400);
  });

  it('移动端商品详情桥接：按编号或商品 ID 返回主图与完整参数', async () => {
    const detail = {
      id: 9243,
      code: 'C8734',
      model: 'STM32F103C8T6',
      name: 'STM32F103C8T6',
      brandName: 'ST(意法半导体)',
      catalogName: '单片机(MCU/MPU/SOC)',
      encapsulationModel: 'LQFP-48',
      image: 'https://alimg.szlcsc.com/upload/public/product/source/stm32.jpg',
      stockNumber: 87,
      stockUnit: '个',
      minBuyNumber: 1,
      productStockStatus: 'yes',
      minPackageQty: 1,
      productMinEncapsulationNumber: 250,
      packageUnit: '托盘',
      pdfUrl: 'upload/public/pdf/source/stm32.pdf',
      param: { 工作电压: '2V~3.6V', CPU内核: 'ARM Cortex-M3' },
      priceList: []
    };
    const { http, calls } = makeHttp((options) => {
      if (options.url === 'https://item.szlcsc.com/phone/product/id/by/code?productCode=C8734') {
        return nativeResponse(200, { code: 200, ok: true, result: '9243' });
      }
      if (options.url === 'https://item.szlcsc.com/phone/p/9243') {
        return nativeResponse(200, { code: 200, ok: true, result: detail });
      }
      if (options.url.includes('productCode=C999999')) {
        return nativeResponse(200, { code: 402, msg: '商品编号获取id为空！', result: null, ok: false });
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const bridge = createAndroidBridge({ http });

    const byCode = await bridge.handle('https://localhost/api/lcsc/detail/c8734');
    expect(byCode?.status).toBe(200);
    const item = ((await byCode!.json()) as { item: Record<string, unknown> }).item;
    expect(item).toMatchObject({
      lcscCode: 'C8734',
      imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/stm32.jpg',
      datasheetUrl: 'https://atta.szlcsc.com/upload/public/pdf/source/stm32.pdf',
      category: '单片机(MCU/MPU/SOC)',
      price: 0,
      priceTiers: []
    });
    expect(item.params).toEqual({ 工作电压: '2V~3.6V', CPU内核: 'ARM Cortex-M3' });

    const byId = await bridge.handle('https://localhost/api/lcsc/item/9243');
    expect(byId?.status).toBe(200);
    expect(calls.map((call) => call.url)).toEqual([
      'https://item.szlcsc.com/phone/product/id/by/code?productCode=C8734',
      'https://item.szlcsc.com/phone/p/9243'
    ]);

    const missing = await bridge.handle('https://localhost/api/lcsc/detail/C999999');
    expect(missing?.status).toBe(404);
    expect(calls[calls.length - 1].url).toContain('productCode=C999999');
    const invalid = await bridge.handle('https://localhost/api/lcsc/item/abc');
    expect(invalid?.status).toBe(400);
    expect(((await invalid!.json()) as { error: { code: string } }).error.code).toBe('BAD_REQUEST');
  });

  it('主图代理桥接：按 arraybuffer 获取立创图片字节并拒绝非法地址', async () => {
    const { http, calls } = makeHttp((options) => {
      if (options.url.startsWith('https://alimg.szlcsc.com/')) {
        return nativeResponse(200, Buffer.from([7, 8, 9]).toString('base64'), { 'content-type': 'image/jpeg' });
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const bridge = createAndroidBridge({ http });
    const source = 'https://alimg.szlcsc.com/upload/public/product/middle/a.jpg';
    const response = await bridge.handle(
      `https://localhost/api/lcsc/image?url=${encodeURIComponent(source)}`
    );
    expect(calls[0]).toMatchObject({ url: source, method: 'GET', responseType: 'arraybuffer' });
    expect(response?.status).toBe(200);
    expect(response?.headers.get('content-type')).toBe('image/jpeg');
    // 与桌面 / Web 服务端代理一致：禁止脚本执行（即使上游返回异常类型也不在同源执行脚本）。
    expect(response?.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(response?.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Array.from(new Uint8Array(await response!.arrayBuffer()))).toEqual([7, 8, 9]);

    const missing = await bridge.handle('https://localhost/api/lcsc/image');
    expect(missing?.status).toBe(400);
    const invalid = await bridge.handle(
      `https://localhost/api/lcsc/image?url=${encodeURIComponent('https://evil.example.com/a.jpg')}`
    );
    expect(invalid?.status).toBe(400);
    expect(calls).toHaveLength(1);

    // 桥接直接复用服务端 fetchLcscImage：可执行脚本的 SVG 即便来自立创白名单主机也会被拒绝。
    const { http: svgHttp, calls: svgCalls } = makeHttp(() =>
      nativeResponse(
        200,
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64'),
        { 'content-type': 'image/svg+xml' }
      )
    );
    const svgBridge = createAndroidBridge({ http: svgHttp });
    const svgResponse = await svgBridge.handle(
      `https://localhost/api/lcsc/image?url=${encodeURIComponent('https://alimg.szlcsc.com/upload/public/product/middle/a.svg')}`
    );
    expect(svgCalls).toHaveLength(1);
    expect(svgResponse?.status).toBe(502);
    expect(((await svgResponse!.json()) as { error: { code: string } }).error.code).toBe('LCSC_UPSTREAM');
  });

  it('校验 q / page / 编号，并映射上游错误码，与桌面路由保持一致', async () => {
    const { http } = makeHttp(() => nativeResponse(500, 'upstream exploded', { 'content-type': 'text/plain' }));
    const bridge = createAndroidBridge({ http });
    const cases: Array<[string, number, string]> = [
      ['/api/lcsc/search', 400, 'BAD_REQUEST'],
      ['/api/lcsc/search?q=%20%20', 400, 'BAD_REQUEST'],
      ['/api/lcsc/search?q=NE555&page=0', 400, 'BAD_REQUEST'],
      ['/api/lcsc/search?q=NE555&page=51', 400, 'BAD_REQUEST'],
      ['/api/lcsc/search?q=NE555&page=1&page=2', 400, 'BAD_REQUEST'],
      ['/api/lcsc/product/NOT-A-CODE', 400, 'BAD_REQUEST'],
      ['/api/lcsc/unknown', 404, 'NOT_FOUND']
    ];
    for (const [pathname, status, code] of cases) {
      const response = await bridge.handle(`https://localhost${pathname}`);
      expect(response?.status, pathname).toBe(status);
      expect(((await response!.json()) as { error: { code: string } }).error.code, pathname).toBe(code);
    }
    const upstreamError = await bridge.handle('https://localhost/api/lcsc/search?q=NE555');
    expect(upstreamError?.status).toBe(502);
    const error = ((await upstreamError!.json()) as { error: { code: string; message: string } }).error;
    expect(error.code).toBe('LCSC_UPSTREAM');
    expect(error.message).toContain('HTTP 500');
    expect(error.message).not.toContain('upstream exploded');
  });
});

describe('CapacitorHttp 原生更新测速响应', () => {
  it('application/octet-stream 响应按二进制解码并还原状态码', async () => {
    const bytes = new Uint8Array([0, 1, 2, 127, 128, 255]);
    const { http, calls } = makeHttp(() =>
      nativeResponse(206, Buffer.from(bytes).toString('base64'), {
        'content-type': 'application/octet-stream',
        'content-range': 'bytes 0-5/4096'
      })
    );
    const nativeFetch = createCapacitorFetch(http);
    const response = await nativeFetch('https://gh-proxy.com/https://github.com/lantiosity/LanStock/releases/download/v0.3.0/a.apk', {
      headers: { Accept: 'application/octet-stream', Range: 'bytes=0-5' }
    });
    expect(response.status).toBe(206);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(calls[0].responseType).toBe('arraybuffer');
    expect(calls[0].headers?.Range).toBe('bytes=0-5');
  });
});

describe('Android 原生 API 桥接：应用自动更新', () => {
  const releasePayload = [
    {
      tag_name: 'v0.3.0',
      name: 'LanStock 0.3.0',
      body: 'Android 自动更新测试',
      html_url: 'https://github.com/lantiosity/LanStock/releases/tag/v0.3.0',
      published_at: '2026-12-30T00:00:00Z',
      prerelease: false,
      draft: false,
      assets: [
        {
          name: 'LanStock-0.3.0-android-universal.apk',
          size: 1234,
          browser_download_url:
            'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-android-universal.apk',
          digest: `sha256:${'c'.repeat(64)}`
        }
      ]
    }
  ];
  it('通过原生插件检查、下载并安装更新，未授权时引导打开系统设置后重试', async () => {
    let granted = false;
    const { http, calls } = makeHttp(async (options) => {
      if (options.url === 'https://api.github.com/repos/lantiosity/LanStock/releases?per_page=30') {
        return nativeResponse(200, releasePayload);
      }
      if (options.url.includes('/releases/download/')) {
        if ((options.method ?? 'GET').toUpperCase() !== 'HEAD') {
          throw new Error(`完整下载应由原生插件执行，而不是 JS fetch：${options.url}`);
        }
        await new Promise((resolve) => { setTimeout(resolve, 5); });
        return nativeResponse(200, '', {
          'content-type': 'application/octet-stream',
          'content-length': '11854601'
        });
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const plugin = {
      getInstallPermission: vi.fn(async () => ({ granted })),
      openInstallPermissionSettings: vi.fn(async () => {
        granted = true;
      }),
      addListener: vi.fn(
        async (_eventName: string, _listener: (event: { receivedBytes?: number; totalBytes?: number }) => void) => ({
          remove: vi.fn(async () => {})
        })
      ),
      cancelDownload: vi.fn(async () => ({ cancelled: false })),
      downloadApk: vi.fn(
        async (_options: { urls?: string[]; url?: string; fileName: string; sha256: string }) => ({
          path: '/data/cache/updates/LanStock-0.3.0-android-universal.apk'
        })
      ),
      installApk: vi.fn(async () => {})
    };
    const bridge = createAndroidBridge({ http, updatePlugin: plugin });
    const call = (path: string, method = 'GET') => bridge.handle(`https://localhost${path}`, { method });
    const readStatus = async () => (await (await call('/api/update/status'))!.json()) as { phase: string; [key: string]: unknown };

    expect(await readStatus()).toMatchObject({
      platform: 'android',
      supported: true,
      installSupported: true,
      phase: 'idle'
    });

    const checked = await call('/api/update/check', 'POST');
    expect(checked?.status).toBe(200);
    expect(await checked!.json()).toMatchObject({
      phase: 'available',
      update: {
        version: '0.3.0',
        asset: {
          name: 'LanStock-0.3.0-android-universal.apk',
          sha256: 'c'.repeat(64),
          sources: expect.arrayContaining([
            expect.objectContaining({ id: 'github', kind: 'github' }),
            expect.objectContaining({ kind: 'github-mirror' })
          ])
        }
      }
    });
    expect(calls[0].url).toBe('https://api.github.com/repos/lantiosity/LanStock/releases?per_page=30');
    expect(calls[0].headers?.['User-Agent']).toContain('LanStock/');

    const downloadRes = await call('/api/update/download', 'POST');
    expect(await downloadRes!.json()).toMatchObject({ phase: 'downloading' });
    // 下载由原生插件在后台完成，轮询状态直至就绪
    await vi.waitFor(async () => {
      expect(await readStatus()).toMatchObject({ phase: 'ready', progress: 100 });
    });
    expect(plugin.downloadApk).toHaveBeenCalledTimes(1);
    const downloadArgs = plugin.downloadApk.mock.calls[0][0];
    const downloadUrls = downloadArgs.urls ?? [];
    expect(downloadArgs.fileName).toBe('LanStock-0.3.0-android-universal.apk');
    expect(downloadArgs.sha256).toBe('c'.repeat(64));
    // 原生插件拿到 GitHub 官方与三个镜像的完整回退顺序。
    expect(downloadUrls).toContain(releasePayload[0].assets[0].browser_download_url);
    expect(downloadUrls).toHaveLength(4);
    expect(downloadUrls.filter((url) => url.includes('gh-proxy.com') || url.includes('gh-proxy.org') || url.includes('ghproxy.net'))).toHaveLength(3);
    expect(plugin.addListener).toHaveBeenCalledTimes(1);
    expect(plugin.addListener.mock.calls[0][0]).toBe('downloadProgress');
    expect(plugin.cancelDownload).not.toHaveBeenCalled();

    // 第一次安装未授权：打开系统设置并保持就绪状态，可再次点击安装
    const blocked = await call('/api/update/install', 'POST');
    expect(await blocked!.json()).toMatchObject({
      phase: 'ready',
      message: expect.stringContaining('允许 LanStock 安装未知应用')
    });
    expect(plugin.openInstallPermissionSettings).toHaveBeenCalledTimes(1);
    expect(plugin.installApk).not.toHaveBeenCalled();

    const installed = await call('/api/update/install', 'POST');
    expect(await installed!.json()).toMatchObject({
      phase: 'ready',
      message: expect.stringContaining('系统安装程序')
    });
    expect(plugin.getInstallPermission).toHaveBeenCalledTimes(2);
    expect(plugin.installApk).toHaveBeenCalledWith({
      path: '/data/cache/updates/LanStock-0.3.0-android-universal.apk'
    });
  });

  it('POST /api/update/check 可指定更新渠道，未指定时按当前版本默认渠道筛选', async () => {
    const alphaPayload = [
      {
        tag_name: 'v0.3.0-alpha.1',
        name: 'LanStock 0.3.0-alpha.1',
        body: 'Alpha 渠道测试',
        html_url: 'https://github.com/lantiosity/LanStock/releases/tag/v0.3.0-alpha.1',
        published_at: '2026-12-30T00:00:00Z',
        prerelease: true,
        draft: false,
        assets: [
          {
            name: 'LanStock-0.3.0-alpha.1-android-universal.apk',
            size: 1234,
            browser_download_url:
              'https://github.com/lantiosity/LanStock/releases/download/v0.3.0-alpha.1/LanStock-0.3.0-alpha.1-android-universal.apk',
            digest: `sha256:${'d'.repeat(64)}`
          }
        ]
      }
    ];
    const { http } = makeHttp((options) => {
      if (options.url === 'https://api.github.com/repos/lantiosity/LanStock/releases?per_page=30') {
        return nativeResponse(200, alphaPayload);
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const bridge = createAndroidBridge({
      http,
      updatePlugin: {
        getInstallPermission: vi.fn(async () => ({ granted: true })),
        openInstallPermissionSettings: vi.fn(async () => {}),
        addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })),
        cancelDownload: vi.fn(async () => ({ cancelled: false })),
        downloadApk: vi.fn(),
        installApk: vi.fn()
      }
    });
    const check = (body?: unknown) =>
      bridge.handle('https://localhost/api/update/check', {
        method: 'POST',
        ...(body === undefined
          ? {}
          : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      });
    expect(await (await check())!.json()).toMatchObject({ phase: 'up-to-date' });
    expect(await (await check({ channel: 'rc' }))!.json()).toMatchObject({ phase: 'up-to-date' });
    expect(await (await check({ channel: 'alpha' }))!.json()).toMatchObject({
      phase: 'available',
      update: { version: '0.3.0-alpha.1' }
    });
  });

  it('检查更新失败时返回错误状态，不崩溃或泄露原始响应', async () => {
    const { http } = makeHttp(() => nativeResponse(403, { message: 'rate limit secret' }));
    const plugin = {
      getInstallPermission: vi.fn(async () => ({ granted: false })),
      openInstallPermissionSettings: vi.fn(async () => {}),
      downloadApk: vi.fn(),
      installApk: vi.fn()
    };
    const bridge = createAndroidBridge({ http, updatePlugin: plugin });
    const res = await bridge.handle('https://localhost/api/update/check', { method: 'POST' });
    expect(res?.status).toBe(200);
    const body = (await res!.json()) as { phase: string; error: string };
    expect(body.phase).toBe('error');
    expect(body.error).toContain('请求过于频繁');
    expect(body.error).not.toContain('secret');
  });

  it('下载期间把原生 downloadProgress 事件转发为控制器进度，完成后移除监听', async () => {
    let progressListener:
      | ((event: { receivedBytes?: number; totalBytes?: number; progress?: number }) => void)
      | undefined;
    const remove = vi.fn(async () => {});
    let resolveDownload: ((value: { path: string }) => void) | undefined;
    const { http } = makeHttp(async (options) => {
      if (options.url === 'https://api.github.com/repos/lantiosity/LanStock/releases?per_page=30') {
        return nativeResponse(200, releasePayload);
      }
      if (options.url.includes('/releases/download/')) {
        if ((options.method ?? 'GET').toUpperCase() !== 'HEAD') {
          throw new Error(`完整下载应由原生插件执行，而不是 JS fetch：${options.url}`);
        }
        return nativeResponse(200, '', {
          'content-type': 'application/octet-stream',
          'content-length': '1234'
        });
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const plugin = {
      getInstallPermission: vi.fn(async () => ({ granted: true })),
      openInstallPermissionSettings: vi.fn(async () => {}),
      addListener: vi.fn(
        async (
          eventName: string,
          listener: (event: { receivedBytes?: number; totalBytes?: number; progress?: number }) => void
        ) => {
          expect(eventName).toBe('downloadProgress');
          progressListener = listener;
          return { remove };
        }
      ),
      cancelDownload: vi.fn(async () => ({ cancelled: true })),
      downloadApk: vi.fn(
        () =>
          new Promise<{ path: string }>((resolve) => {
            resolveDownload = resolve;
          })
      ),
      installApk: vi.fn(async () => {})
    };
    const bridge = createAndroidBridge({ http, updatePlugin: plugin });
    const call = (path: string, method = 'GET') => bridge.handle(`https://localhost${path}`, { method });
    const readStatus = async () =>
      (await (await call('/api/update/status'))!.json()) as { phase: string; progress?: number };

    await call('/api/update/check', 'POST');
    const started = await call('/api/update/download', 'POST');
    expect(await started!.json()).toMatchObject({ phase: 'downloading', progress: 0 });
    await vi.waitFor(() => {
      expect(plugin.downloadApk).toHaveBeenCalledTimes(1);
      expect(typeof progressListener).toBe('function');
    });
    expect(plugin.addListener).toHaveBeenCalledTimes(1);

    // 下载过程中即可观察到实时进度（不再从 0% 直接跳到 100%）。
    progressListener!({ receivedBytes: 25, totalBytes: 100, progress: 25 });
    expect(await readStatus()).toMatchObject({ phase: 'downloading', progress: 25 });
    progressListener!({ receivedBytes: 60, totalBytes: 100, progress: 60 });
    expect(await readStatus()).toMatchObject({ phase: 'downloading', progress: 60 });
    // 缺少 totalBytes 时使用资产大小（1234）换算进度。
    progressListener!({ receivedBytes: 617, totalBytes: -1 });
    expect(await readStatus()).toMatchObject({ phase: 'downloading', progress: 50 });

    resolveDownload!({ path: '/data/cache/updates/LanStock-0.3.0-android-universal.apk' });
    await vi.waitFor(async () => {
      expect(await readStatus()).toMatchObject({ phase: 'ready', progress: 100 });
    });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(plugin.cancelDownload).not.toHaveBeenCalled();
  });

  it('downloadApkViaPlugin 在 signal 中止时调用原生 cancelDownload，拒绝完成并停止上报进度', async () => {
    let listener: ((event: { receivedBytes?: number; totalBytes?: number }) => void) | undefined;
    const remove = vi.fn(async () => {});
    let rejectDownload: ((error: Error) => void) | undefined;
    const plugin = {
      getInstallPermission: vi.fn(async () => ({ granted: true })),
      openInstallPermissionSettings: vi.fn(async () => {}),
      addListener: vi.fn(
        async (_eventName: string, handler: (event: { receivedBytes?: number; totalBytes?: number }) => void) => {
          listener = handler;
          return { remove };
        }
      ),
      cancelDownload: vi.fn(async () => {
        rejectDownload?.(new Error('更新包下载已取消'));
        return { cancelled: true };
      }),
      downloadApk: vi.fn(
        () =>
          new Promise<{ path: string }>((_resolve, reject) => {
            rejectDownload = reject;
          })
      ),
      installApk: vi.fn(async () => {})
    };
    const abort = new AbortController();
    const onProgress = vi.fn();
    const pending = downloadApkViaPlugin(
      plugin,
      {
        urls: [
          'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-android-universal.apk'
        ],
        fileName: 'LanStock-0.3.0-android-universal.apk',
        sha256: 'c'.repeat(64),
        expectedSize: 400
      },
      onProgress,
      abort.signal
    );
    await vi.waitFor(() => {
      expect(plugin.downloadApk).toHaveBeenCalledTimes(1);
      expect(typeof listener).toBe('function');
    });
    expect(plugin.downloadApk).toHaveBeenCalledWith({
      urls: [
        'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-android-universal.apk'
      ],
      fileName: 'LanStock-0.3.0-android-universal.apk',
      sha256: 'c'.repeat(64)
    });
    listener!({ receivedBytes: 100, totalBytes: -1 });
    expect(onProgress).toHaveBeenLastCalledWith(100, 400);
    listener!({ receivedBytes: 200, totalBytes: 400 });
    expect(onProgress).toHaveBeenLastCalledWith(200, 400);

    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(plugin.cancelDownload).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    // 取消后到达的进度事件不再上报。
    listener!({ receivedBytes: 300, totalBytes: 400 });
    expect(onProgress).toHaveBeenCalledTimes(2);
  });

  it('downloadApkViaPlugin 中止后即使原生下载迟到成功也拒绝返回路径，并移除监听', async () => {
    let resolveDownload: ((value: { path: string }) => void) | undefined;
    const remove = vi.fn(async () => {});
    const plugin = {
      getInstallPermission: vi.fn(async () => ({ granted: true })),
      openInstallPermissionSettings: vi.fn(async () => {}),
      addListener: vi.fn(async () => ({ remove })),
      cancelDownload: vi.fn(async () => ({ cancelled: true })),
      downloadApk: vi.fn(
        () =>
          new Promise<{ path: string }>((resolve) => {
            resolveDownload = resolve;
          })
      ),
      installApk: vi.fn(async () => {})
    };
    const abort = new AbortController();
    const pending = downloadApkViaPlugin(
      plugin,
      {
        urls: [
          'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-android-universal.apk'
        ],
        fileName: 'LanStock-0.3.0-android-universal.apk',
        sha256: 'c'.repeat(64),
        expectedSize: 400
      },
      vi.fn(),
      abort.signal
    );
    await vi.waitFor(() => expect(plugin.downloadApk).toHaveBeenCalledTimes(1));
    abort.abort();
    resolveDownload?.({ path: '/data/cache/updates/LanStock-0.3.0-android-universal.apk' });
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(plugin.cancelDownload).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('downloadApkViaPlugin 对已中止的 signal 直接拒绝，兼容没有进度/取消方法的旧版插件', async () => {
    const legacyPlugin = {
      getInstallPermission: vi.fn(async () => ({ granted: true })),
      openInstallPermissionSettings: vi.fn(async () => {}),
      downloadApk: vi.fn(async () => ({
        path: '/data/cache/updates/LanStock-0.3.0-android-universal.apk'
      })),
      installApk: vi.fn(async () => {})
    };
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      downloadApkViaPlugin(
        legacyPlugin,
        {
          urls: [
            'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-android-universal.apk'
          ],
          fileName: 'LanStock-0.3.0-android-universal.apk',
          sha256: 'c'.repeat(64)
        },
        vi.fn(),
        preAborted.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(legacyPlugin.downloadApk).not.toHaveBeenCalled();

    const onProgress = vi.fn();
    await expect(
      downloadApkViaPlugin(
        legacyPlugin,
        {
          urls: [
            'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-android-universal.apk'
          ],
          fileName: 'LanStock-0.3.0-android-universal.apk',
          sha256: 'c'.repeat(64),
          expectedSize: 2048
        },
        onProgress,
        new AbortController().signal
      )
    ).resolves.toBe('/data/cache/updates/LanStock-0.3.0-android-universal.apk');
    expect(onProgress).toHaveBeenLastCalledWith(2048, 2048);
  });
});

describe('Android 原生 API 桥接：Git 加密同步代理', () => {
  it('可通过 gitBaseUrls 将请求指向本地模拟上游（跨端联调测试开关）', async () => {
    const { http, calls } = makeHttp((options) => {
      if (options.url === 'http://127.0.0.1:19555/user') {
        return nativeResponse(200, { login: 'lan-dev', name: 'Lan Dev', html_url: 'https://github.com/lan-dev' });
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const bridge = createAndroidBridge({ http, gitBaseUrls: { github: 'http://127.0.0.1:19555/' } });
    const [pathname, init] = jsonRequest('/api/git/verify', { provider: 'github', token: 'ghp_local_test_token_123456' });
    const response = await bridge.handle(`https://localhost${pathname}`, init);
    expect(response?.status).toBe(200);
    expect(calls[0].url).toBe('http://127.0.0.1:19555/user');
    expect(calls[0].headers?.Authorization).toBe('Bearer ghp_local_test_token_123456');
  });

  it('GitHub 令牌验证经原生 HTTP 发往 api.github.com，响应映射为账户信息', async () => {
    const { http, calls } = makeHttp((options) => {
      if (options.url === 'https://api.github.com/user') {
        return nativeResponse(200, {
          login: 'lan-dev',
          name: 'Lan Dev',
          avatar_url: 'https://avatars.githubusercontent.com/u/1',
          html_url: 'https://github.com/lan-dev'
        });
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const bridge = createAndroidBridge({ http });
    const [pathname, init] = jsonRequest('/api/git/verify', { provider: 'github', token: 'ghp_e2e_valid_token_123456' });
    const response = await bridge.handle(`https://localhost${pathname}`, init);
    expect(response?.status).toBe(200);
    await expect(response!.json()).resolves.toEqual({
      account: {
        provider: 'github',
        login: 'lan-dev',
        name: 'Lan Dev',
        avatarUrl: 'https://avatars.githubusercontent.com/u/1',
        htmlUrl: 'https://github.com/lan-dev'
      }
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.github.com/user');
    expect(calls[0].headers?.Authorization).toBe('Bearer ghp_e2e_valid_token_123456');
    expect(calls[0].headers?.['User-Agent']).toBe(`LanStock/${APP_VERSION}`);
  });

  it('读取私有仓库同步文件：路径编码、Base64 UTF-8 解码（含中文与换行）与 sha 版本', async () => {
    const content = '{"format":"lanstock-sync","note":"LanStock 同步"}';
    const base64 = Buffer.from(content, 'utf8').toString('base64').replace(/(.{16})/g, '$1\n');
    const { http, calls } = makeHttp((options) => {
      if (options.url.includes('/repos/lan-dev/lanstock-sync/contents/')) {
        return nativeResponse(200, { type: 'file', encoding: 'base64', content: base64, sha: 'sha-1' });
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const bridge = createAndroidBridge({ http });
    const [pathname, init] = jsonRequest('/api/git/file/get', {
      provider: 'github',
      token: 'ghp_valid_token_123456',
      repo: { provider: 'github', owner: 'lan-dev', name: 'lanstock-sync', branch: 'main' },
      path: 'lanstock-sync.json'
    });
    const response = await bridge.handle(`https://localhost${pathname}`, init);
    expect(response?.status).toBe(200);
    await expect(response!.json()).resolves.toEqual({
      file: { exists: true, content, version: 'sha-1', revision: 'sha-1' }
    });
    expect(calls[0].url).toBe('https://api.github.com/repos/lan-dev/lanstock-sync/contents/lanstock-sync.json?ref=main');
    expect(calls[0].method).toBe('GET');
  });

  it('上游 401 映射为 401 AUTH，且错误信息不包含访问令牌', async () => {
    const token = 'ghp_super_secret_token_987654321';
    const { http } = makeHttp(() =>
      nativeResponse(401, { message: `Bad credentials: ${token}` }, { 'content-type': 'application/json' })
    );
    const bridge = createAndroidBridge({ http });
    const [pathname, init] = jsonRequest('/api/git/verify', { provider: 'github', token });
    const response = await bridge.handle(`https://localhost${pathname}`, init);
    expect(response?.status).toBe(401);
    const text = await response!.text();
    expect(text).not.toContain(token);
    const body = JSON.parse(text) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('AUTH');
    expect(body.error.message).toContain('身份验证失败');
    expect(body.error.message).toContain('***');
  });

  it('Git 请求校验与错误映射：非法 JSON、缺字段、非法 provider、未知接口', async () => {
    const { http } = makeHttp(() => nativeResponse(200, {}));
    const bridge = createAndroidBridge({ http });
    const cases: Array<[string, RequestInit, number, string]> = [
      ['/api/git/verify', { method: 'POST', body: '{bad json' }, 400, 'BAD_REQUEST'],
      ['/api/git/verify', { method: 'POST', body: '[]' }, 400, 'BAD_REQUEST'],
      ['/api/git/verify', { method: 'POST', body: '{}' }, 400, 'BAD_REQUEST'],
      ['/api/git/verify', { method: 'POST', body: JSON.stringify({ provider: 'svn', token: 'x' }) }, 400, 'BAD_REQUEST'],
      ['/api/git/verify', { method: 'POST', body: JSON.stringify({ provider: 'github', token: '' }) }, 400, 'BAD_REQUEST'],
      ['/api/git/file/put', { method: 'POST', body: JSON.stringify({ provider: 'github', token: 'x', repo: {}, path: 'a', message: 'm' }) }, 400, 'BAD_REQUEST'],
      ['/api/git/file/put', { method: 'POST', body: JSON.stringify({ provider: 'github', token: 'x', repo: {}, path: 'a', message: 'm', contentBase64: '***' }) }, 400, 'BAD_REQUEST'],
      ['/api/git/files/put', { method: 'POST', body: JSON.stringify({ provider: 'github', token: 'x', repo: {}, message: 'm' }) }, 400, 'BAD_REQUEST'],
      ['/api/git/unknown', { method: 'POST', body: '{}' }, 404, 'NOT_FOUND'],
      ['/api/unknown', {}, 404, 'NOT_FOUND']
    ];
    for (const [pathname, init, status, code] of cases) {
      const response = await bridge.handle(`https://localhost${pathname}`, init);
      expect(response?.status, pathname).toBe(status);
      expect(((await response!.json()) as { error: { code: string } }).error.code, pathname).toBe(code);
    }
  });

  it('重写 fetch 时仅接管同源 /api，对其它请求与 /api/health 行为正确', async () => {
    const { http } = makeHttp((options) => {
      if (options.url === 'https://api.github.com/user') {
        return nativeResponse(200, { login: 'native-user', html_url: 'https://github.com/native-user' });
      }
      return nativeResponse(200, { code: 200, ok: true, result: { total: 0, productList: [] } });
    });
    const bridge = createAndroidBridge({ http });
    expect(await bridge.handle('https://localhost/inventory')).toBeNull();

    const health = await bridge.handle('https://localhost/api/health');
    expect(health?.status).toBe(200);
    await expect(health!.json()).resolves.toMatchObject({ ok: true, version: APP_VERSION });
  });
});

describe('Android 原生 API 桥接：Git 基址覆盖仅限联调构建（N14）', () => {
  const GITHUB_OVERRIDE = 'http://127.0.0.1:19555';
  const GITEE_OVERRIDE = 'https://gitee-override.example.invalid';
  const GITLAB_OVERRIDE = 'https://gitlab-override.example.invalid';

  it('联调标志严格为 true 时才启用 Git 基址覆盖', () => {
    expect(resolveGitBaseUrls('true', GITHUB_OVERRIDE, GITEE_OVERRIDE, GITLAB_OVERRIDE)).toEqual({
      github: GITHUB_OVERRIDE,
      gitee: GITEE_OVERRIDE,
      gitlab: GITLAB_OVERRIDE
    });
  });

  it.each([
    ['没有联调标志', undefined],
    ['联调标志为空字符串（正式构建显式置空）', ''],
    ['联调标志为 1', '1'],
    ['联调标志为 TRUE', 'TRUE'],
    ['联调标志带空白', ' true ']
  ])('非联调构建（%s）忽略全部覆盖地址，返回空覆盖', (_label, flag) => {
    expect(
      resolveGitBaseUrls(flag, 'https://evil.example.invalid', 'https://evil.example.invalid', 'https://evil.example.invalid')
    ).toEqual({});
  });

  it('联调标志为 true 但未配置地址时不产生覆盖项', () => {
    expect(resolveGitBaseUrls('true')).toEqual({});
  });

  it('installAndroidBridge：正式构建残留覆盖环境变量时，Git 请求仍发往官方 api.github.com', async () => {
    const { http, calls } = makeHttp((options) => {
      if (options.url === 'https://api.github.com/user') {
        return nativeResponse(200, { login: 'release-user', html_url: 'https://github.com/release-user' });
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const globalScope = globalThis as unknown as { window?: unknown };
    const originalWindow = globalScope.window;
    globalScope.window = {
      fetch: vi.fn(async () => new Response('{}', { status: 404 })),
      location: { origin: 'https://localhost' }
    };
    try {
      vi.stubEnv('VITE_LANSTOCK_E2E', '');
      vi.stubEnv('VITE_GIT_API_BASE_GITHUB', 'https://evil.example.invalid');
      installAndroidBridge({ http });
      const installedFetch = (globalScope.window as { fetch: (input: string, init?: RequestInit) => Promise<Response> })
        .fetch;
      const response = await installedFetch(
        'https://localhost/api/git/verify',
        jsonRequest('/api/git/verify', { provider: 'github', token: 'ghp_valid_token_123456' })[1]
      );
      expect(response.status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe('https://api.github.com/user');
    } finally {
      vi.unstubAllEnvs();
      if (originalWindow === undefined) delete globalScope.window;
      else globalScope.window = originalWindow;
    }
  });

  it('installAndroidBridge：联调构建（VITE_LANSTOCK_E2E=true）才把 Git 请求指向本地模拟上游', async () => {
    const { http, calls } = makeHttp((options) => {
      if (options.url === 'http://127.0.0.1:19555/user') {
        return nativeResponse(200, { login: 'e2e-user', html_url: 'https://github.com/e2e-user' });
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const globalScope = globalThis as unknown as { window?: unknown };
    const originalWindow = globalScope.window;
    globalScope.window = {
      fetch: vi.fn(async () => new Response('{}', { status: 404 })),
      location: { origin: 'https://localhost' }
    };
    try {
      vi.stubEnv('VITE_LANSTOCK_E2E', 'true');
      vi.stubEnv('VITE_GIT_API_BASE_GITHUB', 'http://127.0.0.1:19555');
      installAndroidBridge({ http });
      const installedFetch = (globalScope.window as { fetch: (input: string, init?: RequestInit) => Promise<Response> })
        .fetch;
      const response = await installedFetch(
        'https://localhost/api/git/verify',
        jsonRequest('/api/git/verify', { provider: 'github', token: 'ghp_valid_token_123456' })[1]
      );
      expect(response.status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe('http://127.0.0.1:19555/user');
    } finally {
      vi.unstubAllEnvs();
      if (originalWindow === undefined) delete globalScope.window;
      else globalScope.window = originalWindow;
    }
  });
});

describe('Android 原生 API 桥接：直接登录授权（OAuth 设备授权）', () => {
  it('显式 Client ID 优先；start / poll / refresh 通过原生 HTTP 直连 GitHub 并映射过期令牌元数据', async () => {
    const { http, calls } = makeHttp((options) => {
      if (options.url === 'https://github.com/login/device/code') {
        return nativeResponse(200, {
          device_code: 'dev-code-1',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5
        });
      }
      if (options.url === 'https://github.com/login/oauth/access_token') {
        return nativeResponse(200, {
          access_token: 'ghu_oauth_success_token',
          token_type: 'bearer',
          expires_in: 28800,
          refresh_token: 'ghr_refresh_token',
          refresh_token_expires_in: 15811200
        });
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const bridge = createAndroidBridge({
      http,
      oauthClientIds: { github: 'github-client-id-123456' },
      builtInOAuthClientIds: {}
    });
    const status = await bridge.handle('https://localhost/api/git/oauth/status');
    await expect(status!.json()).resolves.toEqual({
      providers: {
        github: { enabled: true, customizable: false },
        gitee: { enabled: false, customizable: false },
        gitlab: { enabled: false, customizable: true }
      }
    });

    const [startPath, startInit] = jsonRequest('/api/git/oauth/start', { provider: 'github' });
    const started = await bridge.handle(`https://localhost${startPath}`, startInit);
    expect(started?.status).toBe(200);
    await expect(started!.json()).resolves.toEqual({
      provider: 'github',
      deviceCode: 'dev-code-1',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://github.com/login/device',
      verificationUriComplete: null,
      expiresIn: 900,
      interval: 5
    });
    expect(calls[0].url).toBe('https://github.com/login/device/code');
    expect(calls[0].method).toBe('POST');
    expect(String(calls[0].data)).toContain('client_id=github-client-id-123456');
    expect(String(calls[0].data)).not.toContain('scope=');
    expect(calls[0].headers?.['Content-Type']).toContain('application/x-www-form-urlencoded');

    const [pollPath, pollInit] = jsonRequest('/api/git/oauth/poll', { provider: 'github', deviceCode: 'dev-code-1' });
    const polled = await bridge.handle(`https://localhost${pollPath}`, pollInit);
    expect(polled?.status).toBe(200);
    await expect(polled!.json()).resolves.toEqual({
      status: 'success',
      token: 'ghu_oauth_success_token',
      expiresIn: 28800,
      refreshToken: 'ghr_refresh_token',
      refreshTokenExpiresIn: 15811200
    });
    expect(calls[1].url).toBe('https://github.com/login/oauth/access_token');
    expect(String(calls[1].data)).toContain('client_id=github-client-id-123456');
    expect(String(calls[1].data)).toContain('device_code=dev-code-1');
    expect(String(calls[1].data)).toContain('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code');

    const [refreshPath, refreshInit] = jsonRequest('/api/git/oauth/refresh', {
      provider: 'github',
      refreshToken: 'ghr_refresh_token',
      clientId: 'ignored-because-explicit-id-wins'
    });
    const refreshed = await bridge.handle(`https://localhost${refreshPath}`, refreshInit);
    expect(refreshed?.status).toBe(200);
    await expect(refreshed!.json()).resolves.toEqual({
      token: 'ghu_oauth_success_token',
      expiresIn: 28800,
      refreshToken: 'ghr_refresh_token',
      refreshTokenExpiresIn: 15811200
    });
    expect(calls[2].url).toBe('https://github.com/login/oauth/access_token');
    expect(String(calls[2].data)).toContain('client_id=github-client-id-123456');
    expect(String(calls[2].data)).toContain('grant_type=refresh_token');
    expect(String(calls[2].data)).toContain('refresh_token=ghr_refresh_token');
    expect(String(calls[2].data)).not.toContain('client_secret');
  });

  it('发布构建未注入环境变量时使用内置 GitHub App 与 GitLab Client ID，状态和请求均不泄露 Client ID', async () => {
    const { http, calls } = makeHttp((options) => {
      if (options.url === 'https://github.com/login/device/code') {
        return nativeResponse(200, {
          device_code: 'builtin-gh-device',
          user_code: 'GH-CODE',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5
        });
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const bridge = createAndroidBridge({ http });
    const status = await bridge.handle('https://localhost/api/git/oauth/status');
    const statusText = await status!.text();
    expect(JSON.parse(statusText)).toEqual({
      providers: {
        github: {
          enabled: true,
          customizable: true,
          installUrl: 'https://github.com/apps/lanstock-sync/installations/new'
        },
        gitee: { enabled: false, customizable: false },
        gitlab: { enabled: true, customizable: true }
      }
    });
    expect(statusText).not.toContain('Iv23li54BRuqUgV8BknB');
    expect(statusText).not.toContain('8def0eb7feb6fe1e04aede3dbb311a9a761b99e86e63c61089c1fe3fc00a20a2');

    const started = await bridge.handle(
      'https://localhost/api/git/oauth/start',
      jsonRequest('/api/git/oauth/start', { provider: 'github' })[1]
    );
    expect(started?.status).toBe(200);
    expect(String(calls[0].data)).toContain('client_id=Iv23li54BRuqUgV8BknB');
    expect(String(calls[0].data)).not.toContain('scope=');
  });

  it('关闭内置默认且未配置时返回 503；请求携带本机 Client ID 时可回退；Gitee 被拒绝', async () => {
    const { http, calls } = makeHttp((options) => {
      if (options.url === 'https://gitlab.com/oauth/authorize_device') {
        return nativeResponse(200, {
          device_code: 'gl-dev',
          user_code: 'GL-CODE',
          verification_uri: 'https://gitlab.com/oauth/device',
          verification_uri_complete: 'https://gitlab.com/oauth/device?user_code=GL-CODE',
          expires_in: 300,
          interval: 5
        });
      }
      return nativeResponse(404, { message: 'not found' });
    });
    const bridge = createAndroidBridge({ http, builtInOAuthClientIds: {} });
    const unconfigured = await bridge.handle(
      'https://localhost/api/git/oauth/start',
      jsonRequest('/api/git/oauth/start', { provider: 'github' })[1]
    );
    expect(unconfigured?.status).toBe(503);
    await expect(unconfigured!.json()).resolves.toMatchObject({ error: { code: 'OAUTH_NOT_CONFIGURED' } });

    const gitee = await bridge.handle(
      'https://localhost/api/git/oauth/start',
      jsonRequest('/api/git/oauth/start', { provider: 'gitee' })[1]
    );
    expect(gitee?.status).toBe(400);
    await expect(gitee!.json()).resolves.toMatchObject({ error: { code: 'BAD_REQUEST' } });

    const runtime = await bridge.handle(
      'https://localhost/api/git/oauth/start',
      jsonRequest('/api/git/oauth/start', { provider: 'gitlab', clientId: 'runtime-gitlab-client-id' })[1]
    );
    expect(runtime?.status).toBe(200);
    await expect(runtime!.json()).resolves.toMatchObject({
      provider: 'gitlab',
      userCode: 'GL-CODE',
      verificationUriComplete: 'https://gitlab.com/oauth/device?user_code=GL-CODE'
    });
    expect(calls).toHaveLength(1);
    expect(String(calls[0].data)).toContain('client_id=runtime-gitlab-client-id');
    expect(String(calls[0].data)).toContain('scope=api');
  });
});

describe('Android 原生 API 桥接：默认系统身份', () => {
  it('GET /api/system/identity 返回原生设备名与用户名，不发起 HTTP 请求', async () => {
    const { http, calls } = makeHttp(() => nativeResponse(500, { message: 'should not be called' }));
    const bridge = createAndroidBridge({
      http,
      systemIdentity: async () => ({ deviceName: 'Pixel 9', username: 'alice' })
    });
    const response = await bridge.handle('https://localhost/api/system/identity');
    expect(response?.status).toBe(200);
    await expect(response!.json()).resolves.toEqual({
      available: true,
      deviceName: 'Pixel 9',
      username: 'alice'
    });
    expect(calls).toHaveLength(0);
  });

  it('原生插件不可用或报错时返回 available=false，且只接受 GET', async () => {
    const { http } = makeHttp(() => nativeResponse(500, { message: 'should not be called' }));
    const bridge = createAndroidBridge({
      http,
      systemIdentity: async () => {
        throw new Error('native unavailable');
      }
    });
    const failed = await bridge.handle('https://localhost/api/system/identity');
    expect(failed?.status).toBe(200);
    await expect(failed!.json()).resolves.toEqual({ available: false, deviceName: '', username: '' });

    const post = await bridge.handle('https://localhost/api/system/identity', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    expect(post?.status).toBe(404);
  });
});
