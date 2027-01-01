import type { HistoryCompaction, Item, Movement, Operation, SyncData } from '@/types';
import { roundCost } from '@/lib/normalize';
import { shortHash, uid } from '@/lib/utils';
import { replayStockCost, replayStockCostRaw } from './merge';

export type HistoryCompactionOptions = {
  /** 仅结转早于该时间点的流水；必须晚于上次结转时间且不晚于当前时间。 */
  cutoffAt: string;
  actor?: string;
  now?: Date;
  /** 仅测试/内部复现使用；默认生成随机 ID。 */
  compactionId?: string;
};

export type HistoryCompactionPlan = {
  data: SyncData;
  compaction: HistoryCompaction;
  summary: {
    compactedMovements: number;
    retainedMovements: number;
    openingMovements: number;
    removedOperations: number;
    suppressedMovementIds: number;
  };
};

export class HistoryCompactionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HistoryCompactionError';
  }
}

function fail(message: string): never {
  throw new HistoryCompactionError(message);
}

function timeOf(value: string, label: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) fail(`${label}不是有效时间，已取消压缩`);
  return ms;
}

function openingLabel(item: Pick<Item, 'mpn' | 'lcscCode'>): string {
  return `${item.mpn || item.lcscCode || '未命名物料'}${item.lcscCode ? ' · ' + item.lcscCode : ''}`;
}

function openingMeta(item: Item): Movement['itemMeta'] {
  return { mpn: item.mpn, lcscCode: item.lcscCode, pkg: item.pkg, location: item.location, batch: item.batch };
}

/** 64 位确定性标识（两段独立 FNV-1a），避免 32 位哈希碰撞在落库时静默覆盖物料流水。 */
function stableIdHash(input: string): string {
  return `${shortHash(input)}${shortHash(`lanstock-v2|${input}`)}`;
}

/**
 * 规划一次“期初结转 / 快照压缩”：
 * - 早于 cutoffAt 的流水按物料重放后，改用一条期初余额流水（in 或 delta=0 adjust）表达；
 * - 旧流水 ID 加入 suppressedMovementIds，旧客户端合并快照时也会丢弃这些流水；
 * - 旧单据从活动账本移除；期初操作与留存流水保留；
 * - 跨越结转时点的冲正/撤销或同一单据拆到两侧时拒绝压缩；
 * - 压缩前校验逐物料重放结果（库存与移动均价）与压缩前完全一致。
 *
 * 本函数为纯函数，不访问数据库；仓储层负责先导出备份并在事务内写入结果。
 */
export function planHistoryCompaction(data: SyncData, options: HistoryCompactionOptions): HistoryCompactionPlan {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const cutoffMs = timeOf(options.cutoffAt, '结转时间');
  if (cutoffMs > now.getTime()) fail('结转时间不能晚于当前时间，已取消压缩');
  if (cutoffMs <= 0) fail('结转时间无效，已取消压缩');
  const cutoffIso = new Date(cutoffMs).toISOString();
  const previous = data.historyCompaction;
  if (previous) {
    const previousCutoff = timeOf(previous.cutoffAt, '上次结转时间');
    if (cutoffMs <= previousCutoff) {
      fail('新的结转时间必须晚于上次结转时间，已取消压缩');
    }
  }
  if (data.items.some((item) => item.isDemo) || data.movements.some((m) => m.isDemo) || data.operations.some((o) => o.isDemo)) {
    fail('检测到演示数据，请先清除演示数据后再压缩历史流水');
  }

  const compactionId = options.compactionId?.trim() || uid('compact');
  const lineage = [...(previous?.lineage ?? (previous ? [previous.id] : [])), compactionId];
  if (new Set(lineage).size !== lineage.length) fail('压缩标识与既有结转链路冲突，已取消压缩');
  const openingOperationId = `opening-op-${stableIdHash(`${compactionId}|operation`)}`;
  if (data.operations.some((op) => op.id === openingOperationId)) {
    fail('期初结转单据标识冲突，请重试');
  }

  const operationsById = new Map<string, Operation>();
  for (const op of data.operations) {
    if (operationsById.has(op.id)) fail(`单据 ID 重复：${op.id}，已取消压缩`);
    operationsById.set(op.id, op);
  }
  const itemsById = new Map<string, Item>();
  for (const item of data.items) itemsById.set(item.id, item);
  const seenMovementIds = new Set<string>();
  const movementTimeById = new Map<string, number>();
  const movementIdsByOp = new Map<string, string[]>();
  for (const movement of data.movements) {
    if (seenMovementIds.has(movement.id)) fail(`流水 ID 重复：${movement.id}，已取消压缩`);
    seenMovementIds.add(movement.id);
    movementTimeById.set(movement.id, timeOf(movement.createdAt, `流水 ${movement.id} 的创建时间`));
    const list = movementIdsByOp.get(movement.operationId);
    if (list) list.push(movement.id);
    else movementIdsByOp.set(movement.operationId, [movement.id]);
  }

  const preMovements: Movement[] = [];
  const retainedMovements: Movement[] = [];
  for (const movement of data.movements) {
    if ((movementTimeById.get(movement.id) ?? 0) < cutoffMs) preMovements.push(movement);
    else retainedMovements.push(movement);
  }
  if (preMovements.length === 0) {
    fail('没有早于所选结转时间的流水可压缩，请选择更晚的时间点');
  }

  // 同一单据的流水不能被切到结转时间两侧；跨越结转时点的冲正/撤销会使历史无法安全合并。
  for (const [opId, movementIds] of movementIdsByOp) {
    let hasPre = false;
    let hasPost = false;
    for (const id of movementIds) {
      if ((movementTimeById.get(id) ?? 0) < cutoffMs) hasPre = true;
      else hasPost = true;
    }
    if (hasPre && hasPost) {
      fail(`单据 ${opId} 的流水跨越所选结转时间，请调整结转时间后重试`);
    }
  }
  const sideOfOperation = (opId: string): 'pre' | 'post' | undefined => {
    const movementIds = movementIdsByOp.get(opId);
    if (movementIds && movementIds.length > 0) {
      return (movementTimeById.get(movementIds[0]) ?? 0) < cutoffMs ? 'pre' : 'post';
    }
    const op = operationsById.get(opId);
    if (!op) return undefined;
    const opMs = Date.parse(op.createdAt);
    return Number.isFinite(opMs) && opMs < cutoffMs ? 'pre' : 'post';
  };
  for (const op of data.operations) {
    const targetId = typeof op.reversesOperationId === 'string' ? op.reversesOperationId.trim() : '';
    if (!targetId) continue;
    const targetSide = sideOfOperation(targetId);
    const ownSide = sideOfOperation(op.id);
    if (targetSide && ownSide && targetSide !== ownSide) {
      fail('存在跨越所选结转时间的撤销/冲正记录，请调整结转时间后重试');
    }
  }
  for (const movement of data.movements) {
    const targetId = typeof movement.reversesOperationId === 'string' ? movement.reversesOperationId.trim() : '';
    if (!targetId) continue;
    const targetSide = sideOfOperation(targetId);
    if (!targetSide) continue;
    const ownSide = (movementTimeById.get(movement.id) ?? 0) < cutoffMs ? 'pre' : 'post';
    if (targetSide !== ownSide) {
      fail('存在跨越所选结转时间的冲正流水，请调整结转时间后重试');
    }
  }

  // 逐物料重放结转前状态，生成期初余额。
  const preByItem = new Map<string, Movement[]>();
  for (const movement of preMovements) {
    const list = preByItem.get(movement.itemId);
    if (list) list.push(movement);
    else preByItem.set(movement.itemId, [movement]);
  }
  const openingCreatedAt = new Date(cutoffMs - 1).toISOString();
  const actor = (options.actor ?? '').trim() || '系统';
  const openingMovements: Movement[] = [];
  for (const [itemId, list] of Array.from(preByItem.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    const item = itemsById.get(itemId);
    if (!item) fail(`流水引用了不存在的物料 ${itemId}，无法生成期初结转，请先修复数据`);
    const state = replayStockCostRaw(list);
    if (state.stock < 0) {
      fail(`物料“${openingLabel(item)}”在结转时间前库存为负（${state.stock}），请先处理相关流水`);
    }
    // 库存为 0 且没有成本可保留时无需生成零数量期初流水。
    if (state.stock === 0 && state.unitCost === 0) continue;
    const movement: Movement = {
      id: `opening-mv-${stableIdHash(`${compactionId}|${itemId}`)}`,
      operationId: openingOperationId,
      itemId,
      itemLabel: openingLabel(item),
      itemMeta: openingMeta(item),
      type: state.stock > 0 ? 'in' : 'adjust',
      delta: state.stock,
      unitCost: state.unitCost,
      project: '',
      createdAt: openingCreatedAt,
      actor,
      note: `期初结转：${cutoffIso} 之前的流水已压缩为结余`,
      source: 'system',
      isOpening: true
    };
    if (seenMovementIds.has(movement.id)) fail('期初结转流水标识冲突，请重试');
    seenMovementIds.add(movement.id);
    openingMovements.push(movement);
  }

  const openingOperation: Operation = {
    id: openingOperationId,
    kind: 'adjust',
    method: 'system',
    title: `期初结转 · ${cutoffIso.slice(0, 10)}`,
    ref: '',
    project: '',
    actor,
    note: `压缩 ${cutoffIso} 之前的 ${preMovements.length} 条流水为 ${openingMovements.length} 条期初结余；原始明细见压缩前导出的完整备份。`,
    createdAt: openingCreatedAt
  };
  const retainedOpIds = new Set(retainedMovements.map((m) => m.operationId));
  const removedOps = new Set<string>();
  const operations = data.operations.filter((op) => {
    if (op.id === openingOperationId) return true;
    if (retainedOpIds.has(op.id)) return true;
    const opMs = Date.parse(op.createdAt);
    if (!Number.isFinite(opMs) || opMs >= cutoffMs) return true;
    removedOps.add(op.id);
    return false;
  });
  operations.push(openingOperation);

  const suppressed = new Set<string>(Array.isArray(data.suppressedMovementIds) ? data.suppressedMovementIds : []);
  for (const movement of preMovements) suppressed.add(movement.id);
  const movements = [...retainedMovements, ...openingMovements].sort((a, b) => a.id.localeCompare(b.id));
  operations.sort((a, b) => a.id.localeCompare(b.id));
  if (new Set(movements.map((movement) => movement.id)).size !== movements.length) {
    fail('期初结转流水标识冲突，请重试');
  }
  if (new Set(operations.map((operation) => operation.id)).size !== operations.length) {
    fail('期初结转单据标识冲突，请重试');
  }

  // 压缩前后逐物料重放结果必须完全一致，否则不落库。
  const fullByItem = new Map<string, Movement[]>();
  for (const movement of data.movements) {
    const list = fullByItem.get(movement.itemId);
    if (list) list.push(movement);
    else fullByItem.set(movement.itemId, [movement]);
  }
  const nextByItem = new Map<string, Movement[]>();
  for (const movement of movements) {
    const list = nextByItem.get(movement.itemId);
    if (list) list.push(movement);
    else nextByItem.set(movement.itemId, [movement]);
  }
  for (const [itemId, fullList] of fullByItem) {
    const before = replayStockCost(fullList);
    const after = replayStockCost(nextByItem.get(itemId) ?? []);
    if (after.stock !== before.stock || roundCost(after.unitCost) !== roundCost(before.unitCost)) {
      const item = itemsById.get(itemId);
      fail(
        `压缩校验失败：物料“${item ? openingLabel(item) : itemId}”重放结果不一致（库存 ${before.stock}→${after.stock}，均价 ${before.unitCost}→${after.unitCost}），已取消压缩`
      );
    }
  }

  const compaction: HistoryCompaction = {
    id: compactionId,
    cutoffAt: cutoffIso,
    compactedAt: nowIso,
    openingOperationId,
    compactedMovementCount: preMovements.length,
    openingMovementCount: openingMovements.length,
    lineage
  };
  const nextData: SyncData = {
    ...data,
    schemaVersion: 1,
    generatedAt: nowIso,
    items: data.items,
    movements,
    operations,
    suppressedMovementIds: Array.from(suppressed).sort(),
    historyCompaction: compaction
  };
  return {
    data: nextData,
    compaction,
    summary: {
      compactedMovements: preMovements.length,
      retainedMovements: retainedMovements.length,
      openingMovements: openingMovements.length,
      removedOperations: removedOps.size,
      suppressedMovementIds: nextData.suppressedMovementIds?.length ?? 0
    }
  };
}
