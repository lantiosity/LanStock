/** 立创商城搜索结果（由服务端解析公开搜索页得到） */
export type LcscPriceTier = {
  start: number;
  end: number; // -1 表示无上限
  price: number;
};

export type LcscProduct = {
  lcscCode: string;
  mpn: string;
  brand: string;
  pkg: string;
  category: string;
  description: string;
  stock: number;
  price: number;
  priceTiers: LcscPriceTier[];
  minBuy: number;
  moq: number;
  unit: string;
  stockStatus: string;
  productUrl: string;
  imageUrl: string;
  datasheetUrl: string;
  params: Record<string, string>;
  isMro: boolean;
  supplier: string;
  minPackageQty: number;
  minPackageUnit: string;
};

export type LcscSearchResponse = {
  items: LcscProduct[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  fetchedAt: string;
  source: '立创商城';
};

export type LcscProductResponse = {
  item: LcscProduct | null;
};

export type ApiErrorBody = {
  error: {
    code: string;
    message: string;
  };
};

/* ------------------------------ Git 同步代理 ------------------------------ */

export type GitProviderId = 'github' | 'gitee' | 'gitlab';

export type GitAccount = {
  provider: GitProviderId;
  login: string;
  name: string;
  avatarUrl: string;
  htmlUrl: string;
};

export type GitRepoInfo = {
  provider: GitProviderId;
  id: string;
  owner: string;
  name: string;
  fullName: string;
  branch: string;
  url: string;
  private: boolean;
  description: string;
};

export type GitFileInfo = {
  exists: boolean;
  content: string | null;
  /** GitHub/Gitee 为文件 sha；GitLab 为 blob id */
  version: string | null;
  /** GitLab 更新文件时用于冲突检测的 last_commit_id；其他平台与 version 相同 */
  revision: string | null;
};

export type GitVerifyRequest = { provider: GitProviderId; token: string };
export type GitVerifyResponse = { account: GitAccount };

export type GitCreateRepoRequest = {
  provider: GitProviderId;
  token: string;
  name: string;
  description?: string;
};
export type GitCreateRepoResponse = { repo: GitRepoInfo };

export type GitGetRepoRequest = {
  provider: GitProviderId;
  token: string;
  owner: string;
  repo: string;
  repoId?: string | null;
};
export type GitGetRepoResponse = { repo: GitRepoInfo };

export type GitGetFileRequest = {
  provider: GitProviderId;
  token: string;
  repo: GitRepoInfo;
  path: string;
};
export type GitGetFileResponse = { file: GitFileInfo };

export type GitPutFileRequest = {
  provider: GitProviderId;
  token: string;
  repo: GitRepoInfo;
  path: string;
  message: string;
  contentBase64: string;
  version?: string | null;
  revision?: string | null;
};
export type GitPutFileResponse = {
  version: string | null;
  revision: string | null;
  commit: string | null;
};

/* ------------------------------ Git 直接登录授权（OAuth 设备授权） ------------------------------ */

/** 支持 OAuth 2.0 设备授权的平台（GitHub / GitLab 17.1+）；Gitee 暂不支持。 */
export type GitOAuthProviderId = 'github' | 'gitlab';

/** 各平台直接登录授权状态；只返回能力布尔值与内置应用的安装入口，不返回 Client ID 本身。 */
export type GitOAuthProviderStatus = {
  enabled: boolean;
  /** 设备本地自定义 Client ID 是否可覆盖当前配置；部署方显式指定 Client ID 时为 false。 */
  customizable: boolean;
  /** 当前使用内置 GitHub App 时的安装入口；使用环境变量覆盖或其它平台时不返回。 */
  installUrl?: string;
};

export type GitOAuthStatusResponse = {
  providers: Record<GitProviderId, GitOAuthProviderStatus>;
};

export type GitOAuthStartRequest = {
  provider: GitProviderId;
  /** 可选的公开 Client ID；优先级为部署配置 > 设备自定义 > 内置默认。 */
  clientId?: string;
};

export type GitOAuthStartResponse = {
  provider: GitOAuthProviderId;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  expiresIn: number;
  /** 建议轮询间隔（秒）。 */
  interval: number;
};

export type GitOAuthPollRequest = {
  provider: GitProviderId;
  deviceCode: string;
  clientId?: string;
};

export type GitOAuthRefreshRequest = {
  provider: GitProviderId;
  refreshToken: string;
  clientId?: string;
};

/** 授权成功或刷新后得到的访问令牌及可选的续期元数据。 */
export type GitOAuthTokenGrant = {
  token: string;
  /** GitHub App 启用过期令牌时返回；用于访问令牌到期前自动续期。 */
  refreshToken?: string;
  /** 访问令牌剩余有效秒数。 */
  expiresIn?: number;
  /** 刷新令牌剩余有效秒数。 */
  refreshTokenExpiresIn?: number;
};

export type GitOAuthPollResponse =
  | { status: 'pending' }
  | { status: 'slow_down'; interval: number }
  | ({ status: 'success' } & GitOAuthTokenGrant)
  | { status: 'expired' }
  | { status: 'denied' };

export type GitOAuthRefreshResponse = GitOAuthTokenGrant;

export type GitErrorCode =
  | 'AUTH'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'VALIDATION'
  | 'RATE_LIMIT'
  | 'UPSTREAM'
  | 'NETWORK'
  | 'BAD_REQUEST'
  | 'OAUTH_NOT_CONFIGURED';

export type HealthResponse = {
  ok: boolean;
  version: string;
  time: string;
};

/** 当前客户端本机的默认设备名与用户名；仅本机可信环境返回，无法获取时 available=false。 */
export type SystemIdentityResponse = {
  available: boolean;
  deviceName: string;
  username: string;
};

/* ------------------------------ 团队服务器存储 ------------------------------ */

/** 团队服务器存储状态；status 接口公开，不返回访问令牌。 */
export type ServerStorageStatusResponse = {
  enabled: boolean;
  name: string;
};

/** 读取服务器库存快照；尚未保存过数据时 exists 为 false。 */
export type ServerStorageGetResponse = {
  exists: boolean;
  revision: string | null;
  updatedAt: string | null;
  data: unknown | null;
};

/** 保存完整库存快照；baseRevision 必须与服务器当前修订号一致（首次为 null）。 */
export type ServerStoragePutRequest = {
  baseRevision: string | null;
  data: unknown;
};

export type ServerStoragePutResponse = {
  revision: string;
  updatedAt: string;
};

/* ------------------------------ 立创主图资产（空闲同步） ------------------------------ */

export type ImageAsset = {
  format: 'lanstock-image';
  version: 1;
  /** 由主图 URL 派生的稳定资产 ID（十六进制） */
  id: string;
  url: string;
  /** data:image/...;base64,... */
  dataUrl: string;
  contentType: string;
  bytes: number;
  updatedAt: string;
};

export type ServerStorageImageAssetResponse = {
  asset: ImageAsset | null;
};

export type ServerStoragePutImageAssetRequest = {
  asset: ImageAsset;
};

export type ServerStoragePutImageAssetResponse = {
  saved: true;
  updatedAt: string;
};
