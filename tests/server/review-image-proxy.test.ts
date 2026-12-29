import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LCSC_IMAGE_ALLOWED_CONTENT_TYPES,
  LCSC_IMAGE_MAX_BYTES,
  LCSC_IMAGE_MAX_REDIRECTS,
  fetchLcscImage,
  normalizeImageContentType,
  type LcscFetchLike
} from '../../server/lcsc';
import {
  LCSC_IMAGE_CONTENT_SECURITY_POLICY,
  createApp,
  type CreateAppOptions
} from '../../server/app';

const IMAGE_URL = 'https://alimg.szlcsc.com/upload/public/product/middle/20261112/abc.jpg';
const NEXT_URL = 'https://alimg.szlcsc.com/upload/public/product/middle/20261112/next.jpg';
const openServers: Server[] = [];

function imageResponse(
  bytes: number[] | Uint8Array = [1, 2, 3],
  type = 'image/jpeg',
  headers: Record<string, string> = {}
): Response {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { 'Content-Type': type, ...headers }
  });
}

function redirectResponse(location: string | null, status = 302): Response {
  const headers: Record<string, string> = {};
  if (location !== null) headers.Location = location;
  return new Response(null, { status, headers });
}

async function catchImageError(run: () => Promise<unknown>): Promise<{
  status?: number;
  code?: string;
  message: string;
}> {
  try {
    await run();
  } catch (error) {
    return error as { status?: number; code?: string; message: string };
  }
  throw new Error('预期 fetchLcscImage 抛出错误，但没有抛出');
}

async function startApp(options: CreateAppOptions = {}) {
  const app = createApp({ staticDir: 'missing-static-dir-for-review-image', ...options });
  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.once('error', reject);
  });
  openServers.push(server);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    request: (pathname: string, init: RequestInit = {}) =>
      fetch(`${baseUrl}${pathname}`, { redirect: 'manual', ...init })
  };
}

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
    )
  );
});

describe('立创主图 Content-Type 白名单', () => {
  it('仅接受 JPEG / PNG / WebP / GIF / AVIF 位图，忽略大小写与参数', () => {
    expect(LCSC_IMAGE_ALLOWED_CONTENT_TYPES).toEqual([
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif',
      'image/avif'
    ]);
    expect(normalizeImageContentType('image/jpeg')).toBe('image/jpeg');
    expect(normalizeImageContentType(' IMAGE/PNG ; charset=utf-8')).toBe('image/png');
    expect(normalizeImageContentType('image/webp;charset=binary')).toBe('image/webp');
    expect(normalizeImageContentType('image/gif')).toBe('image/gif');
    expect(normalizeImageContentType('image/avif')).toBe('image/avif');
    for (const rejected of [
      'image/svg+xml',
      'image/svg+xml; charset=utf-8',
      'image/x-icon',
      'image/bmp',
      'image/apng',
      'image/jpg',
      'text/html',
      'video/mp4',
      '',
      null,
      undefined,
      123
    ]) {
      expect(normalizeImageContentType(rejected), String(rejected)).toBeNull();
    }
  });

  it('拒绝 SVG 与未知图片类型：映射为 502 LCSC_UPSTREAM 且不返回内容', async () => {
    for (const type of [
      'image/svg+xml',
      'image/svg+xml; charset=utf-8',
      'IMAGE/SVG+XML',
      'image/x-icon',
      'image/bmp',
      'application/octet-stream',
      'text/html; charset=utf-8',
      ''
    ]) {
      const svgLike = new Uint8Array([60, 115, 118, 103]); // "<svg"
      const fetchImpl = vi.fn(async () =>
        new Response(svgLike, {
          status: 200,
          headers: type ? { 'Content-Type': type } : {}
        })
      );
      const error = await catchImageError(() => fetchLcscImage(IMAGE_URL, { fetchImpl }));
      expect(error, type).toMatchObject({
        status: 502,
        code: 'LCSC_UPSTREAM',
        message: '立创商城主图返回了无法识别的格式'
      });
      expect(error.message).not.toContain('svg');
    }
  });

  it('白名单位图（含参数与大小写）正常返回规范化后的 contentType', async () => {
    const cases: Array<[string, string]> = [
      ['IMAGE/JPEG; charset=binary', 'image/jpeg'],
      ['image/png; charset=utf-8', 'image/png'],
      ['image/webp', 'image/webp'],
      ['image/gif', 'image/gif'],
      ['image/avif', 'image/avif']
    ];
    for (const [header, expected] of cases) {
      const image = await fetchLcscImage(IMAGE_URL, {
        fetchImpl: vi.fn(async () => imageResponse([1, 2, 3], header))
      });
      expect(image.contentType, header).toBe(expected);
      expect(Array.from(image.bytes)).toEqual([1, 2, 3]);
    }
  });
});

describe('立创主图重定向逐跳校验', () => {
  it('同域重定向（绝对地址 / 相对地址 / 301·302·303·307·308）校验后跟随成功', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const calls: string[] = [];
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(url);
        expect(init?.redirect).toBe('manual');
        if (url === IMAGE_URL) {
          return redirectResponse('/upload/public/product/middle/20261112/redirected.png', status);
        }
        return imageResponse([9, 8, 7], 'image/png');
      });
      const image = await fetchLcscImage(IMAGE_URL, { fetchImpl });
      expect(image.contentType, String(status)).toBe('image/png');
      expect(Array.from(image.bytes)).toEqual([9, 8, 7]);
      expect(calls).toEqual([
        IMAGE_URL,
        'https://alimg.szlcsc.com/upload/public/product/middle/20261112/redirected.png'
      ]);
    }

    // 绝对同域地址
    const absoluteCalls: string[] = [];
    const absoluteFetch = vi.fn(async (url: string) => {
      absoluteCalls.push(url);
      return url === IMAGE_URL ? redirectResponse(NEXT_URL, 307) : imageResponse([4, 5], 'image/webp');
    });
    const image = await fetchLcscImage(IMAGE_URL, { fetchImpl: absoluteFetch });
    expect(Array.from(image.bytes)).toEqual([4, 5]);
    expect(image.contentType).toBe('image/webp');
    expect(absoluteCalls).toEqual([IMAGE_URL, NEXT_URL]);
  });

  it('拒绝跨主机、HTTP 降级、内嵌凭据、非 443 端口、相似域名与缺失/非法 Location', async () => {
    const rejectedTargets = [
      'https://evil.example.com/a.jpg',
      'http://alimg.szlcsc.com/a.jpg',
      'https://user:pass@alimg.szlcsc.com/a.jpg',
      'https://alimg.szlcsc.com:8443/a.jpg',
      'https://alimg.szlcsc.com.evil.example/a.jpg',
      '//evil.example.com/a.jpg',
      'https://evil.example.com/?next=https://alimg.szlcsc.com/a.jpg'
    ];
    for (const target of rejectedTargets) {
      const fetchImpl = vi.fn(async () => redirectResponse(target));
      const error = await catchImageError(() => fetchLcscImage(IMAGE_URL, { fetchImpl }));
      expect(error.status, target).toBe(502);
      expect(error.code, target).toBe('LCSC_UPSTREAM');
      expect(error.message, target).toBe('立创商城主图重定向到了不受信任的地址');
      expect(error.message, target).not.toContain('evil.example.com');
      expect(error.message, target).not.toContain('user:pass');
      expect(fetchImpl, target).toHaveBeenCalledTimes(1);
    }

    const missing = await catchImageError(() =>
      fetchLcscImage(IMAGE_URL, { fetchImpl: vi.fn(async () => redirectResponse(null)) })
    );
    expect(missing).toMatchObject({
      status: 502,
      code: 'LCSC_UPSTREAM',
      message: '立创商城主图重定向缺少目标地址'
    });

    const invalid = await catchImageError(() =>
      fetchLcscImage(IMAGE_URL, { fetchImpl: vi.fn(async () => redirectResponse('http://[invalid')) })
    );
    expect(invalid).toMatchObject({
      status: 502,
      code: 'LCSC_UPSTREAM',
      message: '立创商城主图重定向地址无效'
    });
  });

  it('拒绝重定向循环与超过最大跳数；恰好最大跳数内到达图片则成功', async () => {
    // A -> B -> A 循环
    const loopFetch = vi.fn(async (url: string) =>
      url === IMAGE_URL ? redirectResponse(NEXT_URL) : redirectResponse(IMAGE_URL)
    );
    const loopError = await catchImageError(() => fetchLcscImage(IMAGE_URL, { fetchImpl: loopFetch }));
    expect(loopError).toMatchObject({
      status: 502,
      code: 'LCSC_UPSTREAM',
      message: '立创商城主图重定向存在循环'
    });
    expect(loopFetch).toHaveBeenCalledTimes(2);

    // 每一跳都继续重定向：第 6 次重定向响应被拒绝
    const chain = vi.fn(async (url: string) => {
      const index = Number(/hop-(\d+)\.jpg/.exec(url)?.[1] ?? '0');
      return redirectResponse(`https://alimg.szlcsc.com/hop-${index + 1}.jpg`);
    });
    const chainError = await catchImageError(() => fetchLcscImage(IMAGE_URL, { fetchImpl: chain }));
    expect(chainError).toMatchObject({
      status: 502,
      code: 'LCSC_UPSTREAM',
      message: '立创商城主图重定向次数过多'
    });
    expect(chain).toHaveBeenCalledTimes(LCSC_IMAGE_MAX_REDIRECTS + 1);

    // 恰好跟随 MAX_REDIRECTS 跳后返回图片
    const chainOk = vi.fn(async (url: string) => {
      const index = Number(/hop-(\d+)\.jpg/.exec(url)?.[1] ?? '0');
      if (index >= LCSC_IMAGE_MAX_REDIRECTS) return imageResponse([5], 'image/gif');
      return redirectResponse(`https://alimg.szlcsc.com/hop-${index + 1}.jpg`);
    });
    const image = await fetchLcscImage(IMAGE_URL, { fetchImpl: chainOk });
    expect(Array.from(image.bytes)).toEqual([5]);
    expect(image.contentType).toBe('image/gif');
    expect(chainOk).toHaveBeenCalledTimes(LCSC_IMAGE_MAX_REDIRECTS + 1);
  });
});

describe('立创主图流式字节上限与错误映射', () => {
  it('无 Content-Length 的流式响应超过上限时立即取消 reader 并中止上游请求', async () => {
    let cancelCalls = 0;
    let pulled = 0;
    let signal: AbortSignal | undefined;
    const chunk = new Uint8Array(512 * 1024).fill(1); // 每块 512KB，上限 2MB
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled <= 12) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() {
        cancelCalls += 1;
      }
    });
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'image/png' } // 故意不提供 Content-Length
      });
    });
    const error = await catchImageError(() => fetchLcscImage(IMAGE_URL, { fetchImpl }));
    expect(error).toMatchObject({
      status: 502,
      code: 'LCSC_UPSTREAM',
      message: '立创商城主图超过缓存大小限制'
    });
    expect(signal?.aborted).toBe(true);
    expect(cancelCalls).toBe(1);
    // 2MB / 512KB = 4 块；读取第 5 块后立即越界停止，不会拉取全部 12 块。
    expect(pulled).toBeGreaterThanOrEqual(5);
    expect(pulled).toBeLessThanOrEqual(6);
  });

  it('Content-Length 超限时提前拒绝并中止上游请求，不读取完整响应体', async () => {
    let signal: AbortSignal | undefined;
    let pulled = 0;
    const chunk = new Uint8Array(1024 * 1024).fill(2);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled <= 10) controller.enqueue(chunk);
        else controller.close();
      }
    });
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': String(LCSC_IMAGE_MAX_BYTES + 1)
        }
      });
    });
    const error = await catchImageError(() => fetchLcscImage(IMAGE_URL, { fetchImpl }));
    expect(error).toMatchObject({
      status: 502,
      code: 'LCSC_UPSTREAM',
      message: '立创商城主图超过缓存大小限制'
    });
    expect(signal?.aborted).toBe(true);
    expect(pulled).toBeLessThanOrEqual(2);
  });

  it('空响应（空流 / 空 body）映射为 502 空响应', async () => {
    const emptyStream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        }
      }),
      { status: 200, headers: { 'Content-Type': 'image/png' } }
    );
    await expect(
      fetchLcscImage(IMAGE_URL, { fetchImpl: vi.fn(async () => emptyStream) })
    ).rejects.toMatchObject({
      status: 502,
      code: 'LCSC_UPSTREAM',
      message: '立创商城主图为空'
    });

    const nullBody = new Response(null, {
      status: 200,
      headers: { 'Content-Type': 'image/png' }
    });
    await expect(
      fetchLcscImage(IMAGE_URL, { fetchImpl: vi.fn(async () => nullBody) })
    ).rejects.toMatchObject({
      status: 502,
      code: 'LCSC_UPSTREAM',
      message: '立创商城主图为空'
    });
  });

  it('流读取中断映射为中文 502，不泄漏内部错误或上游 URL 查询串', async () => {
    const failingStream = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('secret-upstream-detail?access_token=abc');
      }
    });
    const error = await catchImageError(() =>
      fetchLcscImage('https://alimg.szlcsc.com/private.jpg?token=super-secret-query', {
        fetchImpl: vi.fn(async () =>
          new Response(failingStream, {
            status: 200,
            headers: { 'Content-Type': 'image/png' }
          })
        )
      })
    );
    expect(error).toMatchObject({
      status: 502,
      code: 'LCSC_UPSTREAM',
      message: '读取立创商城主图失败，请稍后重试'
    });
    expect(error.message).not.toContain('secret');
    expect(error.message).not.toContain('token');
    expect(error.message).not.toContain('alimg');
  });

  it('上游错误与非图片响应的错误信息不回显 URL 查询串', async () => {
    const source = 'https://alimg.szlcsc.com/missing.jpg?token=super-secret-query';
    const missing = await catchImageError(() =>
      fetchLcscImage(source, {
        fetchImpl: vi.fn(async () => new Response('nope', { status: 404 }))
      })
    );
    expect(missing).toMatchObject({
      status: 502,
      code: 'LCSC_UPSTREAM',
      message: '立创商城主图暂时不可用（HTTP 404）'
    });
    expect(missing.message).not.toContain('super-secret-query');
    expect(missing.message).not.toContain('alimg');

    const badType = await catchImageError(() =>
      fetchLcscImage(source, {
        fetchImpl: vi.fn(async () => imageResponse([1], 'image/svg+xml'))
      })
    );
    expect(badType.message).toBe('立创商城主图返回了无法识别的格式');
    expect(badType.message).not.toContain('super-secret-query');
  });

  it('fetch 连接失败与流式读取阶段超时都映射为清晰中文 502', async () => {
    const connectError = await catchImageError(() =>
      fetchLcscImage(IMAGE_URL, {
        fetchImpl: vi.fn(async () => {
          throw new TypeError('network down at https://alimg.szlcsc.com/?token=secret');
        })
      })
    );
    expect(connectError).toMatchObject({
      status: 502,
      code: 'LCSC_UPSTREAM',
      message: '无法连接立创商城图片服务，请检查网络后重试'
    });
    expect(connectError.message).not.toContain('secret');

    const stalledStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {});
      }
    });
    const fetchImpl = vi.fn(async () =>
      new Response(stalledStream, {
        status: 200,
        headers: { 'Content-Type': 'image/png' }
      })
    );
    await expect(
      fetchLcscImage(IMAGE_URL, { fetchImpl, timeoutMs: 20 })
    ).rejects.toMatchObject({
      status: 502,
      code: 'LCSC_UPSTREAM',
      message: '请求立创商城超时，请稍后重试'
    });
  });
});

describe('/api/lcsc/image 响应安全头', () => {
  it('成功与错误响应都带独立 CSP 与 nosniff，其他 API 不下发该 CSP', async () => {
    const fetchImpl: LcscFetchLike = vi.fn(async (url: string) => {
      if (url.includes('good.png')) return imageResponse([1, 2, 3], 'IMAGE/PNG; charset=binary');
      if (url.includes('svg.jpg')) return imageResponse([60, 115, 118, 103], 'image/svg+xml');
      return new Response('missing', { status: 404 });
    });
    const { request } = await startApp({ fetchImpl });

    const ok = await request(`/api/lcsc/image?url=${encodeURIComponent('https://alimg.szlcsc.com/good.png')}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/png');
    expect(ok.headers.get('content-security-policy')).toBe(LCSC_IMAGE_CONTENT_SECURITY_POLICY);
    expect(LCSC_IMAGE_CONTENT_SECURITY_POLICY).toBe("default-src 'none'; sandbox");
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
    expect(ok.headers.get('referrer-policy')).toBe('no-referrer');
    expect(ok.headers.get('cache-control')).toBe('private, max-age=86400');
    expect(Array.from(new Uint8Array(await ok.arrayBuffer()))).toEqual([1, 2, 3]);

    const svg = await request(`/api/lcsc/image?url=${encodeURIComponent('https://alimg.szlcsc.com/svg.jpg')}`);
    expect(svg.status).toBe(502);
    expect(svg.headers.get('content-security-policy')).toBe(LCSC_IMAGE_CONTENT_SECURITY_POLICY);
    await expect(svg.json()).resolves.toEqual({
      error: { code: 'LCSC_UPSTREAM', message: '立创商城主图返回了无法识别的格式' }
    });

    const invalid = await request(
      `/api/lcsc/image?url=${encodeURIComponent('https://evil.example.com/x.png')}`
    );
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('content-security-policy')).toBe(LCSC_IMAGE_CONTENT_SECURITY_POLICY);

    const health = await request('/api/health');
    expect(health.status).toBe(200);
    expect(health.headers.get('content-security-policy')).toBeNull();
    const search = await request('/api/lcsc/search?q=C8734');
    expect(search.headers.get('content-security-policy')).toBeNull();
  });
});
