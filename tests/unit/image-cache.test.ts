import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createDb, type LanStockDB } from '@/db/db';
import { imageAssetId, type CachedImageRecord } from '@/lib/image-assets';
import { ItemGlyph } from '@/components/ui/ItemGlyph';
import { syncImageAsset } from '@/lib/image-sync';
import {
  claimImageAutoLoad,
  cacheImageRecord,
  collectLcscImageUrls,
  configureImageCacheLru,
  downloadLcscImage,
  getCachedImageDataSync,
  getCachedImageMetaSync,
  getCachedImageRecordSync,
  getImageCacheMemoryStats,
  hasCachedImageRecordSync,
  hydrateImageCache,
  loadCachedImageData,
  loadCachedImageRecord,
  markImageRecordSynced,
  removeCachedImage,
  resetImageCacheMemoryForTests
} from '@/lib/image-cache';

const IMAGE_URL = 'https://alimg.szlcsc.com/upload/public/product/middle/20261112/abc.jpg';
const IMAGE_URL_B = 'https://alimg.szlcsc.com/upload/public/product/middle/20261112/def.jpg';
const IMAGE_URL_C = 'https://alimg.szlcsc.com/upload/public/product/middle/20261112/ghi.jpg';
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
  it('hydrate 只常驻轻量元数据，dataUrl 按需从 IndexedDB 惰性加载', async () => {
    const db = makeDb();
    resetImageCacheMemoryForTests();
    await hydrateImageCache(db);
    expect(getCachedImageDataSync(IMAGE_URL)).toBeNull();

    await cacheImageRecord(makeRecord(), db);
    // 刚写入的图片数据会进入内存 LRU，供界面立即显示。
    expect(getCachedImageDataSync(IMAGE_URL)).toBe(DATA_URL);
    expect(getCachedImageMetaSync(IMAGE_URL)).toMatchObject({
      url: IMAGE_URL,
      id: imageAssetId(IMAGE_URL),
      contentType: 'image/jpeg',
      bytes: 9,
      cachedAt: CACHED_AT
    });
    expect(getCachedImageMetaSync(IMAGE_URL)).not.toHaveProperty('dataUrl');
    expect(await db.images.count()).toBe(1);

    // 模拟重启：清空内存后 hydrate 只恢复元数据，不把 dataUrl 全量载入内存。
    resetImageCacheMemoryForTests();
    expect(getCachedImageDataSync(IMAGE_URL)).toBeNull();
    await hydrateImageCache(db);
    expect(hasCachedImageRecordSync(IMAGE_URL)).toBe(true);
    expect(getCachedImageMetaSync(IMAGE_URL)?.cachedAt).toBe(CACHED_AT);
    expect(getCachedImageDataSync(IMAGE_URL)).toBeNull();
    expect(getCachedImageRecordSync(IMAGE_URL)).toBeUndefined();
    expect(getImageCacheMemoryStats()).toMatchObject({
      metadataEntries: 1,
      dataEntries: 0,
      dataBytes: 0
    });

    // 需要显示/上传时才从 IndexedDB 读取完整记录。
    const full = await loadCachedImageRecord(IMAGE_URL, db);
    expect(full).toMatchObject({ url: IMAGE_URL, dataUrl: DATA_URL, bytes: 9 });
    expect(getCachedImageDataSync(IMAGE_URL)).toBe(DATA_URL);
    expect(getImageCacheMemoryStats().dataEntries).toBe(1);

    resetImageCacheMemoryForTests();
    await hydrateImageCache(db);
    expect(await loadCachedImageData(IMAGE_URL, db)).toBe(DATA_URL);
  });

  it('内存 LRU 有界：超过条目数或总字节上限时淘汰最久未使用的 dataUrl，元数据仍保留', async () => {
    const db = makeDb();
    resetImageCacheMemoryForTests();
    configureImageCacheLru({ maxEntries: 2, maxBytes: 1024 * 1024 });
    const a = makeRecord({ url: IMAGE_URL });
    const b = makeRecord({ url: IMAGE_URL_B });
    const c = makeRecord({ url: IMAGE_URL_C });
    await cacheImageRecord(a, db);
    await cacheImageRecord(b, db);
    // 访问 a 使其成为最近使用，随后写入 c 应淘汰 b。
    expect(await loadCachedImageData(IMAGE_URL, db)).toBe(DATA_URL);
    await cacheImageRecord(c, db);
    expect(getImageCacheMemoryStats()).toMatchObject({ metadataEntries: 3, dataEntries: 2 });
    expect(getCachedImageDataSync(IMAGE_URL)).toBe(DATA_URL);
    expect(getCachedImageDataSync(IMAGE_URL_B)).toBeNull();
    expect(getCachedImageDataSync(IMAGE_URL_C)).toBe(DATA_URL);
    // 被淘汰的数据仍可从数据库重新加载，元数据未丢。
    expect(hasCachedImageRecordSync(IMAGE_URL_B)).toBe(true);
    expect(await loadCachedImageData(IMAGE_URL_B, db)).toBe(DATA_URL);
    expect(getCachedImageDataSync(IMAGE_URL)).toBeNull();
    expect(getCachedImageDataSync(IMAGE_URL_B)).toBe(DATA_URL);
    expect(getCachedImageDataSync(IMAGE_URL_C)).toBe(DATA_URL);

    // 按总字节上限淘汰：每张声明 9 字节，上限 15 字节时只允许常驻 1 张。
    configureImageCacheLru({ maxEntries: 100, maxBytes: 15 });
    expect(getImageCacheMemoryStats()).toMatchObject({ dataEntries: 1, dataBytes: 9 });
    configureImageCacheLru({ maxEntries: 100, maxBytes: 1024 });
    expect(getImageCacheMemoryStats().maxBytes).toBe(1024);
  });

  it('同一图片地址只允许自动惰性加载一次，避免 LRU 淘汰后反复重载', () => {
    resetImageCacheMemoryForTests();
    expect(claimImageAutoLoad(IMAGE_URL)).toBe(true);
    expect(claimImageAutoLoad(IMAGE_URL)).toBe(false);
    expect(claimImageAutoLoad(IMAGE_URL_B)).toBe(true);
    // 清空进程内缓存状态后才会重新获得一次自动加载机会。
    resetImageCacheMemoryForTests();
    expect(claimImageAutoLoad(IMAGE_URL)).toBe(true);
  });

  it('LRU 淘汰不会清除自动加载标记，同屏图片超过上限时不会反复重载抖动', async () => {
    const db = makeDb();
    resetImageCacheMemoryForTests();
    configureImageCacheLru({ maxEntries: 1, maxBytes: 1024 * 1024 });
    expect(claimImageAutoLoad(IMAGE_URL)).toBe(true);
    await cacheImageRecord(makeRecord({ url: IMAGE_URL }), db);
    await cacheImageRecord(makeRecord({ url: IMAGE_URL_B }), db);
    expect(getImageCacheMemoryStats().dataEntries).toBe(1);
    expect(getCachedImageDataSync(IMAGE_URL)).toBeNull();
    expect(hasCachedImageRecordSync(IMAGE_URL)).toBe(true);
    // 自动显示层仍保持“每会话最多自动加载一次”，避免淘汰与通知形成循环；
    // 上传等按需读取场景仍可直接调用 loadCachedImageData 从 IndexedDB 显式取回。
    expect(claimImageAutoLoad(IMAGE_URL)).toBe(false);
  });

  it('hydrate 不读取非法记录；未缓存的地址不会给出本地数据（调用方回退远端）', async () => {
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
    expect(hasCachedImageRecordSync(IMAGE_URL)).toBe(false);
    expect(await loadCachedImageRecord(IMAGE_URL, db)).toBeUndefined();
    expect(await loadCachedImageData(IMAGE_URL_B, db)).toBeNull();
    expect(await loadCachedImageRecord('https://evil.example.com/a.jpg', db)).toBeUndefined();
  });

  it('记录远端同步状态且不修改图片数据；dataUrl 未常驻内存时也能只更新元数据', async () => {
    const db = makeDb();
    resetImageCacheMemoryForTests();
    await cacheImageRecord(makeRecord(), db);
    resetImageCacheMemoryForTests();
    await hydrateImageCache(db);
    expect(getImageCacheMemoryStats().dataEntries).toBe(0);

    const synced = await markImageRecordSynced(IMAGE_URL, 'git:github:lan-dev/repo@main', CACHED_AT, db);
    expect(synced).toMatchObject({
      syncedStore: 'git:github:lan-dev/repo@main',
      syncedAt: CACHED_AT,
      dataUrl: DATA_URL
    });
    expect(getCachedImageMetaSync(IMAGE_URL)?.syncedStore).toBe('git:github:lan-dev/repo@main');
    expect(getCachedImageDataSync(IMAGE_URL)).toBeNull();
    expect((await db.images.get(IMAGE_URL))?.syncedStore).toBe('git:github:lan-dev/repo@main');

    await removeCachedImage(IMAGE_URL, db);
    expect(getCachedImageDataSync(IMAGE_URL)).toBeNull();
    expect(hasCachedImageRecordSync(IMAGE_URL)).toBe(false);
    expect(await db.images.count()).toBe(0);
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

  it('ItemGlyph 在本地缓存 dataUrl 尚未加载时回退远端主图，未命中缓存/无地址时回退内置图标', async () => {
    const db = makeDb();
    resetImageCacheMemoryForTests();
    await cacheImageRecord(makeRecord(), db);
    resetImageCacheMemoryForTests();
    await hydrateImageCache(db);
    // 元数据已在内存，但 dataUrl 尚未惰性加载：同步读取为 null，ItemGlyph 应回退远端地址。
    expect(hasCachedImageRecordSync(IMAGE_URL)).toBe(true);
    expect(getCachedImageDataSync(IMAGE_URL)).toBeNull();
    const fallbackHtml = renderToStaticMarkup(createElement(ItemGlyph, { imageUrl: IMAGE_URL }));
    expect(fallbackHtml).toContain('<img');
    expect(fallbackHtml).toContain(`src="${IMAGE_URL}"`);

    // 未缓存且无远端地址时回退内置类目图标（不渲染 img）。
    const iconHtml = renderToStaticMarkup(createElement(ItemGlyph, { imageUrl: '' }));
    expect(iconHtml).not.toContain('<img');
  });

  it('内存仅驻留元数据时，上传逻辑通过异步 loadLocal 取回完整本地记录，不会重复下载', async () => {
    const db = makeDb();
    resetImageCacheMemoryForTests();
    await cacheImageRecord(makeRecord(), db);
    resetImageCacheMemoryForTests();
    await hydrateImageCache(db);
    expect(getCachedImageMetaSync(IMAGE_URL)).toBeDefined();
    expect(getCachedImageDataSync(IMAGE_URL)).toBeNull();

    const put = vi.fn(async () => {});
    const download = vi.fn(async () => ({ dataUrl: DATA_URL, contentType: 'image/jpeg', bytes: 9 }));
    const storeKey = 'git:github:lan-dev/repo@main';
    const result = await syncImageAsset(IMAGE_URL, {
      store: { get: vi.fn(async () => null), put },
      storeKey,
      loadLocal: (url) => loadCachedImageRecord(url, db),
      saveLocal: (record) => cacheImageRecord(record, db),
      download,
      now: () => '2026-12-29T03:00:00.000Z'
    });
    expect(result.status).toBe('uploaded');
    expect(download).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledTimes(1);
    expect(getCachedImageMetaSync(IMAGE_URL)?.syncedStore).toBe(storeKey);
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
