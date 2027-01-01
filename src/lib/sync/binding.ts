import type { SyncConfig } from '@/types';

/**
 * Git 同步目标绑定身份（不含令牌、刷新令牌、口令与加密开关）。
 * 用于后台续期/开关写回时判断用户是否仍连接同一仓库会话；
 * 令牌或口令在后台更新时应保留最新值，而不是据此拒绝保存。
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
