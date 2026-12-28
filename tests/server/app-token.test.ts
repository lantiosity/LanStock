import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../server/app';

const openServers: Server[] = [];

async function start(token: string) {
  const app = createApp({ apiToken: token, staticDir: 'missing-static-dir-for-token-test' });
  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.once('error', reject);
  });
  openServers.push(server);
  const { port } = server.address() as { port: number };
  return (pathname: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${pathname}`, init);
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

describe('createApp({ apiToken })：桌面内嵌服务访问保护', () => {
  it('未携带或携带错误令牌时所有路径返回 403，不暴露 API 或静态内容', async () => {
    const request = await start('secret-token-for-test');
    for (const pathname of ['/api/health', '/api/lcsc/search?q=NE555', '/']) {
      const missing = await request(pathname);
      expect(missing.status).toBe(403);
      expect(await missing.json()).toEqual({
        error: { code: 'FORBIDDEN', message: '仅允许 LanStock 桌面客户端访问本地服务' }
      });
      const wrong = await request(pathname, { headers: { 'X-LanStock-Client': 'wrong-token-for-test' } });
      expect(wrong.status).toBe(403);
    }
  });

  it('携带正确令牌时可正常访问健康检查', async () => {
    const request = await start('secret-token-for-test');
    const response = await request('/api/health', { headers: { 'X-LanStock-Client': 'secret-token-for-test' } });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  it('未设置 apiToken 时保持原有开放行为（Web 服务模式）', async () => {
    const request = await start('');
    const response = await request('/api/health');
    expect(response.status).toBe(200);
  });
});
