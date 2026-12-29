import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CONTENT_SECURITY_POLICY,
  LCSC_IMAGE_CONTENT_SECURITY_POLICY,
  createApp,
  type CreateAppOptions
} from '../../server/app';
import type { GitService } from '../../server/git';
import { createServerStorage } from '../../server/storage';
import type { GitVerifyResponse } from '../../shared/contracts';

const TOKEN = 'request-hardening-test-token';
const openServers: Server[] = [];
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lanstock-request-hardening-'));
  tempDirs.push(dir);
  return dir;
}

function makeGitStub() {
  const verify = vi.fn(async (): Promise<GitVerifyResponse> => ({
    account: {
      provider: 'github',
      login: 'octocat',
      name: 'The Octocat',
      avatarUrl: 'https://avatars.example.com/u/1',
      htmlUrl: 'https://github.com/octocat'
    }
  }));
  const putFile = vi.fn(async () => ({
    version: 'version-2',
    revision: 'revision-2',
    commit: 'commit-2'
  }));
  const service: GitService = {
    verify,
    createRepo: async () => {
      throw new Error('unused');
    },
    getRepo: async () => {
      throw new Error('unused');
    },
    getFile: async () => {
      throw new Error('unused');
    },
    putFile
  };
  return { service, verify, putFile };
}

const imageFetch = async () =>
  new Response(new Uint8Array([1, 2, 3]), {
    status: 200,
    headers: { 'Content-Type': 'image/png' }
  });

async function startApp(options: CreateAppOptions = {}) {
  const git = makeGitStub();
  const app = createApp({
    staticDir: 'missing-static-dir-for-request-hardening',
    git: git.service,
    fetchImpl: imageFetch,
    ...options,
    rateLimit: options.rateLimit ?? { enabled: false }
  });
  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.once('error', reject);
  });
  openServers.push(server);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    git,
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
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('JSON 请求体限额按路由区分', () => {
  it('普通 API 默认 1MB：未超限正常处理，超限返回 413 JSON 且不进入业务处理器', async () => {
    const { request, git } = await startApp();
    const postVerify = (body: string) =>
      request('/api/git/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      });

    const small = `{"provider":"github","token":"x","padding":"${'x'.repeat(800_000)}"}`;
    const accepted = await postVerify(small);
    expect(accepted.status).toBe(200);
    expect(git.verify).toHaveBeenCalledTimes(1);

    const tooLarge = `{"provider":"github","token":"x","padding":"${'x'.repeat(1_200_000)}"}`;
    const limited = await postVerify(tooLarge);
    expect(limited.status).toBe(413);
    expect(limited.headers.get('cache-control')).toBe('no-store');
    expect(limited.headers.get('x-content-type-options')).toBe('nosniff');
    await expect(limited.json()).resolves.toEqual({
      error: {
        code: 'PAYLOAD_TOO_LARGE',
        message: '请求体过大，超过 1MB 限制'
      }
    });
    // 超限请求必须在进入 Git 业务处理器之前被拦截。
    expect(git.verify).toHaveBeenCalledTimes(1);
  });

  it('无效 JSON 映射为 400 BAD_REQUEST；团队存储的非对象请求体也由通用 400 处理', async () => {
    const storage = createServerStorage({ token: TOKEN, dir: tempDir() });
    const { request } = await startApp({ storage });

    const malformed = await request('/api/git/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{broken json'
    });
    expect(malformed.status).toBe(400);
    await expect(malformed.json()).resolves.toEqual({
      error: { code: 'BAD_REQUEST', message: '请求体不是有效的 JSON' }
    });

    // L-7：团队存储入参错误不应再被归类为 GitServiceError，对外统一为 400 BAD_REQUEST。
    const nonObject = await request('/api/storage/data', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: '[]'
    });
    expect(nonObject.status).toBe(400);
    await expect(nonObject.json()).resolves.toEqual({
      error: {
        code: 'BAD_REQUEST',
        message: '请求体必须为 JSON 对象（请设置 Content-Type: application/json）'
      }
    });
  });

  it('团队存储保留 25MB 上限：超过 1MB 的合法快照可保存，超过 25MB 返回 413 且保留已有数据与 CORS', async () => {
    const storage = createServerStorage({ token: TOKEN, dir: tempDir() });
    const { request } = await startApp({ storage });
    const headers = {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      Origin: 'lanstock://app'
    };
    const padding = 'x'.repeat(1_200_000);
    const validData = {
      schemaVersion: 1,
      generatedAt: '2026-12-29T00:00:00.000Z',
      items: [],
      movements: [],
      operations: [],
      devices: [],
      padding
    };

    const saved = await request('/api/storage/data', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ baseRevision: null, data: validData })
    });
    expect(saved.status).toBe(200);
    const savedBody = (await saved.json()) as { revision: string };

    const oversizedBody = `{"padding":"${'x'.repeat(26 * 1024 * 1024)}"}`;
    const oversized = await request('/api/storage/data', {
      method: 'PUT',
      headers,
      body: oversizedBody
    });
    expect(oversized.status).toBe(413);
    expect(oversized.headers.get('access-control-allow-origin')).toBe('*');
    await expect(oversized.json()).resolves.toEqual({
      error: {
        code: 'PAYLOAD_TOO_LARGE',
        message: '请求体过大，超过 25MB 限制'
      }
    });

    const fetched = await request('/api/storage/data', {
      headers: { Authorization: `Bearer ${TOKEN}` }
    });
    expect(fetched.status).toBe(200);
    const fetchedBody = (await fetched.json()) as {
      revision: string;
      data: { padding: string };
    };
    expect(fetchedBody.revision).toBe(savedBody.revision);
    expect(fetchedBody.data.padding).toBe(padding);
  });

  it('Git file/put 保留 25MB 上限：超过 1MB 可到达处理器，超过 25MB 返回 413 且不调用 putFile', async () => {
    const { request, git } = await startApp();
    const payload = {
      provider: 'github',
      token: 'ghp_test_token',
      repo: {
        provider: 'github',
        id: '123456',
        owner: 'octo-org',
        name: 'lanstock-data',
        fullName: 'octo-org/lanstock-data',
        branch: 'main',
        url: 'https://github.com/octo-org/lanstock-data',
        private: true,
        description: ''
      },
      path: 'lanstock/sync.json',
      message: '同步库存',
      contentBase64: ''
    };

    const accepted = await request('/api/git/file/put', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, padding: 'x'.repeat(1_200_000) })
    });
    expect(accepted.status).toBe(200);
    expect(git.putFile).toHaveBeenCalledTimes(1);

    const oversized = await request('/api/git/file/put', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: `{"provider":"github","padding":"${'x'.repeat(26 * 1024 * 1024)}"}`
    });
    expect(oversized.status).toBe(413);
    await expect(oversized.json()).resolves.toEqual({
      error: {
        code: 'PAYLOAD_TOO_LARGE',
        message: '请求体过大，超过 25MB 限制'
      }
    });
    expect(git.putFile).toHaveBeenCalledTimes(1);
  });
});

describe('主图 CSP 与路由边界', () => {
  it('仅 /api/lcsc/image 响应使用独立 CSP；大小写和尾斜杠别名同样生效，其它 API 与静态页面不受影响', async () => {
    const staticDir = tempDir();
    fs.writeFileSync(
      path.join(staticDir, 'index.html'),
      '<!doctype html><html><head><title>LanStock</title></head><body></body></html>',
      'utf8'
    );
    const { request } = await startApp({ staticDir });
    const source = encodeURIComponent('https://alimg.szlcsc.com/upload/good.png');

    for (const pathname of ['/api/lcsc/image', '/API/LCSC/IMAGE', '/api/lcsc/image/']) {
      const image = await request(`${pathname}?url=${source}`);
      expect(image.status, pathname).toBe(200);
      expect(image.headers.get('content-type'), pathname).toBe('image/png');
      expect(image.headers.get('content-security-policy'), pathname).toBe(
        LCSC_IMAGE_CONTENT_SECURITY_POLICY
      );
      expect(image.headers.get('cache-control'), pathname).toBe('private, max-age=86400');
      expect(image.headers.get('x-content-type-options'), pathname).toBe('nosniff');
      expect(image.headers.get('x-frame-options'), pathname).toBe('DENY');
      expect(image.headers.get('referrer-policy'), pathname).toBe('no-referrer');
      await image.arrayBuffer();
    }

    const badImage = await request(
      `/api/lcsc/image?url=${encodeURIComponent('https://evil.example.com/good.png')}`
    );
    expect(badImage.status).toBe(400);
    expect(badImage.headers.get('content-security-policy')).toBe(LCSC_IMAGE_CONTENT_SECURITY_POLICY);
    expect(badImage.headers.get('cache-control')).toBe('no-store');

    for (const pathname of ['/api/health', '/api/update/status', '/api/git/oauth/status']) {
      const api = await request(pathname);
      expect(api.status, pathname).toBe(200);
      expect(api.headers.get('content-security-policy'), pathname).toBeNull();
      await api.arrayBuffer();
    }

    const page = await request('/', { headers: { Accept: 'text/html' } });
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
    expect(page.headers.get('content-security-policy')).not.toBe(
      LCSC_IMAGE_CONTENT_SECURITY_POLICY
    );
    await page.arrayBuffer();
  });

  it('存储 429 通过 CORS 暴露 Retry-After 与 RateLimit 响应头，跨源客户端可读取并安全重试', async () => {
    const storage = createServerStorage({ token: TOKEN, dir: tempDir() });
    const { request } = await startApp({
      storage,
      rateLimit: { rules: { storage: { limit: 1, windowMs: 30_000 } } }
    });
    const headers = { Authorization: `Bearer ${TOKEN}`, Origin: 'lanstock://app' };

    const first = await request('/api/storage/status', { headers });
    expect(first.status).toBe(200);
    const exposedOnSuccess = first.headers.get('access-control-expose-headers') ?? '';
    expect(exposedOnSuccess.toLowerCase()).toContain('retry-after');
    expect(exposedOnSuccess).toContain('RateLimit-Limit');
    expect(exposedOnSuccess).toContain('RateLimit-Remaining');
    expect(exposedOnSuccess).toContain('RateLimit-Reset');

    const limited = await request('/api/storage/status', { headers });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('access-control-allow-origin')).toBe('*');
    const exposed = limited.headers.get('access-control-expose-headers') ?? '';
    expect(exposed.toLowerCase()).toContain('retry-after');
    expect(exposed).toContain('RateLimit-Limit');
    expect(exposed).toContain('RateLimit-Remaining');
    expect(exposed).toContain('RateLimit-Reset');
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    await expect(limited.json()).resolves.toEqual({
      error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后重试' }
    });
  });
});
