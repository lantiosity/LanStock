import type { GitCommitIdentity } from '@shared/contracts';
import { replaceControlChars } from '@shared/control-chars';
import type { DeviceInfo } from '@/types';

/**
 * 把本机设备身份映射为同步仓库提交身份：
 * - 显示名称使用设备名称（即设置中的「本机设备名称」）；
 * - 邮箱使用由设备 ID 派生的稳定本地地址，不暴露真实邮箱，也不与平台账号绑定；
 *   同一设备改名后，后续提交使用新设备名，邮箱保持不变。
 */
export function gitCommitIdentityForDevice(device: Pick<DeviceInfo, 'id' | 'name'>): GitCommitIdentity {
  const rawName = typeof device.name === 'string' ? device.name : '';
  const normalized = replaceControlChars(rawName, ' ', { includeDel: true }).replace(/\s+/g, ' ').trim();
  const name = normalized.slice(0, 80) || 'LanStock 设备';
  const safeId = (typeof device.id === 'string' ? device.id : '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64);
  const email = `lanstock+${safeId || 'device'}@lanstock.local`;
  return { name, email };
}
