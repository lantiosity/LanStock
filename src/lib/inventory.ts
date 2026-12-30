import type {
  Item,
  Operation,
  OutboundPlan,
  OutboundRequirement,
  PlannedAllocation,
  PlannedOutboundLine
} from '@/types';
import { cleanLine, mpnKey, normCode, roundCost } from './normalize';

export function isActiveItem(item: Item): boolean {
  return !item.deletedAt;
}

/**
 * 旧版/损坏本地记录可能缺失字段或包含非字符串值：
 * 统一安全转换为字符串，避免排序、匹配等访问器调用 localeCompare 时抛 TypeError。
 */
export function safeText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return String(value);
}

export type StockState = 'ok' | 'low' | 'out';

/** 库存状态：缺货优先于低库存。 */
export function itemStockState(item: Pick<Item, 'stock' | 'minStock'>): StockState {
  if (item.stock <= 0) return 'out';
  if (item.minStock > 0 && item.stock <= item.minStock) return 'low';
  return 'ok';
}

export function needsRestock(item: Pick<Item, 'stock' | 'minStock'>): boolean {
  return itemStockState(item) !== 'ok';
}

export function partKey(lcscCode: string, mpn: string): string {
  return normCode(lcscCode) || `M:${mpnKey(mpn)}`;
}

type PartIdentityInput = {
  lcscCode?: string;
  mpn?: string;
  location?: string;
  batch?: string;
  defaultLocation?: string;
};

export type ExistingItemMatches = {
  byCode: Item[];
  byMpn: Item[];
};

/**
 * 返回“同物料 + 同库位 + 同批次”的全部可能条目，编号匹配与型号匹配分别保留。
 * 入库沿用编号优先；盘点等覆盖写入必须检查两组并集是否唯一，避免把实盘总数写给其中一条。
 */
export function matchExistingItems(items: Item[], input: PartIdentityInput): ExistingItemMatches {
  const code = normCode(input.lcscCode);
  const mkey = mpnKey(input.mpn);
  if (!code && !mkey) return { byCode: [], byMpn: [] };
  const loc = cleanLine(input.location) || input.defaultLocation || '默认库位';
  const batch = cleanLine(input.batch);
  const candidates = items.filter(
    (item) => isActiveItem(item) && cleanLine(item.location) === loc && cleanLine(item.batch) === batch
  );
  const sortCandidates = (list: Item[]): Item[] =>
    list.sort(
      (a, b) =>
        safeText(a.createdAt).localeCompare(safeText(b.createdAt)) || safeText(a.id).localeCompare(safeText(b.id))
    );
  let byCode: Item[] = [];
  if (code) {
    byCode = sortCandidates(candidates.filter((item) => item.lcscCode === code));
  }
  let byMpn: Item[] = [];
  if (mkey) {
    byMpn = sortCandidates(
      candidates.filter((item) => {
        if (mpnKey(item.mpn) !== mkey) return false;
        // 型号相同但立创编号明确冲突时，不合并（可能是不同料号/替代料）
        return !code || !item.lcscCode || item.lcscCode === code;
      })
    );
  }
  return { byCode, byMpn };
}

/** 在现有库存中寻找“同物料 + 同库位 + 同批次”的条目（编号优先，其次型号）。 */
export function findExistingItem(items: Item[], input: PartIdentityInput): Item | undefined {
  const matches = matchExistingItems(items, input);
  return matches.byCode[0] ?? matches.byMpn[0];
}

/** 根据扫码内容或纯文本在库存里寻找有货的候选条目（FIFO 顺序）。 */
export function findStockCandidates(
  items: Item[],
  query: { lcscCode?: string; mpn?: string; pdiItemId?: string }
): Item[] {
  const active = items.filter((item) => isActiveItem(item) && item.stock > 0);
  if (query.pdiItemId) return active.filter((i) => i.id === query.pdiItemId);
  const code = normCode(query.lcscCode);
  const mkey = mpnKey(query.mpn);
  let list = code ? active.filter((item) => item.lcscCode === code) : [];
  if (list.length === 0 && mkey) list = active.filter((item) => mpnKey(item.mpn) === mkey);
  return sortFifo(list);
}

export function sortFifo<T extends Pick<Item, 'createdAt' | 'id'>>(items: T[]): T[] {
  return [...items].sort(
    (a, b) => safeText(a.createdAt).localeCompare(safeText(b.createdAt)) || safeText(a.id).localeCompare(safeText(b.id))
  );
}

export type InventorySortKey = 'category' | 'smart' | 'updated' | 'stock-asc' | 'stock-desc' | 'value-desc' | 'name';

function sortStateRank(item: Pick<Item, 'stock' | 'minStock'>): number {
  const state = itemStockState(item);
  return state === 'out' ? 0 : state === 'low' ? 1 : 2;
}

/**
 * 库存页列表排序（纯函数）：
 * 对旧记录缺失/非字符串的 createdAt、updatedAt、mpn、id 做安全字符串处理，避免页面排序抛 TypeError。
 */
export function sortInventoryItems(items: Item[], sort: InventorySortKey, archived = false): Item[] {
  const list = items.slice();
  const byCreated = (a: Item, b: Item) =>
    safeText(a.createdAt).localeCompare(safeText(b.createdAt)) || safeText(a.id).localeCompare(safeText(b.id));
  const byUpdatedDesc = (a: Item, b: Item) =>
    safeText(b.updatedAt).localeCompare(safeText(a.updatedAt)) || safeText(a.id).localeCompare(safeText(b.id));
  const byMpn = (a: Item, b: Item) => safeText(a.mpn).localeCompare(safeText(b.mpn));

  if (sort === 'category') {
    list.sort((a, b) => {
      const categoryA = safeText(a.category);
      const categoryB = safeText(b.category);
      if (!categoryA && categoryB) return 1;
      if (categoryA && !categoryB) return -1;
      return categoryA.localeCompare(categoryB, 'zh-CN') || byMpn(a, b) || byCreated(a, b);
    });
  } else if (sort === 'smart') {
    if (archived) {
      list.sort(byUpdatedDesc);
    } else {
      list.sort((a, b) => {
        const r = sortStateRank(a) - sortStateRank(b);
        if (r !== 0) return r;
        const ra = a.minStock > 0 ? a.stock / a.minStock : Number.POSITIVE_INFINITY;
        const rb = b.minStock > 0 ? b.stock / b.minStock : Number.POSITIVE_INFINITY;
        if (ra !== rb) return ra - rb;
        return byCreated(a, b);
      });
    }
  } else if (sort === 'updated') {
    list.sort(byUpdatedDesc);
  } else if (sort === 'stock-asc') {
    list.sort((a, b) => a.stock - b.stock || byMpn(a, b));
  } else if (sort === 'stock-desc') {
    list.sort((a, b) => b.stock - a.stock || byMpn(a, b));
  } else if (sort === 'value-desc') {
    list.sort((a, b) => b.stock * b.unitCost - a.stock * a.unitCost || byMpn(a, b));
  } else {
    list.sort((a, b) => safeText(a.mpn).localeCompare(safeText(b.mpn), 'zh-CN') || byCreated(a, b));
  }
  return list;
}

/**
 * 生成出库规划（不写库）。同一物料多个批次按入库时间 FIFO 分配；
 * 多条需求依次占用库存，避免重复分配。
 */
export function planOutbound(items: Item[], requirements: OutboundRequirement[]): OutboundPlan {
  const remaining = new Map<string, number>();
  for (const item of items) remaining.set(item.id, isActiveItem(item) ? Math.max(0, item.stock) : 0);

  const active = items.filter(isActiveItem);
  const lines: PlannedOutboundLine[] = [];

  for (let idx = 0; idx < requirements.length; idx++) {
    const req = requirements[idx];
    if (!Number.isFinite(req.qty) || !Number.isInteger(req.qty) || req.qty <= 0) {
      throw new Error(`第 ${idx + 1} 行需求数量必须为正整数`);
    }

    let matchedBy: PlannedOutboundLine['matchedBy'] = 'none';
    let candidates: Item[] = [];

    if (req.preferredItemId) {
      const picked = active.find((item) => item.id === req.preferredItemId);
      if (picked) {
        candidates = [picked];
        matchedBy = 'manual';
      }
    } else {
      const code = normCode(req.lcscCode);
      const mkey = mpnKey(req.mpn);
      if (code) {
        const codeMatches = active.filter((item) => item.lcscCode === code);
        if (codeMatches.some((item) => (remaining.get(item.id) ?? 0) > 0)) {
          candidates = codeMatches;
          matchedBy = 'lcsc';
        } else if (mkey) {
          const byMpn = active.filter((item) => mpnKey(item.mpn) === mkey);
          if (byMpn.some((item) => (remaining.get(item.id) ?? 0) > 0)) {
            candidates = byMpn;
            matchedBy = 'mpn';
          } else if (codeMatches.length) {
            candidates = codeMatches;
            matchedBy = 'lcsc';
          } else if (byMpn.length) {
            candidates = byMpn;
            matchedBy = 'mpn';
          }
        } else if (codeMatches.length) {
          candidates = codeMatches;
          matchedBy = 'lcsc';
        }
      } else if (mkey) {
        const byMpn = active.filter((item) => mpnKey(item.mpn) === mkey);
        if (byMpn.length) {
          candidates = byMpn;
          matchedBy = 'mpn';
        }
      }
    }

    const ordered = sortFifo(candidates);
    const available = ordered.reduce((acc, item) => acc + (remaining.get(item.id) ?? 0), 0);

    let need = req.qty;
    const allocations: PlannedAllocation[] = [];
    for (const item of ordered) {
      if (need <= 0) break;
      const left = remaining.get(item.id) ?? 0;
      if (left <= 0) continue;
      const take = Math.min(left, need);
      allocations.push({
        itemId: item.id,
        qty: take,
        unitCost: item.unitCost,
        location: item.location,
        batch: item.batch,
        createdAt: item.createdAt
      });
      remaining.set(item.id, left - take);
      need -= take;
    }

    const fulfilled = allocations.reduce((acc, a) => acc + a.qty, 0);
    const shortage = req.qty - fulfilled;
    const status: PlannedOutboundLine['status'] =
      matchedBy === 'none' ? 'unmatched' : shortage === 0 ? 'full' : fulfilled > 0 ? 'partial' : 'shortage';

    lines.push({
      requirement: req,
      matchedBy,
      allocations,
      available,
      fulfilled,
      shortage,
      status
    });
  }

  const totalRequested = lines.reduce((acc, l) => acc + l.requirement.qty, 0);
  const totalFulfilled = lines.reduce((acc, l) => acc + l.fulfilled, 0);
  const totalShortage = lines.reduce((acc, l) => acc + l.shortage, 0);
  const totalCost = roundCost(
    lines.reduce((acc, l) => acc + l.allocations.reduce((c, a) => c + a.qty * a.unitCost, 0), 0)
  );
  return {
    lines,
    totalRequested,
    totalFulfilled,
    totalShortage,
    totalCost,
    shortages: lines.filter((l) => l.shortage > 0)
  };
}

export type OutboundPoolSelection = {
  plan: OutboundPlan | null;
  isDemo: boolean;
  error: string | null;
};

/**
 * 为界面选择「真实」或「演示」出库池并生成规划（绝不混用同一池中的两种库存）。
 *
 * 规则：
 * - 任一行手动指定了库存条目时，整单只能使用该条目所属的池；手动指定的条目不可用
 *   或同时指定了演示与真实条目时返回错误，避免静默改为匹配其他批次或混合扣减。
 * - 未手动指定时优先使用真实库存；真实池完全无法满足任何数量时才回退演示池，
 *   这样载入演示数据试算 BOM 的流程可用，而真实出库不会被演示批次占用。
 * 调用方必须把返回的 isDemo 原样传给仓储的 outbound，保证与规划使用同一池。
 */
export function planOutboundForPool(
  items: Item[],
  requirements: OutboundRequirement[]
): OutboundPoolSelection {
  const active = items.filter(isActiveItem);
  const byId = new Map(active.map((item) => [item.id, item] as const));
  const preferredPools = new Set<boolean>();
  for (const requirement of requirements) {
    if (!requirement.preferredItemId) continue;
    const picked = byId.get(requirement.preferredItemId);
    if (!picked) {
      return {
        plan: null,
        isDemo: false,
        error: '手动指定的库存条目不存在或已归档，请重新选择'
      };
    }
    preferredPools.add(Boolean(picked.isDemo));
  }
  if (preferredPools.size > 1) {
    return {
      plan: null,
      isDemo: false,
      error: '同一张出库单不能同时包含演示库存与真实库存，请分批出库'
    };
  }

  const attempt = (pool: Item[], isDemo: boolean): OutboundPoolSelection => {
    try {
      return { plan: planOutbound(pool, requirements), isDemo, error: null };
    } catch (error) {
      return {
        plan: null,
        isDemo,
        error: error instanceof Error ? error.message : '生成出库计划失败'
      };
    }
  };

  if (preferredPools.size === 1) {
    const isDemo = preferredPools.has(true);
    return attempt(
      active.filter((item) => Boolean(item.isDemo) === isDemo),
      isDemo
    );
  }

  const realSelection = attempt(
    active.filter((item) => !item.isDemo),
    false
  );
  if (realSelection.plan && realSelection.plan.totalFulfilled > 0) return realSelection;
  // 需求本身非法时真实池与演示池都会抛同样的错，直接返回真实池的错误供排查。
  if (!realSelection.plan) return realSelection;

  const demoPool = active.filter((item) => Boolean(item.isDemo));
  if (demoPool.length > 0) {
    const demoSelection = attempt(demoPool, true);
    if (demoSelection.plan && demoSelection.plan.totalFulfilled > 0) return demoSelection;
  }
  return realSelection;
}

export function validateOutboundPlan(plan: OutboundPlan, allowPartial: boolean): void {
  if (plan.lines.length === 0) throw new Error('没有可出库的明细');
  if (plan.totalFulfilled <= 0) throw new Error('库存不足，没有任何明细可以出库');
  if (!allowPartial && plan.totalShortage > 0) {
    throw new Error(`仍有 ${plan.shortages.length} 行缺料，共缺 ${plan.totalShortage} 件；如需仅出库有货部分，请开启“允许部分出库”`);
  }
}

/** 已撤销（存在冲正单据）的原单据 id 集合。 */
export function getReversedOperationIds(operations: Operation[]): Set<string> {
  const set = new Set<string>();
  for (const op of operations) {
    if (op.reversesOperationId) set.add(op.reversesOperationId);
  }
  return set;
}

export function isOperationReversed(op: Operation, operations: Operation[]): boolean {
  return operations.some((other) => other.reversesOperationId === op.id);
}

export function operationDirection(op: Operation): 'in' | 'out' | 'adjust' | 'undo' {
  if (op.kind === 'reversal') return 'undo';
  if (op.kind === 'inbound') return 'in';
  if (op.kind === 'outbound') return 'out';
  return 'adjust';
}
