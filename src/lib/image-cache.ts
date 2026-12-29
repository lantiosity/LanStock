import { useSyncExternalStore } from 'react';
import { getDb, type LanStockDB } from '@/db/db';
import {
  IMAGE_MAX_BYTES,
  imageAssetId,
  isValidImageAssetId,
  normalizeLcscImageUrl,
  type CachedImageRecord
} from './image-assets';

const records = new Map<string, CachedImageRecord>();
const listeners = new Set<() => void>();
let hydratePromise: Promise<void> | null = null;
let hydrated = false;

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeImageCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCachedImageDataSync(url?: string | null): string | null {
  const key = url ? normalizeLcscImageUrl(url) : '';
  return key ? records.get(key)?.dataUrl ?? null : null;
}

export function getCachedImageRecordSync(url?: string | null): CachedImageRecord | undefined {
  const key = url ? normalizeLcscImageUrl(url) : '';
  return key ? records.get(key) : undefined;
}

export function listCachedImageRecords(): CachedImageRecord[] {
  return Array.from(records.values());
}

function validCachedRecord(value: unknown): value is CachedImageRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<CachedImageRecord>;
  const url = normalizeLcscImageUrl(record.url);
  return (
    Boolean(url) &&
    record.url === url &&
    typeof record.id === 'string' &&
    isValidImageAssetId(record.id) &&
    record.id === imageAssetId(url) &&
    typeof record.dataUrl === 'string' &&
    /^data:image\/[a-z0-9.+-]+;base64,/i.test(record.dataUrl) &&
    typeof record.contentType === 'string' &&
    /^image\//i.test(record.contentType) &&
    typeof record.bytes === 'number' &&
    record.bytes > 0 &&
    record.bytes <= IMAGE_MAX_BYTES &&
    typeof record.cachedAt === 'string'
  );
}

/** 把 IndexedDB 中已缓存的主图载入内存，供 ItemGlyph 同步读取。 */
export function hydrateImageCache(db: LanStockDB = getDb()): Promise<void> {
  if (hydratePromise) return hydratePromise;
  hydratePromise = (async () => {
    const rows = await db.images.toArray();
    let changed = false;
    for (const row of rows) {
      if (!validCachedRecord(row)) continue;
      const existing = records.get(row.url);
      if (!existing || row.cachedAt >= existing.cachedAt) {
        records.set(row.url, row);
        changed = true;
      }
    }
    hydrated = true;
    if (changed) notify();
  })().catch((error) => {
    hydratePromise = null;
    throw error;
  });
  return hydratePromise;
}

export function isImageCacheHydrated(): boolean {
  return hydrated;
}

export async function cacheImageRecord(
  record: CachedImageRecord,
  db: LanStockDB = getDb()
): Promise<void> {
  const url = normalizeLcscImageUrl(record.url);
  if (!url || !validCachedRecord({ ...record, url })) {
    throw new Error('主图缓存记录格式无效');
  }
  const normalized: CachedImageRecord = {
    ...record,
    url,
    id: imageAssetId(url)
  };
  await db.images.put(normalized);
  records.set(url, normalized);
  notify();
}

/** 记录该主图已同步到某个远端资产仓库，不改变图片数据。 */
export async function markImageRecordSynced(
  url: string,
  storeKey: string,
  syncedAt: string,
  db: LanStockDB = getDb()
): Promise<CachedImageRecord | null> {
  const key = normalizeLcscImageUrl(url);
  if (!key) return null;
  const existing = records.get(key);
  if (!existing) return null;
  const next: CachedImageRecord = { ...existing, syncedStore: storeKey, syncedAt };
  await db.images.put(next);
  records.set(key, next);
  return next;
}

export async function removeCachedImage(url: string, db: LanStockDB = getDb()): Promise<void> {
  const key = normalizeLcscImageUrl(url);
  if (!key) return;
  await db.images.delete(key);
  if (records.delete(key)) notify();
}

export function collectLcscImageUrls(items: Array<{ imageUrl?: string }>): string[] {
  const urls = new Set<string>();
  for (const item of items) {
    const url = normalizeLcscImageUrl(item.imageUrl);
    if (url) urls.add(url);
  }
  return Array.from(urls).sort();
}

async function blobToDataUrl(blob: Blob, contentType: string): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return `data:${contentType};base64,${btoa(binary)}`;
}

export type DownloadLcscImageOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

/** 通过同源代理下载立创主图并转换为 data URL。 */
export async function downloadLcscImage(
  url: string,
  options: DownloadLcscImageOptions = {}
): Promise<{ dataUrl: string; contentType: string; bytes: number }> {
  const normalized = normalizeLcscImageUrl(url);
  if (!normalized) throw new Error('仅支持下载立创商城主图地址');
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`/api/lcsc/image?url=${encodeURIComponent(normalized)}`, {
      method: 'GET',
      headers: { Accept: 'image/*' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 20_000)
    });
  } catch (error) {
    const timedOut = error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new Error(timedOut ? '下载立创主图超时' : '无法下载立创主图');
  }
  if (!response.ok) throw new Error(`下载立创主图失败（HTTP ${response.status}）`);
  const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!contentType.startsWith('image/')) throw new Error('立创主图响应不是图片');
  const blob = await response.blob();
  if (blob.size === 0) throw new Error('立创主图为空');
  if (blob.size > IMAGE_MAX_BYTES) throw new Error('立创主图超过缓存大小限制');
  const dataUrl = await blobToDataUrl(blob, contentType);
  return { dataUrl, contentType, bytes: blob.size };
}

/** 让 ItemGlyph 响应式读取本机缓存的主图；未命中时返回 null。 */
export function useCachedImageData(url?: string | null): string | null {
  const key = url ? normalizeLcscImageUrl(url) : '';
  return useSyncExternalStore(
    subscribeImageCache,
    () => (key ? records.get(key)?.dataUrl ?? null : null),
    () => null
  );
}

/** 仅测试使用：清空内存态，允许重新 hydrate。 */
export function resetImageCacheMemoryForTests(): void {
  records.clear();
  listeners.clear();
  hydratePromise = null;
  hydrated = false;
}
