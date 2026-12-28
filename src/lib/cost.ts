import { roundCost } from './normalize';

export type StockCost = { stock: number; unitCost: number };

/**
 * 移动加权平均成本法。
 * - 入库（delta > 0）：按数量加权。
 * - 出库/冲减（delta < 0）：按给定成本扣减；若扣减价与当前均价不同，剩余均价随之修正。
 * - 清零后保留最后一次均价，便于下次入库前展示。
 */
export function applyStockCost(stock: number, avgCost: number, delta: number, unitCost: number): StockCost {
  if (!Number.isFinite(delta) || !Number.isInteger(delta)) throw new Error('库存变动数量必须为整数');
  if (!Number.isFinite(unitCost) || unitCost < 0) throw new Error('成本单价不能为负数');
  const newStock = stock + delta;
  if (newStock < 0) throw new Error('库存不足，无法完成扣减');
  if (newStock === 0) {
    return { stock: 0, unitCost: roundCost(avgCost) };
  }
  if (delta > 0) {
    return {
      stock: newStock,
      unitCost: roundCost((stock * avgCost + delta * unitCost) / newStock)
    };
  }
  if (delta < 0) {
    const qty = -delta;
    const raw = (stock * avgCost - qty * unitCost) / newStock;
    return { stock: newStock, unitCost: roundCost(Math.max(0, raw)) };
  }
  return { stock, unitCost: roundCost(avgCost) };
}

export function stockValue(stock: number, unitCost: number): number {
  return Math.round(stock * unitCost * 100) / 100;
}
