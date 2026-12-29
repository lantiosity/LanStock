import type { DeviceInfo, Item, Movement, Operation, SyncData } from '@/types';
import { cleanLine, mpnKey, normCode, roundCost } from '@/lib/normalize';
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
  return safeText(a.id).localeCompare(safeText(b.id));
}

/** 旧记录可能缺失/非字符串字段：读取时统一安全转成字符串，避免比较/排序抛 TypeError。 */
function safeText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseTimeMs(value: unknown): number | null {
  if (typeof value !== 'string' || !value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function earlierTimeText(current: unknown, other: unknown): string {
  const a = safeText(current);
  const b = safeText(other);
  const ta = parseTimeMs(a);
  const tb = parseTimeMs(b);
  if (ta === null && tb === null) return a || b;
  if (ta === null) return b;
  if (tb === null) return a;
  if (ta !== tb) return ta < tb ? a : b;
  return a <= b ? a : b;
}

function laterTimeText(current: unknown, other: unknown): string {
  const a = safeText(current);
  const b = safeText(other);
  const ta = parseTimeMs(a);
  const tb = parseTimeMs(b);
  if (ta === null && tb === null) return a || b;
  if (ta === null) return b;
  if (tb === null) return a;
  if (ta !== tb) return ta > tb ? a : b;
  return a >= b ? a : b;
}

function nonEmptyText(current: unknown, other: unknown): string {
  const a = safeText(current);
  return a || safeText(other);
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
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
    const rl = safeText(r.lww);
    const ll = safeText(l.lww);
    if (rl > ll) map.set(r.id, r);
    else if (rl === ll) {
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

function toTimestamp(iso: unknown): number {
  return parseTimeMs(iso) ?? 0;
}

/** 流水/操作/套的确定性时间顺序：先 createdAt，再 id（与幂等、合并方向无关）。 */
function compareByTimeThenId(a: { createdAt: string; id: string }, b: { createdAt: string; id: string }): number {
  return toTimestamp(a.createdAt) - toTimestamp(b.createdAt) || safeText(a.id).localeCompare(safeText(b.id));
}

/**
 * 按时间顺序重放流水，得到库存与移动加权平均成本（同步后的确定性口径）。
 * 允许因时钟偏差或合并顺序导致的中间负库存；最终负库存由校正单补平。
 *
 * 成本口径（M-5.4）：
 * - delta !== 0 的流水是有数量变化的业务（入库/出库/盘点/冲正），同时驱动“真实成本轨迹”；
 * - delta === 0 的流水是纯调价（后台立创阶梯价补全：source='import'、带 costBefore；以及撤销它的冲正），
 *   不改变库存。只有当前库存成本尚未包含非零真实成本时，它才允许设置展示成本；
 *   一旦当前库存成本包含真实采购/业务成本，补价无论出现在其前还是其后，都不能覆盖或混入真实成本。
 *   这样真实入库成本优先，同时零成本/纯补价条目的补价与撤销仍按原顺序可重放。
 * - 有数量变化的流水使库存归零/为负后，不再有在库真实成本基础：此后到达的 delta === 0 改价/补价
 *   （例如清零后的零库存元数据改价）可以生效；之后再次真实入库会按新入库成本重建真实成本轨迹。
 */
export function replayStockCost(movements: Movement[]): { stock: number; unitCost: number; hasMovements: boolean } {
  const sorted = [...movements].sort(compareByTimeThenId);
  let stock = 0;
  // 展示成本轨迹：可被“尚无真实成本”时的 delta === 0 补价/冲正流水更新。
  let cost = 0;
  // 真实成本轨迹：只响应 delta !== 0 的流水，完全忽略纯调价流水。
  let realCost = 0;
  // 当前库存的成本基础是否已包含非零的真实业务成本（库存清零后重置为 false）。
  let hasRealCost = false;
  for (const m of sorted) {
    if (m.delta > 0) {
      const prev = stock;
      const next = stock + m.delta;
      if (prev <= 0) {
        // 从零/负库存开始：成本基础重置为本笔入库成本。
        cost = m.unitCost;
        realCost = m.unitCost;
        hasRealCost = m.unitCost > 0;
      } else if (next > 0) {
        cost = (prev * cost + m.delta * m.unitCost) / next;
        realCost = (prev * realCost + m.delta * m.unitCost) / next;
        if (m.unitCost > 0) hasRealCost = true;
      }
      stock = next;
    } else if (m.delta < 0) {
      const qty = -m.delta;
      const next = stock - qty;
      if (stock > 0 && next > 0) {
        cost = Math.max(0, (stock * cost - qty * m.unitCost) / next);
        realCost = Math.max(0, (stock * realCost - qty * m.unitCost) / next);
      }
      stock = next;
    } else if (m.delta === 0) {
      // 零数量的成本补全/撤销流水：只调整移动均价，不改变库存；不得覆盖已含真实成本的库存。
      if (!hasRealCost && Number.isFinite(m.unitCost) && m.unitCost >= 0) cost = m.unitCost;
      continue;
    } else {
      continue;
    }
    // 数量变化后库存归零/为负：成本基础不再包含在库真实成本。
    // 保留 cost 作为最后一次均价展示（与 applyStockCost 清零后保留均价一致），
    // 但允许后续 delta === 0 的零库存改价/补价生效；再次入库时 prev <= 0 会按新成本重置两条轨迹。
    if (stock <= 0) {
      hasRealCost = false;
      realCost = 0;
    }
  }
  return {
    stock,
    unitCost: roundCost(Math.max(0, hasRealCost ? realCost : cost)),
    hasMovements: sorted.length > 0
  };
}

function isReversalMovement(m: Movement, opById: Map<string, Operation>): boolean {
  const op = opById.get(m.operationId);
  return m.isReversal === true || !!m.reversesOperationId || op?.kind === 'reversal' || !!op?.reversesOperationId;
}

function normalizedRef(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * R05：两端离线撤销同一原操作时，各自生成不同的冲正单/冲正流水 id；
 * 合并按 id 取并集会保留两套冲正，重放时库存被重复回补。
 *
 * 这里不依赖本机撤销历史，仅依据合并并集里的字段做规范化：
 * - 以原操作（reversesOperationId）分组；冲正操作（kind='reversal' 或带 reversesOperationId 的单据）
 *   按 (createdAt, id) 取最新，优先选确实带有流水的冲正单；
 * - 选中冲正操作后，仅保留该操作名下的冲正流水（整套保留，含原操作的多行明细），
 *   同原操作的其它冲正操作/流水全部移除；
 * - 若冲正操作缺失（例如只合并到流水），先按 operationId 成套选最新一套整体保留；
 * - operationId 也为空的极端情况下，按 itemId/type/delta/unitCost 语义签名逐行取最新，
 *   把两端互为镜像的冲正明细合并成一套（无法区分同一套内签名完全相同的多行，属已知限制）。
 * 幂等且与 local/remote 顺序无关：保留结果只取决于并集内容。
 */
function dedupeReversals(operationMap: Map<string, Operation>, movementMap: Map<string, Movement>): Set<string> {
  const originalOps = new Map(operationMap);
  const movementCountByOp = new Map<string, number>();
  for (const m of movementMap.values()) {
    if (!m.operationId) continue;
    movementCountByOp.set(m.operationId, (movementCountByOp.get(m.operationId) ?? 0) + 1);
  }

  const reversalOpsByTarget = new Map<string, Operation[]>();
  for (const op of originalOps.values()) {
    const target = normalizedRef(op.reversesOperationId);
    if (!target) continue;
    const list = reversalOpsByTarget.get(target);
    if (list) list.push(op);
    else reversalOpsByTarget.set(target, [op]);
  }

  const droppedOpIds = new Set<string>();
  const keptReversalOpByTarget = new Map<string, Operation>();
  for (const [target, ops] of reversalOpsByTarget) {
    const withMovements = ops.filter((op) => (movementCountByOp.get(op.id) ?? 0) > 0);
    const candidates = withMovements.length > 0 ? withMovements : ops;
    const kept = [...candidates].sort(compareByTimeThenId)[candidates.length - 1];
    keptReversalOpByTarget.set(target, kept);
    for (const op of ops) {
      if (op.id !== kept.id) droppedOpIds.add(op.id);
    }
  }

  const droppedMovementIds = new Set<string>();
  const movementsByTarget = new Map<string, Movement[]>();
  for (const m of movementMap.values()) {
    if (droppedOpIds.has(m.operationId)) {
      droppedMovementIds.add(m.id);
      continue;
    }
    if (!isReversalMovement(m, originalOps)) continue;
    const op = originalOps.get(m.operationId);
    const target = normalizedRef(m.reversesOperationId) || normalizedRef(op?.reversesOperationId);
    if (!target) continue; // 缺少原操作引用，无法安全归组，保持原样
    const list = movementsByTarget.get(target);
    if (list) list.push(m);
    else movementsByTarget.set(target, [m]);
  }

  for (const [target, group] of movementsByTarget) {
    const keptOp = keptReversalOpByTarget.get(target);
    if (keptOp) {
      const keptMovements = group.filter((m) => m.operationId === keptOp.id);
      if (keptMovements.length > 0) {
        for (const m of group) {
          if (m.operationId !== keptOp.id) droppedMovementIds.add(m.id);
        }
        continue;
      }
    }

    const explicitSets = new Map<string, Movement[]>();
    const anonymous: Movement[] = [];
    for (const m of group) {
      if (m.operationId) {
        const list = explicitSets.get(m.operationId);
        if (list) list.push(m);
        else explicitSets.set(m.operationId, [m]);
      } else {
        anonymous.push(m);
      }
    }
    if (explicitSets.size > 0) {
      // 冲正操作缺失：以 operationId 为套，整套选择最新一套；缺少 operationId 的流水无法并入任一套，丢弃。
      let keptSet: Movement[] | null = null;
      let keptLatest: Movement | null = null;
      for (const set of explicitSets.values()) {
        const latest = [...set].sort(compareByTimeThenId)[set.length - 1];
        if (!keptLatest || compareByTimeThenId(latest, keptLatest) > 0) {
          keptSet = set;
          keptLatest = latest;
        }
      }
      const keep = new Set((keptSet ?? []).map((m) => m.id));
      for (const m of group) {
        if (!keep.has(m.id)) droppedMovementIds.add(m.id);
      }
      continue;
    }

    // 连 operationId 也没有：按冲正镜像明细的语义签名逐行取最新一条。
    const latestBySignature = new Map<string, Movement>();
    for (const m of anonymous) {
      const sig = `${m.itemId}|${m.type}|${m.delta}|${m.unitCost}`;
      const cur = latestBySignature.get(sig);
      if (!cur || compareByTimeThenId(m, cur) > 0) latestBySignature.set(sig, m);
    }
    const keep = new Set(Array.from(latestBySignature.values()).map((m) => m.id));
    for (const m of group) {
      if (!keep.has(m.id)) droppedMovementIds.add(m.id);
    }
  }

  for (const id of droppedOpIds) operationMap.delete(id);
  const touchedItemIds = new Set<string>();
  for (const id of droppedMovementIds) {
    const m = movementMap.get(id);
    if (!m) continue;
    touchedItemIds.add(m.itemId);
    movementMap.delete(id);
  }
  return touchedItemIds;
}

/**
 * R06：跨设备分别扫描同一包装（sourceKey 相同）入库时，合并后只保留一条有效入库流水。
 * - 只处理非冲正、type='in'、delta>0、sourceKey 非空、且其原操作未被冲正的入库流水；
 *   被冲正的入库不占用 sourceKey（与 repository.inbound 的 activeSourceKeys 规则一致）。
 * - 同一 sourceKey 按 (createdAt, id) 取最新一条保留，其余移除；不同 sourceKey/无 sourceKey 的流水不受影响。
 * - 仅清理因去重而不再有任何流水的原入库单；同一单里还有其它保留包装明细时保留整张单。
 * - 返回被移除流水涉及的条目 id；若这些条目在规范化后已没有任何流水，
 *   由最终条目录入阶段重算为 0（保留条目记录：applyMerged 是 upsert，
 *   不删除本地记录，直接移除条目会让本机残留旧库存与旧流水）。
 */
function dedupeSourceKeyInbounds(
  operationMap: Map<string, Operation>,
  movementMap: Map<string, Movement>
): Set<string> {
  const reversedOperationIds = new Set<string>();
  for (const op of operationMap.values()) {
    if (op.reversesOperationId) reversedOperationIds.add(op.reversesOperationId);
  }
  for (const m of movementMap.values()) {
    if (m.reversesOperationId) reversedOperationIds.add(m.reversesOperationId);
  }

  const groups = new Map<string, Movement[]>();
  for (const m of movementMap.values()) {
    if (m.type !== 'in' || m.delta <= 0) continue;
    if (isReversalMovement(m, operationMap)) continue;
    if (reversedOperationIds.has(m.operationId)) continue;
    const sourceKey = normalizedRef(m.sourceKey);
    if (!sourceKey) continue;
    const list = groups.get(sourceKey);
    if (list) list.push(m);
    else groups.set(sourceKey, [m]);
  }

  const droppedMovementIds = new Set<string>();
  for (const group of groups.values()) {
    if (group.length <= 1) continue;
    const kept = [...group].sort(compareByTimeThenId)[group.length - 1];
    for (const m of group) {
      if (m.id !== kept.id) droppedMovementIds.add(m.id);
    }
  }
  if (droppedMovementIds.size === 0) return new Set();

  const touchedItemIds = new Set<string>();
  const candidateOpIds = new Set<string>();
  for (const id of droppedMovementIds) {
    const m = movementMap.get(id);
    if (!m) continue;
    touchedItemIds.add(m.itemId);
    if (m.operationId) candidateOpIds.add(m.operationId);
    movementMap.delete(id);
  }

  const remainingOpIds = new Set<string>();
  for (const m of movementMap.values()) {
    if (m.operationId) remainingOpIds.add(m.operationId);
  }
  for (const opId of candidateOpIds) {
    if (remainingOpIds.has(opId)) continue;
    const op = operationMap.get(opId);
    if (op?.kind === 'inbound') operationMap.delete(opId);
  }
  return touchedItemIds;
}

const MERGED_LWW_SUFFIX = '~merged';

function laterLww(current: unknown, other: unknown): string {
  const a = safeText(current);
  const b = safeText(other);
  return a >= b ? a : b;
}

/**
 * 归并后的主条目使用严格领先组内所有候选的确定性版本号：
 * 与任一旧快照（仍持有被移除的重复条目或旧主条目字段）再次合并时，
 * 已归并结果不会被旧字段/旧 LWW 平局稳定排序覆盖，从而保证收敛与幂等。
 */
function mergedLww(base: string): string {
  return base.endsWith(MERGED_LWW_SUFFIX) ? base : base + MERGED_LWW_SUFFIX;
}

/** 与 repository/findExistingItem 一致的自然键规范化：isDemo + lcscCode + mpn + 库位 + 批次；空键返回 null。 */
function naturalKeyOf(item: Item): string | null {
  const code = normCode(item.lcscCode);
  const mpn = mpnKey(item.mpn);
  if (!code && !mpn) return null;
  const location = cleanLine(item.location) || '默认库位';
  const batch = cleanLine(item.batch);
  return JSON.stringify([Boolean(item.isDemo), code, mpn, location, batch]);
}

/** 主条目优先级：active 优先 → lww 较新 → updatedAt 较新 → id 较小（与输入顺序无关）。 */
function compareItemPriority(a: Item, b: Item): number {
  const deletedA = a.deletedAt ? 1 : 0;
  const deletedB = b.deletedAt ? 1 : 0;
  if (deletedA !== deletedB) return deletedA - deletedB;
  const lwwA = safeText(a.lww);
  const lwwB = safeText(b.lww);
  if (lwwA !== lwwB) return lwwA < lwwB ? 1 : -1;
  const timeA = parseTimeMs(a.updatedAt);
  const timeB = parseTimeMs(b.updatedAt);
  if (timeA !== timeB) {
    if (timeA === null) return 1;
    if (timeB === null) return -1;
    return timeB - timeA;
  }
  const updatedA = safeText(a.updatedAt);
  const updatedB = safeText(b.updatedAt);
  if (updatedA !== updatedB) return updatedA < updatedB ? 1 : -1;
  const idA = safeText(a.id);
  const idB = safeText(b.id);
  if (idA !== idB) return idA < idB ? -1 : 1;
  return 0;
}

function foldParams(current: unknown, other: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const source of [other, current]) {
    if (!source || typeof source !== 'object') continue;
    for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
      if (typeof value === 'string' && value) out[key] = value;
    }
  }
  return out;
}

function foldDeletedAt(current: unknown, other: unknown): string | null {
  const a = typeof current === 'string' && current ? current : null;
  const b = typeof other === 'string' && other ? other : null;
  // 任一方未归档 → 归并后保持活跃；全部已归档 → 保留最近一次归档时间。
  if (!a || !b) return null;
  return laterTimeText(a, b) || null;
}

/**
 * 合并同一自然键的重复条目：主条目提供身份字段与优先级，重复条目仅补齐空字段/并集参数；
 * 库存、成本随后由重定向后的完整流水统一重放（此处的 stock/unitCost/最大值仅用于无流水旧数据兜底）。
 * 各字段归并函数均满足幂等，重复合并不会累积变化。
 */
function mergeItemGroup(group: Item[]): Item {
  const sorted = [...group].sort(compareItemPriority);
  let current: Item = { ...sorted[0] };
  for (const other of sorted.slice(1)) {
    const iconMode = current.iconMode ?? other.iconMode;
    current = {
      ...current,
      brand: nonEmptyText(current.brand, other.brand),
      pkg: nonEmptyText(current.pkg, other.pkg),
      category: nonEmptyText(current.category, other.category),
      description: nonEmptyText(current.description, other.description),
      params: foldParams(current.params, other.params),
      datasheetUrl: nonEmptyText(current.datasheetUrl, other.datasheetUrl),
      productUrl: nonEmptyText(current.productUrl, other.productUrl),
      imageUrl: nonEmptyText(current.imageUrl, other.imageUrl),
      ...(iconMode ? { iconMode } : {}),
      supplier: nonEmptyText(current.supplier, other.supplier),
      stock: Math.max(finiteNumber(current.stock, 0), finiteNumber(other.stock, 0)),
      minStock: current.minStock > 0 ? current.minStock : finiteNumber(other.minStock, 0),
      unitCost: Math.max(finiteNumber(current.unitCost, 0), finiteNumber(other.unitCost, 0)),
      moq: current.moq > 0 ? current.moq : finiteNumber(other.moq, 0),
      notes: nonEmptyText(current.notes, other.notes),
      createdAt: earlierTimeText(current.createdAt, other.createdAt),
      updatedAt: laterTimeText(current.updatedAt, other.updatedAt),
      deletedAt: foldDeletedAt(current.deletedAt, other.deletedAt),
      lww: laterLww(current.lww, other.lww)
    };
  }
  if (sorted.length > 1) current.lww = mergedLww(safeText(current.lww));
  return current;
}

/**
 * 离线并发新建同自然键物料（不同 UUID）的确定性归并：
 * - 仅合并自然键非空（至少含 lcscCode 或 mpn）且同 isDemo 的条目；不同库位/批次/演示标记不合并；
 * - 重复条目的流水 itemId 重定向到主条目并同步 itemMeta/itemLabel，重复条目从合并结果中移除；
 * - 必须在负库存校正与流水重放之前调用，使库存/成本/校正基于归并后的完整流水。
 * 返回 被移除条目 id → 主条目 id 的映射（用于修正上游去重触达的条目）。
 */
function mergeNaturalKeyItems(
  itemMap: Map<string, Item>,
  movementMap: Map<string, Movement>
): Map<string, string> {
  const groups = new Map<string, Item[]>();
  for (const item of itemMap.values()) {
    const key = naturalKeyOf(item);
    if (!key) continue;
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  const remap = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length <= 1) continue;
    const merged = mergeItemGroup(group);
    for (const item of group) {
      if (item.id === merged.id) continue;
      remap.set(item.id, merged.id);
      itemMap.delete(item.id);
    }
    itemMap.set(merged.id, merged);
  }
  if (remap.size === 0) return remap;

  for (const [id, movement] of movementMap) {
    const targetId = remap.get(movement.itemId);
    if (!targetId) continue;
    const target = itemMap.get(targetId);
    if (!target) continue;
    const mpn = safeText(target.mpn);
    const lcscCode = safeText(target.lcscCode);
    movementMap.set(id, {
      ...movement,
      itemId: targetId,
      itemMeta: itemSnapshotMeta(target),
      itemLabel: `${mpn || lcscCode || '未命名物料'}${lcscCode ? ' · ' + lcscCode : ''}`
    });
  }
  return remap;
}

function itemSnapshotMeta(item: Item): Movement['itemMeta'] {
  return {
    mpn: safeText(item.mpn),
    lcscCode: safeText(item.lcscCode),
    pkg: safeText(item.pkg),
    location: safeText(item.location),
    batch: safeText(item.batch)
  };
}

/**
 * 合并本地与远端同步数据：
 * - 流水、单据：按 id 取并集（append-only）。
 * - 物料元数据：按 HLC LWW 取较新版本。
 * - 同自然键的重复物料（如两端离线各自新建的不同 UUID 条目）：确定性归并为主条目，
 *   重复条目的流水重定向至主条目后移除重复条目。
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

  // 0) 规范化并集：
  //    - R05：同一原操作的重复冲正只保留一套；
  //    - R06：同一包装 sourceKey 的重复有效入库只保留一条。
  //    两者都在负库存校正之前完成，保证后续校正基于去重后的流水。
  const dedupeTouchedItemIds = dedupeReversals(operationMap, movementMap);
  for (const itemId of dedupeSourceKeyInbounds(operationMap, movementMap)) dedupeTouchedItemIds.add(itemId);
  // 0.1) 同自然键、同 isDemo 的重复物料归并（两端离线各自新建相同自然键的不同 UUID 条目）。
  //      必须在负库存校正与流水重放之前完成：重复条目的流水已重定向到主条目，校正/库存/成本按完整并集计算。
  const itemRemap = mergeNaturalKeyItems(itemMap, movementMap);
  // 流水被规范化移除后已完全没有流水依据的条目，库存重算为 0（条目记录保留）。
  const itemsWithRemainingMovements = new Set<string>();
  for (const m of movementMap.values()) itemsWithRemainingMovements.add(m.itemId);
  const emptiedItemIds = new Set<string>();
  for (const itemId of dedupeTouchedItemIds) {
    // 被去重流水原属的条目若已被自然键归并移除，则归并到其主条目判断是否已无流水。
    const targetId = itemRemap.get(itemId) ?? itemId;
    if (!itemMap.has(targetId)) continue;
    if (!itemsWithRemainingMovements.has(targetId)) emptiedItemIds.add(targetId);
  }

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
    let next: Item;
    if (list && list.length > 0) {
      const replay = replayStockCost(list);
      next = { ...item, stock: replay.stock, unitCost: replay.unitCost };
    } else if (emptiedItemIds.has(item.id)) {
      // 该条目的流水全部是被规范化移除的重复记录（如 R06 重复包装入库）：保留条目记录但库存归零。
      next = { ...item, stock: 0 };
    } else {
      next = { ...item };
    }
    // R07：归档只允许发生在零库存条目上（repository.archiveItem 的约束）。
    // 合并重放后仍有正库存，说明存在未被冲销的入库（无论归档与入库的本地时间先后，
    // 离线另一端都可能不知道归档），继续保留 deletedAt 会让有货条目被正常视图/出库分配排除。
    // 库存重算为 0 的归档保持原样。
    if (next.stock > 0 && next.deletedAt) next.deletedAt = null;
    return next;
  });

  // 3) 统计（以原始本地数据为基准）
  for (const item of finalItems) {
    const l = localItems.get(item.id);
    if (!l) {
      if (remoteItems.has(item.id)) stats.itemsAdded += 1;
    } else if (stableStringify(l) !== stableStringify(item)) {
      const r = remoteItems.get(item.id);
      const localLww = safeText(l.lww);
      const remoteLww = safeText(r?.lww);
      const remoteWins =
        !!r && (remoteLww > localLww || (remoteLww === localLww && stableStringify(r) > stableStringify(l)));
      if (remoteWins) {
        // 远端元数据胜出，或仅流水重算导致条目变化，均计为一次更新（保留原统计口径）。
        stats.itemsUpdated += 1;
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
