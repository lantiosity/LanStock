import type { GitOAuthProviderId, GitOAuthTokenGrant } from '@shared/contracts';
import type { SyncConfig } from '@/types';
import { AsyncMutex, withCrossTabWriteLock } from '@/lib/lock';

const oauthRefreshMutex = new AsyncMutex();
/** 无 loadConfig 的并发调用共享同一次刷新；任务结束后移除，避免后续调用拿旧请求结果覆盖配置。 */
const inFlightOAuthRefreshes = new Map<string, Promise<{ config: SyncConfig; refreshed: boolean }>>();

function refreshCacheKey(provider: GitOAuthProviderId, refreshToken: string): string {
  return `${provider}\u0000${refreshToken}`;
}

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
  /** 返回 false 表示当前会话已变更、新令牌未被保存；刷新流程必须停止而不是使用未落盘令牌。 */
  save: (config: SyncConfig) => Promise<void | boolean>;
  /** 在跨标签刷新锁内重新读取最新配置，避免使用已被其他标签轮换的旧 refresh token。 */
  loadConfig?: () => Promise<SyncConfig | null>;
  now?: () => number;
}

function sameOAuthBinding(a: SyncConfig, b: SyncConfig): boolean {
  return (
    a.provider === b.provider &&
    (a.repoId ?? '') === (b.repoId ?? '') &&
    (a.owner ?? '') === (b.owner ?? '') &&
    a.repo === b.repo &&
    (a.branch ?? '') === (b.branch ?? '') &&
    (a.createdAt ?? '') === (b.createdAt ?? '') &&
    (a.encryption ?? false) === (b.encryption ?? false) &&
    (a.passphrase ?? '') === (b.passphrase ?? '')
  );
}

/**
 * 在 GitHub App 访问令牌即将到期或已到期时用刷新令牌换取新令牌。
 * 刷新令牌每次使用后都会轮换；成功续期后立即保存到本机同步配置。
 */
async function performOAuthRefresh(
  config: SyncConfig,
  deps: RefreshOAuthTokenDeps
): Promise<{ config: SyncConfig; refreshed: boolean }> {
  // 单次轮换 refresh token 必须全局串行：进程内 AsyncMutex + 跨标签 Web Lock，
  // 并在锁内重读最新配置，若其他任务已刷新则直接复用其结果，不再二次使用旧 refresh token。
  return oauthRefreshMutex.run(() =>
    withCrossTabWriteLock('lanstock-oauth-refresh-token', async () => {
      const now = deps.now?.() ?? Date.now();
      let effective = config;
      if (!effective.refreshToken) return { config, refreshed: false };
      if (deps.loadConfig) {
        const latest = await deps.loadConfig();
        if (!latest) throw new Error('同步连接已断开，已取消令牌续期');
        if (!sameOAuthBinding(latest, config)) throw new Error('同步连接已变更，已取消令牌续期');
        if (!shouldRefreshOAuthToken(latest, now) || latest.token !== config.token) {
          return {
            config: latest,
            refreshed: latest.token !== config.token || latest.refreshToken !== config.refreshToken
          };
        }
        effective = latest;
      }
      if (!effective.refreshToken) return { config: effective, refreshed: false };
      if (isOAuthRefreshTokenExpired(effective, now)) {
        const providerName = effective.provider === 'gitlab' ? 'GitLab' : 'GitHub';
        throw new Error(`${providerName} 授权续期凭证已过期，请重新授权登录`);
      }
      const provider = effective.provider === 'gitlab' ? 'gitlab' : 'github';
      const oldRefreshToken = effective.refreshToken;
      const grant = await deps.refresh(provider, oldRefreshToken, effective.oauthClientId);
      const refreshedAt = deps.now?.() ?? Date.now();
      const rotatedRefreshToken = grant.refreshToken ?? effective.refreshToken;
      const next: SyncConfig = {
        ...effective,
        token: grant.token,
        refreshToken: rotatedRefreshToken,
        tokenExpiresAt: grant.expiresIn ? refreshedAt + grant.expiresIn * 1000 : undefined,
        refreshTokenExpiresAt: grant.refreshToken
          ? grant.refreshTokenExpiresIn
            ? refreshedAt + grant.refreshTokenExpiresIn * 1000
            : undefined
          : effective.refreshTokenExpiresAt
      };
      const saved = await deps.save(next);
      if (saved === false) throw new Error('同步设置已变更，令牌续期结果未保存，已停止使用旧会话');
      return { config: next, refreshed: true };
    })
  );
}

export async function refreshOAuthTokenIfNeeded(
  config: SyncConfig,
  deps: RefreshOAuthTokenDeps
): Promise<{ config: SyncConfig; refreshed: boolean }> {
  // 直接登录授权仅支持 GitHub / GitLab；Gitee 只有手动令牌，不能进入刷新流程。
  if (config.provider !== 'github' && config.provider !== 'gitlab') {
    return { config, refreshed: false };
  }
  if (!shouldRefreshOAuthToken(config, deps.now?.() ?? Date.now())) return { config, refreshed: false };
  const initialRefreshToken = config.refreshToken;
  if (!initialRefreshToken) return { config, refreshed: false };
  if (deps.loadConfig) return performOAuthRefresh(config, deps);
  const provider: GitOAuthProviderId = config.provider;
  const key = refreshCacheKey(provider, initialRefreshToken);
  const pending = inFlightOAuthRefreshes.get(key);
  if (pending) return pending;
  const task = performOAuthRefresh(config, deps).finally(() => {
    if (inFlightOAuthRefreshes.get(key) === task) inFlightOAuthRefreshes.delete(key);
  });
  inFlightOAuthRefreshes.set(key, task);
  return task;
}
