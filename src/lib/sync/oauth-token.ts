import type { GitOAuthProviderId, GitOAuthTokenGrant } from '@shared/contracts';
import type { SyncConfig } from '@/types';

/** 访问令牌到期前提前续期的余量。 */
export const OAUTH_TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

/** GitHub App 与 GitLab OAuth 的过期令牌授权（带刷新令牌与到期时间）需要自动续期。 */
export function shouldRefreshOAuthToken(config: SyncConfig, now = Date.now()): boolean {
  if ((config.provider !== 'github' && config.provider !== 'gitlab') || !config.refreshToken) return false;
  if (typeof config.tokenExpiresAt !== 'number' || !Number.isFinite(config.tokenExpiresAt)) return false;
  return now >= config.tokenExpiresAt - OAUTH_TOKEN_REFRESH_MARGIN_MS;
}

/** 刷新令牌本身已过期时不再请求上游，直接提示重新授权。 */
export function isOAuthRefreshTokenExpired(config: SyncConfig, now = Date.now()): boolean {
  return typeof config.refreshTokenExpiresAt === 'number' && Number.isFinite(config.refreshTokenExpiresAt) && now >= config.refreshTokenExpiresAt;
}

interface RefreshOAuthTokenDeps {
  refresh: (provider: GitOAuthProviderId, refreshToken: string, clientId?: string) => Promise<GitOAuthTokenGrant>;
  save: (config: SyncConfig) => Promise<void>;
  now?: () => number;
}

/**
 * 在 GitHub App 访问令牌即将到期或已到期时用刷新令牌换取新令牌。
 * 刷新令牌每次使用后都会轮换；成功续期后立即保存到本机同步配置。
 */
export async function refreshOAuthTokenIfNeeded(
  config: SyncConfig,
  deps: RefreshOAuthTokenDeps
): Promise<{ config: SyncConfig; refreshed: boolean }> {
  const now = deps.now?.() ?? Date.now();
  if (!shouldRefreshOAuthToken(config, now)) return { config, refreshed: false };
  if (isOAuthRefreshTokenExpired(config, now)) {
    const providerName = config.provider === 'gitlab' ? 'GitLab' : 'GitHub';
    throw new Error(`${providerName} 授权续期凭证已过期，请重新授权登录`);
  }
  const refreshToken = config.refreshToken;
  if (!refreshToken) return { config, refreshed: false };
  const provider = config.provider === 'gitlab' ? 'gitlab' : 'github';
  const grant = await deps.refresh(provider, refreshToken, config.oauthClientId);
  const refreshedAt = deps.now?.() ?? Date.now();
  const next: SyncConfig = {
    ...config,
    token: grant.token,
    refreshToken: grant.refreshToken,
    tokenExpiresAt: grant.expiresIn ? refreshedAt + grant.expiresIn * 1000 : undefined,
    refreshTokenExpiresAt: grant.refreshTokenExpiresIn ? refreshedAt + grant.refreshTokenExpiresIn * 1000 : undefined
  };
  await deps.save(next);
  return { config: next, refreshed: true };
}
