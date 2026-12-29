import { describe, expect, it, vi } from 'vitest';
import {
  fetchLcscImage,
  LCSC_IMAGE_MAX_BYTES
} from '../../server/lcsc';

const IMAGE_URL = 'https://alimg.szlcsc.com/upload/public/product/middle/20261112/abc.jpg';

function imageResponse(bytes = [1, 2, 3], type = 'image/jpeg', headers: Record<string, string> = {}) {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { 'Content-Type': type, ...headers }
  });
}

describe('立创主图同源代理', () => {
  it('只请求 alimg.szlcsc.com 并返回图片字节与类型', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit): Promise<Response> => imageResponse());
    const image = await fetchLcscImage(IMAGE_URL, { fetchImpl });
    expect(Array.from(image.bytes)).toEqual([1, 2, 3]);
    expect(image.contentType).toBe('image/jpeg');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toBe(IMAGE_URL);
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(fetchImpl.mock.calls[0][1]?.headers).toMatchObject({
      Accept: expect.stringContaining('image/')
    });
  });

  it('拒绝非 HTTPS、非立创主机、自定义端口与内嵌凭据地址，不发起请求', async () => {
    const fetchImpl = vi.fn(async () => imageResponse());
    const rejected = [
      '',
      'not a url',
      'http://alimg.szlcsc.com/upload/public/product/middle/a.jpg',
      'https://evil.example.com/a.jpg',
      'https://alimg.szlcsc.com.evil.example/a.jpg',
      'https://user:pass@alimg.szlcsc.com/a.jpg',
      'https://alimg.szlcsc.com:8443/a.jpg'
    ];
    for (const url of rejected) {
      await expect(fetchLcscImage(url, { fetchImpl })).rejects.toMatchObject({ status: 400, code: 'BAD_REQUEST' });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('上游错误、非图片响应、空响应与超限大小都映射为 502 LCSC_UPSTREAM', async () => {
    await expect(
      fetchLcscImage(IMAGE_URL, { fetchImpl: vi.fn(async () => new Response('no', { status: 404 })) })
    ).rejects.toMatchObject({ status: 502, code: 'LCSC_UPSTREAM' });

    await expect(
      fetchLcscImage(IMAGE_URL, { fetchImpl: vi.fn(async () => imageResponse([1], 'text/html')) })
    ).rejects.toMatchObject({ status: 502, code: 'LCSC_UPSTREAM' });

    await expect(
      fetchLcscImage(IMAGE_URL, { fetchImpl: vi.fn(async () => imageResponse([])) })
    ).rejects.toMatchObject({ status: 502, code: 'LCSC_UPSTREAM' });

    await expect(
      fetchLcscImage(IMAGE_URL, {
        fetchImpl: vi.fn(async () =>
          imageResponse([1], 'image/jpeg', { 'content-length': String(LCSC_IMAGE_MAX_BYTES + 1) })
        )
      })
    ).rejects.toMatchObject({ status: 502, code: 'LCSC_UPSTREAM' });

    await expect(
      fetchLcscImage(IMAGE_URL, {
        fetchImpl: vi.fn(async () => imageResponse(new Array(LCSC_IMAGE_MAX_BYTES + 1).fill(0)))
      })
    ).rejects.toMatchObject({ status: 502, code: 'LCSC_UPSTREAM' });

    await expect(
      fetchLcscImage(IMAGE_URL, {
        fetchImpl: vi.fn(async () => {
          throw new TypeError('network down');
        })
      })
    ).rejects.toMatchObject({ status: 502, code: 'LCSC_UPSTREAM' });
  });

  it('上游长时间不返回时按超时映射为 502', async () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));
    await expect(
      fetchLcscImage(IMAGE_URL, { fetchImpl, timeoutMs: 20 })
    ).rejects.toMatchObject({ status: 502, code: 'LCSC_UPSTREAM', message: '请求立创商城超时，请稍后重试' });
  });
});
