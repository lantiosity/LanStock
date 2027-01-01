import type { ServerStorageConfig, SyncConfig } from '@/types';
import { withSyncTargetBindingLock } from './engine';
import { isSameSyncBinding } from './binding';

export { isSameSyncBinding } from './binding';

export type AutoSyncConfigTarget = {
  getServerStorageConfig(): Promise<ServerStorageConfig | null>;
  getSyncConfig(): Promise<SyncConfig | null>;
  saveSyncConfig(config: SyncConfig | null): Promise<void>;
};

export async function persistAutoSyncToggle(
  target: AutoSyncConfigTarget,
  expected: SyncConfig,
  checked: boolean
): Promise<void> {
  await withSyncTargetBindingLock(async () => {
    const [team, latest] = await Promise.all([
      target.getServerStorageConfig(),
      target.getSyncConfig()
    ]);
    if (team?.enabled) throw new Error('团队服务器存储已启用，无法修改多端同步的自动同步开关');
    if (!latest) throw new Error('同步连接已断开，请重新连接后再修改自动同步');
    if (!isSameSyncBinding(latest, expected)) {
      throw new Error('同步连接已变更，请刷新页面后再修改自动同步');
    }
    await target.saveSyncConfig({ ...latest, autoSync: checked });
  });
}
