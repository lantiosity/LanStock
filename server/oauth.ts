/**
 * Git 平台 OAuth 2.0 设备授权（RFC 8628）服务。
 *
 * 支持 GitHub 与 GitLab（Device Authorization Grant；GitLab 17.1+ 的 /oauth/authorize_device）。
 * 两种平台均只需公开的 OAuth App Client ID，不需要 Client Secret，适合桌面/Android/浏览器等公共客户端。
 * 本模块仅依赖注入的 fetch，既运行在 Node 服务端，也被 Android 原生 API 桥接复用。
 *
 * 安全约束：
 * - Client ID / device_code / access_token 不写入日志或错误消息；
 * - 上游错误只返回通用中文提示，不透传原始响应体；
 * - 设备授权页面 URL 必须为对应平台的 HTTPS 域名。
 */
import type {
  GitErrorCode,
  GitOAuthPollResponse,
  GitOAuthProviderId,
  GitOAuthStartResponse,
  GitOAuthStatusResponse,
  GitProviderId
} from '../shared/contracts';
import { APP_VERSION } from '../shared/version';
import { GitServiceError, type GitFetchLike } from './git';

export const OAUTH_REQUEST_TIMEOUT_MS = 20_000;
const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const CLIENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;

interface OAuthProviderConfig {
  name: string;
  envName: string;
  authorizeUrl: string;
  tokenUrl: string;
  scope: string;
  verificationHost: string;
}

const PROVIDERS: Record<GitOAuthProviderId, OAuthProviderConfig> = {
  github: {
    name: 'GitHub',
    envName: 'LANSTOCK_GITHUB_OAUTH_CLIENT_ID',
    authorizeUrl: 'https://github.com/login/device/code',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    scope: 'repo',
    verificationHost: 'github.com'
  },
  gitlab: {
    name: 'GitLab',
    envName: 'LANSTOCK_GITLAB_OAUTH_CLIENT_ID',
    authorizeUrl: 'https://gitlab.com/oauth/authorize_device',
    tokenUrl: 'https://gitlab.com/oauth/token',
    scope: 'api',
    verificationHost: 'gitlab.com'
  }
};

export interface GitOAuthServiceOptions {
  fetchImpl?: GitFetchLike;
  /** 部署方预配置的公开 Client ID；运行时可被请求中的 Client ID 作为回退替代。 */
  clientIds?: Partial<Record<GitOAuthProviderId, string>>;
  timeoutMs?: number;
}

export interface GitOAuthService {
  status(): GitOAuthStatusResponse;
  start(rawReq: unknown): Promise<GitOAuthStartResponse>;
  poll(rawReq: unknown): Promise<GitOAuthPollResponse>;
}

const defaultFetch: GitFetchLike = (url, init) => globalThis.fetch(url, init);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function badRequest(code: GitErrorCode, message: string): GitServiceError {
  return new GitServiceError(400, code, message);
}

function requireObject(rawReq: unknown): Record<string, unknown> {
  const obj = asRecord(rawReq);
  if (!obj) throw badRequest('BAD_REQUEST', '请求参数必须为对象');
  return obj;
}

function requireOAuthProvider(value: unknown): GitOAuthProviderId {
  if (value === 'github' || value === 'gitlab') return value;
  if (value === 'gitee') {
    throw badRequest('BAD_REQUEST', 'Gitee 暂不支持直接登录授权，请使用访问令牌登录');
  }
  if (value === undefined || value === null || value === '') throw badRequest('BAD_REQUEST', '缺少 Git 平台 provider');
  throw badRequest('BAD_REQUEST', 'provider 仅支持 github、gitee 或 gitlab');
}

function optionalClientId(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw badRequest('BAD_REQUEST', 'OAuth Client ID 必须为字符串');
  return value.trim();
}

function timeoutError(provider: GitOAuthProviderId): GitServiceError {
  return new GitServiceError(502, 'NETWORK', `请求 ${PROVIDERS[provider].name} 授权服务超时，请检查网络后重试`);
}

function validateVerificationUrl(raw: unknown, provider: GitOAuthProviderId, required: boolean): string | null {
  const value = text(raw).trim();
  if (!value) {
    if (required) throw new GitServiceError(502, 'UPSTREAM', `${PROVIDERS[provider].name} 授权服务返回了无效的授权页面地址，请稍后重试`);
    return null;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== PROVIDERS[provider].verificationHost) {
      throw new Error('unexpected verification host');
    }
  } catch {
    throw new GitServiceError(502, 'UPSTREAM', `${PROVIDERS[provider].name} 授权服务返回了无效的授权页面地址，请稍后重试`);
  }
  return value;
}

interface OAuthResponse {
  status: number;
  data: Record<string, unknown>;
}

async function callOAuthEndpoint(
  ctx: { fetchImpl: GitFetchLike; timeoutMs: number },
  provider: GitOAuthProviderId,
  url: string,
  form: URLSearchParams,
  options: { acceptOAuthError: boolean }
): Promise<OAuthResponse> {
  const config = PROVIDERS[provider];
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(timeoutError(provider));
    }, ctx.timeoutMs);
  });
  const work = async (): Promise<OAuthResponse> => {
    let response: Response;
    try {
      response = await ctx.fetchImpl(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': `LanStock/${APP_VERSION}`
        },
        body: form.toString(),
        redirect: 'follow',
        signal: controller.signal
      });
    } catch {
      if (controller.signal.aborted) throw timeoutError(provider);
      throw new GitServiceError(502, 'NETWORK', `无法连接 ${config.name} 授权服务，请检查网络后重试`);
    }
    let raw = '';
    try {
      raw = await response.text();
    } catch {
      if (controller.signal.aborted) throw timeoutError(provider);
      throw new GitServiceError(502, 'NETWORK', `读取 ${config.name} 授权服务响应失败，请检查网络后重试`);
    }
    let data: Record<string, unknown> | null = null;
    if (raw) {
      try {
        data = asRecord(JSON.parse(raw) as unknown);
      } catch {
        data = null;
      }
    }
    if (!response.ok) {
      if (options.acceptOAuthError && data && typeof data.error === 'string') {
        return { status: response.status, data };
      }
      if (response.status === 429) {
        throw new GitServiceError(429, 'RATE_LIMIT', `${config.name} 授权服务请求过于频繁，请稍后重试`);
      }
      throw new GitServiceError(502, 'UPSTREAM', `${config.name} 授权服务暂时不可用（HTTP ${response.status}），请稍后重试或使用访问令牌登录`);
    }
    if (!data) {
      throw new GitServiceError(502, 'UPSTREAM', `${config.name} 授权服务返回了无法识别的数据，请稍后重试或使用访问令牌登录`);
    }
    return { status: response.status, data };
  };
  try {
    return await Promise.race([work(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createGitOAuthService(options: GitOAuthServiceOptions = {}): GitOAuthService {
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const rawTimeout = Number(options.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.floor(rawTimeout) : OAUTH_REQUEST_TIMEOUT_MS;
  const configured: Partial<Record<GitOAuthProviderId, string>> = {};
  for (const provider of ['github', 'gitlab'] as const) {
    const id = options.clientIds?.[provider]?.trim() ?? '';
    if (id) configured[provider] = id;
  }
  const ctx = { fetchImpl, timeoutMs };

  function resolveClientId(provider: GitOAuthProviderId, rawRequested: unknown): string {
    const requested = optionalClientId(rawRequested);
    const fromConfig = configured[provider] ?? '';
    const clientId = fromConfig || requested;
    if (!clientId) {
      throw new GitServiceError(
        503,
        'OAUTH_NOT_CONFIGURED',
        `${PROVIDERS[provider].name} 直接登录授权暂未配置 OAuth Client ID，请使用访问令牌登录或配置 ${PROVIDERS[provider].envName}`
      );
    }
    if (!CLIENT_ID_RE.test(clientId)) throw badRequest('BAD_REQUEST', 'OAuth Client ID 格式不正确');
    return clientId;
  }

  return {
    status(): GitOAuthStatusResponse {
      return {
        providers: {
          github: { enabled: CLIENT_ID_RE.test(configured.github ?? '') },
          gitee: { enabled: false },
          gitlab: { enabled: CLIENT_ID_RE.test(configured.gitlab ?? '') }
        }
      };
    },

    async start(rawReq: unknown): Promise<GitOAuthStartResponse> {
      const req = requireObject(rawReq);
      const provider = requireOAuthProvider(req.provider);
      const clientId = resolveClientId(provider, req.clientId);
      const config = PROVIDERS[provider];
      const form = new URLSearchParams({ client_id: clientId, scope: config.scope });
      const { data } = await callOAuthEndpoint(ctx, provider, config.authorizeUrl, form, { acceptOAuthError: false });
      const deviceCode = text(data.device_code).trim();
      const userCode = text(data.user_code).trim();
      if (!deviceCode || !userCode) {
        throw new GitServiceError(502, 'UPSTREAM', `${config.name} 授权服务返回了无法识别的数据，请稍后重试或使用访问令牌登录`);
      }
      const verificationUri = validateVerificationUrl(data.verification_uri, provider, true)!;
      const verificationUriComplete = validateVerificationUrl(data.verification_uri_complete, provider, false);
      const expiresInRaw = Number(data.expires_in);
      const intervalRaw = Number(data.interval);
      return {
        provider,
        deviceCode,
        userCode,
        verificationUri,
        verificationUriComplete,
        expiresIn: Number.isFinite(expiresInRaw) && expiresInRaw > 0 ? Math.min(Math.floor(expiresInRaw), 86_400) : 900,
        interval: Number.isFinite(intervalRaw) && intervalRaw >= 1 ? Math.min(Math.floor(intervalRaw), 60) : 5
      };
    },

    async poll(rawReq: unknown): Promise<GitOAuthPollResponse> {
      const req = requireObject(rawReq);
      const provider = requireOAuthProvider(req.provider);
      const deviceCode = text(req.deviceCode).trim();
      if (!deviceCode) throw badRequest('BAD_REQUEST', '缺少设备授权码 deviceCode');
      if (deviceCode.length > 4096) throw badRequest('BAD_REQUEST', '设备授权码 deviceCode 过长');
      const clientId = resolveClientId(provider, req.clientId);
      const config = PROVIDERS[provider];
      const form = new URLSearchParams({
        client_id: clientId,
        device_code: deviceCode,
        grant_type: DEVICE_GRANT_TYPE
      });
      const { data } = await callOAuthEndpoint(ctx, provider, config.tokenUrl, form, { acceptOAuthError: true });
      const token = text(data.access_token).trim();
      if (token) return { status: 'success', token };
      const error = text(data.error).trim();
      if (error === 'authorization_pending') return { status: 'pending' };
      if (error === 'slow_down') {
        const intervalRaw = Number(data.interval);
        return {
          status: 'slow_down',
          interval: Number.isFinite(intervalRaw) && intervalRaw >= 1 ? Math.min(Math.floor(intervalRaw), 60) : 5
        };
      }
      if (error === 'expired_token') return { status: 'expired' };
      if (error === 'access_denied') return { status: 'denied' };
      throw new GitServiceError(
        502,
        'UPSTREAM',
        `${config.name} 授权未完成，请重新发起登录授权或使用访问令牌登录`
      );
    }
  };
}

/** 将环境变量中的 OAuth Client ID 读取为服务选项（仅 Node 入口调用）。 */
export function oauthClientIdsFromEnv(env: Record<string, string | undefined>): Partial<Record<GitOAuthProviderId, string>> {
  const out: Partial<Record<GitOAuthProviderId, string>> = {};
  const github = env.LANSTOCK_GITHUB_OAUTH_CLIENT_ID?.trim();
  const gitlab = env.LANSTOCK_GITLAB_OAUTH_CLIENT_ID?.trim();
  if (github) out.github = github;
  if (gitlab) out.gitlab = gitlab;
  return out;
}

export type { GitProviderId };
