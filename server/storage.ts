/**
 * LanStock 团队服务器库存存储。
 *
 * 服务器保存一份权威库存快照（库存条目、流水、单据与设备列表），供小型团队内多台设备共享：
 * - 客户端负责本地与远端数据的合并（与 Git 同步使用同一套合并规则）并提交完整快照；
 * - 服务器校验数据结构、拒绝演示数据，并以修订号（revision）做乐观并发控制；
 * - 数据以 JSON 文件持久化在存储目录中，写入采用临时文件 + 原子重命名，避免半写文件。
 *
 * 该接口只接受配置的共享访问令牌；未配置 LANSTOCK_STORAGE_TOKEN 时保持禁用。
 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  ImageAsset,
  ServerStorageGetResponse,
  ServerStorageImageAssetResponse,
  ServerStoragePutImageAssetResponse,
  ServerStoragePutResponse,
  ServerStorageStatusResponse
} from '../shared/contracts';
import {
  LCSC_IMAGE_HOST,
  normalizeImageContentType
} from './lcsc';

export const STORAGE_FILE_NAME = 'inventory.json';
export const DEFAULT_STORAGE_NAME = '团队库存服务器';
export const STORAGE_FORMAT = 'lanstock-server-storage';
export const STORAGE_FORMAT_VERSION = 1;
export const STORAGE_IMAGE_ASSET_FORMAT = 'lanstock-image';
export const STORAGE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const STORAGE_IMAGE_MAX_DATA_URL_LENGTH = 3_000_000;
/** images/ 目录默认最多保存的主图资产文件数。 */
export const STORAGE_IMAGE_DEFAULT_MAX_FILES = 10_000;
/** images/ 目录默认最多占用的磁盘字节数（资产 JSON 文件大小之和，512MB）。 */
export const STORAGE_IMAGE_DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const STORAGE_IMAGE_MAX_FILES_ENV = 'LANSTOCK_IMAGE_MAX_FILES';
export const STORAGE_IMAGE_MAX_TOTAL_BYTES_ENV = 'LANSTOCK_IMAGE_MAX_TOTAL_BYTES';
const STORAGE_IMAGE_ID_RE = /^[a-f0-9]{16,64}$/;
const STORAGE_IMAGE_FILE_RE = /^[a-f0-9]{16,64}\.json$/;
/** 标准 Base64（带填充、无空白字符）：仅允许 A-Z a-z 0-9 + / 与末尾 = 填充。 */
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const IMAGE_DATA_URL_RE = /^data:(image\/[a-z0-9.+-]+);base64,/i;

export class StorageServiceError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'StorageServiceError';
    this.status = status;
    this.code = code;
  }
}

export interface ServerStoragePutInput {
  baseRevision: string | null;
  data: unknown;
}

export interface ServerStorageService {
  /** 公开状态：是否启用以及服务器显示名称（不包含令牌或数据）。 */
  status(): ServerStorageStatusResponse;
  /** 仅校验访问令牌（不读取数据），供大请求体解析之前鉴权。 */
  authorize(accessToken: string): void;
  /** 读取当前快照；accessToken 来自 Authorization Bearer。 */
  get(accessToken: string): Promise<ServerStorageGetResponse>;
  /** 以 baseRevision 做乐观锁保存完整快照。 */
  put(accessToken: string, input: ServerStoragePutInput): Promise<ServerStoragePutResponse>;
  /** 读取缓存的立创主图资产；不存在返回 null。 */
  getImageAsset(accessToken: string, id: string): Promise<ServerStorageImageAssetResponse>;
  /** 保存缓存的立创主图资产（按 URL 派生 ID 幂等覆盖）。 */
  putImageAsset(
    accessToken: string,
    id: string,
    asset: unknown
  ): Promise<ServerStoragePutImageAssetResponse>;
}

export type ServerStorageOptions = {
  /** 共享访问令牌；留空则服务器存储禁用。 */
  token?: string;
  /** 持久化目录；默认 process.cwd()/data。 */
  dir?: string;
  /** 服务器显示名称；默认「团队库存服务器」。 */
  name?: string;
  /** 便于测试注入固定时间。 */
  now?: () => Date;
  /** images/ 最大资产文件数；缺省读取 LANSTOCK_IMAGE_MAX_FILES，否则 10000。 */
  maxImageFiles?: number;
  /** images/ 最大总字节（磁盘占用）；缺省读取 LANSTOCK_IMAGE_MAX_TOTAL_BYTES，否则 512MB。 */
  maxImageTotalBytes?: number;
};

type SnapshotFileSignature = {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
};

type StoredSnapshot = {
  format: typeof STORAGE_FORMAT;
  version: typeof STORAGE_FORMAT_VERSION;
  revision: string;
  updatedAt: string;
  data: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidFormat(message: string): never {
  throw new StorageServiceError(400, 'BAD_REQUEST', `库存数据格式无效：${message}`);
}

function validateRecordArray(value: unknown, field: string): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) invalidFormat(`${field} 必须为数组`);
  value.forEach((entry, index) => {
    if (!isRecord(entry)) invalidFormat(`${field}[${index}] 必须为对象`);
  });
  return value as Array<Record<string, unknown>>;
}

function requireNonEmptyString(record: Record<string, unknown>, key: string, label: string): void {
  if (typeof record[key] !== 'string' || (record[key] as string).length === 0) {
    invalidFormat(`${label}.${key} 必须为非空字符串`);
  }
}

function rejectDemoEntry(record: Record<string, unknown>): void {
  if (record.isDemo === true) {
    throw new StorageServiceError(
      400,
      'DEMO_NOT_ALLOWED',
      '团队服务器不接受演示数据，请先清除当前设备上的演示数据后再连接或同步'
    );
  }
}

function validateImageAssetId(raw: unknown): string {
  if (typeof raw !== 'string' || !STORAGE_IMAGE_ID_RE.test(raw)) {
    throw new StorageServiceError(400, 'BAD_REQUEST', '主图资产 ID 格式不正确');
  }
  return raw;
}

/**
 * 严格解码标准 Base64：仅允许 A-Z a-z 0-9 + / 与规范 = 填充，拒绝空白字符、
 * URL-safe 变体与非规范尾位；解码结果为空或重编码不一致时返回 null。
 */
export function decodeStrictBase64(encoded: unknown): Buffer | null {
  if (typeof encoded !== 'string' || encoded.length === 0 || encoded.length % 4 !== 0) return null;
  if (!STRICT_BASE64_RE.test(encoded)) return null;
  let decoded: Buffer;
  try {
    decoded = Buffer.from(encoded, 'base64');
  } catch {
    return null;
  }
  if (decoded.length === 0) return null;
  // Buffer.from 对非法字符较宽松；重编码比对确保是唯一规范表示且没有多余填充。
  if (decoded.toString('base64') !== encoded) return null;
  return decoded;
}

/** 主图资产 URL 必须是立创商城图片主机的 HTTPS 地址（无内嵌凭据、仅默认端口）。 */
function isAllowedLcscImageAssetUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.hostname === LCSC_IMAGE_HOST &&
    (!url.port || url.port === '443') &&
    url.username === '' &&
    url.password === ''
  );
}

function validateImageAsset(value: unknown, expectedId: string): ImageAsset {
  if (!isRecord(value)) invalidFormat('imageAsset 必须为对象');
  if (value.format !== STORAGE_IMAGE_ASSET_FORMAT) invalidFormat('imageAsset.format 无效');
  if (value.version !== 1) invalidFormat('imageAsset.version 必须为 1');
  if (value.id !== expectedId) invalidFormat('imageAsset.id 与路径不一致');
  if (typeof value.url !== 'string' || !isAllowedLcscImageAssetUrl(value.url)) {
    invalidFormat('imageAsset.url 必须为立创商城主图地址');
  }
  if (typeof value.dataUrl !== 'string' || value.dataUrl.length === 0) {
    invalidFormat('imageAsset.dataUrl 必须为位图 data URL');
  }
  if (value.dataUrl.length > STORAGE_IMAGE_MAX_DATA_URL_LENGTH) {
    invalidFormat('imageAsset.dataUrl 超过大小限制');
  }
  const dataUrlMatch = IMAGE_DATA_URL_RE.exec(value.dataUrl);
  if (!dataUrlMatch) {
    invalidFormat('imageAsset.dataUrl 必须为 Base64 编码的位图 data URL');
  }
  // 与同源主图代理保持一致：只接受位图白名单，显式拒绝 image/svg+xml 等可执行内容。
  const dataUrlType = normalizeImageContentType(dataUrlMatch[1]);
  if (!dataUrlType) {
    invalidFormat('imageAsset.dataUrl 仅支持 JPEG、PNG、WebP、GIF 或 AVIF 位图');
  }
  const contentType = normalizeImageContentType(value.contentType);
  if (!contentType) {
    invalidFormat('imageAsset.contentType 仅支持 JPEG、PNG、WebP、GIF 或 AVIF 位图类型');
  }
  if (contentType !== dataUrlType) {
    invalidFormat('imageAsset.contentType 与 dataUrl 声明的图片类型不一致');
  }
  if (
    typeof value.bytes !== 'number' ||
    !Number.isFinite(value.bytes) ||
    value.bytes <= 0 ||
    value.bytes > STORAGE_IMAGE_MAX_BYTES
  ) {
    invalidFormat('imageAsset.bytes 超过大小限制或无效');
  }
  if (typeof value.updatedAt !== 'string' || value.updatedAt.length === 0) {
    invalidFormat('imageAsset.updatedAt 必须为非空字符串');
  }
  if (value.url.length > 2048) invalidFormat('imageAsset.url 过长');
  if (value.updatedAt.length > 64 || !Number.isFinite(Date.parse(value.updatedAt))) {
    invalidFormat('imageAsset.updatedAt 必须为合法时间字符串');
  }
  const encoded = value.dataUrl.slice(dataUrlMatch[0].length);
  const decoded = decodeStrictBase64(encoded);
  if (!decoded) {
    invalidFormat('imageAsset.dataUrl 不是有效的 Base64 数据');
  }
  if (decoded.length > STORAGE_IMAGE_MAX_BYTES) {
    invalidFormat('imageAsset 图片数据超过大小限制');
  }
  if (decoded.length !== value.bytes) {
    invalidFormat('imageAsset.bytes 与实际图片数据长度不一致');
  }
  // 只返回规范字段，丢弃客户端夹带的多余字段，避免绕过体积/结构限制写入磁盘。
  return {
    format: STORAGE_IMAGE_ASSET_FORMAT,
    version: 1,
    id: expectedId,
    url: value.url,
    dataUrl: value.dataUrl,
    contentType: value.contentType as string,
    bytes: value.bytes,
    updatedAt: value.updatedAt
  } satisfies ImageAsset;
}

/**
 * 校验团队库存快照的最小结构。
 * 保留应用未来可能增加的字段，但要求合并引擎依赖的关键字段存在，并拒绝演示数据。
 */
export function validateServerStorageData(data: unknown): void {
  if (!isRecord(data)) invalidFormat('data 必须为对象');
  if (data.schemaVersion !== 1) invalidFormat('schemaVersion 必须为 1');
  if (typeof data.generatedAt !== 'string' || data.generatedAt.length === 0) {
    invalidFormat('generatedAt 必须为非空字符串');
  }

  const items = validateRecordArray(data.items, 'items');
  items.forEach((item, index) => {
    const label = `items[${index}]`;
    requireNonEmptyString(item, 'id', label);
    if (typeof item.mpn !== 'string' || typeof item.lcscCode !== 'string') {
      invalidFormat(`${label} 缺少型号或立创编号字段`);
    }
    requireNonEmptyString(item, 'lww', label);
    if (typeof item.stock !== 'number' || !Number.isFinite(item.stock)) {
      invalidFormat(`${label}.stock 必须为有限数字`);
    }
    if (typeof item.unitCost !== 'number' || !Number.isFinite(item.unitCost)) {
      invalidFormat(`${label}.unitCost 必须为有限数字`);
    }
    if (!(item.deletedAt === null || item.deletedAt === undefined || typeof item.deletedAt === 'string')) {
      invalidFormat(`${label}.deletedAt 格式无效`);
    }
    rejectDemoEntry(item);
  });

  const movements = validateRecordArray(data.movements, 'movements');
  movements.forEach((movement, index) => {
    const label = `movements[${index}]`;
    requireNonEmptyString(movement, 'id', label);
    requireNonEmptyString(movement, 'itemId', label);
    requireNonEmptyString(movement, 'operationId', label);
    requireNonEmptyString(movement, 'createdAt', label);
    if (typeof movement.delta !== 'number' || !Number.isFinite(movement.delta)) {
      invalidFormat(`${label}.delta 必须为有限数字`);
    }
    if (typeof movement.unitCost !== 'number' || !Number.isFinite(movement.unitCost)) {
      invalidFormat(`${label}.unitCost 必须为有限数字`);
    }
    if (movement.type !== 'in' && movement.type !== 'out' && movement.type !== 'adjust') {
      invalidFormat(`${label}.type 只能为 in、out 或 adjust`);
    }
    rejectDemoEntry(movement);
  });

  const operations = validateRecordArray(data.operations, 'operations');
  operations.forEach((operation, index) => {
    const label = `operations[${index}]`;
    requireNonEmptyString(operation, 'id', label);
    requireNonEmptyString(operation, 'kind', label);
    requireNonEmptyString(operation, 'createdAt', label);
    rejectDemoEntry(operation);
  });

  const devices = validateRecordArray(data.devices, 'devices');
  devices.forEach((device, index) => {
    const label = `devices[${index}]`;
    requireNonEmptyString(device, 'id', label);
    if (typeof device.name !== 'string') invalidFormat(`${label}.name 必须为字符串`);
  });
}

function parseStoredSnapshot(raw: string): StoredSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new StorageServiceError(500, 'INTERNAL', '团队库存数据文件损坏，无法读取');
  }
  if (
    !isRecord(parsed) ||
    parsed.format !== STORAGE_FORMAT ||
    parsed.version !== STORAGE_FORMAT_VERSION ||
    typeof parsed.revision !== 'string' ||
    parsed.revision.length === 0 ||
    typeof parsed.updatedAt !== 'string'
  ) {
    throw new StorageServiceError(500, 'INTERNAL', '团队库存数据文件格式不受支持');
  }
  try {
    validateServerStorageData(parsed.data);
  } catch {
    throw new StorageServiceError(500, 'INTERNAL', '团队库存数据文件内容损坏，无法读取');
  }
  return parsed as unknown as StoredSnapshot;
}

function parsePositiveIntegerEnv(raw: string | undefined): number | undefined {
  const text = (raw ?? '').trim();
  if (!/^\d+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function resolvePositiveLimit(optionValue: unknown, envValue: string | undefined, fallback: number): number {
  if (typeof optionValue === 'number' && Number.isSafeInteger(optionValue) && optionValue > 0) return optionValue;
  return parsePositiveIntegerEnv(envValue) ?? fallback;
}

function signatureOfStats(stats: Pick<Stats, 'size' | 'mtimeMs' | 'ctimeMs' | 'ino'>): SnapshotFileSignature {
  return { size: stats.size, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, ino: stats.ino };
}

function sameFileSignature(a: SnapshotFileSignature | null, b: SnapshotFileSignature | null): boolean {
  return (
    a !== null &&
    b !== null &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.ino === b.ino
  );
}

function formatByteLimit(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (Number.isInteger(mb)) return `${mb}MB`;
  const kb = bytes / 1024;
  if (Number.isInteger(kb)) return `${kb}KB`;
  return `${bytes} 字节`;
}

export function createServerStorage(options: ServerStorageOptions = {}): ServerStorageService {
  const configuredToken = options.token?.trim() ?? '';
  const enabled = configuredToken.length > 0;
  const name = options.name?.trim().slice(0, 60) || DEFAULT_STORAGE_NAME;
  const dir = path.resolve(options.dir?.trim() || path.join(process.cwd(), 'data'));
  const filePath = path.join(dir, STORAGE_FILE_NAME);
  const imagesDir = path.join(dir, 'images');
  const imageFilePath = (id: string) => path.join(imagesDir, `${id}.json`);
  const now = options.now ?? (() => new Date());
  const maxImageFiles = resolvePositiveLimit(
    options.maxImageFiles,
    process.env[STORAGE_IMAGE_MAX_FILES_ENV],
    STORAGE_IMAGE_DEFAULT_MAX_FILES
  );
  const maxImageTotalBytes = resolvePositiveLimit(
    options.maxImageTotalBytes,
    process.env[STORAGE_IMAGE_MAX_TOTAL_BYTES_ENV],
    STORAGE_IMAGE_DEFAULT_MAX_TOTAL_BYTES
  );

  let cacheLoaded = false;
  let cached: StoredSnapshot | null = null;
  let cachedSignature: SnapshotFileSignature | null = null;
  let writeTail: Promise<void> = Promise.resolve();
  /** 首次写入前建立主图配额基线，之后随每次成功写入增量维护，避免每次全量 stat。 */
  let imageUsageCache: { files: number; bytes: number } | null = null;

  /** 串行化读写，保证并发 PUT 时修订号判断与文件写入原子一致。 */
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = writeTail.then(task, task);
    writeTail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  function authenticate(accessToken: string): void {
    if (!enabled) {
      throw new StorageServiceError(
        503,
        'STORAGE_NOT_CONFIGURED',
        '该服务器尚未启用团队库存存储，请在服务器设置 LANSTOCK_STORAGE_TOKEN 后重启'
      );
    }
    const supplied = Buffer.from(accessToken ?? '', 'utf8');
    const expected = Buffer.from(configuredToken, 'utf8');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw new StorageServiceError(401, 'UNAUTHORIZED', '团队服务器访问令牌无效');
    }
  }

  /**
   * 读取快照；每次都先 stat 文件并比对大小 / mtime / ctime / inode，
   * 管理员在外部热恢复或替换 inventory.json 后无需重启即可生效。
   * 通过同一文件句柄 stat + 读取，避免与外部原子重命名交错读到不匹配的内容与签名。
   */
  async function loadSnapshot(): Promise<StoredSnapshot | null> {
    let handle: fsp.FileHandle | undefined;
    try {
      handle = await fsp.open(filePath, 'r');
      const signature = signatureOfStats(await handle.stat());
      if (cacheLoaded && cached !== null && sameFileSignature(cachedSignature, signature)) {
        return cached;
      }
      const raw = await handle.readFile({ encoding: 'utf8' });
      cached = parseStoredSnapshot(raw);
      cacheLoaded = true;
      cachedSignature = signature;
      return cached;
    } catch (error) {
      if (error instanceof StorageServiceError) throw error;
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        cached = null;
        cacheLoaded = true;
        cachedSignature = null;
        return null;
      }
      throw new StorageServiceError(500, 'INTERNAL', '读取团队库存数据失败，请检查服务器存储目录');
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async function persistSnapshot(snapshot: StoredSnapshot): Promise<SnapshotFileSignature> {
    const tempPath = path.join(dir, `.${STORAGE_FILE_NAME}.${process.pid}.${randomUUID()}.tmp`);
    try {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(tempPath, JSON.stringify(snapshot), { encoding: 'utf8', mode: 0o600 });
      await fsp.rename(tempPath, filePath);
      // rename 会更新目录项 ctime；必须在重命名后取签名，才能与下次读取时 stat(filePath) 一致。
      const stats = await fsp.stat(filePath);
      return signatureOfStats(stats);
    } catch {
      await fsp.rm(tempPath, { force: true }).catch(() => undefined);
      throw new StorageServiceError(500, 'INTERNAL', '保存团队库存数据失败，请检查服务器存储目录权限');
    }
  }

  /** 统计 images/ 下合法资产 JSON 文件的数量与磁盘占用（忽略临时文件与非法文件名）。 */
  async function measureImagesUsage(): Promise<{ files: number; bytes: number }> {
    let entries: string[];
    try {
      entries = await fsp.readdir(imagesDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { files: 0, bytes: 0 };
      throw new StorageServiceError(500, 'INTERNAL', '读取团队服务器主图资产目录失败，请检查存储目录权限');
    }
    let files = 0;
    let bytes = 0;
    for (const entry of entries) {
      if (!STORAGE_IMAGE_FILE_RE.test(entry)) continue;
      try {
        const stats = await fsp.stat(path.join(imagesDir, entry));
        if (!stats.isFile()) continue;
        files += 1;
        bytes += stats.size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        throw new StorageServiceError(500, 'INTERNAL', '读取团队服务器主图资产信息失败，请检查存储目录权限');
      }
    }
    return { files, bytes };
  }

  return {
    status(): ServerStorageStatusResponse {
      return { enabled, name };
    },
    authorize(accessToken: string): void {
      authenticate(accessToken);
    },

    async get(accessToken: string): Promise<ServerStorageGetResponse> {
      authenticate(accessToken);
      return enqueue(async () => {
        const snapshot = await loadSnapshot();
        if (!snapshot) return { exists: false, revision: null, updatedAt: null, data: null };
        return {
          exists: true,
          revision: snapshot.revision,
          updatedAt: snapshot.updatedAt,
          data: snapshot.data
        };
      });
    },

    async put(accessToken: string, input: ServerStoragePutInput): Promise<ServerStoragePutResponse> {
      authenticate(accessToken);
      return enqueue(async () => {
        const current = await loadSnapshot();
        const currentRevision = current?.revision ?? null;
        if (input.baseRevision !== currentRevision) {
          throw new StorageServiceError(
            409,
            'CONFLICT',
            current
              ? '团队库存已在其他设备上更新，请重新同步后再试'
              : '团队库存已初始化，请先同步最新数据后再保存'
          );
        }
        validateServerStorageData(input.data);
        const revision = randomUUID();
        const updatedAt = now().toISOString();
        const next: StoredSnapshot = {
          format: STORAGE_FORMAT,
          version: STORAGE_FORMAT_VERSION,
          revision,
          updatedAt,
          data: input.data
        };
        const signature = await persistSnapshot(next);
        cached = next;
        cacheLoaded = true;
        cachedSignature = signature;
        return { revision, updatedAt };
      });
    },

    async getImageAsset(accessToken: string, idRaw: string): Promise<ServerStorageImageAssetResponse> {
      authenticate(accessToken);
      const id = validateImageAssetId(idRaw);
      // 与主图写入/快照重命名共用串行队列，避免 Windows 上并发读与 rename 产生 EPERM/EBUSY。
      return enqueue(async () => {
        let raw: string;
        try {
          raw = await fsp.readFile(imageFilePath(id), 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { asset: null };
          throw new StorageServiceError(500, 'INTERNAL', '读取团队服务器主图资产失败');
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new StorageServiceError(500, 'INTERNAL', '团队服务器主图资产文件损坏，无法读取');
        }
        try {
          return { asset: validateImageAsset(parsed, id) };
        } catch {
          throw new StorageServiceError(500, 'INTERNAL', '团队服务器主图资产文件损坏，无法读取');
        }
      });
    },

    async putImageAsset(
      accessToken: string,
      idRaw: string,
      assetRaw: unknown
    ): Promise<ServerStoragePutImageAssetResponse> {
      authenticate(accessToken);
      const id = validateImageAssetId(idRaw);
      const asset = validateImageAsset(assetRaw, id);
      return enqueue(async () => {
        const target = imageFilePath(id);
        const serialized = JSON.stringify(asset);
        const nextBytes = Buffer.byteLength(serialized, 'utf8');
        let existingBytes: number | null = null;
        try {
          const stats = await fsp.stat(target);
          if (stats.isFile()) existingBytes = stats.size;
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            throw new StorageServiceError(500, 'INTERNAL', '读取团队服务器主图资产失败，请检查存储目录权限');
          }
        }
        // 配额：按 images/ 目录内资产 JSON 的磁盘占用（缓存基线 + 增量）计算；
        // 覆盖同一资产只计算增量，不重复占用配额。首次先建立基线，之后不再每次全量 stat。
        if (imageUsageCache === null) imageUsageCache = await measureImagesUsage();
        let usage = imageUsageCache;
        const projectedFiles = usage.files + (existingBytes === null ? 1 : 0);
        const projectedBytes = usage.bytes - (existingBytes ?? 0) + nextBytes;
        if (projectedFiles > maxImageFiles || projectedBytes > maxImageTotalBytes) {
          // 管理员可能在外部清理了主图：超限时重扫一次，避免缓存过期导致误拒绝。
          usage = await measureImagesUsage();
          imageUsageCache = usage;
        }
        const finalProjectedFiles = usage.files + (existingBytes === null ? 1 : 0);
        const finalProjectedBytes = usage.bytes - (existingBytes ?? 0) + nextBytes;
        if (finalProjectedFiles > maxImageFiles) {
          throw new StorageServiceError(
            413,
            'STORAGE_QUOTA_EXCEEDED',
            `团队服务器主图资产数量已达上限（${maxImageFiles} 个），请管理员清理后再试`
          );
        }
        if (finalProjectedBytes > maxImageTotalBytes) {
          throw new StorageServiceError(
            413,
            'STORAGE_QUOTA_EXCEEDED',
            `团队服务器主图资产存储空间不足（上限 ${formatByteLimit(maxImageTotalBytes)}），请管理员清理后再试`
          );
        }
        const tempPath = path.join(imagesDir, `.${id}.${process.pid}.${randomUUID()}.tmp`);
        try {
          await fsp.mkdir(imagesDir, { recursive: true });
          await fsp.writeFile(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
          await fsp.rename(tempPath, target);
          imageUsageCache = { files: finalProjectedFiles, bytes: finalProjectedBytes };
        } catch {
          await fsp.rm(tempPath, { force: true }).catch(() => undefined);
          throw new StorageServiceError(500, 'INTERNAL', '保存团队服务器主图资产失败，请检查存储目录权限');
        }
        return { saved: true as const, updatedAt: asset.updatedAt };
      });
    }
  };
}
