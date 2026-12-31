import type {
  ApiErrorBody,
  GitAccount,
  GitCommitIdentity,
  GitCreateRepoRequest,
  GitCreateRepoResponse,
  GitFileInfo,
  GitGetFileRequest,
  GitGetFileResponse,
  GitGetRepoRequest,
  GitGetRepoResponse,
  GitOAuthPollRequest,
  GitOAuthPollResponse,
  GitOAuthProviderId,
  GitOAuthRefreshRequest,
  GitOAuthRefreshResponse,
  GitOAuthStartRequest,
  GitOAuthStartResponse,
  GitOAuthStatusResponse,
  GitProviderId,
  GitPutFilesRequest,
  GitPutFilesResponse,
  GitPutFileRequest,
  GitPutFileResponse,
  GitRepoInfo,
  GitVerifyRequest,
  GitVerifyResponse
} from '@shared/contracts';
import type { SyncConfig } from '@/types';

export class ApiClientError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = 'ApiClientError';
    this.code = code;
    this.status = status;
  }
}

export class GitProxyError extends ApiClientError {
  constructor(code: string, message: string, status = 0) {
    super(code, message, status);
    this.name = 'GitProxyError';
  }
}

async function requestJson<T>(path: string, init: RequestInit, timeoutMs = 60_000): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const aborted = err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new GitProxyError(
      aborted ? 'TIMEOUT' : 'NETWORK',
      aborted ? '请求超时，请检查网络后重试' : '无法连接 LanStock 本地服务，请检查网络后重试；Web / 桌面版请确认服务正在运行。',
      0
    );
  }
  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    // 保留 null
  }
  if (!res.ok) {
    const apiErr = (payload as ApiErrorBody | null)?.error;
    throw new GitProxyError(
      apiErr?.code || 'UPSTREAM',
      apiErr?.message || `请求失败（HTTP ${res.status}）`,
      res.status
    );
  }
  return payload as T;
}

function postJson<T>(path: string, body: unknown, timeoutMs = 60_000): Promise<T> {
  return requestJson<T>(
    path,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    timeoutMs
  );
}

/** 浏览器端 Git 代理客户端：所有令牌只经本地服务转发，不写入服务端存储。 */
export const gitClient = {
  async oauthStatus(): Promise<GitOAuthStatusResponse> {
    return requestJson<GitOAuthStatusResponse>('/api/git/oauth/status', { method: 'GET', headers: { Accept: 'application/json' } }, 15_000);
  },
  async oauthStart(provider: GitOAuthProviderId, clientId?: string): Promise<GitOAuthStartResponse> {
    const body: GitOAuthStartRequest = clientId ? { provider, clientId } : { provider };
    return postJson<GitOAuthStartResponse>('/api/git/oauth/start', body, 30_000);
  },
  async oauthPoll(provider: GitOAuthProviderId, deviceCode: string, clientId?: string): Promise<GitOAuthPollResponse> {
    const body: GitOAuthPollRequest = clientId ? { provider, deviceCode, clientId } : { provider, deviceCode };
    return postJson<GitOAuthPollResponse>('/api/git/oauth/poll', body, 30_000);
  },
  async oauthRefresh(provider: GitOAuthProviderId, refreshToken: string, clientId?: string): Promise<GitOAuthRefreshResponse> {
    const body: GitOAuthRefreshRequest = clientId ? { provider, refreshToken, clientId } : { provider, refreshToken };
    return postJson<GitOAuthRefreshResponse>('/api/git/oauth/refresh', body, 30_000);
  },
  async verify(provider: GitProviderId, token: string): Promise<GitAccount> {
    const body: GitVerifyRequest = { provider, token };
    const res = await postJson<GitVerifyResponse>('/api/git/verify', body);
    return res.account;
  },
  async createRepo(provider: GitProviderId, token: string, name: string, description = ''): Promise<GitRepoInfo> {
    const body: GitCreateRepoRequest = { provider, token, name, description };
    const res = await postJson<GitCreateRepoResponse>('/api/git/repo/create', body);
    return res.repo;
  },
  async getRepo(provider: GitProviderId, token: string, owner: string, repo: string, repoId?: string | null): Promise<GitRepoInfo> {
    const body: GitGetRepoRequest = { provider, token, owner, repo, repoId: repoId ?? null };
    const res = await postJson<GitGetRepoResponse>('/api/git/repo/get', body);
    return res.repo;
  },
  async getFile(args: { provider: GitProviderId; token: string; repo: GitRepoInfo; path: string }): Promise<GitFileInfo> {
    const body: GitGetFileRequest = args;
    const res = await postJson<GitGetFileResponse>('/api/git/file/get', body);
    return res.file;
  },
  async putFile(args: {
    provider: GitProviderId;
    token: string;
    repo: GitRepoInfo;
    path: string;
    message: string;
    contentBase64: string;
    version?: string | null;
    revision?: string | null;
    identity?: GitCommitIdentity;
  }): Promise<GitPutFileResponse> {
    const body: GitPutFileRequest = args;
    return postJson<GitPutFileResponse>('/api/git/file/put', body);
  },
  async putFiles(args: GitPutFilesRequest): Promise<GitPutFilesResponse> {
    return postJson<GitPutFilesResponse>('/api/git/files/put', args);
  }
};

/** 从本地同步配置构造代理接口所需的仓库描述。 */
export function repoInfoFromConfig(config: Pick<SyncConfig, 'provider' | 'owner' | 'repo' | 'repoId' | 'branch' | 'repoUrl'>): GitRepoInfo {
  return {
    provider: config.provider,
    id: config.repoId || '',
    owner: config.owner,
    name: config.repo,
    fullName: config.provider === 'gitlab' ? `${config.owner}/${config.repo}` : `${config.owner}/${config.repo}`,
    branch: config.branch || defaultBranch(config.provider),
    url: config.repoUrl,
    private: true,
    description: ''
  };
}

export function defaultBranch(provider: GitProviderId): string {
  if (provider === 'gitee') return 'master';
  if (provider === 'gitlab') return 'main';
  return 'main';
}

export const GIT_PROVIDERS: Array<{
  id: GitProviderId;
  name: string;
  shortName: string;
  host: string;
  color: string;
  tokenUrl: string;
  tokenHint: string;
  scopes: string;
}> = [
  {
    id: 'github',
    name: 'GitHub',
    shortName: 'GH',
    host: 'github.com',
    color: '#1f2328',
    tokenUrl: 'https://github.com/settings/personal-access-tokens/new',
    tokenHint:
      '手动方式：推荐创建 Fine-grained Personal Access Token，仅选择同步仓库并授予 Contents 读写；需要由 LanStock 创建新仓库时，再授予 Repository creation 读写。若上方 GitHub App 授权可用，优先使用授权登录。',
    scopes: 'Contents 读写 · Repository creation 读写 · Metadata 只读'
  },
  {
    id: 'gitee',
    name: 'Gitee 码云',
    shortName: 'GE',
    host: 'gitee.com',
    color: '#c71d23',
    tokenUrl: 'https://gitee.com/profile/personal_access_tokens',
    tokenHint: 'Gitee 暂不支持设备授权：请创建私人令牌并勾选 projects 权限（用于创建私有仓库与读写同步文件）。',
    scopes: 'projects'
  },
  {
    id: 'gitlab',
    name: 'GitLab',
    shortName: 'GL',
    host: 'gitlab.com',
    color: '#e2432a',
    tokenUrl: 'https://gitlab.com/-/user_settings/personal_access_tokens',
    tokenHint:
      '手动方式：创建 Personal Access Token 并勾选 api 权限；如需限制到单个项目，可使用 Fine-grained Personal Access Token（GitLab 19.2+）。若上方直接登录授权可用，优先使用授权登录。',
    scopes: 'api'
  }
];
