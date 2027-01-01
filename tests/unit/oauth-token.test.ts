import { describe, expect, it, vi } from 'vitest';
import {
  OAUTH_TOKEN_REFRESH_MARGIN_MS,
  isOAuthRefreshTokenExpired,
  refreshOAuthTokenIfNeeded,
  shouldRefreshOAuthToken
} from '../../src/lib/sync/oauth-token';
import type { SyncConfig } from '../../src/types';

const NOW = 1_800_000_000_000;

function makeConfig(overrides: Partial<SyncConfig> = {}): SyncConfig {
  return {
    provider: 'github',
    token: 'ghu-access-old',
    refreshToken: 'ghr-refresh-old',
    tokenExpiresAt: NOW + 28_800_000,
    refreshTokenExpiresAt: NOW + 15_811_200_000,
    oauthClientId: 'runtime-custom-client-id',
    accountLogin: 'lan-dev',
    accountName: 'Lan Dev',
    accountAvatarUrl: '',
    accountHtmlUrl: '',
    owner: 'lan-dev',
    repo: 'lanstock-sync',
    repoId: '1',
    branch: 'main',
    repoUrl: 'https://github.com/lan-dev/lanstock-sync',
    encryption: true,
    passphrase: 'test-passphrase',
    autoSync: true,
    createdAt: '2026-12-29T00:00:00.000Z',
    lastSyncAt: null,
    lastStatus: 'idle',
    lastMessage: '',
    lastError: '',
    lastRemoteVersion: null,
    lastRemoteRevision: null,
    lastSummary: '',
    ...overrides
  };
}

describe('GitHub App 访问令牌自动续期判断', () => {
  it('仅在 GitHub 过期令牌临近或超过到期时间时续期', () => {
    const config = makeConfig();
    expect(shouldRefreshOAuthToken(config, NOW + 28_800_000 - OAUTH_TOKEN_REFRESH_MARGIN_MS - 1)).toBe(false);
    expect(shouldRefreshOAuthToken(config, NOW + 28_800_000 - OAUTH_TOKEN_REFRESH_MARGIN_MS)).toBe(true);
    expect(shouldRefreshOAuthToken(makeConfig({ tokenExpiresAt: NOW - 1 }), NOW)).toBe(true);
    expect(shouldRefreshOAuthToken(makeConfig({ provider: 'gitlab' }), NOW)).toBe(false);
    expect(shouldRefreshOAuthToken(makeConfig({ provider: 'gitee' }), NOW)).toBe(false);
    expect(shouldRefreshOAuthToken(makeConfig({ refreshToken: undefined }), NOW)).toBe(false);
    expect(shouldRefreshOAuthToken(makeConfig({ tokenExpiresAt: undefined }), NOW)).toBe(false);
  });

  it('刷新令牌到期时间为空时仍允许尝试，已到期时不再请求', () => {
    expect(isOAuthRefreshTokenExpired(makeConfig({ refreshTokenExpiresAt: undefined }), NOW)).toBe(false);
    expect(isOAuthRefreshTokenExpired(makeConfig({ refreshTokenExpiresAt: NOW - 1 }), NOW)).toBe(true);
  });
});

describe('GitHub App 访问令牌自动续期', () => {
  it('未到续期时间时不调用刷新接口、不保存配置', async () => {
    const refresh = vi.fn();
    const save = vi.fn();
    const config = makeConfig({ tokenExpiresAt: NOW + 3_600_000 });
    const result = await refreshOAuthTokenIfNeeded(config, { refresh, save, now: () => NOW });
    expect(result).toEqual({ config, refreshed: false });
    expect(refresh).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('临近到期时使用自定义 Client ID 刷新、轮换令牌并保存新的到期时间', async () => {
    const refresh = vi.fn().mockResolvedValue({
      token: 'ghu-access-new',
      refreshToken: 'ghr-refresh-new',
      expiresIn: 28_800,
      refreshTokenExpiresIn: 15_811_200
    });
    const save = vi.fn().mockResolvedValue(undefined);
    const config = makeConfig({ tokenExpiresAt: NOW + OAUTH_TOKEN_REFRESH_MARGIN_MS - 1 });
    const result = await refreshOAuthTokenIfNeeded(config, { refresh, save, now: () => NOW });

    expect(refresh).toHaveBeenCalledWith('github', 'ghr-refresh-old', 'runtime-custom-client-id');
    expect(result.refreshed).toBe(true);
    expect(result.config).toMatchObject({
      provider: 'github',
      token: 'ghu-access-new',
      refreshToken: 'ghr-refresh-new',
      tokenExpiresAt: NOW + 28_800_000,
      refreshTokenExpiresAt: NOW + 15_811_200_000,
      oauthClientId: 'runtime-custom-client-id',
      repo: 'lanstock-sync',
      passphrase: 'test-passphrase'
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(result.config);
    expect(JSON.stringify(result.config)).not.toContain('Iv23li54BRuqUgV8BknB');
  });

  it('内置默认授权不保存 Client ID，刷新时不发送自定义 Client ID', async () => {
    const refresh = vi.fn().mockResolvedValue({ token: 'ghu-access-new', expiresIn: 28_800 });
    const save = vi.fn().mockResolvedValue(undefined);
    const config = makeConfig({ tokenExpiresAt: NOW, oauthClientId: undefined });
    const result = await refreshOAuthTokenIfNeeded(config, { refresh, save, now: () => NOW });
    expect(refresh).toHaveBeenCalledWith('github', 'ghr-refresh-old', undefined);
    // 上游未轮换 refreshToken 时保留旧值与其到期时间，避免续期后丢失后续刷新能力。
    expect(result.config.refreshToken).toBe('ghr-refresh-old');
    expect(result.config.refreshTokenExpiresAt).toBe(config.refreshTokenExpiresAt);
    expect(result.config.tokenExpiresAt).toBe(NOW + 28_800_000);
    expect(save).toHaveBeenCalledWith(result.config);
  });

  it('刷新令牌已过期时不请求上游并提示重新授权', async () => {
    const refresh = vi.fn();
    const save = vi.fn();
    const config = makeConfig({ tokenExpiresAt: NOW - 1, refreshTokenExpiresAt: NOW - 1 });
    await expect(refreshOAuthTokenIfNeeded(config, { refresh, save, now: () => NOW })).rejects.toThrow(/续期凭证已过期/);
    expect(refresh).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('刷新被撤销或网络失败时不保存旧令牌的变更', async () => {
    const refresh = vi.fn().mockRejectedValue(new Error('GitHub 授权已过期或被撤销，请重新授权登录'));
    const save = vi.fn();
    const config = makeConfig({ tokenExpiresAt: NOW - 1 });
    await expect(refreshOAuthTokenIfNeeded(config, { refresh, save, now: () => NOW })).rejects.toThrow(/重新授权登录/);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
  });

  it('保存回调返回 false 时抛错，不使用未落盘的新令牌', async () => {
    const refresh = vi.fn().mockResolvedValue({ token: 'ghu-access-new', refreshToken: 'ghr-refresh-new', expiresIn: 28_800 });
    const save = vi.fn().mockResolvedValue(false);
    const config = makeConfig({ tokenExpiresAt: NOW - 1 });
    await expect(refreshOAuthTokenIfNeeded(config, { refresh, save, now: () => NOW })).rejects.toThrow(/未保存/);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('并发续期在锁内重读最新配置，只刷新一次且第二个调用复用已保存令牌', async () => {
    let stored = makeConfig({ tokenExpiresAt: NOW - 1, refreshToken: 'ghr-refresh-one' });
    const refresh = vi.fn().mockResolvedValue({
      token: 'ghu-access-two',
      refreshToken: 'ghr-refresh-two',
      expiresIn: 28_800,
      refreshTokenExpiresIn: 15_811_200
    });
    const save = vi.fn().mockImplementation(async (next: SyncConfig) => {
      stored = next;
    });
    const initial = stored;
    const [first, second] = await Promise.all([
      refreshOAuthTokenIfNeeded(initial, { refresh, save, loadConfig: async () => stored, now: () => NOW }),
      refreshOAuthTokenIfNeeded(initial, { refresh, save, loadConfig: async () => stored, now: () => NOW })
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(first.refreshed).toBe(true);
    expect(second.refreshed).toBe(true);
    expect(second.config.token).toBe('ghu-access-two');
    expect(second.config.refreshToken).toBe('ghr-refresh-two');
  });

  it('锁内重读发现令牌已由其他标签更新或绑定已变化时，不重复刷新也不写旧配置', async () => {
    const initial = makeConfig({ tokenExpiresAt: NOW - 1 });
    const refresh = vi.fn();
    const save = vi.fn();
    const updated = {
      ...initial,
      token: 'ghu-access-other-tab',
      refreshToken: 'ghr-refresh-other-tab',
      tokenExpiresAt: NOW + 28_800_000
    };
    const reused = await refreshOAuthTokenIfNeeded(initial, {
      refresh,
      save,
      loadConfig: async () => updated,
      now: () => NOW
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(reused).toEqual({ config: updated, refreshed: true });

    await expect(
      refreshOAuthTokenIfNeeded(initial, {
        refresh,
        save,
        loadConfig: async () => ({ ...updated, token: 'ghu-access-new-session', createdAt: '2027-01-01T00:00:00.000Z' }),
        now: () => NOW
      })
    ).rejects.toThrow(/绑定|连接已变更/);
    expect(refresh).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('无 loadConfig 的并发调用共享同一次刷新请求', async () => {
    let resolveGrant: ((grant: { token: string; refreshToken: string; expiresIn: number }) => void) | undefined;
    const refresh = vi.fn().mockImplementation(
      () => new Promise((resolve) => { resolveGrant = resolve; })
    );
    const save = vi.fn().mockResolvedValue(undefined);
    const config = makeConfig({ tokenExpiresAt: NOW - 1, refreshTokenExpiresAt: NOW + 1_000_000 });
    const first = refreshOAuthTokenIfNeeded(config, { refresh, save, now: () => NOW });
    const second = refreshOAuthTokenIfNeeded(config, { refresh, save, now: () => NOW });
    await vi.waitFor(() => expect(resolveGrant).toBeTypeOf('function'));
    resolveGrant?.({ token: 'ghu-access-shared', refreshToken: 'ghr-refresh-shared', expiresIn: 28_800 });
    const [a, b] = await Promise.all([first, second]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(a.config.token).toBe('ghu-access-shared');
    expect(b.config.token).toBe('ghu-access-shared');
  });
});
