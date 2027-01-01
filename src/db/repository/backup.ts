import type { HistoryCompaction, Item, Movement, Operation } from '@/types';
import { replayStockCost } from '@/lib/sync/merge';
import type { ItemAliasMap } from '@/lib/sync/aliases';
import { inferCategory, roundCost } from '@/lib/normalize';
import { normalizeCategory } from '@/lib/category';
import { clampText, cleanParams, safeNonNegInt, safeUrl } from './shared';

/* 完整备份的逐字段校验、链接清洗与库存缓存一致性验证。 */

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
  let naturalKeyHistory: Item['naturalKeyHistory'];
  if (raw.naturalKeyHistory !== undefined && raw.naturalKeyHistory !== null) {
    if (!Array.isArray(raw.naturalKeyHistory) || raw.naturalKeyHistory.length > 256) {
      backupError(`${where}的 naturalKeyHistory 必须为不超过 256 项的数组`);
    }
    const seen = new Set<string>();
    const spans: NonNullable<Item['naturalKeyHistory']> = [];
    raw.naturalKeyHistory.forEach((entry, spanIndex) => {
      if (!isPlainRecord(entry)) backupError(`${where}的 naturalKeyHistory[${spanIndex}] 不是有效对象`);
      const id = backupText(entry.id, `${where}的 naturalKeyHistory[${spanIndex}].id`, {
        required: true,
        max: 200
      });
      const spanCreatedAt = backupTime(entry.createdAt, `${where}的 naturalKeyHistory[${spanIndex}].createdAt`);
      const spanDeletedAt = backupOptionalTime(
        entry.deletedAt,
        `${where}的 naturalKeyHistory[${spanIndex}].deletedAt`
      );
      const key = `${id}\u0000${spanCreatedAt}\u0000${spanDeletedAt ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      spans.push({ id, createdAt: spanCreatedAt, deletedAt: spanDeletedAt });
    });
    if (spans.length > 0) naturalKeyHistory = spans;
  }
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
    ...(isDemo ? { isDemo: true } : {}),
    ...(naturalKeyHistory ? { naturalKeyHistory } : {})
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
  if (raw.isOpening !== undefined) backupBoolean(raw.isOpening, `${where}的 isOpening`);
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
    ...(raw.isOpening === true ? { isOpening: true } : {}),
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

export function normalizeBackupData(backup: unknown): {
  items: Item[];
  movements: Movement[];
  operations: Operation[];
  itemAliases: ItemAliasMap;
  suppressedMovementIds: string[];
  suppressedItemIds: string[];
  suppressedOperationIds: string[];
  sourceKeySuppressedMovementIds: string[];
  historyCompaction?: HistoryCompaction;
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
  const normalizeSuppressedIds = (raw: unknown, field: string, label: string): string[] => {
    const ids: string[] = [];
    if (raw === undefined || raw === null) return ids;
    if (!Array.isArray(raw)) backupError(`${field} 必须为数组`);
    const seen = new Set<string>();
    for (const rawId of raw) {
      if (typeof rawId !== 'string' || !rawId || rawId.length > 200) {
        backupError(`${field} 包含无效的${label} ID`);
      }
      if (!seen.has(rawId)) {
        seen.add(rawId);
        ids.push(rawId);
      }
    }
    return ids;
  };
  const suppressedItemIds = normalizeSuppressedIds(backup.suppressedItemIds, 'suppressedItemIds', '物料');
  const suppressedOperationIds = normalizeSuppressedIds(
    backup.suppressedOperationIds,
    'suppressedOperationIds',
    '单据'
  );
  const sourceKeySuppressedMovementIds = normalizeSuppressedIds(
    backup.sourceKeySuppressedMovementIds,
    'sourceKeySuppressedMovementIds',
    'sourceKey 去重流水'
  );
  let historyCompaction: HistoryCompaction | undefined;
  if (backup.historyCompaction !== undefined && backup.historyCompaction !== null) {
    const raw = backup.historyCompaction;
    if (!isPlainRecord(raw)) backupError('historyCompaction 必须为对象');
    const id = backupText(raw.id, 'historyCompaction.id', { required: true, max: 200 });
    const cutoffAt = backupTime(raw.cutoffAt, 'historyCompaction.cutoffAt');
    const compactedAt = backupTime(raw.compactedAt, 'historyCompaction.compactedAt');
    const openingOperationId = backupText(raw.openingOperationId, 'historyCompaction.openingOperationId', {
      required: true,
      max: 200
    });
    const compactedMovementCount = backupNumber(raw.compactedMovementCount, 'historyCompaction.compactedMovementCount');
    const openingMovementCount = backupNumber(raw.openingMovementCount, 'historyCompaction.openingMovementCount');
    if (!Number.isSafeInteger(compactedMovementCount) || compactedMovementCount < 0) {
      backupError('historyCompaction.compactedMovementCount 必须为非负整数');
    }
    if (!Number.isSafeInteger(openingMovementCount) || openingMovementCount < 0) {
      backupError('historyCompaction.openingMovementCount 必须为非负整数');
    }
    if (!Array.isArray(raw.lineage) || raw.lineage.length === 0 || raw.lineage.length > 100) {
      backupError('historyCompaction.lineage 必须为非空的压缩链路数组');
    }
    const lineage: string[] = [];
    const seenLineage = new Set<string>();
    for (const value of raw.lineage) {
      if (typeof value !== 'string' || !value || value.length > 200 || seenLineage.has(value)) {
        backupError('historyCompaction.lineage 包含无效或重复的压缩标识');
      }
      seenLineage.add(value);
      lineage.push(value);
    }
    if (lineage[lineage.length - 1] !== id) {
      backupError('historyCompaction.lineage 最后一项必须等于当前压缩 id');
    }
    if (!operationIds.has(openingOperationId)) {
      backupError('historyCompaction.openingOperationId 引用了不存在的期初结转单据');
    }
    const suppressedSet = new Set(suppressedMovementIds);
    const cutoffMs = Date.parse(cutoffAt);
    for (const movement of movements) {
      if (movement.isOpening && movement.operationId !== openingOperationId) {
        backupError(`流水 ${movement.id} 的期初结转单据与 historyCompaction 不一致`);
      }
      if (
        !movement.isOpening &&
        Date.parse(movement.createdAt) < cutoffMs &&
        !suppressedSet.has(movement.id)
      ) {
        backupError(`流水 ${movement.id} 早于结转时间但未被抑制，备份与压缩元数据不一致`);
      }
    }
    historyCompaction = {
      id,
      cutoffAt,
      compactedAt,
      openingOperationId,
      compactedMovementCount,
      openingMovementCount,
      lineage
    };
  }
  return {
    items,
    movements,
    operations,
    itemAliases,
    suppressedMovementIds,
    suppressedItemIds,
    suppressedOperationIds,
    sourceKeySuppressedMovementIds,
    historyCompaction
  };
}
