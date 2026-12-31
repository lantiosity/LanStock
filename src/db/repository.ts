import type {
  AppSettings,
  DeviceInfo,
  InboundInput,
  InboundMethod,
  Item,
  Movement,
  Operation,
  OutboundMethod,
  OutboundRequirement,
  OutboundResult,
  ServerStorageConfig,
  SyncConfig,
  SyncData,
  SyncLogEntry
} from '@/types';
import type { ParsedInventoryRow } from '@/lib/parsers/inventory-import';
import type { LanStockDB } from './db';
import { getDb } from './db';
import {
  AsyncMutex,
  crossTabWriteLockName,
  dataWriteMutex,
  notifyOtherTabsDataChanged,
  withCrossTabWriteLock
} from '@/lib/lock';
import { HlcClock } from '@/lib/sync/hlc';
import { replayStockCost, stableStringify } from '@/lib/sync/merge';
import { normalizeAliasMap, type ItemAliasMap } from '@/lib/sync/aliases';
import { applyStockCost } from '@/lib/cost';
import {
  cleanLine,
  cleanText,
  inferCategory,
  normCode,
  normMpn,
  roundCost
} from '@/lib/normalize';
import {
  findExistingItem,
  getReversedOperationIds,
  matchExistingItems,
  planOutbound,
  validateOutboundPlan
} from '@/lib/inventory';
import { shortCode, shortHash, uid } from '@/lib/utils';
import { METHOD_LABELS, STORAGE_KEYS } from '@/lib/constants';
import { mergeCategory, normalizeCategory } from '@/lib/category';
import { priceForQuantity } from '@/lib/lcsc';
import {
  detectSystemIdentity,
  guessDeviceName,
  sanitizeSystemIdentityText,
  type SystemIdentity
} from '@/lib/system-identity';

/* ------------------------------ 选项与返回类型 ------------------------------ */

export type InboundOptions = {
  method: InboundMethod;
  actor: string;
  title?: string;
  ref?: string;
  project?: string;
  note?: string;
  sourceFile?: string;
  createdAt?: string;
  isDemo?: boolean;
};

export type InboundSkip = {
  index: number;
  reason: 'duplicate' | 'invalid';
  message: string;
};

export type InboundBatchResult = {
  operation: Operation | null;
  results: Array<{ index: number; item: Item; created: boolean; stockBefore: number; stockAfter: number }>;
  skipped: InboundSkip[];
};

export type OutboundOptions = {
  method: OutboundMethod;
  actor: string;
  title?: string;
  ref?: string;
  project?: string;
  note?: string;
  allowPartial?: boolean;
  sourceFile?: string;
  createdAt?: string;
  isDemo?: boolean;
};

export type AdjustOptions = {
  actor: string;
  note?: string;
  title?: string;
  createdAt?: string;
  isDemo?: boolean;
};

export type AdjustResult = {
  operation: Operation;
  item: Item;
  delta: number;
};

export type UndoOptions = {
  actor: string;
  note?: string;
  createdAt?: string;
};

export type UndoResult = {
  operation: Operation;
  originalOperationId: string;
  reverseMovements: Movement[];
};

export type UpdateItemPatch = Partial<
  Pick<
    Item,
    | 'lcscCode'
    | 'mpn'
    | 'brand'
    | 'pkg'
    | 'category'
    | 'description'
    | 'params'
    | 'datasheetUrl'
    | 'productUrl'
    | 'imageUrl'
    | 'iconMode'
    | 'supplier'
    | 'location'
    | 'batch'
    | 'minStock'
    | 'moq'
    | 'notes'
  >
>;

/** 批量补全立创资料时允许更新的非标识元数据字段（不修改数量、单价、库位与批次）。 */
export type MetadataBatchPatch = Partial<
  Pick<
    Item,
    | 'brand'
    | 'pkg'
    | 'category'
    | 'description'
    | 'params'
    | 'datasheetUrl'
    | 'productUrl'
    | 'imageUrl'
    | 'supplier'
    | 'notes'
  >
>;

export type MetadataBatchUpdate = {
  itemId: string;
  patch: MetadataBatchPatch;
  /** 发起查询时条目的立创编号；写入前若已被用户修改，则丢弃过时补全结果。 */
  expectedLcscCode?: string;
  /**
   * 发起查询时各资料字段的值。写入前字段若已被用户修改则保留当前值，
   * 仅把查询后仍未被改动的字段写入，避免等待期间的编辑被旧响应覆盖。
   */
  base?: Partial<MetadataBatchPatch>;
};

export type CostBasisUpdate = {
  itemId: string;
  unitCost: number;
  /** 发起价格查询时条目的立创编号；写入前若已变更，则跳过期价格。 */
  expectedLcscCode?: string;
  /** 立创商品阶梯价；提供时按写入瞬间的实际库存数量重新选价。 */
  pricing?: {
    price: number;
    priceTiers: Array<{ start: number; end: number; price: number }>;
  };
};

export type CostBasisBatchResult = {
  updated: number;
  skipped: number;
  operation: Operation | null;
  movements: Movement[];
};

export type ImportMode = 'merge' | 'stocktake' | 'metadata';

export type ImportOptions = {
  actor: string;
  createdAt?: string;
  sourceFile?: string;
  note?: string;
  isDemo?: boolean;
};

export type ImportSummary = {
  operation: Operation | null;
  metadataOperation?: Operation | null;
  created: number;
  updated: number;
  adjusted: number;
  unchanged: number;
  skipped: number;
  messages: string[];
};

export type MetadataImportResult = {
  created: number;
  updated: number;
  unchanged: number;
  /** 零库存条目改价时生成的 delta:0 成本调整单；没有改价时为 null。 */
  operation?: Operation | null;
};

export type StocktakeResult = {
  operation: Operation | null;
  created: number;
  updated: number;
  adjusted: number;
  unchanged: number;
  /** 缺少库存数量的行（不会当作 0 覆盖库存）。 */
  skipped?: number;
  messages?: string[];
};

/** 备份恢复入口：运行时逐字段校验并规范化，禁止把未校验数据直接写入数据库。 */
export type BackupRestoreInput = {
  items: unknown;
  movements: unknown;
  operations: unknown;
  itemAliases?: unknown;
  suppressedMovementIds?: unknown;
};

type InboundProcessed = {
  input: InboundInput;
  item: Item;
  created: boolean;
  stockBefore: number;
  stockAfter: number;
  movement: Movement;
  metadataChanged: boolean;
};

/* ------------------------------ 工具函数 ------------------------------ */

const META_KEYS = [
  'lcscCode', 'mpn', 'brand', 'pkg', 'category', 'description', 'params',
  'datasheetUrl', 'productUrl', 'imageUrl', 'iconMode', 'supplier', 'location', 'batch',
  'minStock', 'moq', 'notes'
] as const;

export type SystemIdentityInput = Partial<Pick<SystemIdentity, 'deviceName' | 'username'>>;
export type SystemIdentityResolver = () => Promise<SystemIdentityInput>;

export interface InventoryRepositoryOptions {
  /** 仅测试注入；缺省使用 /api/system/identity 与平台回退。 */
  resolveSystemIdentity?: SystemIdentityResolver;
}

const IDENTITY_DEFAULTS_VERSION = 1;
const LEGACY_DEVICE_NAMES = new Set(['Windows 电脑', 'Linux 电脑', 'Mac 电脑', '手机端', '我的设备']);
const LEGACY_ACTOR_NAMES = new Set(['我']);

function safeUrl(value: unknown): string {
  const s = cleanLine(value).replace(/^[<"']+|[>"']+$/g, '');
  if (!s) return '';
  return /^https?:\/\//i.test(s) ? s.slice(0, 1000) : '';
}

function safeNonNegInt(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(1_000_000_000, Math.round(n));
}

function clampText(value: unknown, max: number, multiline = false): string {
  const s = multiline ? cleanText(value) : cleanLine(value);
  return s.length > max ? s.slice(0, max) : s;
}

function cleanParams(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== 'object') return out;
  let count = 0;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = cleanLine(k).slice(0, 60);
    const val = cleanLine(v).slice(0, 240);
    if (key && val) out[key] = val;
    if (++count >= 60) break;
  }
  return out;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/* ------------------------------ 备份校验与规范化 ------------------------------ */

function backupError(detail: string): never {
  throw new Error(`备份文件校验失败（包含无效记录）：${detail}，已取消恢复（现有库存未做任何修改）`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function backupText(
  value: unknown,
  where: string,
  options: { required?: boolean; max?: number; multiline?: boolean } = {}
): string {
  const { required = false, max = 500, multiline = false } = options;
  if (value === undefined || value === null) {
    if (required) backupError(`${where}缺失`);
    return '';
  }
  if (typeof value !== 'string') backupError(`${where}必须为字符串`);
  if (required && !value.trim()) backupError(`${where}不能为空`);
  return clampText(value, max, multiline);
}

function backupNumber(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) backupError(`${where}必须为有限数值`);
  return value;
}

function backupTime(value: unknown, where: string): string {
  if (typeof value !== 'string' || !value.trim()) backupError(`${where}必须为非空时间字符串`);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) backupError(`${where}不是有效时间`);
  return new Date(ms).toISOString();
}

function backupOptionalTime(value: unknown, where: string): string | null {
  if (value === undefined || value === null) return null;
  return backupTime(value, where);
}

function backupBoolean(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') backupError(`${where}必须为布尔值`);
  return value;
}

const BACKUP_MOVEMENT_TYPES = new Set(['in', 'out', 'adjust']);
const BACKUP_MOVEMENT_SOURCES = new Set([
  'order', 'scan', 'lcsc', 'manual', 'import', 'quick', 'bom', 'bulk', 'count', 'system'
]);
const BACKUP_OPERATION_KINDS = new Set(['inbound', 'outbound', 'adjust', 'reversal']);
const BACKUP_OPERATION_METHODS = new Set([
  'order', 'scan', 'lcsc', 'manual', 'import', 'quick', 'bom', 'bulk', 'count', 'undo', 'system'
]);

function normalizeBackupItem(raw: unknown, index: number): Item {
  const where = `第 ${index + 1} 条物料记录`;
  if (!isPlainRecord(raw)) backupError(`${where}不是有效对象`);
  const id = backupText(raw.id, `${where}的 id`, { required: true, max: 200 });
  const lcscCode = backupText(raw.lcscCode, `${where}的 lcscCode`, { max: 120 });
  const mpn = backupText(raw.mpn, `${where}的 mpn`, { max: 200 });
  if (!lcscCode && !mpn) backupError(`${where}缺少型号与立创编号`);
  if (raw.params !== undefined && raw.params !== null) {
    if (!isPlainRecord(raw.params)) backupError(`${where}的 params 必须为对象`);
    if (Object.values(raw.params).some((v) => typeof v !== 'string')) {
      backupError(`${where}的 params 值必须为字符串`);
    }
  }
  const stock = backupNumber(raw.stock, `${where}的 stock`);
  const unitCost = backupNumber(raw.unitCost, `${where}的 unitCost`);
  if (unitCost < 0) backupError(`${where}的 unitCost 不能为负数`);
  const createdAt = backupTime(raw.createdAt, `${where}的 createdAt`);
  const updatedAt = backupTime(raw.updatedAt, `${where}的 updatedAt`);
  const lww = backupText(raw.lww, `${where}的 lww`, { required: true, max: 300 });
  const deletedAt = backupOptionalTime(raw.deletedAt, `${where}的 deletedAt`);
  const minStock =
    raw.minStock === undefined || raw.minStock === null ? 0 : backupNumber(raw.minStock, `${where}的 minStock`);
  const moq = raw.moq === undefined || raw.moq === null ? 0 : backupNumber(raw.moq, `${where}的 moq`);
  if (raw.iconMode !== undefined && raw.iconMode !== 'auto' && raw.iconMode !== 'builtin') {
    backupError(`${where}的 iconMode 无效`);
  }
  const isDemo = raw.isDemo === undefined ? false : backupBoolean(raw.isDemo, `${where}的 isDemo`);
  const datasheetUrl = safeUrl(backupText(raw.datasheetUrl, `${where}的 datasheetUrl`, { max: 1200 }));
  const productUrl = safeUrl(backupText(raw.productUrl, `${where}的 productUrl`, { max: 1200 }));
  const imageUrl = safeUrl(backupText(raw.imageUrl, `${where}的 imageUrl`, { max: 1200 }));
  const category = backupText(raw.category, `${where}的 category`, { max: 60 });
  const description = backupText(raw.description, `${where}的 description`, { max: 500 });
  const pkg = backupText(raw.pkg, `${where}的 pkg`, { max: 80 });
  return {
    id,
    lcscCode,
    mpn,
    brand: backupText(raw.brand, `${where}的 brand`, { max: 80 }),
    pkg,
    category: normalizeCategory(category) || inferCategory({ description, mpn, pkg }),
    description,
    params: cleanParams(raw.params),
    datasheetUrl,
    productUrl,
    imageUrl,
    supplier: backupText(raw.supplier, `${where}的 supplier`, { max: 60 }),
    location: backupText(raw.location, `${where}的 location`, { max: 40 }) || '默认库位',
    batch: backupText(raw.batch, `${where}的 batch`, { max: 80 }),
    stock: safeNonNegInt(Math.round(stock), 0),
    minStock: safeNonNegInt(Math.round(minStock), 0),
    unitCost: roundCost(unitCost),
    moq: safeNonNegInt(Math.round(moq), 0),
    notes: backupText(raw.notes, `${where}的 notes`, { max: 2000, multiline: true }),
    createdAt,
    updatedAt,
    deletedAt,
    lww,
    ...(raw.iconMode === 'auto' || raw.iconMode === 'builtin' ? { iconMode: raw.iconMode } : {}),
    ...(isDemo ? { isDemo: true } : {})
  };
}

function normalizeBackupMovement(raw: unknown, index: number): Movement {
  const where = `第 ${index + 1} 条流水记录`;
  if (!isPlainRecord(raw)) backupError(`${where}不是有效对象`);
  const id = backupText(raw.id, `${where}的 id`, { required: true, max: 200 });
  const itemId = backupText(raw.itemId, `${where}的 itemId`, { required: true, max: 200 });
  const operationId = backupText(raw.operationId, `${where}的 operationId`, { required: true, max: 200 });
  if (typeof raw.type !== 'string' || !BACKUP_MOVEMENT_TYPES.has(raw.type)) backupError(`${where}的 type 无效`);
  if (typeof raw.source !== 'string' || !BACKUP_MOVEMENT_SOURCES.has(raw.source)) {
    backupError(`${where}的 source 无效`);
  }
  const delta = backupNumber(raw.delta, `${where}的 delta`);
  if (!Number.isInteger(delta)) backupError(`${where}的 delta 必须为整数`);
  const unitCost = backupNumber(raw.unitCost, `${where}的 unitCost`);
  if (unitCost < 0) backupError(`${where}的 unitCost 不能为负数`);
  if (!isPlainRecord(raw.itemMeta)) backupError(`${where}的 itemMeta 必须为对象`);
  const meta = raw.itemMeta;
  const itemMeta: Movement['itemMeta'] = {
    mpn: backupText(meta.mpn, `${where}的 itemMeta.mpn`, { max: 200 }),
    lcscCode: backupText(meta.lcscCode, `${where}的 itemMeta.lcscCode`, { max: 120 }),
    pkg: backupText(meta.pkg, `${where}的 itemMeta.pkg`, { max: 80 }),
    location: backupText(meta.location, `${where}的 itemMeta.location`, { max: 40 }),
    batch: backupText(meta.batch, `${where}的 itemMeta.batch`, { max: 80 })
  };
  const itemLabel =
    backupText(raw.itemLabel, `${where}的 itemLabel`, { max: 300 }) ||
    `${itemMeta.mpn || itemMeta.lcscCode || '未命名物料'}${itemMeta.lcscCode ? ' · ' + itemMeta.lcscCode : ''}`;
  let costBefore: number | undefined;
  if (raw.costBefore !== undefined && raw.costBefore !== null) {
    const n = backupNumber(raw.costBefore, `${where}的 costBefore`);
    if (n < 0) backupError(`${where}的 costBefore 不能为负数`);
    costBefore = roundCost(n);
  }
  if (raw.isReversal !== undefined) backupBoolean(raw.isReversal, `${where}的 isReversal`);
  if (
    raw.reversesOperationId !== undefined &&
    raw.reversesOperationId !== null &&
    typeof raw.reversesOperationId !== 'string'
  ) {
    backupError(`${where}的 reversesOperationId 必须为字符串`);
  }
  const isDemo = raw.isDemo === undefined ? false : backupBoolean(raw.isDemo, `${where}的 isDemo`);
  const sourceKey = backupText(raw.sourceKey, `${where}的 sourceKey`, { max: 300 });
  const reversalOf = typeof raw.reversesOperationId === 'string' ? clampText(raw.reversesOperationId, 200) : '';
  let stockTarget: number | undefined;
  if (raw.stockTarget !== undefined && raw.stockTarget !== null) {
    const n = backupNumber(raw.stockTarget, `${where}的 stockTarget`);
    if (!Number.isInteger(n) || n < 0) backupError(`${where}的 stockTarget 必须为非负整数`);
    stockTarget = n;
  }
  return {
    id,
    operationId,
    itemId,
    itemLabel,
    itemMeta,
    type: raw.type as Movement['type'],
    delta,
    unitCost: roundCost(unitCost),
    ...(costBefore !== undefined ? { costBefore } : {}),
    ...(stockTarget !== undefined ? { stockTarget } : {}),
    project: backupText(raw.project, `${where}的 project`, { max: 80 }),
    createdAt: backupTime(raw.createdAt, `${where}的 createdAt`),
    actor: backupText(raw.actor, `${where}的 actor`, { max: 30 }),
    note: backupText(raw.note, `${where}的 note`, { max: 500, multiline: true }),
    source: raw.source as Movement['source'],
    ...(sourceKey ? { sourceKey } : {}),
    ...(raw.isReversal === true ? { isReversal: true } : {}),
    ...(reversalOf ? { reversesOperationId: reversalOf } : {}),
    ...(isDemo ? { isDemo: true } : {})
  };
}

function normalizeBackupOperation(raw: unknown, index: number): Operation {
  const where = `第 ${index + 1} 条单据记录`;
  if (!isPlainRecord(raw)) backupError(`${where}不是有效对象`);
  const id = backupText(raw.id, `${where}的 id`, { required: true, max: 200 });
  if (typeof raw.kind !== 'string' || !BACKUP_OPERATION_KINDS.has(raw.kind)) backupError(`${where}的 kind 无效`);
  if (typeof raw.method !== 'string' || !BACKUP_OPERATION_METHODS.has(raw.method)) {
    backupError(`${where}的 method 无效`);
  }
  if (raw.sourceFile !== undefined && raw.sourceFile !== null && typeof raw.sourceFile !== 'string') {
    backupError(`${where}的 sourceFile 必须为字符串`);
  }
  if (raw.isDemo !== undefined) backupBoolean(raw.isDemo, `${where}的 isDemo`);
  if (
    raw.reversesOperationId !== undefined &&
    raw.reversesOperationId !== null &&
    typeof raw.reversesOperationId !== 'string'
  ) {
    backupError(`${where}的 reversesOperationId 必须为字符串`);
  }
  const sourceFile = backupText(raw.sourceFile, `${where}的 sourceFile`, { max: 160 });
  const reversesOperationId =
    typeof raw.reversesOperationId === 'string' ? clampText(raw.reversesOperationId, 200) : '';
  return {
    id,
    kind: raw.kind as Operation['kind'],
    method: raw.method as Operation['method'],
    title: backupText(raw.title, `${where}的 title`, { max: 120 }),
    ref: backupText(raw.ref, `${where}的 ref`, { max: 80 }),
    project: backupText(raw.project, `${where}的 project`, { max: 80 }),
    actor: backupText(raw.actor, `${where}的 actor`, { max: 30 }),
    note: backupText(raw.note, `${where}的 note`, { max: 1000, multiline: true }),
    ...(sourceFile ? { sourceFile } : {}),
    createdAt: backupTime(raw.createdAt, `${where}的 createdAt`),
    ...(reversesOperationId ? { reversesOperationId } : {}),
    ...(raw.isDemo === true ? { isDemo: true } : {})
  };
}

function normalizeBackupData(backup: unknown): {
  items: Item[];
  movements: Movement[];
  operations: Operation[];
  itemAliases: ItemAliasMap;
  suppressedMovementIds: string[];
} {
  if (!isPlainRecord(backup)) backupError('备份数据不是有效对象');
  const { items: rawItems, movements: rawMovements, operations: rawOperations } = backup;
  if (!Array.isArray(rawItems) || !Array.isArray(rawMovements) || !Array.isArray(rawOperations)) {
    backupError('缺少 items / movements / operations 数组');
  }
  const items = rawItems.map((raw, index) => normalizeBackupItem(raw, index));
  const movements = rawMovements.map((raw, index) => normalizeBackupMovement(raw, index));
  const operations = rawOperations.map((raw, index) => normalizeBackupOperation(raw, index));
  const ensureUnique = (rows: Array<{ id: string }>, label: string) => {
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.id)) backupError(`${label} ID 重复：${row.id}`);
      seen.add(row.id);
    }
  };
  ensureUnique(items, '物料');
  ensureUnique(movements, '流水');
  ensureUnique(operations, '单据');
  const itemIds = new Set(items.map((item) => item.id));
  movements.forEach((movement, index) => {
    if (!itemIds.has(movement.itemId)) {
      backupError(`第 ${index + 1} 条流水引用了不存在的物料 ${movement.itemId}`);
    }
  });
  const operationIds = new Set(operations.map((operation) => operation.id));
  movements.forEach((movement, index) => {
    if (!operationIds.has(movement.operationId)) {
      backupError(`第 ${index + 1} 条流水引用了不存在的单据 ${movement.operationId}`);
    }
  });
  operations.forEach((operation, index) => {
    if (operation.reversesOperationId && !operationIds.has(operation.reversesOperationId)) {
      backupError(`第 ${index + 1} 条单据引用了不存在的原单据 ${operation.reversesOperationId}`);
    }
  });
  // 库存缓存必须与流水重放一致，避免损坏/被篡改的缓存绕过校验后在出库时造成超额扣减。
  // 无流水条目只兼容库存为 0 的历史占位记录；任何正库存都必须有流水依据。
  const movementsByItem = new Map<string, Movement[]>();
  for (const movement of movements) {
    const list = movementsByItem.get(movement.itemId);
    if (list) list.push(movement);
    else movementsByItem.set(movement.itemId, [movement]);
  }
  items.forEach((item, index) => {
    const list = movementsByItem.get(item.id);
    if (!list || list.length === 0) {
      if (item.stock !== 0) {
        backupError(`第 ${index + 1} 条物料“${item.mpn || item.lcscCode}”库存为 ${item.stock} 但没有流水依据`);
      }
      return;
    }
    const replay = replayStockCost(list);
    if (item.stock !== replay.stock) {
      backupError(
        `第 ${index + 1} 条物料“${item.mpn || item.lcscCode}”库存缓存为 ${item.stock}，与流水重算结果 ${replay.stock} 不一致`
      );
    }
  });
  const itemAliases: ItemAliasMap = {};
  if (backup.itemAliases !== undefined && backup.itemAliases !== null) {
    if (!isPlainRecord(backup.itemAliases)) backupError('itemAliases 必须为历史 ID 到当前 ID 的对象');
    for (const [from, to] of Object.entries(backup.itemAliases)) {
      if (!from.trim() || from.length > 200 || typeof to !== 'string' || !to.trim() || to.length > 200) {
        backupError('itemAliases 包含无效的 ID 映射');
      }
      if (from !== to) itemAliases[from] = to;
    }
  }
  const suppressedMovementIds: string[] = [];
  if (backup.suppressedMovementIds !== undefined && backup.suppressedMovementIds !== null) {
    if (!Array.isArray(backup.suppressedMovementIds)) backupError('suppressedMovementIds 必须为数组');
    const seen = new Set<string>();
    for (const rawId of backup.suppressedMovementIds) {
      if (typeof rawId !== 'string' || !rawId || rawId.length > 200) {
        backupError('suppressedMovementIds 包含无效的流水 ID');
      }
      if (!seen.has(rawId)) {
        seen.add(rawId);
        suppressedMovementIds.push(rawId);
      }
    }
  }
  return { items, movements, operations, itemAliases, suppressedMovementIds };
}

function deterministicReversalOperationId(originalId: string): string {
  return `undo-op-${shortHash(`undo-op|${originalId}`)}${shortHash(`undo-op-v2|${originalId}`)}`;
}

function deterministicReversalMovementId(originalId: string, movementId: string): string {
  return `undo-mv-${shortHash(`undo-mv|${originalId}|${movementId}`)}${shortHash(`undo-mv-v2|${originalId}|${movementId}`)}`;
}

function metadataEquals(a: Item, b: Item): boolean {
  for (const key of META_KEYS) {
    if (stableStringify(a[key]) !== stableStringify(b[key])) return false;
  }
  return true;
}

function itemLabel(item: Pick<Item, 'mpn' | 'lcscCode'>): string {
  return `${item.mpn || item.lcscCode || '未命名物料'}${item.lcscCode ? ' · ' + item.lcscCode : ''}`;
}

function itemMeta(item: Item): Movement['itemMeta'] {
  return { mpn: item.mpn, lcscCode: item.lcscCode, pkg: item.pkg, location: item.location, batch: item.batch };
}

function parseIsoOrNow(createdAt?: string): { iso: string; ms: number } {
  if (createdAt) {
    const ms = new Date(createdAt).getTime();
    if (Number.isFinite(ms)) return { iso: new Date(ms).toISOString(), ms };
  }
  const ms = Date.now();
  return { iso: new Date(ms).toISOString(), ms };
}

function defaultSettings(identity: SystemIdentityInput = {}): AppSettings {
  return {
    workspaceName: '我的元件库',
    actorName: sanitizeSystemIdentityText(identity.username, 30) || '我',
    deviceId:
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
    deviceName: sanitizeSystemIdentityText(identity.deviceName, 40) || guessDeviceName(),
    defaultLocation: '默认库位',
    defaultSupplier: '立创商城',
    defaultMinStock: 10,
    onboardingDismissed: false
  };
}

/* ------------------------------ 仓储实现 ------------------------------ */

export class InventoryRepository {
  readonly db: LanStockDB;
  private lock: AsyncMutex;
  private readonly identityResolver: SystemIdentityResolver;
  private identityPromise: Promise<SystemIdentityInput> | null = null;
  private clock: HlcClock | null = null;
  private listeners = new Set<() => void>();

  constructor(db: LanStockDB = getDb(), lock: AsyncMutex = dataWriteMutex, options: InventoryRepositoryOptions = {}) {
    this.db = db;
    this.lock = lock;
    this.identityResolver = options.resolveSystemIdentity ?? detectSystemIdentity;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emitChange(): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {
        // 监听器异常不影响数据写入
      }
    }
    // 通知同一浏览器中的其它标签页：只广播“数据已变化”，接收方按签名变化决定是否刷新；不回送给本标签页。
    notifyOtherTabsDataChanged();
  }

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.lock.run(() => withCrossTabWriteLock(this.crossTabLockName, fn));
  }

  private get crossTabLockName(): string {
    return crossTabWriteLockName(this.db.name);
  }

  private resolveSystemIdentity(): Promise<SystemIdentityInput> {
    if (!this.identityPromise) {
      this.identityPromise = Promise.resolve()
        .then(() => this.identityResolver())
        .catch(() => ({}));
    }
    return this.identityPromise;
  }

  private async ensureSettingsRecord(): Promise<AppSettings> {
    const [row, identityVersionRow] = await Promise.all([
      this.db.meta.get(STORAGE_KEYS.settings),
      this.db.meta.get(STORAGE_KEYS.identityDefaultsVersion)
    ]);
    const stored = row && row.value && typeof row.value === 'object' ? (row.value as Partial<AppSettings>) : {};
    const storedActorName = typeof stored.actorName === 'string' && stored.actorName.trim() ? stored.actorName : '';
    const storedDeviceName = typeof stored.deviceName === 'string' && stored.deviceName.trim() ? stored.deviceName : '';
    const identityApplied =
      typeof identityVersionRow?.value === 'number' && identityVersionRow.value >= IDENTITY_DEFAULTS_VERSION;
    const identity = identityApplied && storedActorName && storedDeviceName ? {} : await this.resolveSystemIdentity();
    const def = defaultSettings(identity);
    let actorName = storedActorName || def.actorName;
    let deviceName = storedDeviceName || def.deviceName;
    if (!identityApplied) {
      const detectedActor = sanitizeSystemIdentityText(identity.username, 30);
      const detectedDevice = sanitizeSystemIdentityText(identity.deviceName, 40);
      if ((!storedActorName || LEGACY_ACTOR_NAMES.has(storedActorName.trim())) && detectedActor) {
        actorName = detectedActor;
      }
      if ((!storedDeviceName || LEGACY_DEVICE_NAMES.has(storedDeviceName.trim())) && detectedDevice) {
        deviceName = detectedDevice;
      }
    }
    const merged: AppSettings = {
      workspaceName: typeof stored.workspaceName === 'string' && stored.workspaceName.trim() ? stored.workspaceName : def.workspaceName,
      actorName,
      deviceId: typeof stored.deviceId === 'string' && stored.deviceId ? stored.deviceId : def.deviceId,
      deviceName,
      defaultLocation: typeof stored.defaultLocation === 'string' && stored.defaultLocation.trim() ? stored.defaultLocation : def.defaultLocation,
      defaultSupplier: typeof stored.defaultSupplier === 'string' ? stored.defaultSupplier : def.defaultSupplier,
      defaultMinStock:
        Number.isFinite(Number(stored.defaultMinStock)) && Number(stored.defaultMinStock) >= 0
          ? Math.round(Number(stored.defaultMinStock))
          : def.defaultMinStock,
      onboardingDismissed: Boolean(stored.onboardingDismissed)
    };
    if (!row || merged.actorName !== storedActorName || merged.deviceName !== storedDeviceName) {
      await this.db.meta.put({ key: STORAGE_KEYS.settings, value: merged });
    }
    if (!identityApplied) {
      await this.db.meta.put({ key: STORAGE_KEYS.identityDefaultsVersion, value: IDENTITY_DEFAULTS_VERSION });
    }
    return merged;
  }

  async init(): Promise<AppSettings> {
    const settings = await this.ensureSettingsRecord();
    const now = new Date().toISOString();
    const existing = await this.db.devices.get(settings.deviceId);
    if (!existing) {
      await this.db.devices.put({ id: settings.deviceId, name: settings.deviceName, createdAt: now, lastSeenAt: now });
    } else if (existing.name !== settings.deviceName) {
      await this.db.devices.put({ ...existing, name: settings.deviceName });
    }
    return settings;
  }

  async getSettings(): Promise<AppSettings> {
    return this.ensureSettingsRecord();
  }

  async updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    const result = await this.runExclusive(async () => {
      const current = await this.ensureSettingsRecord();
      const next: AppSettings = {
        ...current,
        workspaceName: patch.workspaceName !== undefined ? clampText(patch.workspaceName, 40) || current.workspaceName : current.workspaceName,
        actorName: patch.actorName !== undefined ? clampText(patch.actorName, 30) || current.actorName : current.actorName,
        deviceName: patch.deviceName !== undefined ? clampText(patch.deviceName, 40) || current.deviceName : current.deviceName,
        defaultLocation: patch.defaultLocation !== undefined ? clampText(patch.defaultLocation, 40) || current.defaultLocation : current.defaultLocation,
        defaultSupplier: patch.defaultSupplier !== undefined ? clampText(patch.defaultSupplier, 60) : current.defaultSupplier,
        defaultMinStock:
          patch.defaultMinStock !== undefined ? safeNonNegInt(patch.defaultMinStock, current.defaultMinStock) : current.defaultMinStock,
        onboardingDismissed: patch.onboardingDismissed !== undefined ? Boolean(patch.onboardingDismissed) : current.onboardingDismissed
      };
      await this.db.meta.put({ key: STORAGE_KEYS.settings, value: next });
      if (next.deviceName !== current.deviceName) {
        const dev = await this.db.devices.get(next.deviceId);
        if (dev) await this.db.devices.put({ ...dev, name: next.deviceName });
      }
      return next;
    });
    this.emitChange();
    return result;
  }

  async getDeviceInfo(): Promise<DeviceInfo> {
    const s = await this.ensureSettingsRecord();
    const existing = await this.db.devices.get(s.deviceId);
    const now = new Date().toISOString();
    return {
      id: s.deviceId,
      name: s.deviceName,
      createdAt: existing?.createdAt ?? now,
      lastSeenAt: now
    };
  }

  private async loadClock(): Promise<HlcClock> {
    const settings = await this.ensureSettingsRecord();
    const row = await this.db.meta.get(STORAGE_KEYS.hlcLast);
    const last = row && typeof row.value === 'string' ? row.value : null;
    if (!this.clock || this.clock.deviceId !== settings.deviceId) {
      this.clock = new HlcClock(settings.deviceId, last);
    } else if (last) {
      this.clock.observe(last);
    }
    return this.clock;
  }

  /* ------------------------------ 同步配置与日志（仅本地） ------------------------------ */

  async getSyncConfig(): Promise<SyncConfig | null> {
    const row = await this.db.meta.get(STORAGE_KEYS.syncConfig);
    if (!row || !row.value || typeof row.value !== 'object') return null;
    return row.value as SyncConfig;
  }

  async saveSyncConfig(config: SyncConfig | null): Promise<void> {
    await this.runExclusive(async () => {
      if (config === null) await this.db.meta.delete(STORAGE_KEYS.syncConfig);
      else await this.db.meta.put({ key: STORAGE_KEYS.syncConfig, value: config });
    });
    this.emitChange();
  }

  async getSyncLogs(): Promise<SyncLogEntry[]> {
    const row = await this.db.meta.get(STORAGE_KEYS.syncLogs);
    return Array.isArray(row?.value) ? (row.value as SyncLogEntry[]) : [];
  }

  async appendSyncLog(entry: SyncLogEntry): Promise<void> {
    await this.runExclusive(async () => {
      const row = await this.db.meta.get(STORAGE_KEYS.syncLogs);
      const current = Array.isArray(row?.value) ? (row.value as SyncLogEntry[]) : [];
      await this.db.meta.put({ key: STORAGE_KEYS.syncLogs, value: [entry, ...current].slice(0, 30) });
    });
    this.emitChange();
  }

  async clearSyncLogs(): Promise<void> {
    await this.runExclusive(async () => {
      await this.db.meta.put({ key: STORAGE_KEYS.syncLogs, value: [] });
    });
    this.emitChange();
  }

  /* ------------------------------ 团队服务器存储配置（仅本地） ------------------------------ */

  async getServerStorageConfig(): Promise<ServerStorageConfig | null> {
    const row = await this.db.meta.get(STORAGE_KEYS.serverStorage);
    const value = row?.value;
    if (!value || typeof value !== 'object') return null;
    const config = value as Partial<ServerStorageConfig>;
    if (typeof config.enabled !== 'boolean' || typeof config.serverUrl !== 'string' || typeof config.token !== 'string') {
      return null;
    }
    return {
      enabled: config.enabled,
      serverUrl: config.serverUrl,
      token: config.token,
      serverName: typeof config.serverName === 'string' ? config.serverName : '团队库存服务器',
      lastSyncAt: typeof config.lastSyncAt === 'string' ? config.lastSyncAt : null,
      lastStatus: config.lastStatus === 'success' || config.lastStatus === 'error' ? config.lastStatus : 'idle',
      lastError: typeof config.lastError === 'string' ? config.lastError : '',
      lastRevision: typeof config.lastRevision === 'string' ? config.lastRevision : null
    };
  }

  async saveServerStorageConfig(config: ServerStorageConfig | null): Promise<void> {
    await this.runExclusive(async () => {
      if (config === null) await this.db.meta.delete(STORAGE_KEYS.serverStorage);
      else await this.db.meta.put({ key: STORAGE_KEYS.serverStorage, value: config });
    });
    this.emitChange();
  }

  /* ------------------------------ 读取与同步落库 ------------------------------ */

  async loadAll(): Promise<{ items: Item[]; movements: Movement[]; operations: Operation[]; devices: DeviceInfo[] }> {
    const [items, movements, operations, devices] = await Promise.all([
      this.db.items.toArray(),
      this.db.movements.toArray(),
      this.db.operations.toArray(),
      this.db.devices.toArray()
    ]);
    // 对历史遗留的损坏记录（缺失/非字符串时间或 ID）保持容错，避免启动或刷新时排序抛错导致无法进入工作区。
    movements.sort((a, b) => textOf(b.createdAt).localeCompare(textOf(a.createdAt)) || textOf(b.id).localeCompare(textOf(a.id)));
    operations.sort((a, b) => textOf(b.createdAt).localeCompare(textOf(a.createdAt)) || textOf(b.id).localeCompare(textOf(a.id)));
    items.sort((a, b) => textOf(b.updatedAt).localeCompare(textOf(a.updatedAt)) || textOf(a.id).localeCompare(textOf(b.id)));
    return { items, movements, operations, devices };
  }

  async loadSyncData(): Promise<SyncData> {
    const [items, movements, operations, devices, aliasRow, suppressedRow] = await Promise.all([
      this.db.items.toArray(),
      this.db.movements.toArray(),
      this.db.operations.toArray(),
      this.db.devices.toArray(),
      this.db.meta.get(STORAGE_KEYS.itemAliases),
      this.db.meta.get(STORAGE_KEYS.suppressedMovementIds)
    ]);
    const byId = <T extends { id: string }>(a: T, b: T) => textOf(a.id).localeCompare(textOf(b.id));
    const rawSuppressed = Array.isArray(suppressedRow?.value) ? (suppressedRow.value as unknown[]) : [];
    const suppressedMovementIds = Array.from(
      new Set(
        rawSuppressed.filter(
          (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200
        )
      )
    ).sort();
    return {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      items: items.sort(byId),
      movements: movements.sort(byId),
      operations: operations.sort(byId),
      devices: devices.sort(byId),
      itemAliases: normalizeAliasMap(aliasRow?.value),
      suppressedMovementIds
    };
  }

  async getItemAliases(): Promise<ItemAliasMap> {
    const row = await this.db.meta.get(STORAGE_KEYS.itemAliases);
    return normalizeAliasMap(row?.value);
  }

  /** 同步引擎专用：调用方已持有 runExclusive 锁。 */
  async applyMergedUnlocked(data: SyncData, serverConfigToSave?: ServerStorageConfig): Promise<void> {
    await this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.devices, this.db.meta, async () => {
      // 合并/规范化会移除重复冲正、重复扫码流水、随之变空的单据，以及被自然键归并移除的重复物料；
      // 本机必须同步清理这些残留，否则本地仍保留重复操作/流水/物料，并在下次合并时被反复规范化。
      // 调用方已持有写锁并保证 data 是“本机快照 ∪ 远端快照”经规范化后的完整结果，
      // 因此“本机存在但合并结果中不存在的流水/单据/物料 ID”就是应清理的残留。
      // 注意：同一条目内部的 R06 重复流水被去重后，条目仍存在于合并结果中（库存重算为 0），不会被删除。
      const mergedItemIds = new Set(data.items.map((i) => i.id));
      const mergedMovementIds = new Set(data.movements.map((m) => m.id));
      const mergedOperationIds = new Set(data.operations.map((o) => o.id));
      const localItemIds = (await this.db.items.toCollection().primaryKeys()) as string[];
      const localMovementIds = (await this.db.movements.toCollection().primaryKeys()) as string[];
      const localOperationIds = (await this.db.operations.toCollection().primaryKeys()) as string[];
      const staleItemIds = localItemIds.filter((id) => !mergedItemIds.has(id));
      const staleMovementIds = localMovementIds.filter((id) => !mergedMovementIds.has(id));
      const staleOperationIds = localOperationIds.filter((id) => !mergedOperationIds.has(id));
      if (data.items.length) await this.db.items.bulkPut(data.items);
      if (data.movements.length) await this.db.movements.bulkPut(data.movements);
      if (data.operations.length) await this.db.operations.bulkPut(data.operations);
      if (data.devices.length) await this.db.devices.bulkPut(data.devices);
      if (staleItemIds.length) await this.db.items.bulkDelete(staleItemIds);
      if (staleMovementIds.length) await this.db.movements.bulkDelete(staleMovementIds);
      if (staleOperationIds.length) await this.db.operations.bulkDelete(staleOperationIds);
      const aliases = normalizeAliasMap(data.itemAliases);
      if (Object.keys(aliases).length > 0) await this.db.meta.put({ key: STORAGE_KEYS.itemAliases, value: aliases });
      else await this.db.meta.delete(STORAGE_KEYS.itemAliases);
      const suppressed = Array.from(
        new Set(
          (Array.isArray(data.suppressedMovementIds) ? data.suppressedMovementIds : []).filter(
            (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200
          )
        )
      ).sort();
      if (suppressed.length > 0) {
        await this.db.meta.put({ key: STORAGE_KEYS.suppressedMovementIds, value: suppressed });
      } else {
        await this.db.meta.delete(STORAGE_KEYS.suppressedMovementIds);
      }
      const clock = await this.loadClock();
      for (const item of data.items) clock.observe(item.lww);
      await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
      if (serverConfigToSave) {
        await this.db.meta.put({ key: STORAGE_KEYS.serverStorage, value: serverConfigToSave });
      }
    });
    // 同步合并落库后同样通知其它标签页刷新（本标签页由同步上下文负责刷新与状态保存）。
    notifyOtherTabsDataChanged();
  }

  /**
   * 团队服务器模式专用：用服务器快照替换当前设备的本地缓存。
   * 保留本机设置、同步配置与团队服务器配置，并把当前设备登记到设备列表。
   */
  async replaceLocalWithServerData(
    data: SyncData,
    expected?: Pick<ServerStorageConfig, 'serverUrl' | 'token'>
  ): Promise<void> {
    await this.runExclusive(async () => {
      const current = await this.getServerStorageConfig();
      if (
        !current?.enabled ||
        (expected &&
          (current.serverUrl !== expected.serverUrl || current.token !== expected.token))
      ) {
        const error = Object.assign(new Error('团队服务器已退出或连接已变更，已取消本次操作'), {
          code: 'SYNC_ABORTED'
        });
        throw error;
      }
      const clock = await this.loadClock();
      const aliases = normalizeAliasMap(data.itemAliases);
      const suppressed = Array.from(
        new Set(
          (Array.isArray(data.suppressedMovementIds) ? data.suppressedMovementIds : []).filter(
            (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200
          )
        )
      ).sort();
      await this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.devices, this.db.meta, async () => {
        await this.db.items.clear();
        await this.db.movements.clear();
        await this.db.operations.clear();
        await this.db.devices.clear();
        if (data.items.length) await this.db.items.bulkPut(data.items);
        if (data.movements.length) await this.db.movements.bulkPut(data.movements);
        if (data.operations.length) await this.db.operations.bulkPut(data.operations);
        if (data.devices.length) await this.db.devices.bulkPut(data.devices);
        for (const item of data.items) clock.observe(item.lww);
        const settings = await this.ensureSettingsRecord();
        const now = new Date().toISOString();
        const localDevice = data.devices.find((device) => device.id === settings.deviceId);
        await this.db.devices.put({
          id: settings.deviceId,
          name: settings.deviceName,
          createdAt: localDevice?.createdAt ?? now,
          lastSeenAt: now
        });
        await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        if (Object.keys(aliases).length > 0) await this.db.meta.put({ key: STORAGE_KEYS.itemAliases, value: aliases });
        else await this.db.meta.delete(STORAGE_KEYS.itemAliases);
        if (suppressed.length > 0) {
          await this.db.meta.put({ key: STORAGE_KEYS.suppressedMovementIds, value: suppressed });
        } else {
          await this.db.meta.delete(STORAGE_KEYS.suppressedMovementIds);
        }
      });
    });
    this.emitChange();
  }

  /* ------------------------------ 入库 ------------------------------ */

  async inbound(inputs: InboundInput[], opts: InboundOptions): Promise<InboundBatchResult> {
    const result = await this.runExclusive(async () => {
      if (!Array.isArray(inputs) || inputs.length === 0) {
        return { operation: null, results: [], skipped: [] };
      }
      const clock = await this.loadClock();
      const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.meta, () =>
        this.inboundInTransaction(clock, nowIso, nowMs, inputs, opts)
      );
    });
    if (result.results.length > 0) this.emitChange();
    return result;
  }

  /** 入库核心逻辑：调用方必须已持有写锁并开启包含 items/movements/operations/meta 的事务。 */
  private async inboundInTransaction(
    clock: HlcClock,
    nowIso: string,
    nowMs: number,
    inputs: InboundInput[],
    opts: InboundOptions
  ): Promise<InboundBatchResult> {
    const actor = clampText(opts.actor, 30) || '我';
    const isDemo = Boolean(opts.isDemo);

    {
      // 演示与真实库存严格隔离：真实入库只能匹配真实物料，演示入库只能匹配演示物料。
      const workingItems = (await this.db.items.toArray()).filter((i) => Boolean(i.isDemo) === isDemo);
      const allMovements = await this.db.movements.toArray();
      const allOperations = await this.db.operations.toArray();
      const opMap = new Map(allOperations.map((o) => [o.id, o]));
      const reversed = getReversedOperationIds(allOperations);
      const activeSourceKeys = new Set<string>();
      for (const m of allMovements) {
        if (!m.sourceKey || m.type !== 'in') continue;
        if (Boolean(m.isDemo) !== isDemo) continue;
        const op = opMap.get(m.operationId);
        if (!op || !reversed.has(op.id)) activeSourceKeys.add(m.sourceKey);
      }

      const processed: InboundProcessed[] = [];
      const skipped: InboundSkip[] = [];
      let clockTouched = false;
      const tick = (): string => {
        clockTouched = true;
        return clock.tick(nowMs);
      };

      inputs.forEach((rawInput, index) => {
        const qty = Number(rawInput.qty);
        if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty <= 0) {
          skipped.push({ index, reason: 'invalid', message: '入库数量必须为正整数' });
          return;
        }
        const code = normCode(rawInput.lcscCode);
        const mpn = normMpn(rawInput.mpn);
        if (!code && !mpn) {
          skipped.push({ index, reason: 'invalid', message: '缺少立创编号或型号' });
          return;
        }
        const sourceKey = rawInput.sourceKey ? cleanLine(rawInput.sourceKey) : '';
        if (sourceKey && activeSourceKeys.has(sourceKey)) {
          skipped.push({ index, reason: 'duplicate', message: '该包装/来源已入库，已阻止重复入库' });
          return;
        }

        const location = clampText(rawInput.location, 40) || '默认库位';
        const batch = clampText(rawInput.batch, 80);
        const unitCost =
          Number.isFinite(Number(rawInput.unitCost)) && Number(rawInput.unitCost) >= 0 ? roundCost(Number(rawInput.unitCost)) : 0;
        const identityInput = { lcscCode: code, mpn, location, batch };
        const existing = findExistingItem(workingItems, identityInput);

        let item: Item;
        let created = false;
        let metadataChanged = false;
        let stockBefore = 0;

        if (existing) {
          stockBefore = existing.stock;
          const desc = existing.description || clampText(rawInput.description, 500);
          const existingMpn = typeof existing.mpn === 'string' ? existing.mpn : '';
          // 初始用编号充当型号占位；后续补全真实型号时升级占位值，避免合并结果保留占位型号。
          const placeholderMpn = !existingMpn || Boolean(code && normCode(existingMpn) === code);
          const nextMpn = placeholderMpn && mpn ? mpn : existingMpn || mpn;
          const nextPkg = existing.pkg || clampText(rawInput.pkg, 80);
          const candidate: Item = {
            ...existing,
            lcscCode: existing.lcscCode || code,
            mpn: nextMpn,
            brand: existing.brand || clampText(rawInput.brand, 80),
            pkg: nextPkg,
            category:
              mergeCategory(existing.category, rawInput.category) ||
              inferCategory({ description: desc, mpn: nextMpn, pkg: nextPkg }),
            description: desc,
            params: { ...cleanParams(rawInput.params), ...existing.params },
            datasheetUrl: existing.datasheetUrl || safeUrl(rawInput.datasheetUrl),
            productUrl: existing.productUrl || safeUrl(rawInput.productUrl),
            imageUrl: safeUrl(rawInput.imageUrl) || existing.imageUrl,
            supplier:
              existing.supplier || clampText(rawInput.supplier, 60) || (existing.lcscCode || code ? '立创商城' : ''),
            minStock: existing.minStock > 0 ? existing.minStock : safeNonNegInt(rawInput.minStock, 0),
            moq: existing.moq > 0 ? existing.moq : safeNonNegInt(rawInput.moq, 0),
            notes: existing.notes || clampText(rawInput.notes, 2000, true)
          };
          metadataChanged = !metadataEquals(existing, candidate);
          const sc = applyStockCost(existing.stock, existing.unitCost, qty, unitCost);
          item = { ...candidate, stock: sc.stock, unitCost: sc.unitCost };
          if (metadataChanged) {
            item.lww = tick();
            item.updatedAt = nowIso;
          }
          const idx = workingItems.findIndex((i) => i.id === item.id);
          if (idx >= 0) workingItems[idx] = item;
          else workingItems.push(item);
        } else {
          created = true;
          metadataChanged = true;
          const initialMpn = mpn || code;
          const description = clampText(rawInput.description, 500);
          const pkg = clampText(rawInput.pkg, 80);
          const hlc = tick();
          const sc = applyStockCost(0, 0, qty, unitCost);
          item = {
            id: uid('item'),
            lcscCode: code,
            mpn: initialMpn,
            brand: clampText(rawInput.brand, 80),
            pkg,
            category: normalizeCategory(rawInput.category) || inferCategory({ description, mpn: initialMpn, pkg }),
            description,
            params: cleanParams(rawInput.params),
            datasheetUrl: safeUrl(rawInput.datasheetUrl),
            productUrl: safeUrl(rawInput.productUrl),
            imageUrl: safeUrl(rawInput.imageUrl),
            supplier: clampText(rawInput.supplier, 60) || (code ? '立创商城' : ''),
            location,
            batch,
            stock: sc.stock,
            minStock: safeNonNegInt(rawInput.minStock, 0),
            unitCost: sc.unitCost,
            moq: safeNonNegInt(rawInput.moq, 0),
            notes: clampText(rawInput.notes, 2000, true),
            createdAt: nowIso,
            updatedAt: nowIso,
            deletedAt: null,
            lww: hlc,
            ...(isDemo ? { isDemo: true } : {})
          };
          workingItems.push(item);
        }

        const movement: Movement = {
          id: uid('mv'),
          operationId: '',
          itemId: item.id,
          itemLabel: itemLabel(item),
          itemMeta: itemMeta(item),
          type: 'in',
          delta: qty,
          unitCost,
          project: clampText(opts.project, 80),
          createdAt: nowIso,
          actor,
          note: clampText(rawInput.notes, 500, true) || clampText(opts.note, 500, true),
          source: opts.method,
          ...(sourceKey ? { sourceKey } : {}),
          ...(isDemo ? { isDemo: true } : {})
        };
        if (sourceKey) activeSourceKeys.add(sourceKey);
        processed.push({
          input: rawInput,
          item,
          created,
          stockBefore,
          stockAfter: item.stock,
          movement,
          metadataChanged
        });
      });

      if (processed.length === 0) {
        return { operation: null, results: [], skipped };
      }

      const operationId = uid('op');
      const operation: Operation = {
        id: operationId,
        kind: 'inbound',
        method: opts.method,
        title: clampText(opts.title, 120) || `${METHOD_LABELS[opts.method] ?? '手动'}入库${opts.ref ? ' · ' + opts.ref : ''}`,
        ref: clampText(opts.ref, 80),
        project: clampText(opts.project, 80),
        actor,
        note: clampText(opts.note, 1000, true),
        ...(opts.sourceFile ? { sourceFile: clampText(opts.sourceFile, 160) } : {}),
        createdAt: nowIso,
        ...(isDemo ? { isDemo: true } : {})
      };
      const newMovements = processed.map((p) => ({ ...p.movement, operationId }));
      const touchedItems = Array.from(new Map(processed.map((p) => [p.item.id, p.item])).values());
      await this.db.items.bulkPut(touchedItems);
      await this.db.movements.bulkAdd(newMovements);
      await this.db.operations.add(operation);
      if (clockTouched) {
        await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
      }
      const inputIndex = new Map(inputs.map((inp, i) => [inp, i]));
      return {
        operation,
        results: processed.map((p) => ({
          index: inputIndex.get(p.input) ?? 0,
          item: p.item,
          created: p.created,
          stockBefore: p.stockBefore,
          stockAfter: p.stockAfter
        })),
        skipped
      };
    }
  }

  /* ------------------------------ 出库 ------------------------------ */

  async outbound(requirements: OutboundRequirement[], opts: OutboundOptions): Promise<OutboundResult> {
    const result = await this.runExclusive(async () => {
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, async () => {
        // 演示/真实出库互不占用对方库存；未带 isDemo 的真实操作不会消耗演示批次。
        const isDemo = Boolean(opts.isDemo);
        const items = (await this.db.items.toArray()).filter((i) => Boolean(i.isDemo) === isDemo);
        const plan = planOutbound(items, requirements);
        validateOutboundPlan(plan, Boolean(opts.allowPartial));
        const { iso: nowIso } = parseIsoOrNow(opts.createdAt);
        const actor = clampText(opts.actor, 30) || '我';
        const opId = uid('op');
        const project = clampText(opts.project, 80);
        const ref = clampText(opts.ref, 80) || project;
        const operation: Operation = {
          id: opId,
          kind: 'outbound',
          method: opts.method,
          title:
            clampText(opts.title, 120) ||
            `${opts.project ? opts.project + ' · ' : ''}${METHOD_LABELS[opts.method] ?? '手动'}出库`,
          ref,
          project,
          actor,
          note: clampText(opts.note, 1000, true),
          ...(opts.sourceFile ? { sourceFile: clampText(opts.sourceFile, 160) } : {}),
          createdAt: nowIso,
          ...(isDemo ? { isDemo: true } : {})
        };
        const itemMap = new Map(items.map((i) => [i.id, i]));
        const touched = new Map<string, Item>();
        const newMovements: Movement[] = [];

        for (const line of plan.lines) {
          for (const alloc of line.allocations) {
            const current = touched.get(alloc.itemId) ?? itemMap.get(alloc.itemId);
            if (!current) throw new Error('出库失败：库存条目不存在，请刷新后重试');
            if (current.deletedAt) throw new Error(`出库失败：物料 ${itemLabel(current)} 已归档`);
            const sc = applyStockCost(current.stock, current.unitCost, -alloc.qty, current.unitCost);
            const updated: Item = { ...current, stock: sc.stock, unitCost: sc.unitCost };
            touched.set(alloc.itemId, updated);
            newMovements.push({
              id: uid('mv'),
              operationId: opId,
              itemId: alloc.itemId,
              itemLabel: itemLabel(current),
              itemMeta: itemMeta(current),
              type: 'out',
              delta: -alloc.qty,
              unitCost: current.unitCost,
              project,
              createdAt: nowIso,
              actor,
              note: clampText(line.requirement.note, 500, true) || clampText(opts.note, 500, true),
              source: opts.method,
              ...(isDemo ? { isDemo: true } : {})
            });
          }
        }
        if (newMovements.length === 0) throw new Error('没有可出库的明细');
        await this.db.items.bulkPut(Array.from(touched.values()));
        await this.db.movements.bulkAdd(newMovements);
        await this.db.operations.add(operation);
        return { operation, lines: plan.lines, totalCost: plan.totalCost };
      });
    });
    this.emitChange();
    return result;
  }

  /* ------------------------------ 盘点调整 ------------------------------ */

  async adjustStock(itemId: string, newStock: number, opts: AdjustOptions): Promise<AdjustResult> {
    if (!Number.isFinite(newStock) || !Number.isInteger(newStock) || newStock < 0) {
      throw new Error('盘点数量必须为非负整数');
    }
    const result = await this.runExclusive(async () => {
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, async () => {
        const current = await this.db.items.get(itemId);
        if (!current) throw new Error('库存条目不存在');
        if (current.deletedAt) throw new Error('已归档的物料不能调整库存，请先恢复');
        const isDemo = Boolean(opts.isDemo);
        if (Boolean(current.isDemo) !== isDemo) {
          throw new Error(
            current.isDemo
              ? '演示物料不能执行真实盘点调整，请先清除演示数据或使用演示操作'
              : '演示盘点只能调整演示物料'
          );
        }
        const delta = newStock - current.stock;
        if (delta === 0) throw new Error('盘点数量与当前库存一致，无需调整');
        const { iso: nowIso } = parseIsoOrNow(opts.createdAt);
        const actor = clampText(opts.actor, 30) || '我';
        const sc = applyStockCost(current.stock, current.unitCost, delta, current.unitCost);
        const updated: Item = { ...current, stock: sc.stock, unitCost: sc.unitCost };
        const opId = uid('op');
        const operation: Operation = {
          id: opId,
          kind: 'adjust',
          method: 'count',
          title: clampText(opts.title, 120) || `库存盘点 · ${current.mpn}`,
          ref: shortCode(opId),
          project: '',
          actor,
          note: clampText(opts.note, 1000, true) || `盘点调整 ${current.stock} → ${newStock}`,
          createdAt: nowIso,
          ...(isDemo ? { isDemo: true } : {})
        };
        const movement: Movement = {
          id: uid('mv'),
          operationId: opId,
          itemId,
          itemLabel: itemLabel(current),
          itemMeta: itemMeta(current),
          type: 'adjust',
          delta,
          stockTarget: newStock,
          unitCost: current.unitCost,
          project: '',
          createdAt: nowIso,
          actor,
          note: clampText(opts.note, 500, true) || `盘点：${current.stock} → ${newStock}`,
          source: 'count',
          ...(isDemo ? { isDemo: true } : {})
        };
        await this.db.items.put(updated);
        await this.db.movements.add(movement);
        await this.db.operations.add(operation);
        return { operation, item: updated, delta };
      });
    });
    this.emitChange();
    return result;
  }

  /* ------------------------------ 编辑、归档、恢复 ------------------------------ */

  async updateItem(itemId: string, patch: UpdateItemPatch, opts: { createdAt?: string } = {}): Promise<Item> {
    const result = await this.runExclusive(async () => {
      const clock = await this.loadClock();
      const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
      return this.db.transaction('rw', this.db.items, this.db.meta, async () => {
        const existing = await this.db.items.get(itemId);
        if (!existing) throw new Error('库存条目不存在');
        if (existing.deletedAt) throw new Error('已归档的物料不能编辑，请先恢复');
        const candidate: Item = { ...existing };
        if (patch.lcscCode !== undefined) candidate.lcscCode = normCode(patch.lcscCode);
        if (patch.mpn !== undefined) candidate.mpn = normMpn(patch.mpn);
        if (patch.brand !== undefined) candidate.brand = clampText(patch.brand, 80);
        if (patch.pkg !== undefined) candidate.pkg = clampText(patch.pkg, 80);
        if (patch.category !== undefined) candidate.category = normalizeCategory(patch.category);
        if (patch.description !== undefined) candidate.description = clampText(patch.description, 500);
        if (patch.params !== undefined) candidate.params = cleanParams(patch.params);
        if (patch.datasheetUrl !== undefined) {
          if (cleanLine(patch.datasheetUrl) && !safeUrl(patch.datasheetUrl)) throw new Error('数据手册链接需以 http:// 或 https:// 开头');
          candidate.datasheetUrl = safeUrl(patch.datasheetUrl);
        }
        if (patch.productUrl !== undefined) {
          if (cleanLine(patch.productUrl) && !safeUrl(patch.productUrl)) throw new Error('商品链接需以 http:// 或 https:// 开头');
          candidate.productUrl = safeUrl(patch.productUrl);
        }
        if (patch.imageUrl !== undefined) {
          if (cleanLine(patch.imageUrl) && !safeUrl(patch.imageUrl)) throw new Error('图片链接需以 http:// 或 https:// 开头');
          candidate.imageUrl = safeUrl(patch.imageUrl);
        }
        if (patch.iconMode !== undefined) candidate.iconMode = patch.iconMode === 'builtin' ? 'builtin' : 'auto';
        if (patch.supplier !== undefined) candidate.supplier = clampText(patch.supplier, 60);
        if (patch.location !== undefined) candidate.location = clampText(patch.location, 40) || existing.location;
        if (patch.batch !== undefined) candidate.batch = clampText(patch.batch, 80);
        if (patch.minStock !== undefined) candidate.minStock = safeNonNegInt(patch.minStock, existing.minStock);
        if (patch.moq !== undefined) candidate.moq = safeNonNegInt(patch.moq, existing.moq);
        if (patch.notes !== undefined) candidate.notes = clampText(patch.notes, 2000, true);
        if (!candidate.mpn && !candidate.lcscCode) throw new Error('型号与立创编号至少填写一项');
        if (!candidate.category) candidate.category = inferCategory({ description: candidate.description, mpn: candidate.mpn, pkg: candidate.pkg });
        if (candidate.lcscCode && !candidate.mpn) candidate.mpn = candidate.lcscCode;

        const others = (await this.db.items.toArray()).filter((i) => i.id !== itemId);
        const collision = findExistingItem(others, {
          lcscCode: candidate.lcscCode,
          mpn: candidate.mpn,
          location: candidate.location,
          batch: candidate.batch
        });
        if (collision) {
          throw new Error(
            `已存在相同物料、库位与批次的库存条目（${collision.location}${collision.batch ? ' / ' + collision.batch : ''}），请直接修改该条目`
          );
        }
        if (metadataEquals(existing, candidate)) return existing;
        const updated: Item = { ...candidate, lww: clock.tick(nowMs), updatedAt: nowIso };
        await this.db.items.put(updated);
        await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        return updated;
      });
    });
    this.emitChange();
    return result;
  }

  /**
   * 批量补全物料元数据（立创信息补全专用）：
   * 仅更新描述性字段与参数，不修改标识字段、库位、批次、库存数量或单价；
   * 全部变更在同一事务内落库并只触发一次刷新 / 自动同步。
   */
  async updateItemMetadataBatch(
    updates: MetadataBatchUpdate[],
    opts: { createdAt?: string } = {}
  ): Promise<{ updated: number; unchanged: number; items: Item[] }> {
    if (updates.length === 0) return { updated: 0, unchanged: 0, items: [] };
    const result = await this.runExclusive(async () => {
      const clock = await this.loadClock();
      const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
      return this.db.transaction('rw', this.db.items, this.db.meta, async () => {
        const all = await this.db.items.toArray();
        const byId = new Map(all.map((item) => [item.id, item]));
        const touched = new Map<string, Item>();
        let updated = 0;
        let unchanged = 0;
        let clockTouched = false;
        const tick = (): string => {
          clockTouched = true;
          return clock.tick(nowMs);
        };
        for (const update of updates) {
          const existing = byId.get(update.itemId);
          if (!existing || existing.deletedAt) {
            unchanged += 1;
            continue;
          }
          if (
            update.expectedLcscCode !== undefined &&
            normCode(existing.lcscCode) !== normCode(update.expectedLcscCode)
          ) {
            // 查询期间用户已改编号：旧编号的资料响应不得覆盖当前条目的手填字段。
            unchanged += 1;
            continue;
          }
          const patch = update.patch;
          const candidate: Item = { ...existing };
          const base = update.base;
          const unchangedFromBase = (key: keyof MetadataBatchPatch): boolean =>
            !base || stableStringify(existing[key]) === stableStringify(base[key]);
          if (patch.brand !== undefined && unchangedFromBase('brand')) candidate.brand = clampText(patch.brand, 80);
          if (patch.pkg !== undefined && unchangedFromBase('pkg')) candidate.pkg = clampText(patch.pkg, 80);
          if (patch.category !== undefined && unchangedFromBase('category')) {
            candidate.category = normalizeCategory(patch.category);
          }
          if (patch.description !== undefined && unchangedFromBase('description')) {
            candidate.description = clampText(patch.description, 500);
          }
          if (patch.params !== undefined && unchangedFromBase('params')) candidate.params = cleanParams(patch.params);
          if (patch.datasheetUrl !== undefined && unchangedFromBase('datasheetUrl')) {
            if (cleanLine(patch.datasheetUrl) && !safeUrl(patch.datasheetUrl)) {
              throw new Error('数据手册链接需以 http:// 或 https:// 开头');
            }
            candidate.datasheetUrl = safeUrl(patch.datasheetUrl);
          }
          if (patch.productUrl !== undefined && unchangedFromBase('productUrl')) {
            if (cleanLine(patch.productUrl) && !safeUrl(patch.productUrl)) {
              throw new Error('商品链接需以 http:// 或 https:// 开头');
            }
            candidate.productUrl = safeUrl(patch.productUrl);
          }
          if (patch.imageUrl !== undefined && unchangedFromBase('imageUrl')) {
            if (cleanLine(patch.imageUrl) && !safeUrl(patch.imageUrl)) {
              throw new Error('图片链接需以 http:// 或 https:// 开头');
            }
            candidate.imageUrl = safeUrl(patch.imageUrl);
          }
          if (patch.supplier !== undefined && unchangedFromBase('supplier')) {
            candidate.supplier = clampText(patch.supplier, 60);
          }
          if (patch.notes !== undefined && unchangedFromBase('notes')) {
            candidate.notes = clampText(patch.notes, 2000, true);
          }
          if (!candidate.category) {
            candidate.category = inferCategory({
              description: candidate.description,
              mpn: candidate.mpn,
              pkg: candidate.pkg
            });
          }
          if (metadataEquals(existing, candidate)) {
            unchanged += 1;
            continue;
          }
          candidate.lww = tick();
          candidate.updatedAt = nowIso;
          byId.set(candidate.id, candidate);
          touched.set(candidate.id, candidate);
          updated += 1;
        }
        if (touched.size > 0) await this.db.items.bulkPut(Array.from(touched.values()));
        if (clockTouched) {
          await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        }
        return { updated, unchanged, items: Array.from(touched.values()) };
      });
    });
    if (result.updated > 0) this.emitChange();
    return result;
  }

  /**
   * 按立创阶梯价补全“零价格”物料的移动均价。
   * - 已有非 0 单价（含并发后变为非 0）的条目一律跳过，不覆盖；
   * - 以 delta = 0 的成本调整流水记录，不改变库存数量；同步时由流水重放得到一致成本；
   * - 同一批变更汇总为一张可撤销的调整单，撤销后恢复补全前成本。
   */
  async applyCostBasisUpdates(
    updates: CostBasisUpdate[],
    opts: { actor: string; note?: string; createdAt?: string }
  ): Promise<CostBasisBatchResult> {
    if (updates.length === 0) return { updated: 0, skipped: 0, operation: null, movements: [] };
    const result = await this.runExclusive(async () => {
      const { iso: nowIso } = parseIsoOrNow(opts.createdAt);
      const actor = clampText(opts.actor, 30) || '我';
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, async () => {
        const all = await this.db.items.toArray();
        const byId = new Map(all.map((item) => [item.id, item]));
        const touched = new Map<string, Item>();
        const movements: Movement[] = [];
        const opId = uid('op');
        let skipped = 0;
        for (const update of updates) {
          const existing = byId.get(update.itemId);
          if (!existing || existing.deletedAt) {
            skipped += 1;
            continue;
          }
          if (
            update.expectedLcscCode !== undefined &&
            normCode(existing.lcscCode) !== normCode(update.expectedLcscCode)
          ) {
            // 价格查询结果属于旧编号，编号已变更时丢弃，避免写入旧价格。
            skipped += 1;
            continue;
          }
          const resolvedPrice = update.pricing
            ? priceForQuantity(update.pricing, Math.max(1, Math.floor(existing.stock)))
            : update.unitCost;
          const rounded = Number.isFinite(resolvedPrice) ? roundCost(resolvedPrice) : 0;
          if (rounded <= 0 || existing.unitCost !== 0) {
            skipped += 1;
            continue;
          }
          const changed: Item = { ...existing, unitCost: rounded };
          byId.set(changed.id, changed);
          touched.set(changed.id, changed);
          movements.push({
            id: uid('mv'),
            operationId: opId,
            itemId: changed.id,
            itemLabel: itemLabel(changed),
            itemMeta: itemMeta(changed),
            type: 'adjust',
            delta: 0,
            unitCost: rounded,
            costBefore: existing.unitCost,
            project: '',
            createdAt: nowIso,
            actor,
            note: `补全立创阶梯价：原移动均价 ¥${existing.unitCost.toFixed(4)} → ¥${rounded.toFixed(4)}`,
            source: 'import'
          });
        }
        let operation: Operation | null = null;
        if (movements.length > 0) {
          operation = {
            id: opId,
            kind: 'adjust',
            method: 'import',
            title: '立创价格补全',
            ref: '',
            project: '',
            actor,
            note:
              clampText(opts.note, 1000, true) ||
              `为 ${movements.length} 个零价格条目补全立创阶梯价；已有非 0 单价未修改`,
            createdAt: nowIso
          };
          await this.db.items.bulkPut(Array.from(touched.values()));
          await this.db.movements.bulkAdd(movements);
          await this.db.operations.add(operation);
        }
        return { updated: movements.length, skipped, operation, movements };
      });
    });
    if (result.updated > 0) this.emitChange();
    return result;
  }

  async archiveItem(itemId: string): Promise<Item> {
    const result = await this.runExclusive(async () => {
      const clock = await this.loadClock();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      return this.db.transaction('rw', this.db.items, this.db.meta, async () => {
        const existing = await this.db.items.get(itemId);
        if (!existing) throw new Error('库存条目不存在');
        if (existing.deletedAt) return existing;
        if (existing.stock !== 0) throw new Error('仍有库存，无法归档。请先出库或盘点调整为 0');
        const updated: Item = { ...existing, deletedAt: nowIso, updatedAt: nowIso, lww: clock.tick(nowMs) };
        await this.db.items.put(updated);
        await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        return updated;
      });
    });
    this.emitChange();
    return result;
  }

  async restoreItem(itemId: string): Promise<Item> {
    const result = await this.runExclusive(async () => {
      const clock = await this.loadClock();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      return this.db.transaction('rw', this.db.items, this.db.meta, async () => {
        const existing = await this.db.items.get(itemId);
        if (!existing) throw new Error('库存条目不存在');
        if (!existing.deletedAt) return existing;
        const others = (await this.db.items.toArray()).filter((i) => i.id !== itemId && !i.deletedAt);
        const collision = findExistingItem(others, {
          lcscCode: existing.lcscCode,
          mpn: existing.mpn,
          location: existing.location,
          batch: existing.batch
        });
        if (collision) throw new Error('恢复失败：已存在相同物料、库位与批次的有效库存条目，请先调整库位或删除重复项');
        const updated: Item = { ...existing, deletedAt: null, updatedAt: nowIso, lww: clock.tick(nowMs) };
        await this.db.items.put(updated);
        await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        return updated;
      });
    });
    this.emitChange();
    return result;
  }

  /* ------------------------------ 撤销冲正 ------------------------------ */

  /**
   * 冲正一张单据：不修改原单据，而是追加一张相反方向的冲正单。
   * - 冲正入库单：需要对应库存仍足够扣回，否则拒绝并说明。
   * - 冲正出库单/盘点单：按原成本加回库存，成本按移动加权平均重新计算。
   * - 冲正单本身不可再次撤销；每张单据最多撤销一次。
   */
  async undoOperation(operationId: string, opts: UndoOptions): Promise<UndoResult> {
    const result = await this.runExclusive(async () => {
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, async () => {
        const original = await this.db.operations.get(operationId);
        if (!original) throw new Error('原单据不存在');
        if (original.kind === 'reversal') throw new Error('冲正单不能再次撤销');
        const operations = await this.db.operations.toArray();
        if (operations.some((o) => o.reversesOperationId === operationId)) {
          throw new Error('该单据已撤销，请勿重复操作');
        }
        // 冲正单 / 冲正流水使用由原单据与原流水推导出的确定性 ID：
        // 两台设备在同步前分别撤销同一张单据时会生成相同 ID，合并时按 ID 并集去重，不会重复回补库存。
        const newOpId = deterministicReversalOperationId(operationId);
        if (operations.some((o) => o.id === newOpId)) {
          throw new Error('该单据已撤销，请勿重复操作');
        }
        const originalIsDemo = Boolean(original.isDemo);
        const origMovements = (await this.db.movements.where('operationId').equals(operationId).toArray()).sort(
          (a, b) => textOf(a.createdAt).localeCompare(textOf(b.createdAt)) || textOf(a.id).localeCompare(textOf(b.id))
        );
        if (origMovements.length === 0) throw new Error('原单据没有库存流水，无法撤销');

        const allItems = await this.db.items.toArray();
        const originalItems = new Map(allItems.map((i) => [i.id, i]));
        const working = new Map<string, Item>();
        for (const m of origMovements) {
          if (working.has(m.itemId)) continue;
          const item = originalItems.get(m.itemId);
          if (!item) throw new Error('无法撤销：原单据关联的库存条目已不存在');
          if (item.deletedAt) throw new Error(`无法撤销：物料 ${itemLabel(item)} 已归档，请先恢复后再撤销`);
          if (Boolean(item.isDemo) !== originalIsDemo) {
            throw new Error('无法撤销：单据与库存条目的演示/真实归属不一致，请先核对演示数据');
          }
          working.set(m.itemId, { ...item });
        }

        const { iso: nowIso } = parseIsoOrNow(opts.createdAt);
        const actor = clampText(opts.actor, 30) || '我';
        const reverseMovements: Movement[] = [];

        const reversalIdFor = (movementId: string): string =>
          deterministicReversalMovementId(original.id, movementId);

        for (const m of origMovements) {
          const current = working.get(m.itemId)!;
          if (m.delta === 0) {
            // 成本补全流水不涉及库存数量，冲正时恢复补全前的移动均价。
            const restoreCost =
              typeof m.costBefore === 'number' && Number.isFinite(m.costBefore)
                ? Math.max(0, m.costBefore)
                : current.unitCost;
            const restored: Item = { ...current, unitCost: restoreCost };
            working.set(m.itemId, restored);
            reverseMovements.push({
              id: reversalIdFor(m.id),
              operationId: newOpId,
              itemId: m.itemId,
              itemLabel: itemLabel(restored),
              itemMeta: itemMeta(restored),
              type: 'adjust',
              delta: 0,
              unitCost: restoreCost,
              costBefore: current.unitCost,
              project: original.project,
              createdAt: nowIso,
              actor,
              note: `冲正：${original.title}`,
              source: 'system',
              isReversal: true,
              reversesOperationId: original.id,
              ...(original.isDemo || m.isDemo ? { isDemo: true } : {})
            });
            continue;
          }
          const revDelta = -m.delta;
          if (current.stock + revDelta < 0) {
            throw new Error(
              `无法撤销：“${itemLabel(current)}”剩余库存不足（需扣回 ${-revDelta}，当前仅 ${current.stock}）。请先处理已消耗的库存或调整后再试`
            );
          }
          const sc = applyStockCost(current.stock, current.unitCost, revDelta, m.unitCost);
          const updated: Item = { ...current, stock: sc.stock, unitCost: sc.unitCost };
          working.set(m.itemId, updated);
          reverseMovements.push({
            id: reversalIdFor(m.id),
            operationId: newOpId,
            itemId: m.itemId,
            itemLabel: itemLabel(updated),
            itemMeta: itemMeta(updated),
            type: revDelta >= 0 ? 'in' : 'out',
            delta: revDelta,
            unitCost: m.unitCost,
            project: original.project,
            createdAt: nowIso,
            actor,
            note: `冲正：${original.title}`,
            source: 'system',
            isReversal: true,
            reversesOperationId: original.id,
            ...(original.isDemo || m.isDemo ? { isDemo: true } : {})
          });
        }

        // 盘点与成本补价的冲正不是简单的数量/成本加减：重放时需把原流水与冲正成对移出历史，
        // 才能让盘点恢复上一张有效盘点、补价撤销移除其对后续采购成本基础的影响。
        const needsHistoryReplay = origMovements.some(
          (m) =>
            m.delta === 0 ||
            typeof m.stockTarget === 'number' ||
            m.source === 'count' ||
            (m.source === 'import' && /盘点/.test(m.note))
        );
        if (needsHistoryReplay) {
          const touchedIds = new Set(reverseMovements.map((m) => m.itemId));
          for (const itemId of touchedIds) {
            const existingMovements = await this.db.movements.where('itemId').equals(itemId).toArray();
            const nextMovements = [...existingMovements, ...reverseMovements.filter((m) => m.itemId === itemId)];
            const replay = replayStockCost(nextMovements);
            const current = working.get(itemId);
            if (!current) continue;
            working.set(itemId, { ...current, stock: replay.stock, unitCost: replay.unitCost });
          }
        }

        const operation: Operation = {
          id: newOpId,
          kind: 'reversal',
          method: 'undo',
          title: `撤销 · ${original.title}`,
          ref: original.ref,
          project: original.project,
          actor,
          note: clampText(opts.note, 1000, true) || `冲正单据 ${shortCode(original.id)}`,
          createdAt: nowIso,
          reversesOperationId: original.id,
          ...(original.isDemo ? { isDemo: true } : {})
        };

        if (reverseMovements.length > 0) {
          const existingReverse = await this.db.movements.bulkGet(reverseMovements.map((m) => m.id));
          if (existingReverse.some((m) => m !== undefined)) {
            throw new Error('该单据的冲正流水已存在，请勿重复操作');
          }
        }
        await this.db.items.bulkPut(Array.from(working.values()));
        await this.db.movements.bulkAdd(reverseMovements);
        await this.db.operations.add(operation);
        return { operation, originalOperationId: original.id, reverseMovements };
      });
    });
    this.emitChange();
    return result;
  }

  /* ------------------------------ 盘点导入 / 元数据导入 ------------------------------ */

  /**
   * 盘点导入：已有条目按文件数量调整库存（差额写入调整流水），新条目直接建立并按文件数量入库。
   * 所有变化汇总为一张可撤销的调整/入库单；元数据按文件中的非空字段更新。
   */
  async stocktakeRows(rows: ParsedInventoryRow[], opts: ImportOptions): Promise<StocktakeResult> {
    const settings = await this.getSettings();
    const isDemo = Boolean(opts.isDemo);
    const seenTargets = new Map<string, number>();
    for (const row of rows) {
      if (row.qtyProvided === false) continue;
      const code = normCode(row.lcscCode);
      const mpn = normMpn(row.mpn);
      if (!code && !mpn) continue;
      const targetKey = JSON.stringify([
        isDemo,
        code ? `code:${code}` : `mpn:${mpn}`,
        cleanLine(row.location) || '默认库位',
        cleanLine(row.batch)
      ]);
      const previousRow = seenTargets.get(targetKey);
      if (previousRow !== undefined) {
        throw new Error(
          `盘点导入包含重复目标：第 ${previousRow} 行与第 ${row.rowNo} 行指向同一物料、库位与批次。请合并为一行后重试，避免覆盖顺序与撤销结果不确定`
        );
      }
      seenTargets.set(targetKey, row.rowNo);
    }
    const result = await this.runExclusive(async () => {
      const clock = await this.loadClock();
      const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
      const actor = clampText(opts.actor, 30) || '我';
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.meta, async () => {
        const workingItems = await this.db.items.toArray();
        const touched = new Map<string, Item>();
        const movements: Movement[] = [];
        const opId = uid('op');
        let clockTouched = false;
        const tick = (): string => {
          clockTouched = true;
          return clock.tick(nowMs);
        };
        let created = 0;
        let updated = 0;
        let adjusted = 0;
        let unchanged = 0;
        let skipped = 0;
        const messages: string[] = [];
        const resolvedTargetRows = new Map<string, number>();
        for (const row of rows) {
          if (row.qtyProvided === false) {
            // 缺列 / 空单元格与显式 0 不同：盘点覆盖模式绝不能把“未填写”当作实盘为 0。
            skipped++;
            messages.push(
              `第 ${row.rowNo} 行未填写库存数量，已跳过（盘点覆盖模式不会将空数量当作 0）`
            );
            continue;
          }
          const qty = Number(row.qty);
          if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty < 0) {
            skipped++;
            messages.push(`第 ${row.rowNo} 行库存数量无效，已跳过（应为非负整数）`);
            continue;
          }
          const code = normCode(row.lcscCode);
          const mpn = normMpn(row.mpn);
          if (!code && !mpn) {
            unchanged++;
            continue;
          }
          const minStockIn = Number.isFinite(row.minStock) ? Math.max(0, Math.round(row.minStock)) : 0;
          const moqIn = Number.isFinite(row.moq) ? Math.max(0, Math.round(row.moq)) : 0;
          const rowUnitCost = Number.isFinite(row.unitCost) ? roundCost(Math.max(0, row.unitCost)) : 0;
          const matches = matchExistingItems(
            workingItems.filter((i) => Boolean(i.isDemo) === isDemo),
            {
              lcscCode: code,
              mpn,
              location: row.location,
              batch: row.batch
            }
          );
          const candidates = new Map<string, Item>();
          for (const item of [...matches.byCode, ...matches.byMpn]) candidates.set(item.id, item);
          if (candidates.size > 1) {
            skipped++;
            messages.push(
              `第 ${row.rowNo} 行匹配到多条库存（${Array.from(candidates.values())
                .map((item) => `${item.mpn || item.lcscCode}`)
                .join('、')}），无法唯一确定盘点目标，已跳过；请先合并重复条目或补充库位、批次后重试`
            );
            continue;
          }
          const existing = matches.byCode[0] ?? matches.byMpn[0];
          if (existing) {
            const previousRow = resolvedTargetRows.get(existing.id);
            if (previousRow !== undefined) {
              throw new Error(
                `盘点导入包含重复目标：第 ${previousRow} 行与第 ${row.rowNo} 行最终指向同一库存条目（${existing.mpn || existing.lcscCode}，库位 ${existing.location}${existing.batch ? '，批次 ' + existing.batch : ''}）。请合并为一行后重试，避免覆盖顺序与撤销结果不确定`
              );
            }
            resolvedTargetRows.set(existing.id, row.rowNo);
            const candidate: Item = { ...existing };
            let metaChanged = false;
            const setText = (key: 'brand' | 'pkg' | 'description' | 'supplier' | 'notes', value: string, max: number, multiline = false) => {
              const v = clampText(value, max, multiline);
              if (v && candidate[key] !== v) {
                candidate[key] = v;
                metaChanged = true;
              }
            };
            if (code && candidate.lcscCode !== code) {
              candidate.lcscCode = code;
              metaChanged = true;
            }
            if (mpn && candidate.mpn !== mpn) {
              candidate.mpn = mpn;
              metaChanged = true;
            }
            setText('brand', row.brand, 80);
            setText('pkg', row.pkg, 80);
            const nextCategory = mergeCategory(candidate.category, row.category);
            if (nextCategory && candidate.category !== nextCategory) {
              candidate.category = nextCategory;
              metaChanged = true;
            }
            setText('description', row.description, 500);
            setText('supplier', row.supplier, 60);
            setText('notes', row.notes, 2000, true);
            const ds = safeUrl(row.datasheetUrl);
            if (ds && candidate.datasheetUrl !== ds) {
              candidate.datasheetUrl = ds;
              metaChanged = true;
            }
            const pu = safeUrl(row.productUrl);
            if (pu && candidate.productUrl !== pu) {
              candidate.productUrl = pu;
              metaChanged = true;
            }
            const img = safeUrl(row.imageUrl);
            if (img && candidate.imageUrl !== img) {
              candidate.imageUrl = img;
              metaChanged = true;
            }
            const incomingParams = cleanParams(row.params);
            const mergedParams = { ...incomingParams, ...(candidate.params ?? {}) };
            if (
              Object.keys(incomingParams).length > 0 &&
              stableStringify(candidate.params ?? {}) !== stableStringify(mergedParams)
            ) {
              candidate.params = mergedParams;
              metaChanged = true;
            }
            if (!candidate.category) {
              candidate.category = inferCategory({ description: candidate.description, mpn: candidate.mpn, pkg: candidate.pkg });
              metaChanged = true;
            }
            if (minStockIn > 0 && candidate.minStock !== minStockIn) {
              candidate.minStock = minStockIn;
              metaChanged = true;
            }
            if (moqIn > 0 && candidate.moq !== moqIn) {
              candidate.moq = moqIn;
              metaChanged = true;
            }
            const delta = qty - existing.stock;
            let current: Item = candidate;
            if (metaChanged) {
              current = { ...candidate, lww: tick(), updatedAt: nowIso };
              updated++;
            }
            if (delta !== 0) {
              const sc = applyStockCost(existing.stock, existing.unitCost, delta, existing.unitCost);
              current = { ...current, stock: sc.stock, unitCost: sc.unitCost };
              movements.push({
                id: uid('mv'),
                operationId: opId,
                itemId: existing.id,
                itemLabel: itemLabel(current),
                itemMeta: itemMeta(current),
                type: 'adjust',
                delta,
                stockTarget: qty,
                unitCost: existing.unitCost,
                project: '',
                createdAt: nowIso,
                actor,
                note: `盘点导入：${existing.stock} → ${qty}`,
                source: 'import',
                ...(isDemo ? { isDemo: true } : {})
              });
              adjusted++;
            }
            if (!metaChanged && delta === 0) {
              unchanged++;
              continue;
            }
            touched.set(current.id, current);
            const idx = workingItems.findIndex((i) => i.id === current.id);
            if (idx >= 0) workingItems[idx] = current;
          } else {
            created++;
            const initialMpn = mpn || code;
            const initialMinStock = minStockIn > 0 ? minStockIn : safeNonNegInt(settings.defaultMinStock, 0);
            const item: Item = {
              id: uid('item'),
              lcscCode: code,
              mpn: initialMpn,
              brand: clampText(row.brand, 80),
              pkg: clampText(row.pkg, 80),
              category: normalizeCategory(row.category) || inferCategory({ description: row.description, mpn: initialMpn, pkg: row.pkg }),
              description: clampText(row.description, 500),
              params: cleanParams(row.params),
              datasheetUrl: safeUrl(row.datasheetUrl),
              productUrl: safeUrl(row.productUrl),
              imageUrl: safeUrl(row.imageUrl),
              supplier: clampText(row.supplier, 60) || (code ? '立创商城' : ''),
              location: clampText(row.location, 40) || '默认库位',
              batch: clampText(row.batch, 80),
              stock: qty,
              minStock: initialMinStock,
              unitCost: rowUnitCost,
              moq: moqIn,
              notes: clampText(row.notes, 2000, true),
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: null,
              lww: tick(),
              ...(isDemo ? { isDemo: true } : {})
            };
            workingItems.push(item);
            resolvedTargetRows.set(item.id, row.rowNo);
            touched.set(item.id, item);
            if (qty > 0) {
              adjusted++;
              movements.push({
                id: uid('mv'),
                operationId: opId,
                itemId: item.id,
                itemLabel: itemLabel(item),
                itemMeta: itemMeta(item),
                type: 'in',
                delta: qty,
                unitCost: item.unitCost,
                project: '',
                createdAt: nowIso,
                actor,
                note: '盘点导入：新增物料',
                source: 'import',
                ...(isDemo ? { isDemo: true } : {})
              });
            }
          }
        }

        let operation: Operation | null = null;
        if (movements.length > 0) {
          operation = {
            id: opId,
            kind: 'adjust',
            method: 'import',
            title: `盘点导入${opts.sourceFile ? ' · ' + opts.sourceFile : ''}`,
            ref: opts.sourceFile || '',
            project: '',
            actor,
            note: clampText(opts.note, 1000, true) || '以表格数量覆盖现有库存并记录差额',
            ...(opts.sourceFile ? { sourceFile: clampText(opts.sourceFile, 160) } : {}),
            createdAt: nowIso,
            ...(isDemo ? { isDemo: true } : {})
          };
        }
        if (touched.size > 0) await this.db.items.bulkPut(Array.from(touched.values()));
        if (movements.length > 0) await this.db.movements.bulkAdd(movements);
        if (operation) await this.db.operations.add(operation);
        if (clockTouched) await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        return {
          operation,
          created,
          updated,
          adjusted,
          unchanged,
          ...(skipped > 0 || messages.length > 0 ? { skipped, messages } : {})
        };
      });
    });
    if (result.created > 0 || result.updated > 0 || result.adjusted > 0) this.emitChange();
    return result;
  }

  /**
   * 仅导入/更新物料信息，不改变库存数量。已有条目只覆盖文件中非空的字段；
   * 零库存条目改价时会同时写入 delta:0 成本调整流水与可撤销的调整单，
   * 保证同步/合并按流水重放后均价不会被旧流水覆盖。
   */
  async upsertItemsMetadata(rows: ParsedInventoryRow[], opts: ImportOptions): Promise<MetadataImportResult> {
    const settings = await this.getSettings();
    const result = await this.runExclusive(async () => {
      const clock = await this.loadClock();
      const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.meta, () =>
        this.upsertItemsMetadataInTransaction(clock, nowIso, nowMs, rows, opts, settings.defaultMinStock)
      );
    });
    if (result.created > 0 || result.updated > 0) this.emitChange();
    return result;
  }

  /** 元数据导入核心逻辑：调用方必须已持有写锁并开启包含 items/movements/operations/meta 的事务。 */
  private async upsertItemsMetadataInTransaction(
    clock: HlcClock,
    nowIso: string,
    nowMs: number,
    rows: ParsedInventoryRow[],
    opts: ImportOptions,
    defaultMinStock: number
  ): Promise<MetadataImportResult> {
    {
        const actor = clampText(opts.actor, 30) || '我';
        const isDemo = Boolean(opts.isDemo);
        const workingItems = await this.db.items.toArray();
        const touched = new Map<string, Item>();
        const costChanges = new Map<string, { item: Item; before: number; after: number }>();
        let created = 0;
        let updated = 0;
        let unchanged = 0;
        let clockTouched = false;
        const tick = (): string => {
          clockTouched = true;
          return clock.tick(nowMs);
        };

        for (const row of rows) {
          const code = normCode(row.lcscCode);
          const mpn = normMpn(row.mpn);
          if (!code && !mpn) {
            unchanged++;
            continue;
          }
          const minStockIn = Number.isFinite(row.minStock) ? Math.max(0, Math.round(row.minStock)) : 0;
          const moqIn = Number.isFinite(row.moq) ? Math.max(0, Math.round(row.moq)) : 0;
          const rowUnitCost = Number.isFinite(row.unitCost) ? roundCost(row.unitCost) : 0;
          const existing = findExistingItem(
            workingItems.filter((i) => Boolean(i.isDemo) === isDemo),
            { lcscCode: code, mpn, location: row.location, batch: row.batch }
          );
          if (existing) {
            const candidate: Item = { ...existing };
            let changed = false;
            if (code && candidate.lcscCode !== code) {
              candidate.lcscCode = code;
              changed = true;
            }
            if (mpn && candidate.mpn !== mpn) {
              candidate.mpn = mpn;
              changed = true;
            }
            const assign = (key: 'brand' | 'pkg' | 'description' | 'supplier' | 'notes', value: string, max: number) => {
              const v = clampText(value, max, key === 'notes');
              if (v && candidate[key] !== v) {
                candidate[key] = v;
                changed = true;
              }
            };
            assign('brand', row.brand, 80);
            assign('pkg', row.pkg, 80);
            const nextCategory = mergeCategory(candidate.category, row.category);
            if (nextCategory && candidate.category !== nextCategory) {
              candidate.category = nextCategory;
              changed = true;
            }
            assign('description', row.description, 500);
            assign('supplier', row.supplier, 60);
            assign('notes', row.notes, 2000);
            const ds = safeUrl(row.datasheetUrl);
            if (ds && candidate.datasheetUrl !== ds) {
              candidate.datasheetUrl = ds;
              changed = true;
            }
            const pu = safeUrl(row.productUrl);
            if (pu && candidate.productUrl !== pu) {
              candidate.productUrl = pu;
              changed = true;
            }
            const img = safeUrl(row.imageUrl);
            if (img && candidate.imageUrl !== img) {
              candidate.imageUrl = img;
              changed = true;
            }
            const incomingParams = cleanParams(row.params);
            const mergedParams = { ...incomingParams, ...(candidate.params ?? {}) };
            if (
              Object.keys(incomingParams).length > 0 &&
              stableStringify(candidate.params ?? {}) !== stableStringify(mergedParams)
            ) {
              candidate.params = mergedParams;
              changed = true;
            }
            if (!candidate.category) {
              candidate.category = inferCategory({ description: candidate.description, mpn: candidate.mpn, pkg: candidate.pkg });
              changed = true;
            }
            if (candidate.mpn === '' && candidate.lcscCode) {
              candidate.mpn = candidate.lcscCode;
              changed = true;
            }
            if (minStockIn > 0 && candidate.minStock !== minStockIn) {
              candidate.minStock = minStockIn;
              changed = true;
            }
            if (moqIn > 0 && candidate.moq !== moqIn) {
              candidate.moq = moqIn;
              changed = true;
            }
            if (candidate.stock === 0 && rowUnitCost > 0 && candidate.unitCost !== rowUnitCost) {
              candidate.unitCost = rowUnitCost;
              changed = true;
            }
            if (!changed) {
              unchanged++;
              continue;
            }
            const next: Item = { ...candidate, lww: tick(), updatedAt: nowIso };
            updated++;
            touched.set(next.id, next);
            const pendingCost = costChanges.get(next.id);
            if (candidate.unitCost !== existing.unitCost || pendingCost) {
              costChanges.set(next.id, {
                item: next,
                before: pendingCost ? pendingCost.before : existing.unitCost,
                after: candidate.unitCost
              });
            }
            const idx = workingItems.findIndex((i) => i.id === next.id);
            if (idx >= 0) workingItems[idx] = next;
          } else {
            created++;
            const initialMpn = mpn || code;
            const item: Item = {
              id: uid('item'),
              lcscCode: code,
              mpn: initialMpn,
              brand: clampText(row.brand, 80),
              pkg: clampText(row.pkg, 80),
              category: normalizeCategory(row.category) || inferCategory({ description: row.description, mpn: initialMpn, pkg: row.pkg }),
              description: clampText(row.description, 500),
              params: cleanParams(row.params),
              datasheetUrl: safeUrl(row.datasheetUrl),
              productUrl: safeUrl(row.productUrl),
              imageUrl: safeUrl(row.imageUrl),
              supplier: clampText(row.supplier, 60) || (code ? '立创商城' : ''),
              location: clampText(row.location, 40) || '默认库位',
              batch: clampText(row.batch, 80),
              stock: 0,
              minStock: minStockIn > 0 ? minStockIn : safeNonNegInt(defaultMinStock, 0),
              unitCost: rowUnitCost,
              moq: moqIn,
              notes: clampText(row.notes, 2000, true),
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: null,
              lww: tick(),
              ...(isDemo ? { isDemo: true } : {})
            };
            workingItems.push(item);
            touched.set(item.id, item);
          }
        }
        let operation: Operation | null = null;
        const priceMovements: Movement[] = [];
        if (costChanges.size > 0) {
          const opId = uid('op');
          for (const [itemId, change] of costChanges) {
            if (change.after === change.before) continue;
            priceMovements.push({
              id: uid('mv'),
              operationId: opId,
              itemId,
              itemLabel: itemLabel(change.item),
              itemMeta: itemMeta(change.item),
              type: 'adjust',
              delta: 0,
              unitCost: change.after,
              costBefore: change.before,
              project: '',
              createdAt: nowIso,
              actor,
              note: `更新库存单价：原移动均价 ¥${change.before.toFixed(4)} → ¥${change.after.toFixed(4)}`,
              source: 'import',
              ...(isDemo ? { isDemo: true } : {})
            });
          }
          if (priceMovements.length > 0) {
            operation = {
              id: opId,
              kind: 'adjust',
              method: 'import',
              title: `库存单价更新${opts.sourceFile ? ' · ' + opts.sourceFile : ''}`,
              ref: clampText(opts.sourceFile ?? '', 80),
              project: '',
              actor,
              note:
                clampText(opts.note, 1000, true) ||
                `为零库存条目更新库存单价，共 ${priceMovements.length} 条；不改变库存数量`,
              ...(opts.sourceFile ? { sourceFile: clampText(opts.sourceFile, 160) } : {}),
              createdAt: nowIso,
              ...(isDemo ? { isDemo: true } : {})
            };
          }
        }
        if (touched.size > 0) await this.db.items.bulkPut(Array.from(touched.values()));
        if (priceMovements.length > 0) await this.db.movements.bulkAdd(priceMovements);
        if (operation) await this.db.operations.add(operation);
        if (clockTouched) await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        return { created, updated, unchanged, ...(operation ? { operation } : {}) };
    }
  }

  async importRows(rows: ParsedInventoryRow[], mode: ImportMode, opts: ImportOptions): Promise<ImportSummary> {
    if (mode === 'stocktake') {
      const res = await this.stocktakeRows(rows, opts);
      return {
        ...res,
        metadataOperation: null,
        skipped: res.skipped ?? 0,
        messages: res.messages ?? []
      };
    }
    if (mode === 'metadata') {
      const meta = await this.upsertItemsMetadata(rows, opts);
      const { operation: metadataOperation, ...counts } = meta;
      return {
        operation: null,
        metadataOperation: metadataOperation ?? null,
        ...counts,
        adjusted: 0,
        skipped: 0,
        messages: []
      };
    }
    const settings = await this.getSettings();
    const stockRows = rows.filter((r) => r.qty > 0);
    const metaRows = rows.filter((r) => r.qty === 0);
    if (stockRows.length === 0 && metaRows.length === 0) {
      return {
        operation: null,
        metadataOperation: null,
        created: 0,
        updated: 0,
        adjusted: 0,
        unchanged: 0,
        skipped: 0,
        messages: []
      };
    }
    const inputs: InboundInput[] = stockRows.map((r) => ({
      lcscCode: r.lcscCode,
      mpn: r.mpn || r.lcscCode,
      brand: r.brand,
      pkg: r.pkg,
      category: r.category,
      description: r.description,
      params: r.params,
      datasheetUrl: r.datasheetUrl,
      productUrl: r.productUrl,
      imageUrl: r.imageUrl,
      supplier: r.supplier,
      location: r.location,
      batch: r.batch,
      qty: r.qty,
      unitCost: r.unitCost,
      minStock: r.minStock > 0 ? r.minStock : safeNonNegInt(settings.defaultMinStock, 0),
      moq: r.moq,
      notes: r.notes
    }));
    // 合并模式：入库（qty>0）与建档/补全（qty===0）必须在同一个 Dexie 事务内完成，
    // 任一阶段失败时整体回滚，避免“已入库但档案/成本只写了一半”的部分写入。
    const result = await this.runExclusive(async () => {
      const clock = await this.loadClock();
      const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.meta, async () => {
        const summary: ImportSummary = {
          operation: null,
          metadataOperation: null,
          created: 0,
          updated: 0,
          adjusted: 0,
          unchanged: 0,
          skipped: 0,
          messages: []
        };
        if (stockRows.length > 0) {
          const res = await this.inboundInTransaction(clock, nowIso, nowMs, inputs, {
            method: 'import',
            actor: opts.actor,
            title: `数据导入 · 合并入库${opts.sourceFile ? ' · ' + opts.sourceFile : ''}`,
            ref: opts.sourceFile || '',
            note: opts.note || '从表格合并入库',
            sourceFile: opts.sourceFile,
            createdAt: opts.createdAt,
            isDemo: opts.isDemo
          });
          summary.operation = res.operation;
          summary.created = res.results.filter((r) => r.created).length;
          summary.updated = res.results.filter((r) => !r.created).length;
          summary.adjusted = res.results.length;
          summary.skipped += res.skipped.length;
          for (const s of res.skipped) summary.messages.push(s.message);
        }
        if (metaRows.length > 0) {
          const meta = await this.upsertItemsMetadataInTransaction(
            clock,
            nowIso,
            nowMs,
            metaRows,
            opts,
            settings.defaultMinStock
          );
          summary.created += meta.created;
          summary.updated += meta.updated;
          summary.unchanged += meta.unchanged;
          if (meta.operation) summary.metadataOperation = meta.operation;
        }
        return summary;
      });
    });
    if (result.created > 0 || result.updated > 0 || result.adjusted > 0) this.emitChange();
    return result;
  }

  /* ------------------------------ 清理与备份恢复 ------------------------------ */

  private async assertLocalDataMutationAllowed(action: string): Promise<void> {
    const config = await this.getServerStorageConfig();
    if (config?.enabled) {
      throw new Error(
        `已启用团队服务器存储，不能在本机${action}。请先在「团队服务器」页退出服务器模式，或使用「从服务器重新载入本机缓存」。`
      );
    }
  }

  async clearDemoData(): Promise<{ items: number; movements: number; operations: number }> {
    const result = await this.runExclusive(async () => {
      await this.assertLocalDataMutationAllowed('清除演示数据');
      const clock = await this.loadClock();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.meta, async () => {
        const [allItems, allMovements, allOperations] = await Promise.all([
          this.db.items.toArray(),
          this.db.movements.toArray(),
          this.db.operations.toArray()
        ]);
        const demoMovements = allMovements.filter((m) => m.isDemo);
        const remainingMovements = allMovements.filter((m) => !m.isDemo);
        const remainingByItem = new Map<string, Movement[]>();
        for (const m of remainingMovements) {
          const list = remainingByItem.get(m.itemId);
          if (list) list.push(m);
          else remainingByItem.set(m.itemId, [m]);
        }
        const demoMovementCountByItem = new Map<string, number>();
        for (const m of demoMovements) {
          demoMovementCountByItem.set(m.itemId, (demoMovementCountByItem.get(m.itemId) ?? 0) + 1);
        }
        // 只删除演示单据；若历史脏数据中有真实流水挂在该演示单据下，保留单据以免真实流水失去归属。
        const realMovementOperationIds = new Set(remainingMovements.map((m) => m.operationId));
        const demoOperations = allOperations.filter((o) => o.isDemo && !realMovementOperationIds.has(o.id));

        const itemsToDelete: string[] = [];
        const itemsToUpdate: Item[] = [];
        for (const item of allItems) {
          const realMovements = remainingByItem.get(item.id) ?? [];
          const hadDemoMovements = demoMovementCountByItem.has(item.id);
          if (item.isDemo) {
            if (realMovements.length === 0) {
              // 纯演示条目（其流水均为演示流水）：随演示流水一起删除。
              itemsToDelete.push(item.id);
              continue;
            }
            // 历史脏数据：真实入库曾合并到演示条目。保留条目并转为真实条目，
            // 库存与成本仅按剩余的真实流水重放，随后删除全部演示流水。
            const replay = replayStockCost(realMovements);
            const next: Item = {
              ...item,
              stock: replay.stock,
              unitCost: replay.unitCost,
              updatedAt: nowIso,
              lww: clock.tick(nowMs)
            };
            delete next.isDemo;
            itemsToUpdate.push(next);
          } else if (hadDemoMovements) {
            // 历史脏数据：演示入库曾合并到真实条目。删除演示流水后按真实流水重算，
            // 不改动任何真实流水与单据。
            const replay = replayStockCost(realMovements);
            itemsToUpdate.push({
              ...item,
              stock: realMovements.length > 0 ? replay.stock : 0,
              unitCost: realMovements.length > 0 ? replay.unitCost : item.unitCost,
              updatedAt: nowIso,
              lww: clock.tick(nowMs)
            });
          }
        }

        if (itemsToDelete.length) await this.db.items.bulkDelete(itemsToDelete);
        if (itemsToUpdate.length) await this.db.items.bulkPut(itemsToUpdate);
        if (demoMovements.length) await this.db.movements.bulkDelete(demoMovements.map((m) => m.id));
        if (demoOperations.length) await this.db.operations.bulkDelete(demoOperations.map((o) => o.id));
        if (itemsToUpdate.length) {
          await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        }
        return {
          items: itemsToDelete.length,
          movements: demoMovements.length,
          operations: demoOperations.length
        };
      });
    });
    if (result.items > 0 || result.movements > 0 || result.operations > 0) this.emitChange();
    return result;
  }

  /** 清空本机的库存、流水、单据与设备记录；保留设置与同步绑定。注意：已同步到云端的记录会在下次同步时被拉回。 */
  async clearAllInventory(): Promise<void> {
    await this.runExclusive(async () => {
      await this.assertLocalDataMutationAllowed('清空库存数据');
      await this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.devices, this.db.meta, async () => {
        await this.db.items.clear();
        await this.db.movements.clear();
        await this.db.operations.clear();
        await this.db.devices.clear();
        await this.db.meta.delete(STORAGE_KEYS.itemAliases);
        await this.db.meta.delete(STORAGE_KEYS.suppressedMovementIds);
      });
      const s = await this.ensureSettingsRecord();
      const now = new Date().toISOString();
      await this.db.devices.put({ id: s.deviceId, name: s.deviceName, createdAt: now, lastSeenAt: now });
    });
    this.emitChange();
  }

  /**
   * 用完整备份替换本机库存、流水和单据。
   * 写入前先逐字段严格校验并规范化（ID/时间/数值/URL）；任何校验失败都会在清空现有数据之前抛出，
   * 现有库存、流水与单据保持不变。校验通过后通过流水重算库存与成本。
   */
  async restoreBackup(backup: BackupRestoreInput): Promise<{
    items: number;
    movements: number;
    operations: number;
  }> {
    const normalized = normalizeBackupData(backup);
    const result = await this.runExclusive(async () => {
      // 在真正持有写锁后复核团队模式：等待写锁期间可能已被另一请求启用团队连接。
      await this.assertLocalDataMutationAllowed('恢复备份');
      const clock = await this.loadClock();
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.devices, this.db.meta, async () => {
        // 完整备份代表已确认的完整状态：直接写回校验后的记录，不做跨端合并/流水重放，
        // 从而保留归档与后建条目的区分、历史单据归属和备份中的移动均价。
        await this.db.items.clear();
        await this.db.movements.clear();
        await this.db.operations.clear();
        if (normalized.items.length) await this.db.items.bulkPut(normalized.items);
        if (normalized.movements.length) await this.db.movements.bulkPut(normalized.movements);
        if (normalized.operations.length) await this.db.operations.bulkPut(normalized.operations);
        const itemIds = new Set(normalized.items.map((item) => item.id));
        const itemAliases: ItemAliasMap = {};
        for (const [oldId, targetId] of Object.entries(normalizeAliasMap(normalized.itemAliases))) {
          if (!itemIds.has(oldId) && itemIds.has(targetId)) itemAliases[oldId] = targetId;
        }
        if (Object.keys(itemAliases).length > 0) {
          await this.db.meta.put({ key: STORAGE_KEYS.itemAliases, value: itemAliases });
        } else {
          await this.db.meta.delete(STORAGE_KEYS.itemAliases);
        }
        const suppressed = normalized.suppressedMovementIds;
        if (suppressed.length > 0) {
          await this.db.meta.put({ key: STORAGE_KEYS.suppressedMovementIds, value: suppressed });
        } else {
          await this.db.meta.delete(STORAGE_KEYS.suppressedMovementIds);
        }
        for (const item of normalized.items) clock.observe(item.lww);
        await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        return {
          items: normalized.items.length,
          movements: normalized.movements.length,
          operations: normalized.operations.length
        };
      });
    });
    this.emitChange();
    return result;
  }
}

export function createRepository(
  db: LanStockDB = getDb(),
  lock: AsyncMutex = dataWriteMutex,
  options: InventoryRepositoryOptions = {}
): InventoryRepository {
  return new InventoryRepository(db, lock, options);
}

/** 前端默认单例；测试请使用 createRepository(createDb(uniqueName))。 */
export const repo = createRepository();
