import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type CreateAppOptions, type LcscRouteService } from '../../server/app';
import type { GitService } from '../../server/git';
import {
  DEFAULT_RATE_LIMITS,
  RATE_LIMIT_MESSAGE,
  createRateLimiter
} from '../../server/rate-limit';
import { createServerStorage } from '../../server/storage';
import type { LcscSearchResponse } from '../../shared/contracts';

const TOKEN = 'rate-limit-storage-token';
const openServers: Server[] = [];
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lanstock-rate-limit-'));
  tempDirs.push(dir);
  return dir;
}

function makeLcscStub(): LcscRouteService {
  const search: LcscSearchResponse = {
    items: [],
    page: 1,
    pageSize: 30,
    total: 0,
    totalPages: 0,
    fetchedAt: '2026-12-28T00:00:00.000Z',
    source: '立创商城'
  };
  return {
    searchLcsc: async () => search,
    getLcscProduct: async () => null,
    getLcscDetail: async () => null,
    getLcscItem: async () => null,
    getLcscPrice: async () => null
  };
}

function makeGitStub(): GitService {
  return {
    verify: async () => ({
      account: {
        provider: 'github',
        login: 'octocat',
        name: 'The Octocat',
        avatarUrl: 'https://avatars.example.com/u/1',
        htmlUrl: 'https://github.com/octocat'
      }
    }),
    createRepo: async () => {
      throw new Error('unused');
    },
    getRepo: async () => {
      throw new Error('unused');
    },
    getFile: async () => {
      throw new Error('unused');
    },
    putFile: async () => {
      throw new Error('unused');
    }
  };
}

function makeImageFetch() {
  return async () =>
    new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'Content-Type': 'image/png' }
    });
}

async function startApp(options: CreateAppOptions = {}) {
  const app = createApp({
    staticDir: 'missing-static-dir-for-rate-limit',
    lcsc: makeLcscStub(),
    git: makeGitStub(),
    ...options
  });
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

function postGitVerify(
  request: (pathname: string, init?: RequestInit) => Promise<Response>,
  extraHeaders: Record<string, string> = {}
): Promise<Response> {
  return request('/api/git/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify({ provider: 'github', token: 'ghp_rate_limit_token' })
  });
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
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('createRateLimiter：固定时间窗与有界内存', () => {
  it('固定窗口计数：达到阈值后拒绝，窗口到期后恢复，reset 清空', () => {
    let now = 1_000;
    const limiter = createRateLimiter({ now: () => now });
    const rule = { limit: 2, windowMs: 60_000 };

    expect(limiter.consume('k', rule)).toMatchObject({ allowed: true, remaining: 1, resetMs: 60_000 });
    expect(limiter.consume('k', rule)).toMatchObject({ allowed: true, remaining: 0 });
    const denied = limiter.consume('k', rule);
    expect(denied.allowed).toBe(false);
    expect(denied.remaining).toBe(0);
    expect(denied.resetMs).toBe(60_000);

    now += 59_999;
    expect(limiter.consume('k', rule).allowed).toBe(false);
    now += 1;
    expect(limiter.consume('k', rule)).toMatchObject({ allowed: true, remaining: 1, resetMs: 60_000 });

    limiter.reset();
    expect(limiter.size()).toBe(0);
  });

  it('不同 key 互不影响；超过 maxKeys 时清理过期项并淘汰最早的 key', () => {
    let now = 0;
    const limiter = createRateLimiter({ now: () => now, maxKeys: 2 });
    const rule = { limit: 1, windowMs: 1_000 };

    expect(limiter.consume('a', rule).allowed).toBe(true);
    expect(limiter.consume('b', rule).allowed).toBe(true);
    expect(limiter.consume('a', rule).allowed).toBe(false);
    // 第三个 key 触发清理：淘汰最早插入的 a，b / c 保留。
    expect(limiter.consume('c', rule).allowed).toBe(true);
    expect(limiter.size()).toBe(2);
    // b 仍在窗口内，继续被限流；c 也一样。
    expect(limiter.consume('b', rule).allowed).toBe(false);
    expect(limiter.consume('c', rule).allowed).toBe(false);

    // 窗口全部过期后，新 key 会顺带清理过期项。
    now = 5_000;
    expect(limiter.consume('d', rule).allowed).toBe(true);
    expect(limiter.size()).toBe(1);
  });

  it('默认阈值对正常使用留有余量（有限且按路由桶区分）', () => {
    expect(DEFAULT_RATE_LIMITS.lcsc).toEqual({ limit: 300, windowMs: 60_000 });
    expect(DEFAULT_RATE_LIMITS.lcscImage).toEqual({ limit: 600, windowMs: 60_000 });
    expect(DEFAULT_RATE_LIMITS.git).toEqual({ limit: 600, windowMs: 60_000 });
    expect(DEFAULT_RATE_LIMITS.storage).toEqual({ limit: 600, windowMs: 60_000 });
    expect(RATE_LIMIT_MESSAGE).toBe('请求过于频繁，请稍后重试');
  });
});

describe('HTTP 限流：429 + Retry-After、分桶隔离与健康检查豁免', () => {
  it('Git 路由超限返回 429 JSON、Retry-After 与限流头，X-Forwarded-For 不能绕过', async () => {
    const { request } = await startApp({ rateLimit: { rules: { git: { limit: 2, windowMs: 60_000 } } } });

    const first = await postGitVerify(request, { 'X-Forwarded-For': '203.0.113.1' });
    expect(first.status).toBe(200);
    expect(first.headers.get('ratelimit-limit')).toBe('2');
    expect(first.headers.get('ratelimit-remaining')).toBe('1');

    const second = await postGitVerify(request, { 'X-Forwarded-For': '203.0.113.2', 'X-Real-IP': '203.0.113.2' });
    expect(second.status).toBe(200);
    expect(second.headers.get('ratelimit-remaining')).toBe('0');

    // 伪造的 X-Forwarded-For / X-Real-IP 每次都不同，但必须仍按 req.ip 计数而被拒绝。
    const limited = await postGitVerify(request, {
      'X-Forwarded-For': '203.0.113.3, 198.51.100.1',
      'X-Real-IP': '203.0.113.4',
      Forwarded: 'for=203.0.113.5'
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('content-type')).toContain('application/json');
    expect(limited.headers.get('cache-control')).toBe('no-store');
    expect(limited.headers.get('x-content-type-options')).toBe('nosniff');
    expect(limited.headers.get('ratelimit-limit')).toBe('2');
    expect(limited.headers.get('ratelimit-remaining')).toBe('0');
    const retryAfter = Number(limited.headers.get('retry-after'));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    await expect(limited.json()).resolves.toEqual({
      error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后重试' }
    });
    // 同一来源即使再换请求头也仍被拒绝。
    expect((await postGitVerify(request, { 'X-Forwarded-For': '192.0.2.200' })).status).toBe(429);
  });

  it('lcsc / lcscImage / git / storage 分桶独立，健康检查与预检不被误限流', async () => {
    const storage = createServerStorage({ token: TOKEN, dir: tempDir() });
    const { request } = await startApp({
      storage,
      fetchImpl: makeImageFetch(),
      rateLimit: {
        rules: {
          lcsc: { limit: 2, windowMs: 60_000 },
          lcscImage: { limit: 2, windowMs: 60_000 },
          git: { limit: 1, windowMs: 60_000 },
          storage: { limit: 1, windowMs: 60_000 }
        }
      }
    });

    // 1) 立创查询桶耗尽
    expect((await request('/api/lcsc/search?q=C8734')).status).toBe(200);
    expect((await request('/api/lcsc/search?q=C8734')).status).toBe(200);
    expect((await request('/api/lcsc/search?q=C8734')).status).toBe(429);

    // 2) 图片代理是独立桶：查询桶耗尽后仍可请求，自身耗尽后返回 429
    const imagePath = `/api/lcsc/image?url=${encodeURIComponent('https://alimg.szlcsc.com/a.png')}`;
    expect((await request(imagePath)).status).toBe(200);
    expect((await request(imagePath)).status).toBe(200);
    expect((await request(imagePath)).status).toBe(429);

    // 3) Git 桶独立
    expect((await postGitVerify(request)).status).toBe(200);
    expect((await postGitVerify(request)).status).toBe(429);

    // 4) 存储桶独立；CORS 预检不消耗配额
    const preflight = () =>
      request('/api/storage/data', {
        method: 'OPTIONS',
        headers: {
          Origin: 'lanstock://app',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'authorization'
        }
      });
    expect((await preflight()).status).toBe(204);
    expect((await preflight()).status).toBe(204);
    expect((await request('/api/storage/status')).status).toBe(200);
    expect((await request('/api/storage/status')).status).toBe(429);

    // 5) 所有桶耗尽后健康检查仍不受限
    for (let i = 0; i < 5; i += 1) {
      const health = await request('/api/health');
      expect(health.status, `health #${i}`).toBe(200);
      expect(health.headers.get('retry-after')).toBeNull();
    }
  });

  it('存储 429 响应保留 CORS 头，便于桌面 / Android 读取错误信息', async () => {
    const storage = createServerStorage({ token: TOKEN, dir: tempDir() });
    const { request } = await startApp({
      storage,
      rateLimit: { rules: { storage: { limit: 1, windowMs: 60_000 } } }
    });
    const headers = { Authorization: `Bearer ${TOKEN}`, Origin: 'lanstock://app' };

    const first = await request('/api/storage/data', { headers });
    expect(first.status).toBe(200);
    expect(first.headers.get('ratelimit-remaining')).toBe('0');

    const limited = await request('/api/storage/data', { headers });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('access-control-allow-origin')).toBe('*');
    expect(limited.headers.get('access-control-allow-methods')).toContain('PUT');
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    await expect(limited.json()).resolves.toEqual({
      error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后重试' }
    });
  });

  it('可注入时钟：窗口到期后自动恢复；enabled=false 可完全关闭', async () => {
    let now = 1_700_000_000_000;
    const { request } = await startApp({
      rateLimit: {
        now: () => now,
        rules: { git: { limit: 1, windowMs: 30_000 } }
      }
    });
    expect((await postGitVerify(request)).status).toBe(200);
    const limited = await postGitVerify(request);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('30');

    now += 29_999;
    expect((await postGitVerify(request)).status).toBe(429);
    now += 1;
    expect((await postGitVerify(request)).status).toBe(200);

    const disabled = await startApp({
      rateLimit: { enabled: false, rules: { git: { limit: 1, windowMs: 60_000 } } }
    });
    for (let i = 0; i < 5; i += 1) {
      expect((await postGitVerify(disabled.request)).status, `disabled #${i}`).toBe(200);
    }
  });

  it('限流状态按 createApp() 实例隔离，互不影响', async () => {
    const rules = { git: { limit: 1, windowMs: 60_000 } };
    const firstApp = await startApp({ rateLimit: { rules } });
    const secondApp = await startApp({ rateLimit: { rules } });

    expect((await postGitVerify(firstApp.request)).status).toBe(200);
    expect((await postGitVerify(firstApp.request)).status).toBe(429);
    // 另一个应用实例有自己的计数，不受第一个实例耗尽影响。
    expect((await postGitVerify(secondApp.request)).status).toBe(200);
  });
});
