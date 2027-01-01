import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../server/app';
import type { GitService } from '../../server/git';
import type { GitRepoInfo } from '../../shared/contracts';

const openServers: Server[] = [];
const MISSING_STATIC_DIR = path.join(os.tmpdir(), 'lanstock-static-dir-that-does-not-exist');
const repo: GitRepoInfo = {
  provider: 'github',
  id: '1',
  owner: 'octo-org',
  name: 'lanstock-data',
  fullName: 'octo-org/lanstock-data',
  branch: 'main',
  url: 'https://github.com/octo-org/lanstock-data',
  private: true,
  description: ''
};

afterEach(async () => {
  vi.restoreAllMocks();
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

async function startApp(git: GitService) {
  const app = createApp({ git, staticDir: MISSING_STATIC_DIR, rateLimit: { enabled: false } });
  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.once('error', reject);
  });
  openServers.push(server);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const post = (pathname: string, body: unknown) =>
    fetch(`${baseUrl}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  return { post, baseUrl };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待测试条件超时');
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}

describe('Git 大请求体写入并发限制', () => {
  it('单文件与批量写入共用最多 2 个并发槽位，队列中的请求都能完成', async () => {
    let active = 0;
    let maxActive = 0;
    const handled: string[] = [];
    const workload = async (label: string) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      handled.push(label);
      try {
        await new Promise((resolve) => { setTimeout(resolve, 90); });
        return label;
      } finally {
        active -= 1;
      }
    };
    const putFile = vi.fn(async (request: { path: string }) => {
      await workload(`single:${request.path}`);
      return { version: '2', revision: 'rev-2', commit: 'commit-2' };
    });
    const putFiles = vi.fn(async (request: { files: Array<{ path: string }> }) => {
      await workload(`batch:${request.files.map((file) => file.path).join(',')}`);
      return {
        commit: 'commit-batch',
        created: request.files.map((file) => file.path),
        existing: []
      };
    });
    const git = { putFile, putFiles } as unknown as GitService;
    const { post } = await startApp(git);
    const contentBase64 = Buffer.from('{"ok":true}').toString('base64');
    const requests: Array<Promise<Response>> = [];
    for (let index = 0; index < 6; index += 1) {
      if (index % 2 === 0) {
        requests.push(
          post('/api/git/file/put', {
            provider: 'github',
            token: 'ghp_test_token',
            repo,
            path: `single-${index}.json`,
            message: 'sync single',
            contentBase64,
            version: '1',
            revision: 'rev-1'
          })
        );
      } else {
        requests.push(
          post('/api/git/files/put', {
            provider: 'github',
            token: 'ghp_test_token',
            repo,
            message: 'sync batch',
            files: [
              { path: `batch-${index}-a.json`, contentBase64 },
              { path: `batch-${index}-b.json`, contentBase64 }
            ]
          })
        );
      }
    }
    const responses = await Promise.all(requests);
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(putFile).toHaveBeenCalledTimes(3);
    expect(putFiles).toHaveBeenCalledTimes(3);
    expect(handled).toHaveLength(6);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(maxActive).toBe(2);
    expect(active).toBe(0);
  });

  it('客户端断开不会提前释放槽位：上游收到 AbortSignal 并在真正结束后才放行后续请求', async () => {
    let active = 0;
    let maxActive = 0;
    let releaseHanging!: () => void;
    const hangingGate = new Promise<void>((resolve) => { releaseHanging = resolve; });
    const signals: AbortSignal[] = [];
    let requestCount = 0;
    const putFile = vi.fn(async (_request: unknown, options?: { signal?: AbortSignal }) => {
      requestCount += 1;
      const order = requestCount;
      active += 1;
      maxActive = Math.max(maxActive, active);
      const signal = options?.signal;
      if (!signal) throw new Error('missing abort signal');
      signals.push(signal);
      if (order <= 2) {
        try {
          await new Promise((resolve) => {
            if (signal.aborted) resolve(undefined);
            else signal.addEventListener('abort', () => resolve(undefined), { once: true });
          });
          await hangingGate;
          throw new Error('模拟上游请求被取消');
        } finally {
          active -= 1;
        }
      }
      await new Promise((resolve) => { setTimeout(resolve, 30); });
      active -= 1;
      return { version: '2', revision: 'rev-2', commit: 'commit-2' };
    });
    const git = { putFile, putFiles: vi.fn() } as unknown as GitService;
    const { baseUrl } = await startApp(git);
    const body = {
      provider: 'github',
      token: 'ghp_test_token',
      repo,
      path: 'client-abort.json',
      message: 'sync single',
      contentBase64: 'e30=',
      version: '1',
      revision: 'rev-1'
    };
    const send = (signal: AbortSignal, path: string) =>
      fetch(`${baseUrl}/api/git/file/put`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, path }),
        signal
      }).catch(() => null);
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = send(firstController.signal, 'abort-1.json');
    const second = send(secondController.signal, 'abort-2.json');
    await waitFor(() => signals.length === 2);
    firstController.abort();
    secondController.abort();
    await waitFor(() => signals.every((signal) => signal.aborted));
    await Promise.all([first, second]);
    expect(active).toBe(2);
    expect(maxActive).toBe(2);

    // 上游已被通知中止，但请求处理尚未真正收尾；此时新请求必须继续排队，不能绕过并发上限。
    const third = await (async () => {
      const pending = fetch(`${baseUrl}/api/git/file/put`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, path: 'after-abort.json' })
      });
      await new Promise((resolve) => { setTimeout(resolve, 180); });
      expect(putFile).toHaveBeenCalledTimes(2);
      expect(active).toBe(2);
      releaseHanging();
      return pending;
    })();
    expect(third.status).toBe(200);
    expect(putFile).toHaveBeenCalledTimes(3);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(active).toBe(0);
  });

  it('等待队列有上限：排队已满时立即返回 429 JSON，不无限积压', async () => {
    let active = 0;
    let maxActive = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let calls = 0;
    const putFile = vi.fn(async () => {
      calls += 1;
      const order = calls;
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (order <= 2) await firstGate;
      else await new Promise((resolve) => { setTimeout(resolve, 40); });
      active -= 1;
      return { version: '2', revision: 'rev-2', commit: 'commit-2' };
    });
    const git = { putFile, putFiles: vi.fn() } as unknown as GitService;
    const { post } = await startApp(git);
    const body = (path: string) => ({
      provider: 'github',
      token: 'ghp_test_token',
      repo,
      path,
      message: 'sync single',
      contentBase64: 'e30=',
      version: '1',
      revision: 'rev-1'
    });
    const activeRequests = [
      post('/api/git/file/put', body('active-1.json')),
      post('/api/git/file/put', body('active-2.json'))
    ];
    await waitFor(() => calls === 2);
    const queuedRequests = Array.from({ length: 8 }, (_, index) =>
      post('/api/git/file/put', body(`queued-${index}.json`))
    );
    await new Promise((resolve) => { setTimeout(resolve, 250); });
    const overflow = await post('/api/git/file/put', body('overflow.json'));
    expect(overflow.status).toBe(429);
    expect(await overflow.json()).toMatchObject({
      error: { code: 'RATE_LIMITED', message: expect.stringContaining('Git 写入请求过多') }
    });
    expect(putFile).toHaveBeenCalledTimes(2);
    releaseFirst();
    const responses = await Promise.all([...activeRequests, ...queuedRequests]);
    expect(responses.map((response) => response.status)).toEqual(Array(10).fill(200));
    expect(putFile).toHaveBeenCalledTimes(10);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(active).toBe(0);
  });
});
