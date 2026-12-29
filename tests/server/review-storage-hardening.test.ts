import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server/app';
import {
  createServerStorage,
  decodeStrictBase64,
  STORAGE_FILE_NAME,
  STORAGE_IMAGE_DEFAULT_MAX_FILES,
  STORAGE_IMAGE_DEFAULT_MAX_TOTAL_BYTES,
  STORAGE_IMAGE_MAX_FILES_ENV,
  STORAGE_IMAGE_MAX_TOTAL_BYTES_ENV
} from '../../server/storage';

const TOKEN = 'storage-hardening-test-token';
const openServers: Server[] = [];
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lanstock-storage-hardening-'));
  tempDirs.push(dir);
  return dir;
}

async function startApp(options: CreateAppOptions = {}) {
  const app = createApp({ staticDir: 'missing-static-dir-for-storage-hardening', ...options });
  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.once('error', reject);
  });
  openServers.push(server);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    request: (pathname: string, init: RequestInit = {}) => fetch(`${baseUrl}${pathname}`, init)
  };
}

function snapshotData(generatedAt: string, marker = 'snapshot') {
  return {
    schemaVersion: 1,
    generatedAt,
    items: [],
    movements: [],
    operations: [],
    devices: [],
    marker
  };
}

type ImageAssetInput = {
  format: 'lanstock-image';
  version: 1;
  id: string;
  url: string;
  dataUrl: string;
  contentType: string;
  bytes: number;
  updatedAt: string;
};

function makeImageAsset(
  idChar = 'a',
  options: {
    content?: string | Buffer;
    mediaType?: string;
    contentType?: string;
    url?: string;
    updatedAt?: string;
  } = {}
): ImageAssetInput {
  const id = idChar.repeat(32);
  const raw =
    typeof options.content === 'string'
      ? Buffer.from(options.content, 'utf8')
      : (options.content ?? Buffer.from('fake-image', 'utf8'));
  const mediaType = options.mediaType ?? 'image/jpeg';
  return {
    format: 'lanstock-image',
    version: 1,
    id,
    url:
      options.url ??
      `https://alimg.szlcsc.com/upload/public/product/middle/20261112/${idChar}.jpg`,
    dataUrl: `data:${mediaType};base64,${raw.toString('base64')}`,
    contentType: options.contentType ?? mediaType,
    bytes: raw.byteLength,
    updatedAt: options.updatedAt ?? '2026-12-29T02:00:00.000Z'
  };
}

function serializedBytes(asset: unknown): number {
  return Buffer.byteLength(JSON.stringify(asset), 'utf8');
}

function makeStoredSnapshot(raw: string, revision: string, generatedAt: string): string {
  const parsed = JSON.parse(raw) as {
    revision: string;
    updatedAt: string;
    data: { generatedAt: string };
  };
  parsed.revision = revision;
  parsed.data.generatedAt = generatedAt;
  return JSON.stringify(parsed);
}

afterEach(async () => {
  vi.unstubAllEnvs();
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

describe('主图资产格式加固', () => {
  it('data URL 与 contentType 只接受位图白名单，拒绝 SVG、未知类型和不一致声明', async () => {
    const storage = createServerStorage({ token: TOKEN, dir: tempDir() });
    const base = makeImageAsset('a');
    const invalid = [
      makeImageAsset('a', { mediaType: 'image/svg+xml', content: '<svg onload="alert(1)"/>' }),
      { ...base, contentType: 'image/svg+xml' },
      makeImageAsset('a', { mediaType: 'image/svg+xml; charset=utf-8', content: '<svg/>' }),
      makeImageAsset('a', { mediaType: 'image/bmp', content: 'BMfake' }),
      makeImageAsset('a', { mediaType: 'image/x-icon', content: 'icon' }),
      makeImageAsset('a', { mediaType: 'image/apng', content: 'apng' }),
      makeImageAsset('a', { mediaType: 'application/octet-stream', content: 'binary' }),
      makeImageAsset('a', { mediaType: 'image/png', contentType: 'image/jpeg' }),
      { ...base, dataUrl: base.dataUrl.replace(';base64,', ';charset=utf-8;base64,') },
      { ...base, dataUrl: base.dataUrl.replace(';base64,', ',') }
    ];

    for (const asset of invalid) {
      await expect(storage.putImageAsset(TOKEN, asset.id, asset)).rejects.toMatchObject({
        status: 400,
        code: 'BAD_REQUEST'
      });
    }
    // 全部非法输入都在落盘前被拒绝，不会留下可被读取的 SVG/未知资产。
    await expect(storage.getImageAsset(TOKEN, base.id)).resolves.toEqual({ asset: null });
  });

  it('接受 JPEG / PNG / WebP / GIF / AVIF，并忽略 media type 大小写与 contentType 参数', async () => {
    const storage = createServerStorage({ token: TOKEN, dir: tempDir() });
    const cases: Array<[string, string]> = [
      ['IMAGE/JPEG', 'IMAGE/JPEG; charset=binary'],
      ['image/png', 'image/png; charset=utf-8'],
      ['image/webp', 'image/webp;charset=binary'],
      ['image/gif', 'image/gif'],
      ['image/avif', 'image/avif']
    ];
    for (const [mediaType, contentType] of cases) {
      const asset = makeImageAsset('a', {
        content: `payload-for-${mediaType}`,
        mediaType,
        contentType
      });
      await expect(storage.putImageAsset(TOKEN, asset.id, asset)).resolves.toEqual({
        saved: true,
        updatedAt: asset.updatedAt
      });
      await expect(storage.getImageAsset(TOKEN, asset.id)).resolves.toEqual({ asset });
    }
  });

  it('仅允许立创主机的 HTTPS 默认端口地址，拒绝相似域名、内嵌凭据与协议降级', async () => {
    const storage = createServerStorage({ token: TOKEN, dir: tempDir() });
    const asset = makeImageAsset('a');
    const invalidUrls = [
      'http://alimg.szlcsc.com/a.jpg',
      'https://alimg.szlcsc.com:8443/a.jpg',
      'https://user:pass@alimg.szlcsc.com/a.jpg',
      'https://alimg.szlcsc.com.evil.example/a.jpg',
      'https://evil.example.com/a.jpg',
      'https://evil.example.com/?next=https://alimg.szlcsc.com/a.jpg'
    ];
    for (const url of invalidUrls) {
      await expect(
        storage.putImageAsset(TOKEN, asset.id, { ...asset, url })
      ).rejects.toMatchObject({ status: 400, code: 'BAD_REQUEST' });
    }
  });

  it('严格 Base64 解码：接受规范编码，拒绝空白、URL-safe、缺失/多余填充与非规范尾位', () => {
    expect(decodeStrictBase64('AQID')).toEqual(Buffer.from([1, 2, 3]));
    expect(decodeStrictBase64('QQ==')).toEqual(Buffer.from('A', 'utf8'));
    expect(decodeStrictBase64(Buffer.from('strict-bytes!').toString('base64'))).toEqual(
      Buffer.from('strict-bytes!', 'utf8')
    );

    for (const invalid of [
      '',
      'A',
      'AA',
      'AAA',
      'AAAA=',
      'A===',
      '====',
      'AB==', // 非规范尾位：解码结果与规范编码 AA== 相同
      'AQID ',
      'AQID\n',
      'AQ ID',
      'AQ-D',
      'AQ_D',
      'AQID====',
      'not base64',
      'AQI',
      null,
      undefined,
      123
    ]) {
      expect(decodeStrictBase64(invalid), String(invalid)).toBeNull();
    }
  });

  it('无效 Base64、声明 bytes 与实际长度不符、解码后超限均被拒绝且不覆盖已有资产', async () => {
    const storage = createServerStorage({ token: TOKEN, dir: tempDir() });
    const valid = makeImageAsset('a', { mediaType: 'image/png', content: 'strict-bytes!' });
    await storage.putImageAsset(TOKEN, valid.id, valid);

    const canonical = Buffer.from([0]);
    const prefix = 'data:image/png;base64,';
    const invalid = [
      { ...valid, dataUrl: `${prefix}${Buffer.from('strict-bytes!').toString('base64').slice(0, 4)} ${Buffer.from('strict-bytes!').toString('base64').slice(4)}` },
      { ...valid, dataUrl: `${prefix}${Buffer.from('strict-bytes!').toString('base64').replace(/=+$/, '')}` },
      { ...valid, dataUrl: `${prefix}AQ-D` },
      { ...valid, dataUrl: `${prefix}AB==`, bytes: 1 },
      { ...valid, bytes: valid.bytes + 1 },
      { ...valid, bytes: 0 },
      { ...valid, dataUrl: 'data:image/png,abc' },
      { ...valid, mediaType: 'image/png', dataUrl: `${prefix}${canonical.toString('base64')}`, bytes: 2 }
    ];

    for (const asset of invalid) {
      await expect(storage.putImageAsset(TOKEN, asset.id, asset)).rejects.toMatchObject({
        status: 400,
        code: 'BAD_REQUEST'
      });
    }

    // 实际解码约 2.8MB Base64，但声明的 bytes 仍在上限内：必须由严格解码后的真实长度拦截。
    const oversizedRaw = Buffer.alloc(2 * 1024 * 1024 + 1, 1);
    const oversized = {
      ...makeImageAsset('a', { mediaType: 'image/png', content: oversizedRaw }),
      bytes: 2 * 1024 * 1024
    };
    expect(oversized.dataUrl.length).toBeLessThan(3_000_000);
    await expect(storage.putImageAsset(TOKEN, oversized.id, oversized)).rejects.toMatchObject({
      status: 400,
      code: 'BAD_REQUEST'
    });

    await expect(storage.getImageAsset(TOKEN, valid.id)).resolves.toEqual({ asset: valid });
  });
});

describe('主图资产磁盘配额', () => {
  it('默认上限合理且环境变量可配置，显式 options 优先于环境变量', async () => {
    expect(STORAGE_IMAGE_DEFAULT_MAX_FILES).toBe(10_000);
    expect(STORAGE_IMAGE_DEFAULT_MAX_TOTAL_BYTES).toBe(512 * 1024 * 1024);

    vi.stubEnv(STORAGE_IMAGE_MAX_FILES_ENV, '1');
    vi.stubEnv(STORAGE_IMAGE_MAX_TOTAL_BYTES_ENV, String(8 * 1024 * 1024));
    const fromEnv = createServerStorage({ token: TOKEN, dir: tempDir() });
    const a = makeImageAsset('a', { content: 'one' });
    const b = makeImageAsset('b', { content: 'two' });
    await expect(fromEnv.putImageAsset(TOKEN, a.id, a)).resolves.toMatchObject({ saved: true });
    await expect(fromEnv.putImageAsset(TOKEN, b.id, b)).rejects.toMatchObject({
      status: 413,
      code: 'STORAGE_QUOTA_EXCEEDED'
    });

    const fromOption = createServerStorage({ token: TOKEN, dir: tempDir(), maxImageFiles: 2 });
    await expect(fromOption.putImageAsset(TOKEN, a.id, a)).resolves.toMatchObject({ saved: true });
    await expect(fromOption.putImageAsset(TOKEN, b.id, b)).resolves.toMatchObject({ saved: true });
    await expect(
      fromOption.putImageAsset(TOKEN, 'c'.repeat(32), makeImageAsset('c', { content: 'three' }))
    ).rejects.toMatchObject({ status: 413, code: 'STORAGE_QUOTA_EXCEEDED' });
  });

  it('文件数配额：覆盖已有资产不新增占用，超限返回 413 且不写入新文件', async () => {
    const dir = tempDir();
    const storage = createServerStorage({ token: TOKEN, dir, maxImageFiles: 2 });
    const a = makeImageAsset('a', { content: 'one' });
    const b = makeImageAsset('b', { content: 'two' });
    const c = makeImageAsset('c', { content: 'three' });

    await expect(storage.putImageAsset(TOKEN, a.id, a)).resolves.toMatchObject({ saved: true });
    await expect(storage.putImageAsset(TOKEN, b.id, b)).resolves.toMatchObject({ saved: true });
    const aUpdated = { ...a, updatedAt: '2026-12-30T00:00:00.000Z' };
    await expect(storage.putImageAsset(TOKEN, a.id, aUpdated)).resolves.toMatchObject({ saved: true });

    await expect(storage.putImageAsset(TOKEN, c.id, c)).rejects.toMatchObject({
      status: 413,
      code: 'STORAGE_QUOTA_EXCEEDED'
    });
    expect(
      fs
        .readdirSync(path.join(dir, 'images'))
        .filter((name) => name.endsWith('.json'))
        .sort()
    ).toEqual([`${a.id}.json`, `${b.id}.json`]);
    await expect(storage.getImageAsset(TOKEN, a.id)).resolves.toEqual({ asset: aUpdated });
    await expect(storage.getImageAsset(TOKEN, c.id)).resolves.toEqual({ asset: null });
  });

  it('总字节配额按资产 JSON 实际字节精确核算，覆盖只计增量并允许缩小后回收空间', async () => {
    const dir = tempDir();
    const a = makeImageAsset('a', { content: 'x'.repeat(2048) });
    const limit = serializedBytes(a);
    const storage = createServerStorage({ token: TOKEN, dir, maxImageTotalBytes: limit });
    const b = makeImageAsset('b', { content: 'y' });

    // 恰好等于上限：首次写入允许。
    await expect(storage.putImageAsset(TOKEN, a.id, a)).resolves.toMatchObject({ saved: true });
    // 同字节数覆盖：不重复计入旧文件，允许。
    const aUpdated = { ...a, updatedAt: '2026-12-30T00:00:00.000Z' };
    expect(serializedBytes(aUpdated)).toBe(limit);
    await expect(storage.putImageAsset(TOKEN, a.id, aUpdated)).resolves.toMatchObject({ saved: true });
    // 新增资产超过上限：拒绝。
    await expect(storage.putImageAsset(TOKEN, b.id, b)).rejects.toMatchObject({
      status: 413,
      code: 'STORAGE_QUOTA_EXCEEDED'
    });
    // 覆盖已有资产后超过上限：拒绝，并保留旧内容。
    const aLonger = makeImageAsset('a', { content: 'z'.repeat(4096) });
    await expect(storage.putImageAsset(TOKEN, a.id, aLonger)).rejects.toMatchObject({
      status: 413,
      code: 'STORAGE_QUOTA_EXCEEDED'
    });
    await expect(storage.getImageAsset(TOKEN, a.id)).resolves.toEqual({ asset: aUpdated });

    // 缩小已有资产后释放的字节应立即可供新资产使用。
    const aSmaller = makeImageAsset('a', { content: 'z' });
    await expect(storage.putImageAsset(TOKEN, a.id, aSmaller)).resolves.toMatchObject({ saved: true });
    expect(limit - serializedBytes(aSmaller)).toBeGreaterThanOrEqual(serializedBytes(b));
    await expect(storage.putImageAsset(TOKEN, b.id, b)).resolves.toMatchObject({ saved: true });
    expect(serializedBytes(aSmaller) + serializedBytes(b)).toBeLessThanOrEqual(limit);
    await expect(storage.getImageAsset(TOKEN, b.id)).resolves.toEqual({ asset: b });
  });

  it('并发写入主图资产时串行核算配额，不会超卖', async () => {
    const dir = tempDir();
    const storage = createServerStorage({ token: TOKEN, dir, maxImageFiles: 2 });
    const assets = ['a', 'b', 'c', 'd', 'e'].map((idChar) =>
      makeImageAsset(idChar, { content: `content-${idChar}` })
    );
    const results = await Promise.allSettled(
      assets.map((asset) => storage.putImageAsset(TOKEN, asset.id, asset))
    );
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<{ saved: true; updatedAt: string }> =>
        result.status === 'fulfilled'
    );
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(3);
    for (const failure of rejected) {
      expect(failure.reason).toMatchObject({ status: 413, code: 'STORAGE_QUOTA_EXCEEDED' });
    }
    expect(
      fs
        .readdirSync(path.join(dir, 'images'))
        .filter((name) => name.endsWith('.json'))
    ).toHaveLength(2);
  });

  it('HTTP 超配额返回 413 JSON 错误码并保留 CORS 头，已有资产不被破坏', async () => {
    const storage = createServerStorage({ token: TOKEN, dir: tempDir(), maxImageFiles: 1 });
    const { request } = await startApp({ storage });
    const headers = {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      Origin: 'lanstock://app'
    };
    const a = makeImageAsset('a', { content: 'one' });
    const b = makeImageAsset('b', { content: 'two' });

    const first = await request(`/api/storage/assets/${a.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ asset: a })
    });
    expect(first.status).toBe(200);

    const exceeded = await request(`/api/storage/assets/${b.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ asset: b })
    });
    expect(exceeded.status).toBe(413);
    expect(exceeded.headers.get('access-control-allow-origin')).toBe('*');
    await expect(exceeded.json()).resolves.toMatchObject({
      error: {
        code: 'STORAGE_QUOTA_EXCEEDED',
        message: expect.stringContaining('上限')
      }
    });

    const kept = await request(`/api/storage/assets/${a.id}`, {
      headers: { Authorization: `Bearer ${TOKEN}` }
    });
    await expect(kept.json()).resolves.toEqual({ asset: a });
    const absent = await request(`/api/storage/assets/${b.id}`, {
      headers: { Authorization: `Bearer ${TOKEN}` }
    });
    await expect(absent.json()).resolves.toEqual({ asset: null });
  });
});

describe('inventory.json 缓存热恢复', () => {
  it('外部原地覆盖（同大小、保留 mtime、仅 ctime 变化）后立即读取新快照，旧修订号写入冲突', async () => {
    const dir = tempDir();
    const filePath = path.join(dir, STORAGE_FILE_NAME);
    const storage = createServerStorage({ token: TOKEN, dir });
    const first = await storage.put(TOKEN, {
      baseRevision: null,
      data: snapshotData('2026-01-01T00:00:00.000Z', 'first')
    });

    // 将 mtime 规整到整秒，确保后续能精确恢复同一 mtime，只留下 ctime 作为变化信号。
    const fixedMtime = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    fs.utimesSync(filePath, fixedMtime, fixedMtime);
    const warmed = await storage.get(TOKEN);
    expect(warmed.revision).toBe(first.revision);

    const before = fs.statSync(filePath);
    const secondRevision = '22222222-2222-4222-8222-222222222222';
    const modified = makeStoredSnapshot(
      fs.readFileSync(filePath, 'utf8'),
      secondRevision,
      '2026-01-02T00:00:00.000Z'
    );
    expect(Buffer.byteLength(modified, 'utf8')).toBe(before.size);
    fs.writeFileSync(filePath, modified, 'utf8');
    fs.utimesSync(filePath, fixedMtime, fixedMtime);
    const after = fs.statSync(filePath);
    expect(after.size).toBe(before.size);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ctimeMs).not.toBe(before.ctimeMs);

    const recovered = await storage.get(TOKEN);
    expect(recovered).toMatchObject({ exists: true, revision: secondRevision });
    expect((recovered.data as { generatedAt: string; marker: string })).toMatchObject({
      generatedAt: '2026-01-02T00:00:00.000Z',
      marker: 'first'
    });

    // 旧缓存快照的修订号不应再被接受。
    await expect(
      storage.put(TOKEN, {
        baseRevision: first.revision,
        data: snapshotData('2026-01-03T00:00:00.000Z', 'stale')
      })
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
  });

  it('外部原子替换、删除与重新写入后都不再返回旧缓存', async () => {
    const dir = tempDir();
    const filePath = path.join(dir, STORAGE_FILE_NAME);
    const storage = createServerStorage({ token: TOKEN, dir });
    const first = await storage.put(TOKEN, {
      baseRevision: null,
      data: snapshotData('2026-01-01T00:00:00.000Z', 'first')
    });
    await storage.get(TOKEN); // 预热缓存
    const raw = fs.readFileSync(filePath, 'utf8');

    const secondRevision = '33333333-3333-4333-8333-333333333333';
    const secondRaw = makeStoredSnapshot(raw, secondRevision, '2026-01-02T00:00:00.000Z');
    const replacePath = path.join(dir, '.inventory.restore.tmp');
    fs.writeFileSync(replacePath, secondRaw, 'utf8');
    fs.renameSync(replacePath, filePath);
    const atomicallyReplaced = await storage.get(TOKEN);
    expect(atomicallyReplaced.revision).toBe(secondRevision);
    expect(atomicallyReplaced.revision).not.toBe(first.revision);

    // 管理员删除快照后必须返回“不存在”，而不是旧内存快照。
    fs.rmSync(filePath);
    await expect(storage.get(TOKEN)).resolves.toEqual({
      exists: false,
      revision: null,
      updatedAt: null,
      data: null
    });

    // 重新放入合法快照后无需重启即可恢复读取。
    fs.writeFileSync(filePath, secondRaw, 'utf8');
    const restored = await storage.get(TOKEN);
    expect(restored).toMatchObject({ exists: true, revision: secondRevision });
    expect((restored.data as { marker: string }).marker).toBe('first');
  });

  it('外部热恢复为损坏文件时返回 500 且不回退旧缓存，修复为合法快照后恢复可用', async () => {
    const dir = tempDir();
    const filePath = path.join(dir, STORAGE_FILE_NAME);
    const storage = createServerStorage({ token: TOKEN, dir });
    const first = await storage.put(TOKEN, {
      baseRevision: null,
      data: snapshotData('2026-01-01T00:00:00.000Z', 'first')
    });
    const raw = fs.readFileSync(filePath, 'utf8');
    await storage.get(TOKEN); // 预热缓存，确保后续结果不是因为尚未加载

    fs.writeFileSync(filePath, '{broken json', 'utf8');
    await expect(storage.get(TOKEN)).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL',
      message: '团队库存数据文件损坏，无法读取'
    });
    // 再次读取仍必须失败，不能退回到旧的 first 快照。
    await expect(storage.get(TOKEN)).rejects.toMatchObject({ status: 500, code: 'INTERNAL' });

    const repairedRevision = '44444444-4444-4444-8444-444444444444';
    const repairedRaw = makeStoredSnapshot(raw, repairedRevision, '2026-01-03T00:00:00.000Z');
    fs.writeFileSync(filePath, repairedRaw, 'utf8');
    const repaired = await storage.get(TOKEN);
    expect(repaired.revision).toBe(repairedRevision);
    expect(repaired.revision).not.toBe(first.revision);
  });
});
