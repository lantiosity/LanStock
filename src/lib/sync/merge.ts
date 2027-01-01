import type { DeviceInfo, HistoryCompaction, Item, Movement, NaturalKeyLifetime, Operation, SyncData } from '@/types';
import { cleanLine, mpnKey, normCode, roundCost } from '@/lib/normalize';
import { shortHash } from '@/lib/utils';
import { compactAliasMap, normalizeAliasMap, resolveAliasId, type ItemAliasMap } from './aliases';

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

function compactionIncludes(candidate: HistoryCompaction, ancestorId: string): boolean {
  return candidate.id === ancestorId || (Array.isArray(candidate.lineage) && candidate.lineage.includes(ancestorId));
}

/**
 * 解析两份快照中的历史压缩标记：
 * - 同一标记或同一压缩链路的前后两代：取较新的一代；
 * - 两台设备各自独立压缩（链路互不包含）：拒绝合并，避免两套期初余额叠加或悄悄丢失数据。
 */
function resolveHistoryCompaction(
  local: HistoryCompaction | undefined,
  remote: HistoryCompaction | undefined
): HistoryCompaction | undefined {
  if (!local && !remote) return undefined;
  if (!local) return remote;
  if (!remote) return local;
  if (local.id === remote.id) return local;
  const localAfterRemote = compactionIncludes(local, remote.id);
  const remoteAfterLocal = compactionIncludes(remote, local.id);
  if (localAfterRemote === remoteAfterLocal) {
    throw new Error('检测到两台设备分别执行了历史流水压缩，无法自动合并；请确认有效的结转结果并使用完整备份恢复后再同步');
  }
  const winner = localAfterRemote ? local : remote;
  const previous = localAfterRemote ? remote : local;
  if (!(Date.parse(winner.cutoffAt) > Date.parse(previous.cutoffAt))) {
    throw new Error('历史流水压缩链路的结转时间无效，无法安全合并');
  }
  return winner;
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
function rawCountTarget(m: Movement): number | undefined {
  if (m.isReversal === true || m.reversesOperationId) return undefined;
  if (m.type !== 'adjust') return undefined;
  if (typeof m.stockTarget === 'number' && Number.isInteger(m.stockTarget) && m.stockTarget >= 0) {
    return m.stockTarget;
  }
  if (m.source === 'count' || (m.source === 'import' && /盘点/.test(m.note))) {
    // 兼容旧版本已写入的盘点流水：备注统一记录“旧库存 → 新库存”。
    const matched = /(?:→|->)\s*(\d+)\s*$/.exec(safeText(m.note));
    if (matched) {
      const parsed = Number(matched[1]);
      if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
    }
  }
  return undefined;
}

function isRawReversal(m: Movement): boolean {
  return m.isReversal === true || Boolean(m.reversesOperationId);
}

function replayStockState(movements: Movement[]): { stock: number; unitCost: number; hasMovements: boolean } {
  const sorted = [...movements].sort(compareByTimeThenId);
  // 已撤销的盘点/成本补价流水与其冲正流水成对移出历史重放：
  // 盘点撤销恢复前一张有效盘点或原始结余；补价撤销则移除补价对后续成本基础的影响。
  const undoneMovementIds = new Set<string>();
  const countMovementsByOp = new Map<string, Movement[]>();
  const costMovementsByOp = new Map<string, Movement[]>();
  for (const m of sorted) {
    if (isRawReversal(m)) continue;
    if (rawCountTarget(m) !== undefined) {
      const list = countMovementsByOp.get(m.operationId);
      if (list) list.push(m);
      else countMovementsByOp.set(m.operationId, [m]);
    } else if (m.delta === 0) {
      const list = costMovementsByOp.get(m.operationId);
      if (list) list.push(m);
      else costMovementsByOp.set(m.operationId, [m]);
    }
  }
  for (const m of sorted) {
    if (!isRawReversal(m)) continue;
    const targetOp = normalizedRef(m.reversesOperationId);
    if (!targetOp) continue;
    if (m.delta === 0) {
      const originals = costMovementsByOp.get(targetOp)?.filter((original) => original.itemId === m.itemId) ?? [];
      if (originals.length > 0) {
        undoneMovementIds.add(m.id);
        for (const original of originals) undoneMovementIds.add(original.id);
      }
    } else {
      const originals =
        countMovementsByOp
          .get(targetOp)
          ?.filter((original) => original.itemId === m.itemId && original.delta === -m.delta) ?? [];
      if (originals.length > 0) {
        undoneMovementIds.add(m.id);
        for (const original of originals) undoneMovementIds.add(original.id);
      }
    }
  }
  let stock = 0;
  // 移动加权平均成本：零成本库存的补价作为后续入库的成本基础；已包含真实采购成本后忽略纯补价。
  let cost = 0;
  // 当前库存的成本基础是否已包含非零的真实业务成本（库存清零后重置为 false）。
  let hasRealCost = false;
  for (const m of sorted) {
    if (undoneMovementIds.has(m.id)) continue;
    const target = rawCountTarget(m);
    const delta = target !== undefined ? target - stock : m.delta;
    if (target !== undefined && delta === 0) continue;
    if (delta > 0) {
      const prev = stock;
      const next = stock + delta;
      if (prev <= 0) {
        // 从零/负库存开始：成本基础重置为本笔入库成本。
        cost = m.unitCost;
        hasRealCost = m.unitCost > 0;
      } else if (next > 0) {
        cost = (prev * cost + delta * m.unitCost) / next;
        if (m.unitCost > 0) hasRealCost = true;
      }
      stock = next;
    } else if (delta < 0) {
      const qty = -delta;
      const next = stock - qty;
      if (stock > 0 && next > 0) {
        cost = Math.max(0, (stock * cost - qty * m.unitCost) / next);
      }
      stock = next;
    } else {
      // 零数量的成本补全/撤销流水：只调整移动均价，不改变库存；不得覆盖已含真实成本的库存。
      if (!hasRealCost && Number.isFinite(m.unitCost) && m.unitCost >= 0) cost = m.unitCost;
      continue;
    }
    // 数量变化后库存归零/为负：成本基础不再包含在库真实成本。
    // 保留 cost 作为最后一次均价展示（与 applyStockCost 清零后保留均价一致），
    // 但允许后续 delta === 0 的零库存改价/补价生效；再次入库时 prev <= 0 会按新成本重置两条轨迹。
    if (stock <= 0) {
      hasRealCost = false;
    }
  }
  const hasEffectiveMovement = sorted.some((m) => !undoneMovementIds.has(m.id));
  if (!hasEffectiveMovement) {
    // 所有有效流水都被成对撤销时，重放空列表必须恢复初始成本，不能清零，
    // 也不能按冲正时间倒序取到后一次调价恢复的中间值：
    // - 早期盘点/调价的原始流水按时间最早的一条携带“操作前成本”；
    // - 缺少原始流水时退回最早一条冲正所恢复的成本。
    const undoneOriginals = sorted.filter(
      (m) =>
        undoneMovementIds.has(m.id) &&
        !isRawReversal(m) &&
        (rawCountTarget(m) !== undefined || m.delta === 0)
    );
    const earliestOriginal = undoneOriginals[0];
    if (earliestOriginal) {
      const restored =
        earliestOriginal.delta === 0 &&
        typeof earliestOriginal.costBefore === 'number' &&
        Number.isFinite(earliestOriginal.costBefore) &&
        earliestOriginal.costBefore >= 0
          ? earliestOriginal.costBefore
          : earliestOriginal.unitCost;
      if (Number.isFinite(restored) && restored >= 0) cost = restored;
    } else {
      const earliestReversal = sorted.find((m) => undoneMovementIds.has(m.id) && isRawReversal(m));
      if (earliestReversal && Number.isFinite(earliestReversal.unitCost) && earliestReversal.unitCost >= 0) {
        cost = earliestReversal.unitCost;
      }
    }
  }
  return {
    stock,
    unitCost: Math.max(0, cost),
    hasMovements: sorted.length > 0
  };
}

/** 内部/压缩规划使用：返回未按 6 位小数取整的原始移动均价，便于跨结转重放保持精度。 */
export function replayStockCostRaw(movements: Movement[]): { stock: number; unitCost: number; hasMovements: boolean } {
  return replayStockState(movements);
}

export function replayStockCost(movements: Movement[]): { stock: number; unitCost: number; hasMovements: boolean } {
  const state = replayStockState(movements);
  return { stock: state.stock, unitCost: roundCost(state.unitCost), hasMovements: state.hasMovements };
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
type SourceKeyDuplicateGroup = {
  sourceKey: string;
  keptMovement: Movement;
  droppedMovements: Movement[];
};

/** 与仓储撤销使用相同的确定性冲正流水 ID 规则，用于部分去重时精确配对原流水与冲正。 */
function deterministicReversalMovementId(originalOperationId: string, originalMovementId: string): string {
  return `undo-mv-${shortHash(`undo-mv|${originalOperationId}|${originalMovementId}`)}${shortHash(`undo-mv-v2|${originalOperationId}|${originalMovementId}`)}`;
}

function dedupeSourceKeyInbounds(
  operationMap: Map<string, Operation>,
  movementMap: Map<string, Movement>,
  suppressed: Set<string>,
  protectedCompactionUndoTargets: Set<string> = new Set(),
  compactionCutoffMs?: number,
  sourceKeySuppressed: Set<string> = new Set(),
  partialSourceKeyCompactionUndoTargets: Set<string> = new Set()
): {
  touchedItemIds: Set<string>;
  suppressedMovementIds: Set<string>;
  duplicateGroups: SourceKeyDuplicateGroup[];
} {
  const touchedItemIds = new Set<string>();
  const dropped: Movement[] = [];
  const duplicateGroups: SourceKeyDuplicateGroup[] = [];
  const sourceDedupedByOp = new Map<string, Movement[]>();
  const originalMovementsByOp = new Map<string, Movement[]>();
  for (const movement of movementMap.values()) {
    const list = originalMovementsByOp.get(movement.operationId);
    if (list) list.push(movement);
    else originalMovementsByOp.set(movement.operationId, [movement]);
  }
  const dropMovement = (id: string): void => {
    const m = movementMap.get(id);
    if (!m) return;
    dropped.push(m);
    touchedItemIds.add(m.itemId);
    movementMap.delete(id);
  };
  // 已被去重的旧流水永久失效：即使用旧设备快照重新带回，也不能在唯一有效入库被撤销后复活。
  // 记录历史上因 sourceKey 去重而被抑制的入库明细，供多包装单据撤销时只中和对应明细的冲正。
  for (const id of Array.from(suppressed)) {
    const m = movementMap.get(id);
    if (!m) continue;
    const isPreCutoff =
      compactionCutoffMs !== undefined &&
      Number.isFinite(Date.parse(m.createdAt)) &&
      Date.parse(m.createdAt) < compactionCutoffMs;
    if (
      m.type === 'in' &&
      m.delta > 0 &&
      normalizedRef(m.sourceKey) &&
      // 结转前已被 sourceKey 去重、随后又被结转元数据抑制的原流水仍带有源包装标记；
      // 必须继续纳入去重明细，才能在部分去重跨结转撤销时精确中和对应冲正。
      (sourceKeySuppressed.has(m.id) || !isPreCutoff)
    ) {
      sourceKeySuppressed.add(m.id);
      const dedupedList = sourceDedupedByOp.get(m.operationId);
      if (dedupedList) dedupedList.push(m);
      else sourceDedupedByOp.set(m.operationId, [m]);
    }
    dropMovement(id);
  }

  const reversedOperationIds = new Set<string>();
  for (const op of operationMap.values()) {
    if (op.reversesOperationId) reversedOperationIds.add(op.reversesOperationId);
  }
  for (const m of movementMap.values()) {
    if (m.reversesOperationId) reversedOperationIds.add(m.reversesOperationId);
  }

  const groups = new Map<string, Movement[]>();
  // 同一包装在旧条目上已有出库/盘点等后续流水时，优先保留该条目的入库；
  // 否则跨库位重复扫码会丢掉已消耗库存的入库依据，再由校正单把消耗“补回来”。
  const usageByItem = new Map<string, number>();
  for (const m of movementMap.values()) {
    if (m.type === 'in') continue;
    usageByItem.set(m.itemId, (usageByItem.get(m.itemId) ?? 0) + 1);
  }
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

  for (const [sourceKey, group] of groups.entries()) {
    if (group.length <= 1) continue;
    const kept = [...group].sort((a, b) => {
      const usageDiff = (usageByItem.get(a.itemId) ?? 0) - (usageByItem.get(b.itemId) ?? 0);
      return usageDiff !== 0 ? usageDiff : compareByTimeThenId(a, b);
    })[group.length - 1];
    const droppedMovements: Movement[] = [];
    for (const m of group) {
      if (m.id === kept.id) continue;
      droppedMovements.push(m);
      sourceKeySuppressed.add(m.id);
      const dedupedList = sourceDedupedByOp.get(m.operationId);
      if (dedupedList) dedupedList.push(m);
      else sourceDedupedByOp.set(m.operationId, [m]);
      suppressed.add(m.id);
      dropMovement(m.id);
    }
    if (droppedMovements.length > 0) {
      duplicateGroups.push({ sourceKey, keptMovement: kept, droppedMovements });
    }
  }
  if (dropped.length === 0) {
    return { touchedItemIds, suppressedMovementIds: suppressed, duplicateGroups };
  }

  const candidateOpIds = new Set<string>();
  for (const m of dropped) {
    if (m.operationId) candidateOpIds.add(m.operationId);
  }

  const remainingOpIds = new Set<string>();
  for (const m of movementMap.values()) {
    if (m.operationId) remainingOpIds.add(m.operationId);
  }
  const reversalTargets = new Set<string>();
  for (const op of operationMap.values()) {
    const target = normalizedRef(op.reversesOperationId);
    if (target) reversalTargets.add(target);
  }
  for (const opId of candidateOpIds) {
    if (remainingOpIds.has(opId)) continue;
    const op = operationMap.get(opId);
    if (op?.kind === 'inbound' && !reversalTargets.has(opId)) operationMap.delete(opId);
  }

  // 旧设备可能在尚未收到去重结果时，撤销自己被去重掉的入库。
  // 该入库已无有效流水：对应冲正也不应再扣减另一条有效入库，否则库存会归零且留下悬空冲正引用。
  const remainingCountByOp = new Map<string, number>();
  for (const m of movementMap.values()) {
    if (!m.operationId) continue;
    remainingCountByOp.set(m.operationId, (remainingCountByOp.get(m.operationId) ?? 0) + 1);
  }
  const reverseMovementsByTarget = new Map<string, Movement[]>();
  const reversalOpsByTarget = new Map<string, Operation[]>();
  for (const m of movementMap.values()) {
    const ownOp = operationMap.get(m.operationId);
    const targetId = normalizedRef(m.reversesOperationId) || normalizedRef(ownOp?.reversesOperationId);
    if (!targetId) continue;
    if (!m.reversesOperationId && ownOp?.kind !== 'reversal' && !ownOp?.reversesOperationId) continue;
    const list = reverseMovementsByTarget.get(targetId);
    if (list) list.push(m);
    else reverseMovementsByTarget.set(targetId, [m]);
  }
  for (const op of operationMap.values()) {
    const targetId = normalizedRef(op.reversesOperationId);
    if (!targetId) continue;
    const list = reversalOpsByTarget.get(targetId);
    if (list) list.push(op);
    else reversalOpsByTarget.set(targetId, [op]);
  }
  const allReversalTargets = new Set<string>([
    ...Array.from(reverseMovementsByTarget.keys()),
    ...Array.from(reversalOpsByTarget.keys())
  ]);
  for (const targetId of allReversalTargets) {
    if (protectedCompactionUndoTargets.has(targetId)) continue;
    const target = operationMap.get(targetId);
    const reversalOps = reversalOpsByTarget.get(targetId) ?? [];
    const reverseMovements = reverseMovementsByTarget.get(targetId) ?? [];
    if (!target) {
      // 原单不存在时，冲正流水不能作为孤立记录保留（否则完整备份无法通过引用校验）。
      for (const m of reverseMovements) {
        suppressed.add(m.id);
        dropMovement(m.id);
      }
      for (const op of reversalOps) operationMap.delete(op.id);
      continue;
    }
    if (target.kind !== 'inbound') continue;
    const remaining = remainingCountByOp.get(targetId) ?? 0;
    if (remaining === 0 && !partialSourceKeyCompactionUndoTargets.has(targetId)) {
      // 整个入库单因 sourceKey 去重被覆盖：旧设备离线撤销该单时只保留原单用于追溯，冲正流水无效。
      for (const m of reverseMovements) {
        suppressed.add(m.id);
        dropMovement(m.id);
      }
      continue;
    }
    // 多包装入库单只有部分包装被去重：只中和被去重包装对应的冲正流水，保留其它有效包装的撤销。
    const dedupedLines = sourceDedupedByOp.get(targetId) ?? [];
    if (dedupedLines.length === 0) continue;
    const dropIds = new Set<string>();
    const unmatchedDeduped: Movement[] = [];
    // 已确认属于其它保留原流水的确定性冲正 ID：属性兜底只服务旧版非确定性 ID 的冲正，
    // 绝不能在去重包装的冲正已被前序清理时误吞有效包装的确定性冲正。
    const protectedReversalIds = new Set<string>();
    const dedupedIds = new Set(dedupedLines.map((movement) => movement.id));
    for (const original of originalMovementsByOp.get(targetId) ?? []) {
      if (!dedupedIds.has(original.id)) {
        protectedReversalIds.add(deterministicReversalMovementId(targetId, original.id));
      }
    }
    // 第一步按确定性冲正 ID 一一配对，确保同规格多包装不会互相误伤。
    for (const dm of dedupedLines) {
      const expectedId = deterministicReversalMovementId(targetId, dm.id);
      const matched = reverseMovements.find((m) => m.id === expectedId && !dropIds.has(m.id));
      if (matched) dropIds.add(matched.id);
      else unmatchedDeduped.push(dm);
    }
    // 兼容旧快照中非确定性 ID 的冲正：按属性逐条消费，仍保持严格 1 对 1。
    for (const m of reverseMovements) {
      if (dropIds.has(m.id) || protectedReversalIds.has(m.id)) continue;
      const index = unmatchedDeduped.findIndex(
        (dm) => dm.itemId === m.itemId && dm.delta === -m.delta && Math.abs(dm.unitCost - m.unitCost) < 1e-9
      );
      if (index >= 0) {
        dropIds.add(m.id);
        unmatchedDeduped.splice(index, 1);
      }
    }
    const toDrop = reverseMovements.filter((m) => dropIds.has(m.id));
    for (const m of toDrop) {
      suppressed.add(m.id);
      dropMovement(m.id);
    }
    for (const op of reversalOps) {
      const stillHasMovement = Array.from(movementMap.values()).some((m) => m.operationId === op.id);
      if (!stillHasMovement) operationMap.delete(op.id);
    }
  }
  duplicateGroups.sort(
    (a, b) => a.sourceKey.localeCompare(b.sourceKey) || compareByTimeThenId(a.keptMovement, b.keptMovement)
  );
  return { touchedItemIds, suppressedMovementIds: suppressed, duplicateGroups };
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

/**
 * 与 repository/findExistingItem 的优先级一致：立创编号是强身份标识，同编号不同型号文本
 * 仍视为同一物料（避免单机顺序入库合并、跨端合并却拆成两条）；无编号时才按型号匹配。
 */
function naturalKeyOf(item: Item): string | null {
  const code = normCode(item.lcscCode);
  const mpn = mpnKey(item.mpn);
  if (!code && !mpn) return null;
  const location = cleanLine(item.location) || '默认库位';
  const batch = cleanLine(item.batch);
  return JSON.stringify([Boolean(item.isDemo), code ? 'code' : 'mpn', code || mpn, location, batch]);
}

function ownLifetime(item: Item): NaturalKeyLifetime {
  return {
    id: safeText(item.id),
    createdAt: safeText(item.createdAt),
    deletedAt: typeof item.deletedAt === 'string' && item.deletedAt ? item.deletedAt : null
  };
}

function lifetimeOverlaps(a: NaturalKeyLifetime, b: NaturalKeyLifetime): boolean {
  const startA = parseTimeMs(a.createdAt) ?? -Infinity;
  const startB = parseTimeMs(b.createdAt) ?? -Infinity;
  const endA = a.deletedAt ? parseTimeMs(a.deletedAt) ?? Infinity : Infinity;
  const endB = b.deletedAt ? parseTimeMs(b.deletedAt) ?? Infinity : Infinity;
  return startA <= endB && startB <= endA;
}

/**
 * 一个条目（可能是此前归并出的主条目）代表的全部原始生存区间。
 * - 普通条目只有自身 [createdAt, deletedAt 或 ∞]；
 * - 归并条目保留所有成员区间，当前已归档时把历史未结束区间截到本次归档时间；
 * - 归并条目重新活跃时，若历史中已无活跃区间则从最近更新时间开始补一个活跃区间。
 */
function naturalKeyLifetimes(item: Item): NaturalKeyLifetime[] {
  const own = ownLifetime(item);
  const stored: NaturalKeyLifetime[] = [];
  if (Array.isArray(item.naturalKeyHistory)) {
    for (const entry of item.naturalKeyHistory) {
      if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
      if (typeof entry.createdAt !== 'string' || !entry.createdAt) continue;
      const deletedAt = typeof entry.deletedAt === 'string' && entry.deletedAt ? entry.deletedAt : null;
      stored.push({ id: entry.id, createdAt: entry.createdAt, deletedAt });
    }
  }
  if (stored.length === 0) return [own];
  let hasOpen = false;
  const normalized = stored.map((entry) => {
    if (!entry.deletedAt) hasOpen = true;
    if (item.deletedAt && !entry.deletedAt) return { ...entry, deletedAt: item.deletedAt };
    return entry;
  });
  if (!item.deletedAt && !hasOpen) {
    normalized.push({ ...own, createdAt: safeText(item.updatedAt) || own.createdAt });
  }
  return normalized;
}

function uniqueLifetimes(spans: NaturalKeyLifetime[]): NaturalKeyLifetime[] {
  const seen = new Set<string>();
  const out: NaturalKeyLifetime[] = [];
  for (const span of spans) {
    const key = `${span.id}\u0000${span.createdAt}\u0000${span.deletedAt ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(span);
  }
  return out.sort(
    (a, b) =>
      a.id.localeCompare(b.id) ||
      (parseTimeMs(a.createdAt) ?? -Infinity) - (parseTimeMs(b.createdAt) ?? -Infinity) ||
      String(a.deletedAt ?? '').localeCompare(String(b.deletedAt ?? ''))
  );
}

/**
 * 同一自然键下两个条目（或其归并组）是否应归并：必须两边的全部原始成员生存区间两两重叠。
 * 区间重叠不具备传递性：A-C、C-B 重叠不代表 A-B 重叠，因此不能把 A/C/B 并成一组。
 */
function canMergeNaturalKeyItems(a: Item, b: Item): boolean {
  const spansA = naturalKeyLifetimes(a);
  const spansB = naturalKeyLifetimes(b);
  return spansA.every((left) => spansB.every((right) => lifetimeOverlaps(left, right)));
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
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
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
    const lcscCode = nonEmptyText(current.lcscCode, other.lcscCode);
    const isPlaceholderMpn = (value: unknown): boolean => {
      const text = safeText(value);
      return !text || (Boolean(lcscCode) && normCode(text) === normCode(lcscCode));
    };
    const mpn = isPlaceholderMpn(current.mpn) && !isPlaceholderMpn(other.mpn) ? safeText(other.mpn) : safeText(current.mpn);
    current = {
      ...current,
      lcscCode,
      mpn: nonEmptyText(mpn, other.mpn),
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
  const buckets = new Map<string, Item[]>();
  for (const item of itemMap.values()) {
    const key = naturalKeyOf(item);
    if (!key) continue;
    const list = buckets.get(key);
    if (list) list.push(item);
    else buckets.set(key, [item]);
  }
  const remap = new Map<string, string>();
  for (const bucket of buckets.values()) {
    if (bucket.length <= 1) continue;
    // 生存区间重叠不是传递关系：不能使用并查集把 A-C、B-C 连成 {A,B,C}。
    // 以最早创建的条目为锚点做确定性分群，只有与组内所有成员都兼容的条目才合并。
    const ordered = [...bucket].sort((a, b) => {
      const startDiff = (parseTimeMs(a.createdAt) ?? Infinity) - (parseTimeMs(b.createdAt) ?? Infinity);
      return startDiff !== 0 ? startDiff : compareIds(a, b);
    });
    const groups: Item[][] = [];
    for (const item of ordered) {
      const compatible = groups.find((group) => group.every((member) => canMergeNaturalKeyItems(member, item)));
      if (compatible) compatible.push(item);
      else groups.push([item]);
    }
    for (const group of groups) {
      if (group.length <= 1) continue;
      const merged = mergeItemGroup(group);
      const history = uniqueLifetimes(group.flatMap((item) => naturalKeyLifetimes(item)));
      if (history.length > 1) merged.naturalKeyHistory = history;
      for (const item of group) {
        if (item.id === merged.id) continue;
        remap.set(item.id, merged.id);
        itemMap.delete(item.id);
      }
      itemMap.set(merged.id, merged);
    }
  }
  if (remap.size === 0) return remap;

  for (const [id, movement] of movementMap) {
    const targetId = remap.get(movement.itemId);
    if (!targetId) continue;
    const target = itemMap.get(targetId);
    if (!target) continue;
    movementMap.set(id, remapMovementToItem(movement, target));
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

function remapMovementToItem(movement: Movement, target: Item): Movement {
  const mpn = safeText(target.mpn);
  const lcscCode = safeText(target.lcscCode);
  return {
    ...movement,
    itemId: target.id,
    itemMeta: itemSnapshotMeta(target),
    itemLabel: `${mpn || lcscCode || '未命名物料'}${lcscCode ? ' · ' + lcscCode : ''}`
  };
}

function mergeAliasMaps(
  local: Record<string, string> | undefined,
  remote: Record<string, string> | undefined
): Map<string, string> {
  const chosen = new Map<string, string>();
  for (const source of [normalizeAliasMap(local), normalizeAliasMap(remote)]) {
    for (const [from, to] of Object.entries(source)) {
      if (!to || to === from) continue;
      const current = chosen.get(from);
      // 同一旧 ID 在离线分支被归并到不同主条目时，先做确定性选择；
      // 两个主条目随后若仍重复，会在自然键归并阶段再统一。
      if (!current || to > current) chosen.set(from, to);
    }
  }
  const safe = new Map<string, string>();
  for (const from of Array.from(chosen.keys()).sort((a, b) => a.localeCompare(b))) {
    const to = chosen.get(from);
    if (!to || to === from) continue;
    let cursor: string | undefined = to;
    const seen = new Set<string>([from]);
    let cycle = false;
    while (cursor) {
      if (seen.has(cursor)) {
        cycle = true;
        break;
      }
      seen.add(cursor);
      cursor = safe.get(cursor);
    }
    if (!cycle) safe.set(from, to);
  }
  return safe;
}

function normalizeSuppressedIds(...sources: Array<string[] | undefined>): Set<string> {
  const out = new Set<string>();
  for (const source of sources) {
    if (!Array.isArray(source)) continue;
    for (const id of source) {
      if (typeof id === 'string' && id.length > 0 && id.length <= 200) out.add(id);
    }
  }
  return out;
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

  const rawItemMap = mergeItems(local.items, remote.items);
  const aliasPairs = mergeAliasMaps(local.itemAliases, remote.itemAliases);
  const initialAliases = compactAliasMap(aliasPairs.entries());
  // 旧设备仍携带已被归并的旧条目时，不再把它作为独立条目复活；
  // 旧条目上后来发生的资料修改按 LWW 合并进主条目，避免丢失离线期间的库位/备注更新。
  const itemMap = new Map<string, Item>();
  const aliasedItemsByRoot = new Map<string, Item[]>();
  for (const [id, item] of rawItemMap) {
    const target = resolveAliasId(id, initialAliases);
    if (target !== id && rawItemMap.has(target)) {
      const list = aliasedItemsByRoot.get(target);
      if (list) list.push(item);
      else aliasedItemsByRoot.set(target, [item]);
      continue;
    }
    itemMap.set(id, item);
  }
  for (const [rootId, extras] of aliasedItemsByRoot) {
    const canonical = itemMap.get(rootId);
    if (!canonical) continue;
    // 旧别名条目只能补充“严格晚于主条目”的修改：不能凭“未归档活跃态”优先于已归档主条目，
    // 否则旧设备携带更早字段的别名副本会把主条目的较新资料与归档状态回滚。
    const canonicalLww = safeText(canonical.lww);
    const newerExtras = extras.filter((extra) => safeText(extra.lww) > canonicalLww);
    if (newerExtras.length === 0) {
      itemMap.set(rootId, canonical);
      continue;
    }
    const folded = mergeItemGroup([canonical, ...newerExtras]);
    // ID 与生命周期永远保持主条目：资料字段可采纳别名上的更晚修改，但别名不拥有归档/恢复语义。
    folded.id = rootId;
    folded.createdAt = canonical.createdAt;
    folded.deletedAt = canonical.deletedAt;
    const preservedHistory = uniqueLifetimes(
      [canonical, ...newerExtras].flatMap((item) => item.naturalKeyHistory ?? [])
    );
    if (preservedHistory.length > 0) folded.naturalKeyHistory = preservedHistory;
    else delete folded.naturalKeyHistory;
    itemMap.set(rootId, folded);
  }
  const operationMap = unionAppendOnly(local.operations, remote.operations);
  const movementMap = unionAppendOnly(local.movements, remote.movements);
  // 历史脏数据的演示单据若因挂有真实流水而被清除流程转为真实单据，
  // 任何一端已确认其真实归属时，合并后必须保留“非演示”状态，不能因旧快照重新携带 isDemo 而再次阻塞压缩/迁移。
  const realOperationIds = new Set<string>();
  for (const operation of [...local.operations, ...remote.operations]) {
    if (!operation.isDemo) realOperationIds.add(operation.id);
  }
  for (const [id, operation] of operationMap) {
    if (!operation.isDemo || !realOperationIds.has(id)) continue;
    const real: Operation = { ...operation };
    delete real.isDemo;
    operationMap.set(id, real);
  }
  // syncfix 是根据“非合成流水并集”推导出的负库存校正，不是永久业务流水。
  // 每次合并都先剔除旧的合成校正再基于最新并集重算，保证合并满足结合律且 409 重试
  // / 三端乱序同步不会把曾经生成过的校正永久叠加成幽灵库存。
  const existingSyncFixMovementIds = new Set(
    Array.from(movementMap.values())
      .filter((m) => m.id.startsWith('syncfix-mv-'))
      .map((m) => m.id)
  );
  const syncFixOperationIds = new Set(
    Array.from(operationMap.keys()).filter((id) => id.startsWith('syncfix-op-'))
  );
  const stripOperationIds = new Set(syncFixOperationIds);
  const stripMovementIds = new Set(
    Array.from(movementMap.keys()).filter((id) => id.startsWith('syncfix-mv-'))
  );
  for (const [id, operation] of operationMap) {
    if (operation.reversesOperationId?.startsWith('syncfix-op-')) stripOperationIds.add(id);
  }
  for (const [id, movement] of movementMap) {
    if (stripMovementIds.has(id)) continue;
    const ownOperation = operationMap.get(movement.operationId);
    if (
      stripOperationIds.has(movement.operationId) ||
      movement.reversesOperationId?.startsWith('syncfix-op-') ||
      ownOperation?.reversesOperationId?.startsWith('syncfix-op-')
    ) {
      stripMovementIds.add(id);
    }
  }
  for (const id of stripMovementIds) movementMap.delete(id);
  for (const id of stripOperationIds) operationMap.delete(id);
  for (const [id, movement] of movementMap) {
    const targetId = resolveAliasId(movement.itemId, initialAliases);
    if (targetId === movement.itemId) continue;
    const target = itemMap.get(targetId);
    if (target) movementMap.set(id, remapMovementToItem(movement, target));
  }
  const deviceMap = mergeDevices(local.devices, remote.devices);

  // 0) 规范化并集：
  //    - R05：同一原操作的重复冲正只保留一套；
  //    - R06：同一包装 sourceKey 的重复有效入库只保留一条。
  //    两者都在负库存校正之前完成，保证后续校正基于去重后的流水。
  const suppressedMovementIds = normalizeSuppressedIds(local.suppressedMovementIds, remote.suppressedMovementIds);
  const suppressedItemIds = normalizeSuppressedIds(local.suppressedItemIds, remote.suppressedItemIds);
  const suppressedOperationIds = normalizeSuppressedIds(local.suppressedOperationIds, remote.suppressedOperationIds);
  const sourceKeySuppressedMovementIds = normalizeSuppressedIds(
    local.sourceKeySuppressedMovementIds,
    remote.sourceKeySuppressedMovementIds
  );
  // 明确清除的演示/墓碑数据在合并时永久过滤，旧设备或旧快照无法将其复活。
  for (const itemId of suppressedItemIds) itemMap.delete(itemId);
  for (const operationId of suppressedOperationIds) operationMap.delete(operationId);
  const operationsLosingAllMovements = new Set<string>();
  for (const [movementId, movement] of Array.from(movementMap)) {
    if (suppressedItemIds.has(movement.itemId) || suppressedOperationIds.has(movement.operationId)) {
      movementMap.delete(movementId);
      operationsLosingAllMovements.add(movement.operationId);
    }
  }
  // 被墓碑过滤掉全部流水的单据（如离线设备在清除演示数据期间产生的演示出库/撤销）
  // 若仍无任何留存流水，单据头必须一并移除，避免残留演示标记或悬空 reversesOperationId。
  const liveOperationIds = new Set(Array.from(movementMap.values()).map((movement) => movement.operationId));
  const removedOperationIds = new Set<string>(suppressedOperationIds);
  for (const id of stripOperationIds) removedOperationIds.add(id);
  for (const operationId of operationsLosingAllMovements) {
    if (liveOperationIds.has(operationId)) continue;
    operationMap.delete(operationId);
    removedOperationIds.add(operationId);
  }
  let removedDanglingReversal = true;
  while (removedDanglingReversal) {
    removedDanglingReversal = false;
    for (const [id, operation] of Array.from(operationMap)) {
      if (liveOperationIds.has(id)) continue;
      const targetId = normalizedRef(operation.reversesOperationId);
      if (!targetId || !removedOperationIds.has(targetId)) continue;
      operationMap.delete(id);
      removedOperationIds.add(id);
      removedDanglingReversal = true;
    }
  }
  const historyCompaction = resolveHistoryCompaction(local.historyCompaction, remote.historyCompaction);
  const protectedCompactionUndoTargets = new Set<string>();
  const partialSourceKeyCompactionUndoTargets = new Set<string>();
  if (historyCompaction) {
    const cutoffMs = Date.parse(historyCompaction.cutoffAt);
    if (!Number.isFinite(cutoffMs)) throw new Error('历史流水压缩元数据无效，无法安全合并');
    if (!operationMap.has(historyCompaction.openingOperationId)) {
      throw new Error('历史流水压缩缺少期初结转单据，无法安全合并');
    }
    const movementsByOperation = new Map<string, Movement[]>();
    for (const movement of movementMap.values()) {
      const list = movementsByOperation.get(movement.operationId);
      if (list) list.push(movement);
      else movementsByOperation.set(movement.operationId, [movement]);
    }
    const checkCrossCutoffUndo = (targetId: string): void => {
      const target = operationMap.get(targetId);
      if (!target) return;
      const targetMovements = movementsByOperation.get(targetId) ?? [];
      const targetMs = Date.parse(target.createdAt);
      const targetIsPreCutoff =
        (Number.isFinite(targetMs) && targetMs < cutoffMs) ||
        targetMovements.some((movement) => {
          const ms = Date.parse(movement.createdAt);
          return Number.isFinite(ms) && ms < cutoffMs;
        });
      if (!targetIsPreCutoff) return;
      if (target.kind === 'inbound' && targetMovements.length > 0) {
        const sourceKeyDedupedCount = targetMovements.filter((movement) =>
          sourceKeySuppressedMovementIds.has(movement.id)
        ).length;
        if (sourceKeyDedupedCount === targetMovements.length) {
          // 结转前整单已被 sourceKey 去重、从未计入库存：后续按去重逻辑中和冲正，不受跨结转保护。
          return;
        }
        if (sourceKeyDedupedCount > 0) {
          // 多包装单只有部分包装被去重：后续仍需按 1:1 中和被去重包装的冲正，
          // 同时保留其余有效包装撤销对期初余额的扣减，不能把整张单据加入保护集合跳过中和。
          partialSourceKeyCompactionUndoTargets.add(targetId);
          return;
        }
      }
      const isCountOrCostAdjustment =
        (target.kind !== 'inbound' && target.kind !== 'outbound') ||
        targetMovements.some(
          (movement) =>
            typeof movement.stockTarget === 'number' ||
            movement.delta === 0 ||
            movement.source === 'count' ||
            (movement.source === 'import' && /盘点/.test(movement.note))
        );
      if (isCountOrCostAdjustment) {
        throw new Error(
          '检测到结转后对已压缩的盘点或成本调整单据执行撤销，无法自动合并；请恢复压缩前完整备份，或先撤销该操作再重试同步'
        );
      }
      protectedCompactionUndoTargets.add(targetId);
    };
    for (const operation of operationMap.values()) {
      const targetId = normalizedRef(operation.reversesOperationId);
      if (!targetId) continue;
      const operationMs = Date.parse(operation.createdAt);
      const hasPostCutoffMovement = (movementsByOperation.get(operation.id) ?? []).some((movement) => {
        const ms = Date.parse(movement.createdAt);
        return Number.isFinite(ms) && ms >= cutoffMs;
      });
      if ((Number.isFinite(operationMs) && operationMs >= cutoffMs) || hasPostCutoffMovement) {
        checkCrossCutoffUndo(targetId);
      }
    }
    for (const movement of movementMap.values()) {
      if (suppressedMovementIds.has(movement.id)) continue;
      const targetId = normalizedRef(movement.reversesOperationId);
      if (!targetId) continue;
      const movementMs = Date.parse(movement.createdAt);
      if (Number.isFinite(movementMs) && movementMs >= cutoffMs) checkCrossCutoffUndo(targetId);
    }
    for (const movement of movementMap.values()) {
      const winnerOpening =
        movement.isOpening === true && movement.operationId === historyCompaction.openingOperationId;
      if (winnerOpening || suppressedMovementIds.has(movement.id)) continue;
      const movementMs = Date.parse(movement.createdAt);
      if (movement.isOpening === true) {
        throw new Error('检测到不属于当前结转链路的期初流水，无法安全合并；请使用完整备份恢复后再同步');
      }
      if (Number.isFinite(movementMs) && movementMs < cutoffMs) {
        throw new Error(
          '检测到早于最近结转时间的新流水（可能来自尚未同步的旧设备或另一条压缩历史），已停止合并；请先同步所有设备后再执行历史流水压缩'
        );
      }
    }
  }
  const dedupeTouchedItemIds = dedupeReversals(operationMap, movementMap);
  const sourceDedupe = dedupeSourceKeyInbounds(
    operationMap,
    movementMap,
    suppressedMovementIds,
    protectedCompactionUndoTargets,
    historyCompaction ? Date.parse(historyCompaction.cutoffAt) : undefined,
    sourceKeySuppressedMovementIds,
    partialSourceKeyCompactionUndoTargets
  );
  for (const itemId of sourceDedupe.touchedItemIds) dedupeTouchedItemIds.add(itemId);
  // 0.1) 同自然键、同 isDemo 的重复物料归并（两端离线各自新建相同自然键的不同 UUID 条目）。
  //      必须在负库存校正与流水重放之前完成：重复条目的流水已重定向到主条目，校正/库存/成本按完整并集计算。
  const itemRemap = mergeNaturalKeyItems(itemMap, movementMap);
  for (const [oldId, targetId] of itemRemap) aliasPairs.set(oldId, targetId);
  const itemAliases = compactAliasMap(aliasPairs.entries());
  const finalAliases: ItemAliasMap = {};
  for (const [oldId, targetId] of Object.entries(itemAliases)) {
    if (itemMap.has(targetId)) {
      Object.defineProperty(finalAliases, oldId, { value: targetId, enumerable: true, writable: true, configurable: true });
    }
  }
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
  const provisionalByItem = new Map<string, ReturnType<typeof replayStockCost>>();
  for (const [itemId, list] of byItem) provisionalByItem.set(itemId, replayStockCost(list));

  // 同一包装跨库位重复扫码且多个库位都发生了出库：唯一入库只计一次，
  // 用成对的内部结转单把保留条目的库存分摊给缺少入库依据的另一条目，
  // 使两笔实际消耗都被计入且总库存不会凭空增加。
  for (const group of sourceDedupe.duplicateGroups) {
    const keptFinalMovement = movementMap.get(group.keptMovement.id);
    if (!keptFinalMovement) continue;
    const donorId = keptFinalMovement.itemId;
    const donorItem = itemMap.get(donorId);
    if (!donorItem) continue;
    const receiverIds = Array.from(
      new Set(group.droppedMovements.map((m) => itemRemap.get(m.itemId) ?? m.itemId))
    )
      .filter((itemId) => itemId !== donorId && itemMap.has(itemId))
      .sort((a, b) => a.localeCompare(b));
    for (const receiverId of receiverIds) {
      const receiverItem = itemMap.get(receiverId);
      const donorList = byItem.get(donorId);
      const receiverList = byItem.get(receiverId);
      if (!receiverItem || !donorList || !receiverList) continue;
      const donorState = provisionalByItem.get(donorId);
      const receiverState = provisionalByItem.get(receiverId);
      if (!donorState || !receiverState) continue;
      if (receiverState.stock >= 0 || donorState.stock <= 0) continue;
      const transferQty = Math.min(-receiverState.stock, donorState.stock);
      if (transferQty <= 0) continue;

      const basis = `${group.sourceKey}|${donorId}|${receiverId}|${transferQty}|lanstock-source-transfer`;
      const suffix = shortHash(basis) + shortHash(`${basis}|v2`).slice(0, 4);
      const operationId = `sourcetransfer-op-${suffix}`;
      const donorMovementId = `sourcetransfer-out-${suffix}`;
      const receiverMovementId = `sourcetransfer-in-${suffix}`;
      if (movementMap.has(donorMovementId) || movementMap.has(receiverMovementId) || operationMap.has(operationId)) {
        continue;
      }
      const maxTime = [...donorList, ...receiverList].reduce(
        (mx, movement) => Math.max(mx, toTimestamp(movement.createdAt)),
        0
      );
      const createdAt = new Date(maxTime + 1).toISOString();
      const donorModel = donorItem.mpn || donorItem.lcscCode || '未知物料';
      const operation: Operation = {
        id: operationId,
        kind: 'adjust',
        method: 'system',
        title: `同步重复扫码消耗分摊 · ${donorModel}`,
        ref: '',
        project: '',
        actor: '系统',
        note: `同一包装 ${group.sourceKey} 在多个库位扫码并发生出库，按实际消耗从保留条目分摊 ${transferQty} 件到另一库位，请核对库位与实物；该操作不会增加总库存。`,
        createdAt,
        ...(donorItem.isDemo ? { isDemo: true } : {})
      };
      const unitCost = donorState.unitCost;
      const donorMovement: Movement = {
        id: donorMovementId,
        operationId,
        itemId: donorId,
        itemLabel: `${donorItem.mpn || donorItem.lcscCode || '未命名物料'}${donorItem.lcscCode ? ' · ' + donorItem.lcscCode : ''}`,
        itemMeta: itemSnapshotMeta(donorItem),
        type: 'adjust',
        delta: -transferQty,
        unitCost,
        project: '',
        actor: '系统',
        note: '同步重复扫码消耗分摊（转出）',
        source: 'system',
        createdAt,
        ...(donorItem.isDemo ? { isDemo: true } : {})
      };
      const receiverMovement: Movement = {
        id: receiverMovementId,
        operationId,
        itemId: receiverId,
        itemLabel: `${receiverItem.mpn || receiverItem.lcscCode || '未命名物料'}${receiverItem.lcscCode ? ' · ' + receiverItem.lcscCode : ''}`,
        itemMeta: itemSnapshotMeta(receiverItem),
        type: 'adjust',
        delta: transferQty,
        unitCost,
        project: '',
        actor: '系统',
        note: '同步重复扫码消耗分摊（转入）',
        source: 'system',
        createdAt,
        ...(receiverItem.isDemo ? { isDemo: true } : {})
      };
      operationMap.set(operationId, operation);
      movementMap.set(donorMovementId, donorMovement);
      movementMap.set(receiverMovementId, receiverMovement);
      donorList.push(donorMovement);
      receiverList.push(receiverMovement);
      provisionalByItem.set(donorId, replayStockCost(donorList));
      provisionalByItem.set(receiverId, replayStockCost(receiverList));
    }
  }
  const sortedItems = Array.from(itemMap.values()).sort(compareIds);
  for (const item of sortedItems) {
    const list = byItem.get(item.id);
    if (!list || list.length === 0) continue;
    // 盘点类流水表示“设置为绝对库存”，必须按重放后的余额判断超卖，不能把并发盘点的 delta 直接相加。
    const provisional = replayStockCost(list);
    const balance = provisional.stock;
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
    if (!existingSyncFixMovementIds.has(movementId)) stats.corrections += 1;
  }

  // 2) 由最终流水重放库存与成本
  const finalMovements = Array.from(movementMap.values());
  if (historyCompaction) {
    const cutoffMs = Date.parse(historyCompaction.cutoffAt);
    const referencedOperationIds = new Set(finalMovements.map((movement) => movement.operationId));
    const keepOperationIds = new Set<string>([historyCompaction.openingOperationId]);
    for (const [operationId, operation] of operationMap.entries()) {
      if (referencedOperationIds.has(operationId)) {
        keepOperationIds.add(operationId);
        continue;
      }
      const operationMs = Date.parse(operation.createdAt);
      if (!Number.isFinite(operationMs) || operationMs >= cutoffMs) keepOperationIds.add(operationId);
    }
    // 结转后的冲正单需要结转前的原单作为 reversesOperationId 的引用目标；
    // 即使原单的流水已并入期初余额，也必须保留原单记录，否则完整备份校验会失败。
    for (const movement of finalMovements) {
      const targetId = normalizedRef(movement.reversesOperationId);
      if (targetId && operationMap.has(targetId)) keepOperationIds.add(targetId);
    }
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const operationId of Array.from(keepOperationIds)) {
        const targetId = normalizedRef(operationMap.get(operationId)?.reversesOperationId);
        if (targetId && operationMap.has(targetId) && !keepOperationIds.has(targetId)) {
          keepOperationIds.add(targetId);
          expanded = true;
        }
      }
    }
    for (const operationId of Array.from(operationMap.keys())) {
      if (!keepOperationIds.has(operationId)) operationMap.delete(operationId);
    }
  }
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
      // 没有任何剩余流水时成本也归零，保证条目缓存与流水重放口径一致。
      next = { ...item, stock: 0, unitCost: 0 };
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
    devices: Array.from(deviceMap.values()).sort(compareIds),
    itemAliases: finalAliases,
    suppressedMovementIds: Array.from(sourceDedupe.suppressedMovementIds).sort(),
    suppressedItemIds: Array.from(suppressedItemIds).sort(),
    suppressedOperationIds: Array.from(suppressedOperationIds).sort(),
    sourceKeySuppressedMovementIds: Array.from(sourceKeySuppressedMovementIds).sort(),
    ...(historyCompaction ? { historyCompaction } : {})
  };
  return { merged, stats };
}

export function emptySyncData(generatedAt = new Date().toISOString()): SyncData {
  return {
    schemaVersion: 1,
    generatedAt,
    items: [],
    movements: [],
    operations: [],
    devices: [],
    itemAliases: {},
    suppressedMovementIds: []
  };
}
