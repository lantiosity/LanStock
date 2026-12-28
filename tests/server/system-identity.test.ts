import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server/app';
import {
  canExposeLocalSystemIdentity,
  getLocalSystemIdentity,
  isLoopbackAddress,
  sanitizeSystemIdentityText
} from '../../server/system-identity';

const openServers: Server[] = [];
const MISSING_STATIC_DIR = 'missing-static-dir-for-system-identity';

async function startApp(options: CreateAppOptions = {}) {
  const app = createApp({ staticDir: MISSING_STATIC_DIR, ...options });
  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.once('error', reject);
  });
  openServers.push(server);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    request: (pathname: string, init: RequestInit = {}) => fetch(`${baseUrl}${pathname}`, { redirect: 'manual', ...init })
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

describe('本机系统身份探测（Node 端）', () => {
  it('getLocalSystemIdentity 返回当前主机名与系统用户名（清洗并截断）', () => {
    const expectedUser =
      sanitizeSystemIdentityText(
        (() => {
          try {
            return os.userInfo().username;
          } catch {
            return '';
          }
        })(),
        30
      ) ||
      sanitizeSystemIdentityText(process.env.USERNAME || process.env.USER || process.env.LOGNAME || '', 30);
    expect(getLocalSystemIdentity()).toEqual({
      deviceName: sanitizeSystemIdentityText(os.hostname(), 40),
      username: expectedUser
    });
    expect(getLocalSystemIdentity().deviceName.length).toBeLessThanOrEqual(40);
    expect(getLocalSystemIdentity().username.length).toBeLessThanOrEqual(30);
  });

  it('仅回环地址、localhost/127.0.0.1/[::1] Host 且无代理转发头时允许返回本机身份', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('127.8.9.10')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('192.168.1.20')).toBe(false);
    expect(isLoopbackAddress('::ffff:192.168.1.20')).toBe(false);
    expect(isLoopbackAddress('localhost')).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);

    expect(canExposeLocalSystemIdentity({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:8787' } })).toBe(true);
    expect(canExposeLocalSystemIdentity({ socket: { remoteAddress: '::1' }, headers: { host: '[::1]:8787' } })).toBe(true);
    expect(canExposeLocalSystemIdentity({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:8787' } })).toBe(true);
    expect(canExposeLocalSystemIdentity({ socket: { remoteAddress: '127.0.0.1' }, headers: {} })).toBe(false);
    expect(canExposeLocalSystemIdentity({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '192.168.1.5:8787' } })).toBe(false);
    expect(canExposeLocalSystemIdentity({ socket: { remoteAddress: '192.168.1.9' }, headers: { host: '127.0.0.1:8787' } })).toBe(false);

    for (const header of [
      'x-forwarded-for',
      'x-forwarded-host',
      'x-forwarded-proto',
      'forwarded',
      'x-real-ip',
      'via'
    ]) {
      expect(
        canExposeLocalSystemIdentity({
          socket: { remoteAddress: '127.0.0.1' },
          headers: { host: '127.0.0.1:8787', [header]: '203.0.113.10' }
        }),
        header
      ).toBe(false);
    }
    expect(
      canExposeLocalSystemIdentity({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:8787', 'x-forwarded-for': '   ' }
      })
    ).toBe(true);
  });
});

describe('GET /api/system/identity', () => {
  it('未配置本地身份时返回 available=false，不泄露服务端信息', async () => {
    const { request } = await startApp();
    const response = await request('/api/system/identity');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ available: false, deviceName: '', username: '' });
  });

  it('桌面与本机服务传入身份时返回清洗后的设备名和用户名，代理转发头存在时拒绝暴露', async () => {
    const { request } = await startApp({
      systemIdentity: { deviceName: '  Test-PC\t ', username: '  alice  ' }
    });
    const ok = await request('/api/system/identity');
    await expect(ok.json()).resolves.toEqual({ available: true, deviceName: 'Test-PC', username: 'alice' });

    const proxied = await request('/api/system/identity', { headers: { 'x-forwarded-for': '203.0.113.10' } });
    await expect(proxied.json()).resolves.toEqual({ available: false, deviceName: '', username: '' });

    const customHost = await startApp({
      systemIdentity: { deviceName: 'Test-PC', username: 'alice' }
    });
    const viaProxyHost = await customHost.request('/api/system/identity', { headers: { 'x-forwarded-host': 'inventory.example.com' } });
    await expect(viaProxyHost.json()).resolves.toEqual({ available: false, deviceName: '', username: '' });
  });

  it('桌面 apiToken 保护同样覆盖系统身份接口', async () => {
    const { request } = await startApp({
      systemIdentity: { deviceName: 'Test-PC', username: 'alice' },
      apiToken: 'desktop-secret-token'
    });
    const forbidden = await request('/api/system/identity');
    expect(forbidden.status).toBe(403);
    await expect(forbidden.json()).resolves.toMatchObject({ error: { code: 'FORBIDDEN' } });

    const allowed = await request('/api/system/identity', { headers: { 'X-LanStock-Client': 'desktop-secret-token' } });
    expect(allowed.status).toBe(200);
    await expect(allowed.json()).resolves.toEqual({ available: true, deviceName: 'Test-PC', username: 'alice' });
  });
});
