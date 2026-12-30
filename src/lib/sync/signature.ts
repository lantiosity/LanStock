import type { DeviceInfo, Item, Movement, Operation } from '@/types';
import { shortHash } from '@/lib/utils';
import { stableStringify } from './merge';

/**
 * 设备元数据签名：只包含设备身份、名称与创建时间，**不包含 lastSeenAt 心跳**。
 * 每个标签页/设备同步时都会刷新心跳，若把心跳计入业务数据签名，各标签页会互相
 * 认为“本地有改动”而反复上传（N13）。真正的新设备接入、改名仍会改变签名。
 */
export function computeDeviceSignature(devices: DeviceInfo[] = []): string {
  return devices
    .map((d) => `${d.id}:${d.name}:${d.createdAt ?? ''}`)
    .sort()
    .join('|');
}

/**
 * 生成用于判断本地库存数据是否变化的轻量签名（不用于加密）。
 * 物料的全部文本与派生字段（规格参数、备注、主图地址、图标偏好、单价、库存与估值等）
 * 都参与签名，任何文本/价值变化都能触发自动同步。
 * 设备部分忽略 lastSeenAt 心跳，避免心跳刷新使业务内容基线失效。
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
  const deviceSig = computeDeviceSignature(devices);
  return `${items.length}:${movements.length}:${operations.length}:${shortHash(itemSig)}:${shortHash(opSig)}:${shortHash(deviceSig)}`;
}
