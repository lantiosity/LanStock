import type { ImageAsset } from '@shared/contracts';
import { shortHash } from './utils';

export const LCSC_IMAGE_HOST = 'alimg.szlcsc.com';
export const IMAGE_ASSET_PATH_PREFIX = 'lanstock-images';
export const IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const IMAGE_MAX_DATA_URL_LENGTH = 3_000_000;
const IMAGE_ASSET_ID_RE = /^[a-f0-9]{16,64}$/;

/** 本机 IndexedDB 中缓存的主图记录。 */
export type CachedImageRecord = {
  /** 规范化后的立创主图 URL，同时作为缓存主键。 */
  url: string;
  /** 由 URL 派生的跨设备资产 ID。 */
  id: string;
  dataUrl: string;
  contentType: string;
  bytes: number;
  cachedAt: string;
  /** 最近一次确认已存在于远端资产仓库的存储标识（如 git:owner/repo/branch）。 */
  syncedStore?: string;
  syncedAt?: string;
};

/** 仅接受立创商城图片主机上的 HTTPS 主图地址。 */
export function normalizeLcscImageUrl(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return '';
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== LCSC_IMAGE_HOST ||
    (url.port && url.port !== '443') ||
    url.username ||
    url.password
  ) {
    return '';
  }
  url.hash = '';
  return url.toString();
}

export function isLcscImageUrl(value: unknown): boolean {
  return normalizeLcscImageUrl(value) !== '';
}

/**
 * 由规范化 URL 派生确定性 128 位资产 ID。
 * 不依赖 WebCrypto，确保非安全上下文（局域网 HTTP Web）也能得到跨设备一致结果。
 */
export function imageAssetId(url: string): string {
  const normalized = normalizeLcscImageUrl(url);
  if (!normalized) return '';
  return [0, 1, 2, 3]
    .map((seed) => shortHash(`lanstock-image|${seed}|${normalized}`))
    .join('');
}

export function imageAssetPath(id: string): string {
  if (!IMAGE_ASSET_ID_RE.test(id)) {
    throw new Error('主图资产 ID 格式不正确');
  }
  return `${IMAGE_ASSET_PATH_PREFIX}/${id}.json`;
}

export function isValidImageAssetId(id: string): boolean {
  return IMAGE_ASSET_ID_RE.test(id);
}

export function createImageAsset(
  record: Pick<CachedImageRecord, 'url' | 'dataUrl' | 'contentType' | 'bytes'>,
  updatedAt: string
): ImageAsset | null {
  const url = normalizeLcscImageUrl(record.url);
  const id = imageAssetId(url);
  if (
    !url ||
    !id ||
    !/^data:image\/[a-z0-9.+-]+;base64,/i.test(record.dataUrl) ||
    !/^image\//i.test(record.contentType) ||
    !Number.isFinite(record.bytes) ||
    record.bytes <= 0 ||
    record.bytes > IMAGE_MAX_BYTES ||
    record.dataUrl.length > IMAGE_MAX_DATA_URL_LENGTH ||
    !updatedAt
  ) {
    return null;
  }
  return {
    format: 'lanstock-image',
    version: 1,
    id,
    url,
    dataUrl: record.dataUrl,
    contentType: record.contentType,
    bytes: Math.round(record.bytes),
    updatedAt
  };
}

/** 解析并校验远端图片资产（Git 文件内容或团队服务器响应对象）。 */
export function parseImageAsset(raw: unknown, expectedId?: string): ImageAsset | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id : '';
  const url = normalizeLcscImageUrl(record.url);
  const dataUrl = typeof record.dataUrl === 'string' ? record.dataUrl : '';
  const contentType = typeof record.contentType === 'string' ? record.contentType : '';
  const bytes = typeof record.bytes === 'number' ? record.bytes : NaN;
  const updatedAt = typeof record.updatedAt === 'string' ? record.updatedAt : '';
  if (
    record.format !== 'lanstock-image' ||
    record.version !== 1 ||
    !isValidImageAssetId(id) ||
    (expectedId && id !== expectedId) ||
    !url ||
    imageAssetId(url) !== id ||
    !/^data:image\/[a-z0-9.+-]+;base64,/i.test(dataUrl) ||
    !/^image\//i.test(contentType) ||
    !Number.isFinite(bytes) ||
    bytes <= 0 ||
    bytes > IMAGE_MAX_BYTES ||
    dataUrl.length > IMAGE_MAX_DATA_URL_LENGTH ||
    !updatedAt
  ) {
    return null;
  }
  return {
    format: 'lanstock-image',
    version: 1,
    id,
    url,
    dataUrl,
    contentType,
    bytes: Math.round(bytes),
    updatedAt
  };
}

export function serializeImageAsset(asset: ImageAsset): string {
  return JSON.stringify(asset);
}

/** 把本地缓存记录转换为远端资产传输结构。 */
export function cachedRecordToAsset(record: CachedImageRecord, updatedAt: string): ImageAsset | null {
  return createImageAsset(record, updatedAt);
}

/** 把远端资产写入本地缓存记录（保留本地缓存时间）。 */
export function assetToCachedRecord(
  asset: ImageAsset,
  storeKey: string,
  cachedAt: string
): CachedImageRecord {
  return {
    url: asset.url,
    id: asset.id,
    dataUrl: asset.dataUrl,
    contentType: asset.contentType,
    bytes: asset.bytes,
    cachedAt,
    syncedStore: storeKey,
    syncedAt: asset.updatedAt
  };
}
