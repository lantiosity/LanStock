import type { DeviceInfo, Item, Movement, Operation } from '@/types';
import { shortHash } from '@/lib/utils';

/** 生成用于判断本地库存数据是否变化的轻量签名（不用于加密）。 */
export function computeDataSignature(
  items: Item[],
  movements: Movement[],
  operations: Operation[],
  devices: DeviceInfo[] = []
): string {
  const itemSig = items
    .map((i) => `${i.id}:${i.stock}:${i.lww}:${i.deletedAt ?? ''}:${i.updatedAt}:${i.location}:${i.batch}:${i.minStock}`)
    .sort()
    .join('|');
  const opSig = operations
    .map((o) => o.id)
    .sort()
    .join(',');
  const deviceSig = devices
    .map((d) => `${d.id}:${d.name}:${d.lastSeenAt}`)
    .sort()
    .join('|');
  return `${items.length}:${movements.length}:${operations.length}:${shortHash(itemSig)}:${shortHash(opSig)}:${shortHash(deviceSig)}`;
}
