import type { ServerStorageConfig, SyncConfig } from '@/types';
import { withSyncTargetBindingLock } from './engine';

export type AutoSyncConfigTarget = {
  getServerStorageConfig(): Promise<ServerStorageConfig | null>;
  getSyncConfig(): Promise<SyncConfig | null>;
  saveSyncConfig(config: SyncConfig | null): Promise<void>;
};

/**
 * 自动同步开关只允许修改同一个 Git 同步绑定的 autoSync 字段。
 * 令牌续期、刷新令牌或安全设置可能已在后台更新，因此只写最新配置上的开关，不覆盖其它字段。
 */
export function isSameSyncBinding(current: SyncConfig, expected: SyncConfig): boolean {
  return (
    current.provider === expected.provider &&
    (current.repoId ?? '') === (expected.repoId ?? '') &&
    (current.owner ?? '') === (expected.owner ?? '') &&
    current.repo === expected.repo &&
    (current.branch ?? '') === (expected.branch ?? '') &&
    (current.createdAt ?? '') === (expected.createdAt ?? '')
  );
}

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
