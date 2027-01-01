import { useEffect, useSyncExternalStore } from 'react';
import { getDb, type LanStockDB } from '@/db/db';
import {
  IMAGE_MAX_BYTES,
  imageAssetId,
  isValidImageAssetId,
  normalizeLcscImageUrl,
  type CachedImageRecord
} from './image-assets';

/**
 * 内存中常驻的主图轻量元数据：不包含 Base64 图片数据。
 * dataUrl 按需从 IndexedDB 读取，只保留在有界 LRU 中，避免启动时把全部主图常驻 JS 堆。
 */
export type CachedImageMeta = Omit<CachedImageRecord, 'dataUrl'>;

export type ImageCacheLruOptions = {
  /** 内存中最多保留多少张主图的 dataUrl。 */
  maxEntries: number;
  /** 内存中 dataUrl 总字节上限（按缓存记录声明的 bytes 计算）。 */
  maxBytes: number;
};

export type ImageCacheMemoryStats = ImageCacheLruOptions & {
  metadataEntries: number;
  dataEntries: number;
  dataBytes: number;
};

export const DEFAULT_IMAGE_CACHE_LRU_OPTIONS: ImageCacheLruOptions = {
  maxEntries: 128,
  maxBytes: 64 * 1024 * 1024
};

type DataEntry = { dataUrl: string; bytes: number };

const metas = new Map<string, CachedImageMeta>();
/** dataUrl 的 LRU：Map 的插入顺序即最近使用顺序（最旧在前）。 */
const dataEntries = new Map<string, DataEntry>();
const listeners = new Set<() => void>();
const inflightLoads = new Map<string, Promise<CachedImageRecord | undefined>>();
/**
 * 每个缓存键在当前页面会话内最多触发一次显示层的自动惰性加载。
 * LRU 淘汰后仅剩元数据，若组件继续自动重载会「淘汰 → 通知 → 重载 → 再淘汰」持续抖动。
 */
const autoLoadAttempts = new Set<string>();
let lruOptions: ImageCacheLruOptions = { ...DEFAULT_IMAGE_CACHE_LRU_OPTIONS };
let dataBytes = 0;
let hydratePromise: Promise<void> | null = null;
let hydrated = false;

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function entryBytes(key: string, dataUrl: string): number {
  const meta = metas.get(key);
  return meta && Number.isFinite(meta.bytes) && meta.bytes > 0 ? meta.bytes : dataUrl.length;
}

function lruTouch(key: string): DataEntry | undefined {
  const entry = dataEntries.get(key);
  if (!entry) return undefined;
  dataEntries.delete(key);
  dataEntries.set(key, entry);
  return entry;
}

/** 写入/更新 LRU 并淘汰最久未使用的条目；返回内存中的 dataUrl 是否发生变化。 */
function lruSet(key: string, dataUrl: string, bytes?: number): boolean {
  let changed = false;
  const previous = dataEntries.get(key);
  if (previous) {
    dataEntries.delete(key);
    dataBytes -= previous.bytes;
    if (previous.dataUrl !== dataUrl) changed = true;
  } else {
    changed = true;
  }
  const size =
    typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0
      ? bytes
      : entryBytes(key, dataUrl);
  dataEntries.set(key, { dataUrl, bytes: size });
  dataBytes += size;
  if (evictOverflow()) changed = true;
  return changed;
}

function lruDelete(key: string): boolean {
  const previous = dataEntries.get(key);
  if (!previous) return false;
  dataEntries.delete(key);
  dataBytes -= previous.bytes;
  return true;
}

function evictOverflow(): boolean {
  let changed = false;
  while (
    dataEntries.size > 0 &&
    (dataEntries.size > lruOptions.maxEntries || dataBytes > lruOptions.maxBytes)
  ) {
    const oldest = dataEntries.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    lruDelete(oldest);
    autoLoadAttempts.delete(oldest);
    changed = true;
  }
  return changed;
}

/** 调整内存 dataUrl LRU 上限（主要用于测试或按设备内存裁剪）；默认 128 张 / 64 MB。 */
export function configureImageCacheLru(options: Partial<ImageCacheLruOptions>): ImageCacheLruOptions {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? lruOptions.maxEntries));
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? lruOptions.maxBytes));
  lruOptions = { maxEntries, maxBytes };
  if (evictOverflow()) notify();
  return { ...lruOptions };
}

export function getImageCacheMemoryStats(): ImageCacheMemoryStats {
  return {
    metadataEntries: metas.size,
    dataEntries: dataEntries.size,
    dataBytes,
    maxEntries: lruOptions.maxEntries,
    maxBytes: lruOptions.maxBytes
  };
}

export function subscribeImageCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function keyOf(url?: string | null): string {
  return url ? normalizeLcscImageUrl(url) : '';
}

/**
 * 同步读取已载入内存 LRU 的主图 dataUrl；未加载到内存时返回 null。
 * 需要展示本地缓存请优先使用 `useCachedImageData` / `loadCachedImageData`。
 */
export function getCachedImageDataSync(url?: string | null): string | null {
  const key = keyOf(url);
  return key ? lruTouch(key)?.dataUrl ?? null : null;
}

/** 同步读取主图轻量元数据（始终常驻内存，包含 syncedStore 等同步标记）。 */
export function getCachedImageMetaSync(url?: string | null): CachedImageMeta | undefined {
  const key = keyOf(url);
  return key ? metas.get(key) : undefined;
}

export function hasCachedImageRecordSync(url?: string | null): boolean {
  const key = keyOf(url);
  return key ? metas.has(key) : false;
}

/**
 * 同步读取完整缓存记录。
 * 由于 dataUrl 不再全量常驻内存，仅当该主图的 dataUrl 当前在 LRU 中时返回完整记录；
 * 其余情况请使用异步的 `loadCachedImageRecord`。判断缓存是否存在请用 `hasCachedImageRecordSync`。
 */
export function getCachedImageRecordSync(url?: string | null): CachedImageRecord | undefined {
  const key = keyOf(url);
  if (!key) return undefined;
  const meta = metas.get(key);
  const data = lruTouch(key);
  if (!meta || !data) return undefined;
  return { ...meta, dataUrl: data.dataUrl };
}

/** 列出内存中的主图元数据（不含 dataUrl）。 */
export function listCachedImageRecords(): CachedImageMeta[] {
  return Array.from(metas.values());
}

function validDataUrl(value: unknown): value is string {
  return typeof value === 'string' && /^data:image\/[a-z0-9.+-]+;base64,/i.test(value);
}

function validCachedMeta(value: unknown): value is CachedImageMeta {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<CachedImageRecord>;
  const url = normalizeLcscImageUrl(record.url);
  return (
    Boolean(url) &&
    record.url === url &&
    typeof record.id === 'string' &&
    isValidImageAssetId(record.id) &&
    record.id === imageAssetId(url) &&
    typeof record.contentType === 'string' &&
    /^image\//i.test(record.contentType) &&
    typeof record.bytes === 'number' &&
    record.bytes > 0 &&
    record.bytes <= IMAGE_MAX_BYTES &&
    typeof record.cachedAt === 'string'
  );
}

function validCachedRecord(value: unknown): value is CachedImageRecord {
  return validCachedMeta(value) && validDataUrl((value as Partial<CachedImageRecord>).dataUrl);
}

function toMeta(record: CachedImageRecord): CachedImageMeta {
  const { dataUrl: _dataUrl, ...meta } = record;
  return meta;
}

/**
 * 把 IndexedDB 中已缓存的主图元数据载入内存。
 * 不读取/保留全部 dataUrl；图片数据在 ItemGlyph 显示或上传需要时按需惰性加载进有界 LRU。
 */
export function hydrateImageCache(db: LanStockDB = getDb()): Promise<void> {
  if (hydratePromise) return hydratePromise;
  hydratePromise = (async () => {
    let changed = false;
    // 逐条游标校验，避免启动时把全部记录（含 Base64 dataUrl）同时载入内存造成峰值。
    await db.images.each((row) => {
      if (!validCachedRecord(row)) return;
      const existing = metas.get(row.url);
      const meta = toMeta(row);
      if (existing && row.cachedAt < existing.cachedAt) return;
      const metaChanged =
        !existing ||
        existing.cachedAt !== meta.cachedAt ||
        existing.syncedStore !== meta.syncedStore ||
        existing.syncedAt !== meta.syncedAt ||
        existing.bytes !== meta.bytes;
      metas.set(row.url, meta);
      if (existing && existing.cachedAt !== meta.cachedAt) {
        // 数据库中的记录比内存中已加载的数据更新，丢弃旧的 dataUrl 以便重新惰性加载。
        if (lruDelete(row.url)) changed = true;
      }
      if (metaChanged) changed = true;
    });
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
  metas.set(url, toMeta(normalized));
  lruSet(url, normalized.dataUrl, normalized.bytes);
  notify();
}

/**
 * 按需从 IndexedDB 读取完整缓存记录（含 dataUrl），并放入有界 LRU。
 * 主图上传/同步逻辑应使用本函数，不能因为内存中未常驻 dataUrl 就误判缺少本地缓存。
 */
export async function loadCachedImageRecord(
  url: string,
  db: LanStockDB = getDb()
): Promise<CachedImageRecord | undefined> {
  const key = normalizeLcscImageUrl(url);
  if (!key) return undefined;
  const pending = inflightLoads.get(key);
  if (pending) return pending;
  const task = (async () => {
    const row = await db.images.get(key);
    if (!validCachedRecord(row)) return undefined;
    const meta = toMeta(row);
    const existing = metas.get(key);
    const metaChanged =
      !existing ||
      existing.cachedAt !== row.cachedAt ||
      existing.syncedStore !== meta.syncedStore ||
      existing.syncedAt !== meta.syncedAt ||
      existing.bytes !== meta.bytes;
    if (metaChanged) metas.set(key, meta);
    const dataChanged = lruSet(key, row.dataUrl, row.bytes);
    if (metaChanged || dataChanged) notify();
    return row;
  })();
  inflightLoads.set(key, task);
  try {
    return await task;
  } finally {
    if (inflightLoads.get(key) === task) inflightLoads.delete(key);
  }
}

/** 按需读取主图 dataUrl；内存 LRU 命中直接返回，否则从 IndexedDB 加载。 */
export async function loadCachedImageData(
  url: string,
  db: LanStockDB = getDb()
): Promise<string | null> {
  const key = normalizeLcscImageUrl(url);
  if (!key) return null;
  const cached = lruTouch(key);
  if (cached) return cached.dataUrl;
  const record = await loadCachedImageRecord(key, db);
  return record?.dataUrl ?? null;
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
  const row = await db.images.get(key);
  if (!validCachedRecord(row)) return null;
  const next: CachedImageRecord = { ...row, syncedStore: storeKey, syncedAt };
  await db.images.put(next);
  metas.set(key, toMeta(next));
  notify();
  return next;
}

export async function removeCachedImage(url: string, db: LanStockDB = getDb()): Promise<void> {
  const key = normalizeLcscImageUrl(url);
  if (!key) return;
  await db.images.delete(key);
  const removedMeta = metas.delete(key);
  const removedData = lruDelete(key);
  if (removedMeta || removedData) notify();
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
    throw new Error(timedOut ? '下载立创主图超时' : '无法下载立创主图', { cause: error });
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

function snapshotOf(key: string): string | null {
  const data = lruTouch(key);
  if (data) return data.dataUrl;
  const meta = metas.get(key);
  return meta ? `meta:${meta.cachedAt}` : null;
}

/**
 * 申请某个主图地址的一次显示层自动惰性加载机会。
 * 同一地址在本次页面会话内只会成功申请一次，后续可显式调用 loadCachedImageData 重新读取。
 */
export function claimImageAutoLoad(url: string): boolean {
  const key = normalizeLcscImageUrl(url);
  if (!key || autoLoadAttempts.has(key)) return false;
  autoLoadAttempts.add(key);
  return true;
}

/**
 * ItemGlyph 等显示组件使用的主图 Hook：
 * - 命中内存 LRU 时同步返回 dataUrl；
 * - 仅常驻元数据时异步从 IndexedDB 惰性加载，加载完成后通过订阅通知重新渲染；
 * - 未缓存 / 加载失败时返回 null，由调用方回退远端地址或内置占位图标。
 */
export function useCachedImageData(url?: string | null): string | null {
  const key = keyOf(url);
  const snapshot = useSyncExternalStore(
    subscribeImageCache,
    () => (key ? snapshotOf(key) : null),
    () => null
  );
  const dataUrl = snapshot && snapshot.startsWith('data:') ? snapshot : null;
  useEffect(() => {
    if (!key || dataUrl) return;
    if (!metas.has(key)) return;
    if (!claimImageAutoLoad(key)) return;
    void loadCachedImageData(key).catch(() => undefined);
  }, [key, dataUrl, snapshot]);
  return dataUrl;
}

/** 仅测试使用：清空内存态，允许重新 hydrate。 */
export function resetImageCacheMemoryForTests(): void {
  metas.clear();
  dataEntries.clear();
  listeners.clear();
  inflightLoads.clear();
  autoLoadAttempts.clear();
  dataBytes = 0;
  lruOptions = { ...DEFAULT_IMAGE_CACHE_LRU_OPTIONS };
  hydratePromise = null;
  hydrated = false;
}
