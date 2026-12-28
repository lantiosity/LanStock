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
    expect(result.config.refreshToken).toBeUndefined();
    expect(result.config.refreshTokenExpiresAt).toBeUndefined();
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
});
