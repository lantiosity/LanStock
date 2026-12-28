import { describe, expect, it } from 'vitest';
import {
  detectSystemIdentity,
  guessDeviceName,
  sanitizeSystemIdentityText
} from '../../src/lib/system-identity';

const WINDOWS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/141.0 Safari/537.36';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('客户端系统身份解析', () => {
  it('优先使用同源接口返回的设备名与用户名，并清理空白、控制字符与超长内容', async () => {
    const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      return jsonResponse({
        available: true,
        deviceName: '  My\tPC\u0000  ',
        username: '  alice   smith  '
      });
    }) as typeof fetch;
    const identity = await detectSystemIdentity({ fetchImpl, userAgent: WINDOWS_UA });
    expect(identity).toEqual({ deviceName: 'My PC', username: 'alice smith' });
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe('/api/system/identity');
    expect(calls[0].init?.method).toBe('GET');
    expect(calls[0].init?.credentials).toBe('same-origin');
    expect((calls[0].init?.headers as Record<string, string>).Accept).toBe('application/json');
  });

  it('接口返回不可用、失败或抛错时回退到浏览器可推断的默认值', async () => {
    const unavailable = (async () =>
      jsonResponse({ available: false, deviceName: '不应使用', username: 'server' })) as typeof fetch;
    await expect(detectSystemIdentity({ fetchImpl: unavailable, userAgent: WINDOWS_UA })).resolves.toEqual({
      deviceName: 'Windows 电脑',
      username: '我'
    });

    const failed = (async () => jsonResponse({ error: 'failed' }, 500)) as typeof fetch;
    await expect(detectSystemIdentity({ fetchImpl: failed, userAgent: ANDROID_UA })).resolves.toEqual({
      deviceName: '手机端',
      username: '我'
    });

    const rejected = (async () => {
      throw new TypeError('network down');
    }) as typeof fetch;
    await expect(detectSystemIdentity({ fetchImpl: rejected, userAgent: WINDOWS_UA })).resolves.toEqual({
      deviceName: 'Windows 电脑',
      username: '我'
    });

    const invalidJson = (async () => new Response('<html>bad</html>', { status: 200 })) as typeof fetch;
    await expect(detectSystemIdentity({ fetchImpl: invalidJson, userAgent: WINDOWS_UA })).resolves.toEqual({
      deviceName: 'Windows 电脑',
      username: '我'
    });
  });

  it('接口超时会被中止并返回回退值', async () => {
    const hanging = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as typeof fetch;
    await expect(
      detectSystemIdentity({ fetchImpl: hanging, userAgent: WINDOWS_UA, timeoutMs: 100 })
    ).resolves.toEqual({ deviceName: 'Windows 电脑', username: '我' });
  });

  it('清洗与截断工具处理非字符串、控制字符与空白', () => {
    expect(sanitizeSystemIdentityText(undefined, 30)).toBe('');
    expect(sanitizeSystemIdentityText(123, 30)).toBe('');
    expect(sanitizeSystemIdentityText('  a\n\tb  ', 30)).toBe('a b');
    expect(sanitizeSystemIdentityText('x'.repeat(60), 40)).toHaveLength(40);
    expect(guessDeviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)')).toBe('Mac 电脑');
    expect(guessDeviceName('Mozilla/5.0 (X11; Linux x86_64)')).toBe('Linux 电脑');
    expect(guessDeviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Mobile/15E148')).toBe('手机端');
    expect(guessDeviceName('')).toBe('我的设备');
  });
});
