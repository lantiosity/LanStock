import type { Item, Movement, Operation } from '@/types';
import { getReversedOperationIds, isActiveItem, itemStockState } from './inventory';
import { localDateKey, startOfDay } from './format';
import { roundCost } from './normalize';
import { categoryFamily, type CategoryFamily } from './category';

export function activeItemsOf(items: Item[]): Item[] {
  return items.filter(isActiveItem);
}

export function restockItemsOf(items: Item[]): Item[] {
  return items
    .filter((i) => isActiveItem(i) && itemStockState(i) !== 'ok')
    .sort((a, b) => {
      const sa = itemStockState(a);
      const sb = itemStockState(b);
      if (sa !== sb) return sa === 'out' ? -1 : 1;
      const ra = a.minStock > 0 ? a.stock / a.minStock : 0;
      const rb = b.minStock > 0 ? b.stock / b.minStock : 0;
      return ra - rb;
    });
}

export function inventoryTotals(items: Item[]): {
  skuCount: number;
  totalUnits: number;
  totalValue: number;
  lowCount: number;
  outCount: number;
  restockCount: number;
  archivedCount: number;
} {
  let totalUnits = 0;
  let totalValue = 0;
  let lowCount = 0;
  let outCount = 0;
  let skuCount = 0;
  let archivedCount = 0;
  for (const item of items) {
    if (item.deletedAt) {
      archivedCount++;
      continue;
    }
    skuCount++;
    totalUnits += item.stock;
    totalValue += item.stock * item.unitCost;
    const state = itemStockState(item);
    if (state === 'low') lowCount++;
    else if (state === 'out') outCount++;
  }
  return {
    skuCount,
    totalUnits,
    totalValue: Math.round(totalValue * 100) / 100,
    lowCount,
    outCount,
    restockCount: lowCount + outCount,
    archivedCount
  };
}

export function todayFlow(movements: Movement[], now = new Date()): {
  inQty: number;
  outQty: number;
  inOps: number;
  outOps: number;
} {
  const from = startOfDay(now).getTime();
  const to = from + 86_400_000;
  let inQty = 0;
  let outQty = 0;
  const inOps = new Set<string>();
  const outOps = new Set<string>();
  for (const m of movements) {
    const t = new Date(m.createdAt).getTime();
    if (t < from || t >= to || m.isReversal) continue;
    if (m.type === 'in') {
      inQty += m.delta;
      inOps.add(m.operationId);
    } else if (m.type === 'out') {
      outQty += -m.delta;
      outOps.add(m.operationId);
    }
  }
  return { inQty, outQty, inOps: inOps.size, outOps: outOps.size };
}

export type DailyFlow = {
  key: string;
  label: string;
  fullLabel: string;
  inQty: number;
  outQty: number;
};

/** 最近 N 天（含今天）的每日入库/出库数量。 */
export function dailyFlow(movements: Movement[], days = 14, now = new Date()): DailyFlow[] {
  const base = startOfDay(now);
  const buckets: DailyFlow[] = [];
  const index = new Map<string, DailyFlow>();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(base);
    d.setDate(d.getDate() - i);
    const key = localDateKey(d);
    const entry: DailyFlow = {
      key,
      label: `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`,
      fullLabel: `${d.getMonth() + 1}月${d.getDate()}日`,
      inQty: 0,
      outQty: 0
    };
    buckets.push(entry);
    index.set(key, entry);
  }
  for (const m of movements) {
    if (m.isReversal) continue;
    const bucket = index.get(localDateKey(m.createdAt));
    if (!bucket) continue;
    if (m.type === 'in') bucket.inQty += m.delta;
    else if (m.type === 'out') bucket.outQty += -m.delta;
  }
  return buckets;
}

export type CategoryStat = {
  category: string;
  skuCount: number;
  units: number;
  value: number;
  share: number;
};

export function categoryStats(items: Item[]): CategoryStat[] {
  const map = new Map<string, { skuCount: number; units: number; value: number }>();
  for (const item of items) {
    if (!isActiveItem(item)) continue;
    const category = item.category || '其他';
    const entry = map.get(category) ?? { skuCount: 0, units: 0, value: 0 };
    entry.skuCount++;
    entry.units += item.stock;
    entry.value += item.stock * item.unitCost;
    map.set(category, entry);
  }
  const total = Array.from(map.values()).reduce((s, e) => s + e.value, 0);
  return Array.from(map.entries())
    .map(([category, e]) => ({
      category,
      skuCount: e.skuCount,
      units: e.units,
      value: Math.round(e.value * 100) / 100,
      share: total > 0 ? e.value / total : 0
    }))
    .sort((a, b) => b.value - a.value || b.skuCount - a.skuCount);
}

const CATEGORY_COLORS: Record<CategoryFamily, string> = {
  resistor: '#D89B3A',
  capacitor: '#4A89A8',
  inductor: '#7B86C9',
  diode: '#C96A51',
  transistor: '#B67D3B',
  ic: '#1F6F5C',
  connector: '#7A6BB5',
  sensor: '#9A6AAE',
  power: '#4F9A78',
  crystal: '#8A94A6',
  board: '#3F8E88',
  structure: '#9C8F7A',
  other: '#B9B4A8'
};

export function categoryColor(category: string): string {
  return CATEGORY_COLORS[categoryFamily(category)];
}

export type OperationView = {
  operation: Operation;
  movements: Movement[];
  reversed: boolean;
  reversedBy: string | null;
  netDelta: number;
  totalIn: number;
  totalOut: number;
  totalAdjust: number;
  totalAbs: number;
  amount: number;
  lineCount: number;
  itemCount: number;
};

/** 把单据与流水组合成适合界面展示的视图（按时间倒序）。 */
export function buildOperationViews(operations: Operation[], movements: Movement[]): OperationView[] {
  const byOp = new Map<string, Movement[]>();
  for (const m of movements) {
    const list = byOp.get(m.operationId);
    if (list) list.push(m);
    else byOp.set(m.operationId, [m]);
  }
  const reversedBy = new Map<string, string>();
  for (const op of operations) {
    if (op.reversesOperationId) reversedBy.set(op.reversesOperationId, op.id);
  }
  const views: OperationView[] = [];
  for (const op of operations) {
    const list = (byOp.get(op.id) ?? []).slice().sort((a, b) => b.delta - a.delta || a.id.localeCompare(b.id));
    if (list.length === 0) continue;
    let totalIn = 0;
    let totalOut = 0;
    let totalAdjust = 0;
    let netDelta = 0;
    let amount = 0;
    const itemIds = new Set<string>();
    for (const m of list) {
      netDelta += m.delta;
      itemIds.add(m.itemId);
      amount += Math.abs(m.delta) * m.unitCost;
      if (m.type === 'in') totalIn += Math.abs(m.delta);
      else if (m.type === 'out') totalOut += Math.abs(m.delta);
      else totalAdjust += m.delta;
    }
    views.push({
      operation: op,
      movements: list,
      reversed: reversedBy.has(op.id),
      reversedBy: reversedBy.get(op.id) ?? null,
      netDelta,
      totalIn,
      totalOut,
      totalAdjust,
      totalAbs: totalIn + totalOut + Math.abs(list.filter((m) => m.type === 'adjust').reduce((s, m) => s + m.delta, 0)),
      amount: roundCost(amount),
      lineCount: list.length,
      itemCount: itemIds.size
    });
  }
  return views.sort((a, b) => b.operation.createdAt.localeCompare(a.operation.createdAt) || b.operation.id.localeCompare(a.operation.id));
}
