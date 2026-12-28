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
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  ServerStorageGetResponse,
  ServerStoragePutResponse,
  ServerStorageStatusResponse
} from '../shared/contracts';

export const STORAGE_FILE_NAME = 'inventory.json';
export const DEFAULT_STORAGE_NAME = '团队库存服务器';
export const STORAGE_FORMAT = 'lanstock-server-storage';
export const STORAGE_FORMAT_VERSION = 1;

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
  /** 读取当前快照；accessToken 来自 Authorization Bearer。 */
  get(accessToken: string): Promise<ServerStorageGetResponse>;
  /** 以 baseRevision 做乐观锁保存完整快照。 */
  put(accessToken: string, input: ServerStoragePutInput): Promise<ServerStoragePutResponse>;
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

export function createServerStorage(options: ServerStorageOptions = {}): ServerStorageService {
  const configuredToken = options.token?.trim() ?? '';
  const enabled = configuredToken.length > 0;
  const name = options.name?.trim().slice(0, 60) || DEFAULT_STORAGE_NAME;
  const dir = path.resolve(options.dir?.trim() || path.join(process.cwd(), 'data'));
  const filePath = path.join(dir, STORAGE_FILE_NAME);
  const now = options.now ?? (() => new Date());

  let cacheLoaded = false;
  let cached: StoredSnapshot | null = null;
  let writeTail: Promise<void> = Promise.resolve();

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

  async function loadSnapshot(): Promise<StoredSnapshot | null> {
    if (cacheLoaded) return cached;
    try {
      const raw = await fsp.readFile(filePath, 'utf8');
      cached = parseStoredSnapshot(raw);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        cached = null;
      } else if (error instanceof StorageServiceError) {
        throw error;
      } else {
        throw new StorageServiceError(500, 'INTERNAL', '读取团队库存数据失败，请检查服务器存储目录');
      }
    }
    cacheLoaded = true;
    return cached;
  }

  async function persistSnapshot(snapshot: StoredSnapshot): Promise<void> {
    const tempPath = path.join(dir, `.${STORAGE_FILE_NAME}.${process.pid}.${randomUUID()}.tmp`);
    try {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(tempPath, JSON.stringify(snapshot), { encoding: 'utf8', mode: 0o600 });
      await fsp.rename(tempPath, filePath);
    } catch {
      await fsp.rm(tempPath, { force: true }).catch(() => undefined);
      throw new StorageServiceError(500, 'INTERNAL', '保存团队库存数据失败，请检查服务器存储目录权限');
    }
  }

  return {
    status(): ServerStorageStatusResponse {
      return { enabled, name };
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
        await persistSnapshot(next);
        cached = next;
        cacheLoaded = true;
        return { revision, updatedAt };
      });
    }
  };
}
