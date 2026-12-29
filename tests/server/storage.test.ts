import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server/app';
import {
  createServerStorage,
  STORAGE_FILE_NAME,
  StorageServiceError,
  validateServerStorageData
} from '../../server/storage';

const TOKEN = 'team-storage-token-for-test';
const tempDirs: string[] = [];
const openServers: Server[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lanstock-storage-'));
  tempDirs.push(dir);
  return dir;
}

function sampleImageAsset(over: Record<string, unknown> = {}) {
  const id = 'a'.repeat(32);
  return {
    format: 'lanstock-image',
    version: 1,
    id,
    url: 'https://alimg.szlcsc.com/upload/public/product/middle/20261112/a.jpg',
    dataUrl: `data:image/jpeg;base64,${Buffer.from('fake-image').toString('base64')}`,
    contentType: 'image/jpeg',
    bytes: 10,
    updatedAt: '2026-12-29T02:00:00.000Z',
    ...over
  };
}

function sampleData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    generatedAt: '2026-01-02T03:04:05.000Z',
    items: [
      {
        id: 'item-1',
        lcscCode: 'C8734',
        mpn: 'STM32F103C8T6',
        brand: 'ST',
        pkg: 'LQFP-48',
        category: '集成电路',
        description: 'MCU',
        params: {},
        datasheetUrl: '',
        productUrl: '',
        imageUrl: '',
        supplier: '立创商城',
        location: 'A-01',
        batch: 'B1',
        stock: 10,
        minStock: 5,
        unitCost: 8.9,
        moq: 1,
        notes: '',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        deletedAt: null,
        lww: '0000000000001:000000:device-1'
      }
    ],
    movements: [
      {
        id: 'mv-1',
        operationId: 'op-1',
        itemId: 'item-1',
        itemLabel: 'STM32F103C8T6',
        itemMeta: { mpn: 'STM32F103C8T6', lcscCode: 'C8734', pkg: 'LQFP-48', location: 'A-01', batch: 'B1' },
        type: 'in',
        delta: 10,
        unitCost: 8.9,
        project: '',
        createdAt: '2026-01-01T00:00:00.000Z',
        actor: '测试员',
        note: '',
        source: 'manual'
      }
    ],
    operations: [
      {
        id: 'op-1',
        kind: 'inbound',
        method: 'manual',
        title: '手动入库',
        ref: '',
        project: '',
        actor: '测试员',
        note: '',
        createdAt: '2026-01-01T00:00:00.000Z'
      }
    ],
    devices: [{ id: 'device-1', name: '测试电脑', createdAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z' }],
    ...overrides
  };
}

async function catchStorageError(run: () => Promise<unknown>): Promise<StorageServiceError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(StorageServiceError);
    return error as StorageServiceError;
  }
  throw new Error('Expected StorageServiceError');
}

async function startApp(options: CreateAppOptions) {
  const app = createApp({ staticDir: 'missing-static-dir-for-storage-routes', ...options });
  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.once('error', reject);
  });
  openServers.push(server);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    request: (pathname: string, init: RequestInit = {}) => fetch(`${baseUrl}${pathname}`, init)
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

describe('团队服务器存储服务', () => {
  it('未配置访问令牌时保持禁用，读写返回 503', async () => {
    const storage = createServerStorage({ dir: tempDir() });
    expect(storage.status()).toEqual({ enabled: false, name: '团队库存服务器' });
    const error = await catchStorageError(() => storage.get(''));
    expect(error.status).toBe(503);
    expect(error.code).toBe('STORAGE_NOT_CONFIGURED');
    await expect(storage.put('', { baseRevision: null, data: sampleData() })).rejects.toMatchObject({
      status: 503,
      code: 'STORAGE_NOT_CONFIGURED'
    });
  });

  it('访问令牌校验：缺少或错误令牌返回 401，不泄露内部信息', async () => {
    const storage = createServerStorage({ token: TOKEN, dir: tempDir(), name: '硬件实验室库存' });
    expect(storage.status()).toEqual({ enabled: true, name: '硬件实验室库存' });
    for (const supplied of ['', 'wrong', `${TOKEN}x`]) {
      const error = await catchStorageError(() => storage.get(supplied));
      expect(error.status).toBe(401);
      expect(error.code).toBe('UNAUTHORIZED');
      expect(error.message).not.toContain(TOKEN);
    }
  });

  it('首次保存、乐观并发冲突、持久化到文件以及重新加载', async () => {
    const dir = tempDir();
    let now = new Date('2026-01-02T03:04:05.000Z');
    const storage = createServerStorage({ token: TOKEN, dir, now: () => now });

    const empty = await storage.get(TOKEN);
    expect(empty).toEqual({ exists: false, revision: null, updatedAt: null, data: null });
    expect(fs.existsSync(path.join(dir, STORAGE_FILE_NAME))).toBe(false);

    const first = await storage.put(TOKEN, { baseRevision: null, data: sampleData() });
    expect(first.revision).toBeTruthy();
    expect(first.updatedAt).toBe('2026-01-02T03:04:05.000Z');
    const filePath = path.join(dir, STORAGE_FILE_NAME);
    expect(fs.existsSync(filePath)).toBe(true);
    const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    expect(onDisk).toMatchObject({ format: 'lanstock-server-storage', version: 1, revision: first.revision });
    expect(JSON.stringify(onDisk)).not.toContain(TOKEN);

    const loaded = await storage.get(TOKEN);
    expect(loaded.exists).toBe(true);
    expect(loaded.revision).toBe(first.revision);
    expect((loaded.data as { items: Array<{ id: string }> }).items[0].id).toBe('item-1');

    // 使用旧修订号或 null 保存都被拒绝
    for (const stale of [null, 'old-revision']) {
      const error = await catchStorageError(() => storage.put(TOKEN, { baseRevision: stale, data: sampleData() }));
      expect(error.status).toBe(409);
      expect(error.code).toBe('CONFLICT');
    }

    now = new Date('2026-01-02T04:00:00.000Z');
    const second = await storage.put(TOKEN, {
      baseRevision: first.revision,
      data: sampleData({ generatedAt: '2026-01-02T04:00:00.000Z' })
    });
    expect(second.revision).not.toBe(first.revision);
    expect(second.updatedAt).toBe('2026-01-02T04:00:00.000Z');

    // 新的服务实例能从同一目录恢复数据
    const reloaded = createServerStorage({ token: TOKEN, dir });
    const afterRestart = await reloaded.get(TOKEN);
    expect(afterRestart.revision).toBe(second.revision);
    expect(afterRestart.exists).toBe(true);
  });

  it('并发保存同一修订号时只有一个成功，另一个返回 CONFLICT', async () => {
    const storage = createServerStorage({ token: TOKEN, dir: tempDir() });
    const first = await storage.put(TOKEN, { baseRevision: null, data: sampleData() });
    const results = await Promise.allSettled([
      storage.put(TOKEN, { baseRevision: first.revision, data: sampleData({ generatedAt: '2026-01-03T00:00:00.000Z' }) }),
      storage.put(TOKEN, { baseRevision: first.revision, data: sampleData({ generatedAt: '2026-01-03T00:00:01.000Z' }) })
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ status: 409, code: 'CONFLICT' });
    const latest = await storage.get(TOKEN);
    expect(latest.revision).not.toBe(first.revision);
  });

  it('拒绝格式错误、缺字段与包含演示数据的快照，且不改变已保存数据', async () => {
    const storage = createServerStorage({ token: TOKEN, dir: tempDir() });
    const first = await storage.put(TOKEN, { baseRevision: null, data: sampleData() });

    expect(() => validateServerStorageData(null)).toThrow(StorageServiceError);
    await expect(storage.put(TOKEN, { baseRevision: first.revision, data: { ...sampleData(), items: 'bad' } })).rejects.toMatchObject({
      status: 400,
      code: 'BAD_REQUEST'
    });
    await expect(
      storage.put(TOKEN, {
        baseRevision: first.revision,
        data: sampleData({ items: [{ ...(sampleData().items as Array<Record<string, unknown>>)[0], isDemo: true }] })
      })
    ).rejects.toMatchObject({ status: 400, code: 'DEMO_NOT_ALLOWED' });
    await expect(
      storage.put(TOKEN, {
        baseRevision: first.revision,
        data: sampleData({ operations: [{ id: 'op-x', kind: 'adjust', createdAt: '2026-01-01T00:00:00.000Z', isDemo: true }] })
      })
    ).rejects.toMatchObject({ status: 400, code: 'DEMO_NOT_ALLOWED' });

    const unchanged = await storage.get(TOKEN);
    expect(unchanged.revision).toBe(first.revision);
    expect(unchanged.data).toEqual(sampleData());
  });

  it('数据文件损坏时返回 500，且不覆盖为新空快照', async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, STORAGE_FILE_NAME), '{broken json', 'utf8');
    const storage = createServerStorage({ token: TOKEN, dir });
    const error = await catchStorageError(() => storage.get(TOKEN));
    expect(error.status).toBe(500);
    expect(error.message).not.toContain(dir);
    await expect(storage.put(TOKEN, { baseRevision: null, data: sampleData() })).rejects.toMatchObject({ status: 500 });
    expect(fs.readFileSync(path.join(dir, STORAGE_FILE_NAME), 'utf8')).toBe('{broken json');
  });

  it('主图资产可独立持久化与重载，校验令牌、ID、格式与大小，且不影响库存快照', async () => {
    const dir = tempDir();
    const storage = createServerStorage({ token: TOKEN, dir });
    const asset = sampleImageAsset();
    expect(await storage.getImageAsset(TOKEN, asset.id)).toEqual({ asset: null });
    expect(await storage.putImageAsset(TOKEN, asset.id, asset)).toEqual({
      saved: true,
      updatedAt: asset.updatedAt
    });
    expect(await storage.getImageAsset(TOKEN, asset.id)).toEqual({ asset });
    // 资产文件位于 images/ 子目录，与 inventory.json 分离。
    expect(fs.existsSync(path.join(dir, 'images', `${asset.id}.json`))).toBe(true);

    const reloaded = createServerStorage({ token: TOKEN, dir });
    expect(await reloaded.getImageAsset(TOKEN, asset.id)).toEqual({ asset });
    // 独立资产不会创建或改变团队库存快照
    expect(await reloaded.get(TOKEN)).toMatchObject({ exists: false });

    await expect(storage.getImageAsset('wrong-token', asset.id)).rejects.toMatchObject({ status: 401 });
    await expect(storage.putImageAsset('wrong-token', asset.id, asset)).rejects.toMatchObject({ status: 401 });
    await expect(storage.getImageAsset(TOKEN, '../bad')).rejects.toMatchObject({ status: 400 });
    await expect(storage.getImageAsset(TOKEN, 'not-hex')).rejects.toMatchObject({ status: 400 });
    for (const bad of [
      { ...asset, id: 'b'.repeat(32) },
      { ...asset, format: 'other' },
      { ...asset, url: 'https://evil.example.com/a.jpg' },
      { ...asset, dataUrl: 'data:text/plain;base64,QQ==' },
      { ...asset, contentType: 'text/plain' },
      { ...asset, bytes: 0 },
      { ...asset, bytes: 3 * 1024 * 1024 },
      { ...asset, updatedAt: '' }
    ]) {
      await expect(storage.putImageAsset(TOKEN, asset.id, bad)).rejects.toMatchObject({ status: 400 });
    }
    expect(await storage.getImageAsset(TOKEN, asset.id)).toEqual({ asset });
  });
});

describe('团队服务器存储 HTTP 路由', () => {
  it('状态公开、数据接口需 Bearer 令牌，支持保存 / 读取与 CORS 预检', async () => {
    const dir = tempDir();
    const storage = createServerStorage({ token: TOKEN, dir, name: '测试团队库存' });
    const { request } = await startApp({ storage });

    const status = await request('/api/storage/status');
    expect(status.status).toBe(200);
    await expect(status.json()).resolves.toEqual({ enabled: true, name: '测试团队库存' });

    const noAuth = await request('/api/storage/data');
    expect(noAuth.status).toBe(401);
    const noAuthText = await noAuth.text();
    expect(noAuthText).not.toContain(TOKEN);
    expect(JSON.parse(noAuthText)).toMatchObject({ error: { code: 'UNAUTHORIZED' } });

    const authHeaders = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const empty = await request('/api/storage/data', { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(empty.status).toBe(200);
    await expect(empty.json()).resolves.toEqual({ exists: false, revision: null, updatedAt: null, data: null });

    const preflight = await request('/api/storage/data', {
      method: 'OPTIONS',
      headers: { Origin: 'lanstock://app', 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'authorization,content-type' }
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    expect(preflight.headers.get('access-control-allow-methods')).toContain('PUT');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('Authorization');

    const put = await request('/api/storage/data', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ baseRevision: null, data: sampleData() })
    });
    expect(put.status).toBe(200);
    const putBody = (await put.json()) as { revision: string; updatedAt: string };
    expect(putBody.revision).toBeTruthy();
    expect(fs.existsSync(path.join(dir, STORAGE_FILE_NAME))).toBe(true);

    const fetcher = await request('/api/storage/data', { headers: { Authorization: `Bearer ${TOKEN}` } });
    const fetched = (await fetcher.json()) as { exists: boolean; revision: string; data: Record<string, unknown> };
    expect(fetched.exists).toBe(true);
    expect(fetched.revision).toBe(putBody.revision);
    expect(fetched.data).toEqual(sampleData());

    const stale = await request('/api/storage/data', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ baseRevision: 'stale', data: sampleData() })
    });
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({ error: { code: 'CONFLICT' } });

    for (const body of [
      { baseRevision: putBody.revision, data: [] },
      { baseRevision: putBody.revision },
      { baseRevision: 5, data: sampleData() },
      []
    ]) {
      const bad = await request('/api/storage/data', { method: 'PUT', headers: authHeaders, body: JSON.stringify(body) });
      expect([400]).toContain(bad.status);
      await expect(bad.json()).resolves.toMatchObject({ error: { code: 'BAD_REQUEST' } });
    }

    // JSON 解析失败的跨源请求同样带有 CORS 头，便于桌面 / Android 读取错误信息
    const malformed = await request('/api/storage/data', {
      method: 'PUT',
      headers: { ...authHeaders, Origin: 'lanstock://app' },
      body: '{bad json'
    });
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('未注入存储服务时状态为禁用，数据接口返回 503 JSON 错误', async () => {
    const { request } = await startApp({});
    const status = await request('/api/storage/status');
    await expect(status.json()).resolves.toEqual({ enabled: false, name: '团队库存服务器' });
    const data = await request('/api/storage/data', { headers: { Authorization: 'Bearer anything' } });
    expect(data.status).toBe(503);
    await expect(data.json()).resolves.toMatchObject({ error: { code: 'STORAGE_NOT_CONFIGURED' } });
  });

  it('主图资产接口需 Bearer 令牌，支持按资产 ID 保存 / 读取与格式校验', async () => {
    const storage = createServerStorage({ token: TOKEN, dir: tempDir() });
    const { request } = await startApp({ storage });
    const asset = sampleImageAsset({ id: 'c'.repeat(32) });
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

    const missing = await request(`/api/storage/assets/${asset.id}`, { headers });
    expect(missing.status).toBe(200);
    await expect(missing.json()).resolves.toEqual({ asset: null });

    const unauth = await request(`/api/storage/assets/${asset.id}`);
    expect(unauth.status).toBe(401);
    await expect(unauth.json()).resolves.toMatchObject({ error: { code: 'UNAUTHORIZED' } });

    const badId = await request('/api/storage/assets/not-hex', { headers });
    expect(badId.status).toBe(400);

    const put = await request(`/api/storage/assets/${asset.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ asset })
    });
    expect(put.status).toBe(200);
    await expect(put.json()).resolves.toEqual({ saved: true, updatedAt: asset.updatedAt });

    const got = await request(`/api/storage/assets/${asset.id}`, { headers });
    expect(got.status).toBe(200);
    await expect(got.json()).resolves.toEqual({ asset });

    const missingAsset = await request(`/api/storage/assets/${asset.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({})
    });
    expect(missingAsset.status).toBe(400);
    await expect(missingAsset.json()).resolves.toMatchObject({ error: { code: 'BAD_REQUEST' } });

    const badBody = await request(`/api/storage/assets/${asset.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ asset: { ...asset, dataUrl: 'data:text/plain;base64,QQ==' } })
    });
    expect(badBody.status).toBe(400);
    await expect(badBody.json()).resolves.toMatchObject({ error: { code: 'BAD_REQUEST' } });
  });

  it('CSP 可通过 cspConnectSrc 覆盖 connect-src，默认保持仅 self', async () => {
    const staticDir = tempDir();
    fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><title>LanStock</title>', 'utf8');
    const defaultApp = await startApp({ staticDir });
    const defaultPage = await defaultApp.request('/', { headers: { Accept: 'text/html' } });
    expect(defaultPage.headers.get('content-security-policy')).toContain("connect-src 'self';");

    const customApp = await startApp({ staticDir, cspConnectSrc: "'self' https: http:" });
    const customPage = await customApp.request('/', { headers: { Accept: 'text/html' } });
    expect(customPage.headers.get('content-security-policy')).toContain("connect-src 'self' https: http:;");
  });
});
