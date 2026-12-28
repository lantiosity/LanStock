import type { Item } from '@/types';
import { itemStockState } from '@/lib/inventory';
import { Badge } from './Badge';

export function StockStatusBadge({ item, short = false }: { item: Pick<Item, 'stock' | 'minStock'>; short?: boolean }) {
  const state = itemStockState(item);
  if (state === 'out') return <Badge tone="red" dot>{short ? '缺货' : '已缺货'}</Badge>;
  if (state === 'low') return <Badge tone="amber" dot>{short ? '偏低' : '低库存'}</Badge>;
  return <Badge tone="green" dot>{short ? '正常' : '库存正常'}</Badge>;
}
