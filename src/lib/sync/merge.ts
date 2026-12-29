import type { DeviceInfo, Item, Movement, Operation, SyncData } from '@/types';
import { roundCost } from '@/lib/normalize';
import { shortHash } from '@/lib/utils';

export type MergeStats = {
  itemsAdded: number;
  itemsUpdated: number;
  itemsKeptLocal: number;
  movementsAdded: number;
  operationsAdded: number;
  devicesUpdated: number;
  corrections: number;
};

export type MergeResult = {
  merged: SyncData;
  stats: MergeStats;
};

export function emptyMergeStats(): MergeStats {
  return {
    itemsAdded: 0,
    itemsUpdated: 0,
    itemsKeptLocal: 0,
    movementsAdded: 0,
    operationsAdded: 0,
    devicesUpdated: 0,
    corrections: 0
  };
}

/** 确定性 JSON：对象键排序，用于同 id 冲突时的一致性选择。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

function compareIds<T extends { id: string }>(a: T, b: T): number {
  return a.id.localeCompare(b.id);
}

function unionAppendOnly<T extends { id: string }>(local: T[], remote: T[]): Map<string, T> {
  const map = new Map<string, T>();
  for (const row of local) map.set(row.id, row);
  for (const row of remote) {
    const cur = map.get(row.id);
    if (!cur) {
      map.set(row.id, row);
      continue;
    }
    const a = stableStringify(cur);
    const b = stableStringify(row);
    if (a !== b && b > a) map.set(row.id, row);
  }
  return map;
}

function mergeItems(local: Item[], remote: Item[]): Map<string, Item> {
  const map = new Map<string, Item>();
  for (const item of local) map.set(item.id, item);
  for (const r of remote) {
    const l = map.get(r.id);
    if (!l) {
      map.set(r.id, r);
      continue;
    }
    if (r.lww > l.lww) map.set(r.id, r);
    else if (r.lww === l.lww) {
      const a = stableStringify(l);
      const b = stableStringify(r);
      if (b > a) map.set(r.id, r);
    }
  }
  return map;
}

function mergeDevices(local: DeviceInfo[], remote: DeviceInfo[]): Map<string, DeviceInfo> {
  const map = new Map<string, DeviceInfo>();
  for (const d of local) map.set(d.id, d);
  for (const r of remote) {
    const l = map.get(r.id);
    if (!l) {
      map.set(r.id, r);
      continue;
    }
    if (r.lastSeenAt > l.lastSeenAt) map.set(r.id, r);
    else if (r.lastSeenAt === l.lastSeenAt && stableStringify(r) > stableStringify(l)) map.set(r.id, r);
  }
  return map;
}

/**
 * 按时间顺序重放流水，得到库存与移动加权平均成本（同步后的确定性口径）。
 * 允许因时钟偏差或合并顺序导致的中间负库存；最终负库存由校正单补平。
 */
export function replayStockCost(movements: Movement[]): { stock: number; unitCost: number; hasMovements: boolean } {
  const sorted = [...movements].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  let stock = 0;
  let cost = 0;
  for (const m of sorted) {
    if (m.delta > 0) {
      const prev = stock;
      const next = stock + m.delta;
      if (prev <= 0) cost = m.unitCost;
      else if (next > 0) cost = (prev * cost + m.delta * m.unitCost) / next;
      stock = next;
    } else if (m.delta < 0) {
      const qty = -m.delta;
      const next = stock - qty;
      if (stock > 0 && next > 0) {
        cost = Math.max(0, (stock * cost - qty * m.unitCost) / next);
      }
      stock = next;
    } else if (m.delta === 0) {
      // 零数量的成本补全流水：只调整移动均价（如立创价格补全），不改变库存。
      if (Number.isFinite(m.unitCost) && m.unitCost >= 0) cost = m.unitCost;
    }
  }
  return { stock, unitCost: roundCost(Math.max(0, cost)), hasMovements: sorted.length > 0 };
}

function toTimestamp(iso: string): number {
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : 0;
}

function itemSnapshotMeta(item: Item): Movement['itemMeta'] {
  return {
    mpn: item.mpn,
    lcscCode: item.lcscCode,
    pkg: item.pkg,
    location: item.location,
    batch: item.batch
  };
}

/**
 * 合并本地与远端同步数据：
 * - 流水、单据：按 id 取并集（append-only）。
 * - 物料元数据：按 HLC LWW 取较新版本。
 * - 库存/成本：由合并后的流水重放推导。
 * - 并发出库导致负库存时：两端基于相同并集生成同 id 的“同步冲突校正”调整单，
 *   自动补足差额，保证库存永不为负且可审计。
 */
export function mergeSyncData(local: SyncData, remote: SyncData): MergeResult {
  const localItems = new Map(local.items.map((i) => [i.id, i]));
  const remoteItems = new Map(remote.items.map((i) => [i.id, i]));
  const localMovements = new Map(local.movements.map((m) => [m.id, m]));
  const localOperations = new Map(local.operations.map((o) => [o.id, o]));
  const localDevices = new Map(local.devices.map((d) => [d.id, d]));

  const itemMap = mergeItems(local.items, remote.items);
  const operationMap = unionAppendOnly(local.operations, remote.operations);
  const movementMap = unionAppendOnly(local.movements, remote.movements);
  const deviceMap = mergeDevices(local.devices, remote.devices);

  const stats = emptyMergeStats();

  // 1) 找到合并后库存为负的物料，生成确定性校正单
  const byItem = new Map<string, Movement[]>();
  for (const m of movementMap.values()) {
    const list = byItem.get(m.itemId);
    if (list) list.push(m);
    else byItem.set(m.itemId, [m]);
  }
  const sortedItems = Array.from(itemMap.values()).sort(compareIds);
  for (const item of sortedItems) {
    const list = byItem.get(item.id);
    if (!list || list.length === 0) continue;
    const balance = list.reduce((acc, m) => acc + m.delta, 0);
    if (balance >= 0) continue;

    const fixQty = -balance;
    const sortedIds = list.map((m) => m.id).sort();
    const basis = `${item.id}|${sortedIds.join(',')}|${balance}|lanstock-sync-fix`;
    const suffix = shortHash(basis) + shortHash(basis + '|v2').slice(0, 4);
    const operationId = `syncfix-op-${suffix}`;
    const movementId = `syncfix-mv-${suffix}`;
    if (movementMap.has(movementId) || operationMap.has(operationId)) continue; // 理论上不会发生
    const maxTime = list.reduce((mx, m) => Math.max(mx, toTimestamp(m.createdAt)), 0);
    const createdAt = new Date(maxTime + 1).toISOString();
    const provisional = replayStockCost(list);
    const model = item.mpn || item.lcscCode || '未知物料';
    const operation: Operation = {
      id: operationId,
      kind: 'adjust',
      method: 'system',
      title: `同步冲突校正 · ${model}`,
      ref: '',
      project: '',
      actor: '系统',
      note: `离线并发出库导致合并后库存为 ${balance}，系统自动补足 ${fixQty} 件以保持账实平衡，请核对相关出库记录。`,
      createdAt,
      ...(item.isDemo ? { isDemo: true } : {})
    };
    const movement: Movement = {
      id: movementId,
      operationId,
      itemId: item.id,
      itemLabel: `${item.mpn || item.lcscCode}${item.lcscCode ? ' · ' + item.lcscCode : ''}`,
      itemMeta: itemSnapshotMeta(item),
      type: 'adjust',
      delta: fixQty,
      unitCost: provisional.unitCost,
      project: '',
      actor: '系统',
      note: '离线并发出库超过可用库存，系统自动校正',
      source: 'system',
      createdAt,
      ...(item.isDemo ? { isDemo: true } : {})
    };
    operationMap.set(operationId, operation);
    movementMap.set(movementId, movement);
    list.push(movement);
    stats.corrections += 1;
  }

  // 2) 由最终流水重放库存与成本
  const finalMovements = Array.from(movementMap.values());
  const byItemFinal = new Map<string, Movement[]>();
  for (const m of finalMovements) {
    const list = byItemFinal.get(m.itemId);
    if (list) list.push(m);
    else byItemFinal.set(m.itemId, [m]);
  }
  const finalItems: Item[] = Array.from(itemMap.values()).map((item) => {
    const list = byItemFinal.get(item.id);
    if (!list || list.length === 0) return { ...item };
    const replay = replayStockCost(list);
    return { ...item, stock: replay.stock, unitCost: replay.unitCost };
  });

  // 3) 统计（以原始本地数据为基准）
  for (const item of finalItems) {
    const l = localItems.get(item.id);
    if (!l) {
      if (remoteItems.has(item.id)) stats.itemsAdded += 1;
    } else if (stableStringify(l) !== stableStringify(item)) {
      const r = remoteItems.get(item.id);
      const localLww = l.lww;
      const remoteWins = !!r && (r.lww > localLww || (r.lww === localLww && stableStringify(r) > stableStringify(l)));
      if (remoteWins) {
        // 仅当远端元数据确实与本地不同才计入更新；仅流水变化也计为更新
        const remoteChanged = stableStringify(r) !== stableStringify(l);
        if (remoteChanged) stats.itemsUpdated += 1;
        else stats.itemsUpdated += 1;
      } else if (r && stableStringify(r) !== stableStringify(l)) {
        stats.itemsKeptLocal += 1;
      } else if (!r) {
        stats.itemsUpdated += 1;
      }
    }
  }
  for (const m of finalMovements) {
    if (!localMovements.has(m.id)) stats.movementsAdded += 1;
  }
  for (const id of operationMap.keys()) {
    if (!localOperations.has(id)) stats.operationsAdded += 1;
  }
  for (const d of deviceMap.values()) {
    const ld = localDevices.get(d.id);
    if (!ld || stableStringify(ld) !== stableStringify(d)) stats.devicesUpdated += 1;
  }

  const generatedAt =
    local.generatedAt && remote.generatedAt
      ? local.generatedAt > remote.generatedAt
        ? local.generatedAt
        : remote.generatedAt
      : local.generatedAt || remote.generatedAt || new Date().toISOString();

  const merged: SyncData = {
    schemaVersion: 1,
    generatedAt,
    items: finalItems.sort(compareIds),
    movements: finalMovements.sort(compareIds),
    operations: Array.from(operationMap.values()).sort(compareIds),
    devices: Array.from(deviceMap.values()).sort(compareIds)
  };
  return { merged, stats };
}

export function emptySyncData(generatedAt = new Date().toISOString()): SyncData {
  return { schemaVersion: 1, generatedAt, items: [], movements: [], operations: [], devices: [] };
}
