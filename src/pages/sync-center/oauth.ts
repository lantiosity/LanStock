import type { GitOAuthProviderId, GitOAuthStartResponse, GitProviderId } from '@shared/contracts';

export const OAUTH_CLIENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;

export type OAuthFlowState = GitOAuthStartResponse & {
  /** 本设备自定义的 Client ID；使用部署配置或内置默认时为 undefined */
  clientId?: string;
  expiresAt: number;
  status: 'waiting' | 'error' | 'expired' | 'denied';
};

export type OAuthGrantInfo = {
  provider: GitOAuthProviderId;
  clientId?: string;
  refreshToken?: string;
  tokenExpiresAt?: number;
  refreshTokenExpiresAt?: number;
};

export function isOAuthProvider(provider: GitProviderId): provider is GitOAuthProviderId {
  return provider === 'github' || provider === 'gitlab';
}

function oauthStorageKey(provider: GitOAuthProviderId): string {
  return `lanstock.oauth.clientId.${provider}`;
}

export function readStoredOAuthClientId(provider: GitProviderId): string {
  if (!isOAuthProvider(provider)) return '';
  try {
    return localStorage.getItem(oauthStorageKey(provider))?.trim() ?? '';
  } catch {
    return '';
  }
}

export function storeOAuthClientId(provider: GitOAuthProviderId, value: string): void {
  try {
    if (value) localStorage.setItem(oauthStorageKey(provider), value);
    else localStorage.removeItem(oauthStorageKey(provider));
  } catch {
    // 隐私模式禁用 localStorage 时忽略；本次会话仍可继续使用。
  }
}

export function formatCountdown(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}
