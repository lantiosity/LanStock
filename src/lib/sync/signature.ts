import type { DeviceInfo, Item, Movement, Operation } from '@/types';
import { shortHash } from '@/lib/utils';
import { stableStringify } from './merge';

/**
 * 生成用于判断本地库存数据是否变化的轻量签名（不用于加密）。
 * 物料的全部文本与派生字段（规格参数、备注、主图地址、图标偏好、单价、库存与估值等）
 * 都参与签名，任何文本/价值变化都能触发自动同步。
 */
export function computeDataSignature(
  items: Item[],
  movements: Movement[],
  operations: Operation[],
  devices: DeviceInfo[] = []
): string {
  const itemSig = items
    .map((item) => stableStringify(item))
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
