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
  return { post };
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
});
