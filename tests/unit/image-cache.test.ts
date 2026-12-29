import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDb, type LanStockDB } from '@/db/db';
import { imageAssetId, type CachedImageRecord } from '@/lib/image-assets';
import {
  cacheImageRecord,
  collectLcscImageUrls,
  downloadLcscImage,
  getCachedImageDataSync,
  getCachedImageRecordSync,
  hydrateImageCache,
  markImageRecordSynced,
  removeCachedImage,
  resetImageCacheMemoryForTests
} from '@/lib/image-cache';

const IMAGE_URL = 'https://alimg.szlcsc.com/upload/public/product/middle/20261112/abc.jpg';
const DATA_URL = `data:image/jpeg;base64,${Buffer.from('fake-jpeg').toString('base64')}`;
const CACHED_AT = '2026-12-29T02:00:00.000Z';
const openDbs: LanStockDB[] = [];

function makeDb(): LanStockDB {
  const db = createDb(`lanstock-image-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  openDbs.push(db);
  return db;
}

function makeRecord(over: Partial<CachedImageRecord> = {}): CachedImageRecord {
  const url = over.url ?? IMAGE_URL;
  return {
    url,
    id: imageAssetId(url),
    dataUrl: DATA_URL,
    contentType: 'image/jpeg',
    bytes: 9,
    cachedAt: CACHED_AT,
    ...over
  };
}

afterEach(async () => {
  resetImageCacheMemoryForTests();
  vi.unstubAllGlobals();
  while (openDbs.length) {
    const db = openDbs.pop()!;
    db.close();
    await db.delete();
  }
});

describe('立创主图本机缓存', () => {
  it('写入 IndexedDB 后可在内存中同步读取，重启（清空内存）后可从数据库恢复', async () => {
    const db = makeDb();
    resetImageCacheMemoryForTests();
    await hydrateImageCache(db);
    expect(getCachedImageDataSync(IMAGE_URL)).toBeNull();

    await cacheImageRecord(makeRecord(), db);
    expect(getCachedImageDataSync(IMAGE_URL)).toBe(DATA_URL);
    expect(getCachedImageRecordSync(IMAGE_URL)).toMatchObject({
      url: IMAGE_URL,
      dataUrl: DATA_URL,
      bytes: 9
    });
    expect(await db.images.count()).toBe(1);

    resetImageCacheMemoryForTests();
    expect(getCachedImageDataSync(IMAGE_URL)).toBeNull();
    await hydrateImageCache(db);
    expect(getCachedImageDataSync(IMAGE_URL)).toBe(DATA_URL);
    expect(getCachedImageRecordSync(IMAGE_URL)?.cachedAt).toBe(CACHED_AT);
  });

  it('记录远端同步状态且不修改图片数据；可删除缓存', async () => {
    const db = makeDb();
    resetImageCacheMemoryForTests();
    await hydrateImageCache(db);
    await cacheImageRecord(makeRecord(), db);
    const synced = await markImageRecordSynced(IMAGE_URL, 'git:github:lan-dev/repo@main', CACHED_AT, db);
    expect(synced).toMatchObject({
      syncedStore: 'git:github:lan-dev/repo@main',
      syncedAt: CACHED_AT,
      dataUrl: DATA_URL
    });
    expect(getCachedImageRecordSync(IMAGE_URL)?.syncedStore).toBe('git:github:lan-dev/repo@main');
    expect((await db.images.get(IMAGE_URL))?.syncedStore).toBe('git:github:lan-dev/repo@main');

    await removeCachedImage(IMAGE_URL, db);
    expect(getCachedImageDataSync(IMAGE_URL)).toBeNull();
    expect(await db.images.count()).toBe(0);
  });

  it('拒绝非法缓存记录并忽略数据库中损坏的记录', async () => {
    const db = makeDb();
    resetImageCacheMemoryForTests();
    await hydrateImageCache(db);
    await expect(
      cacheImageRecord(makeRecord({ dataUrl: 'data:text/plain;base64,QQ==' }), db)
    ).rejects.toThrow(/格式无效/);
    await db.images.put({
      url: IMAGE_URL,
      id: 'bad',
      dataUrl: 'not-an-image',
      contentType: 'text/plain',
      bytes: 1,
      cachedAt: CACHED_AT
    } as unknown as CachedImageRecord);
    resetImageCacheMemoryForTests();
    await hydrateImageCache(db);
    expect(getCachedImageDataSync(IMAGE_URL)).toBeNull();
  });

  it('收集立创主图地址时去重并忽略非立创地址', () => {
    const urls = collectLcscImageUrls([
      { imageUrl: IMAGE_URL },
      { imageUrl: ` ${IMAGE_URL}#x ` },
      { imageUrl: 'https://assets.lanstock.test/a.svg' },
      { imageUrl: 'http://alimg.szlcsc.com/a.jpg' },
      { imageUrl: '' }
    ]);
    expect(urls).toEqual([IMAGE_URL]);
  });
});

describe('通过同源代理下载立创主图', () => {
  it('下载图片二进制并转为 data URL', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' }
      });
    });
    const result = await downloadLcscImage(IMAGE_URL, { fetchImpl: fetchMock as unknown as typeof fetch });
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/lcsc/image?url=${encodeURIComponent(IMAGE_URL)}`,
      expect.objectContaining({ method: 'GET' })
    );
    expect(result).toEqual({ dataUrl: 'data:image/png;base64,AQID', contentType: 'image/png', bytes: 3 });
  });

  it('拒绝非立创地址、非图片响应、HTTP 错误与空图片', async () => {
    const fetchMock = vi.fn(async () => new Response('nope', { status: 404 }));
    await expect(
      downloadLcscImage('https://evil.example.com/a.jpg', { fetchImpl: fetchMock as unknown as typeof fetch })
    ).rejects.toThrow(/立创商城主图/);
    expect(fetchMock).not.toHaveBeenCalled();

    await expect(
      downloadLcscImage(IMAGE_URL, { fetchImpl: fetchMock as unknown as typeof fetch })
    ).rejects.toThrow(/HTTP 404/);

    const textMock = vi.fn(async () => new Response('hello', { status: 200, headers: { 'Content-Type': 'text/html' } }));
    await expect(
      downloadLcscImage(IMAGE_URL, { fetchImpl: textMock as unknown as typeof fetch })
    ).rejects.toThrow(/不是图片/);

    const emptyMock = vi.fn(
      async () => new Response(new Uint8Array(), { status: 200, headers: { 'Content-Type': 'image/png' } })
    );
    await expect(
      downloadLcscImage(IMAGE_URL, { fetchImpl: emptyMock as unknown as typeof fetch })
    ).rejects.toThrow(/为空/);
  });
});
