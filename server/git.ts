/**
 * GitHub / Gitee / GitLab 同步代理。
 *
 * 设计要点：
 * - 所有请求带 User-Agent: LanStock/<应用版本>；
 * - 访问令牌只出现在发往上游的请求头 / 查询串 / 表单里，绝不写入日志或错误信息；
 * - 上游非 2xx 响应统一映射为 GitServiceError { status, code, message }，
 *   message 为中文可操作提示（附带已脱敏的上游简短原始信息）。
 */
import type {
  GitCommitIdentity,
  GitCreateRepoRequest,
  GitCreateRepoResponse,
  GitErrorCode,
  GitFileInfo,
  GitGetFileRequest,
  GitGetFileResponse,
  GitGetRepoRequest,
  GitGetRepoResponse,
  GitProviderId,
  GitPutFilesRequest,
  GitPutFilesResponse,
  GitPutFileRequest,
  GitPutFileResponse,
  GitRepoInfo,
  GitVerifyRequest,
  GitVerifyResponse
} from '../shared/contracts';
import { APP_VERSION } from '../shared/version';
import { hasControlChars } from '../shared/control-chars';

export const GIT_USER_AGENT = `LanStock/${APP_VERSION}`;
export const GIT_REQUEST_TIMEOUT_MS = 20_000;

export const GIT_API_BASES: Record<GitProviderId, string> = {
  github: 'https://api.github.com',
  gitee: 'https://gitee.com/api/v5',
  gitlab: 'https://gitlab.com/api/v4'
};

export const GIT_PROVIDER_NAMES: Record<GitProviderId, string> = {
  github: 'GitHub',
  gitee: 'Gitee',
  gitlab: 'GitLab'
};

export const GIT_DEFAULT_BRANCHES: Record<GitProviderId, string> = {
  github: 'main',
  gitee: 'master',
  gitlab: 'main'
};

const REPO_EXISTS_MESSAGE = '同名仓库已存在，可直接绑定已有仓库';
const FILE_CONFLICT_MESSAGE = '远程文件已发生变化或同名文件已存在，请先拉取最新数据后再重试';

/** Git 代理统一错误：status / code 供路由直接映射到 HTTP 响应。 */
export class GitServiceError extends Error {
  readonly status: number;
  readonly code: GitErrorCode;

  constructor(status: number, code: GitErrorCode, message: string) {
    super(message);
    this.name = 'GitServiceError';
    this.status = status;
    this.code = code;
  }
}

/** 仅依赖最小 fetch 形状，便于测试注入。 */
export type GitFetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface GitServiceOptions {
  /** 单次上游请求超时，默认 20s */
  timeoutMs?: number;
  /**
   * 可选的各平台 API 根地址覆盖（仅用于本地联调 / 跨端同步自动化测试）。
   * 未提供时使用 GitHub / Gitee / GitLab 官方 API 地址。
   */
  baseUrls?: Partial<Record<GitProviderId, string>>;
}

/** 单次写入请求的可选控制参数；客户端断开时由路由层中止上游请求。 */
export type GitRequestOptions = {
  signal?: AbortSignal;
};

export interface GitService {
  verify(request: GitVerifyRequest): Promise<GitVerifyResponse>;
  createRepo(request: GitCreateRepoRequest): Promise<GitCreateRepoResponse>;
  getRepo(request: GitGetRepoRequest): Promise<GitGetRepoResponse>;
  getFile(request: GitGetFileRequest): Promise<GitGetFileResponse>;
  putFile(request: GitPutFileRequest, options?: GitRequestOptions): Promise<GitPutFileResponse>;
  putFiles?(request: GitPutFilesRequest, options?: GitRequestOptions): Promise<GitPutFilesResponse>;
}

/* ------------------------------ 基础工具 ------------------------------ */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function badRequest(message: string): GitServiceError {
  return new GitServiceError(400, 'BAD_REQUEST', message);
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
}

function decodeBase64Utf8(value: unknown): string {
  // 使用标准 Web API（atob + TextDecoder），让同一份服务代码既能在 Node 服务端运行，
  // 也能被 Android WebView 的原生桥接打包复用；Git 平台返回的是标准 Base64（可能带换行）。
  const normalized = text(value).replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
    throw new Error('invalid base64');
  }
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

/** 解码上游文件内容；缺失或非法 Base64 统一映射为 UPSTREAM，避免 500 或泄露上游细节。 */
function decodeUpstreamFileContent(provider: GitProviderId, value: unknown): string {
  if (typeof value !== 'string') throw upstreamFormatError(provider);
  try {
    return decodeBase64Utf8(value);
  } catch {
    throw upstreamFormatError(provider);
  }
}

function encodeRepoPath(filePath: string): string {
  return filePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/* ------------------------------ 入参校验 ------------------------------ */

function requireObject(value: unknown): Record<string, unknown> {
  const obj = asRecord(value);
  if (!obj) throw badRequest('请求参数必须为对象');
  return obj;
}

function normalizeProvider(value: unknown): GitProviderId {
  if (value === 'github' || value === 'gitee' || value === 'gitlab') return value;
  if (value === undefined || value === null || value === '') throw badRequest('缺少 Git 平台 provider');
  throw badRequest('不支持的 Git 平台，provider 仅支持 github、gitee 或 gitlab');
}

function requireToken(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('缺少访问令牌 token');
  const token = value.trim();
  if (!token) throw badRequest('缺少访问令牌 token');
  if (/\s/.test(token) || hasControlChars(token, { includeDel: true })) {
    throw badRequest('访问令牌 token 格式不正确（请只粘贴令牌本身，不要包含空格、换行或 Bearer 前缀）');
  }
  if (token.length > 4096) throw badRequest('访问令牌 token 过长');
  return token;
}

function validateName(value: unknown, label: string, allowSlash: boolean): string {
  if (typeof value !== 'string' || value.trim() === '') throw badRequest(`缺少${label}`);
  const name = value.trim();
  if (name.length > 255) throw badRequest(`${label}过长`);
  if (hasControlChars(name, { includeDel: true })) throw badRequest(`${label}包含非法字符`);
  if (allowSlash) {
    const segments = name.split('/');
    if (name.startsWith('/') || name.endsWith('/') || segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
      throw badRequest(`${label}不合法`);
    }
  } else if (name.includes('/') || name === '.' || name === '..') {
    throw badRequest(`${label}不能包含斜杠`);
  }
  return name;
}

function optionalId(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') throw badRequest(`${label} 格式不正确`);
  const id = value.trim();
  if (!id) return null;
  if (id.length > 300 || hasControlChars(id, { includeDel: true })) throw badRequest(`${label} 格式不正确`);
  return id;
}

function optionalText(value: unknown, label: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw badRequest(`${label} 必须为字符串`);
  return value.trim();
}

function validateFilePath(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('缺少文件路径 path');
  const normalized = value.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) throw badRequest('缺少文件路径 path');
  if (normalized.length > 1024) throw badRequest('文件路径 path 过长');
  if (hasControlChars(normalized, { includeDel: true })) throw badRequest('文件路径 path 包含非法字符');
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw badRequest('文件路径 path 不合法（不能包含空段、"." 或 ".."）');
  }
  return segments.join('/');
}

function validateCommitMessage(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw badRequest('缺少提交说明 message');
  const message = value.trim();
  if (message.length > 2000) throw badRequest('提交说明 message 过长（最多 2000 个字符）');
  return message;
}

function validateCommitIdentity(value: unknown): GitCommitIdentity | null {
  if (value === undefined || value === null) return null;
  const raw = asRecord(value);
  if (!raw) throw badRequest('提交身份 identity 格式不正确');
  const name = text(raw.name).trim();
  const email = text(raw.email).trim();
  if (!name) throw badRequest('提交身份缺少名称 name');
  if (name.length > 80 || hasControlChars(name, { includeDel: true })) throw badRequest('提交身份名称 name 格式不正确');
  if (
    !email ||
    email.length > 254 ||
    /\s/.test(email) ||
    hasControlChars(email, { includeDel: true }) ||
    !/^[^@<>]+@[^@<>]+$/.test(email)
  ) {
    throw badRequest('提交身份邮箱 email 格式不正确');
  }
  return { name, email };
}

function normalizeContentBase64(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('缺少文件内容 contentBase64');
  const cleaned = value.replace(/\s+/g, '');
  if (cleaned.length > 0 && (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0)) {
    throw badRequest('文件内容 contentBase64 不是有效的 Base64 编码');
  }
  return cleaned;
}

interface RepoRef {
  provider: GitProviderId;
  owner: string;
  name: string;
  branch: string;
  id: string;
}

function validateRepo(provider: GitProviderId, rawRepo: unknown): RepoRef {
  const repo = asRecord(rawRepo);
  if (!repo) throw badRequest('缺少仓库信息 repo');
  if (repo.provider !== provider) throw badRequest('仓库信息 repo.provider 与当前请求的 provider 不一致');
  const owner = validateName(repo.owner, '仓库所有者 repo.owner', provider === 'gitlab');
  const name = validateName(repo.name, '仓库名称 repo.name', false);
  const branch = optionalText(repo.branch, '仓库分支 repo.branch') || GIT_DEFAULT_BRANCHES[provider];
  const branchSegments = branch.split('/');
  if (
    branch.length > 250 ||
    /\s/.test(branch) ||
    hasControlChars(branch, { includeDel: true }) ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branchSegments.some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw badRequest('仓库分支 repo.branch 不合法');
  }
  const id = text(repo.id).trim();
  if (id.length <= 300 && id.split(/[\\/]/).some((segment) => segment === '.' || segment === '..')) {
    throw badRequest('仓库标识 repo.id 不合法');
  }
  return { provider, owner, name, branch, id: id.length <= 300 ? id : '' };
}

/* ------------------------------ 上游错误信息提取与脱敏 ------------------------------ */

const MESSAGE_KEYS = ['message', 'error_description', 'error', 'msg', 'detail', 'errors', 'error_msg', 'errorMessage'];
const NON_MESSAGE_KEYS = new Set(['documentation_url', 'documentationUrl', 'status', 'code', 'resource', 'field']);

function collectMessages(value: unknown, out: string[], depth: number): void {
  if (depth > 5 || out.length >= 8) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (depth > 5 || out.length >= 8) break;
      collectMessages(item, out, depth + 1);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((key) => !NON_MESSAGE_KEYS.has(key));
  const preferred = keys
    .filter((key) => MESSAGE_KEYS.includes(key))
    .sort((a, b) => MESSAGE_KEYS.indexOf(a) - MESSAGE_KEYS.indexOf(b));
  const rest = keys.filter((key) => !MESSAGE_KEYS.includes(key));

  let found = false;
  for (const key of preferred) {
    const before = out.length;
    collectMessages(obj[key], out, depth + 1);
    if (out.length > before) found = true;
  }
  if (!found) {
    // 有些平台把信息放在任意字段下（例如 GitLab: { message: { name: ['has already been taken'] } }）。
    for (const key of rest) {
      collectMessages(obj[key], out, depth + 1);
    }
  }
}

function decodeBasicEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function cleanUpstreamText(value: string): string {
  return decodeBasicEntities(
    value
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]*>/g, ' ')
  )
    .replace(/[\u00a0\u200b-\u200d\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 从上游错误响应体提取简短可读信息：
 * JSON 的 message / error.message / errors[] / error_description 等，或纯文本 / HTML 片段。
 * 不包含任何令牌脱敏逻辑（由 redactGitSecrets 负责）。
 */
export function extractGitErrorMessage(bodyText: string): string {
  if (typeof bodyText !== 'string') return '';
  const raw = bodyText.trim();
  if (!raw) return '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return cleanUpstreamText(raw);
  }
  const parts: string[] = [];
  collectMessages(parsed, parts, 0);
  if (parts.length > 0) return cleanUpstreamText(parts.join('；'));
  return cleanUpstreamText(raw);
}

/**
 * 从任意文本中移除令牌：当前令牌原文及其 URL 编码形式、常见键值对（access_token=...）、
 * Bearer 头以及常见平台令牌前缀。错误信息输出前必须经过此函数。
 */
export function redactGitSecrets(input: string, token?: string | null): string {
  let out = typeof input === 'string' ? input : '';
  if (token) {
    out = out.split(token).join('***');
    const encoded = encodeURIComponent(token);
    if (encoded !== token) out = out.split(encoded).join('***');
  }
  out = out
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 ***')
    .replace(
      /\b(PRIVATE-TOKEN|access_token|private_token|refresh_token|oauth_token|token)\b(\s*[:=]\s*)[^\s&"'<>;,]+/gi,
      '$1$2***'
    )
    .replace(/([?&](?:access_token|private_token|refresh_token|oauth_token)=)[^&\s"'<>]+/gi, '$1***')
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9_-]{8,}|gldt-[A-Za-z0-9_-]{8,})\b/g,
      '***'
    );
  return out;
}

/* ------------------------------ HTTP 调用与错误映射 ------------------------------ */

interface GitContext {
  fetchImpl: GitFetchLike;
  timeoutMs: number;
  apiBases: Record<GitProviderId, string>;
  signal?: AbortSignal;
}

interface GitCallSpec {
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH';
  url: string;
  headers: Record<string, string>;
  body?: string;
}

/** 单个上游响应读取上限：覆盖 25 MB 同步文件及其 Base64/JSON 编码开销，同时阻止无限读取。 */
const MAX_GIT_RESPONSE_BYTES = 40 * 1024 * 1024;
/** 超过此大小不再在主线程同步计算纯 JS SHA-1，改用前后元数据一致性校验。 */
const MAX_SYNC_SHA1_BYTES = 8 * 1024 * 1024;

async function readLimitedResponseText(response: Response, provider: GitProviderId): Promise<string> {
  const name = GIT_PROVIDER_NAMES[provider];
  const tooLarge = (): GitServiceError =>
    new GitServiceError(502, 'UPSTREAM', `${name} 返回的数据过大，已拒绝读取；请检查同步仓库是否包含异常大文件`);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_GIT_RESPONSE_BYTES) {
    try {
      await response.body?.cancel();
    } catch {
      // 取消失败不覆盖“响应过大”的明确错误。
    }
    throw tooLarge();
  }
  if (!response.body) {
    const raw = await response.text();
    if (new TextEncoder().encode(raw).length > MAX_GIT_RESPONSE_BYTES) throw tooLarge();
    return raw;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_GIT_RESPONSE_BYTES) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

interface GitHttpResult {
  status: number;
  ok: boolean;
  data: unknown;
  /** 上游响应原文（用于 raw 文件内容等非 JSON 响应） */
  raw: string;
  /** 已脱敏、截断的上游错误信息（仅非 2xx 时非空） */
  message: string;
}

function timeoutError(provider: GitProviderId): GitServiceError {
  return new GitServiceError(502, 'NETWORK', `请求 ${GIT_PROVIDER_NAMES[provider]} 超时，请检查网络后重试`);
}

function cancelledError(provider: GitProviderId): GitServiceError {
  return new GitServiceError(499, 'NETWORK', `请求 ${GIT_PROVIDER_NAMES[provider]} 已取消`);
}

function withDetail(hint: string, detail: string): string {
  return detail ? `${hint}（${detail}）` : hint;
}

/** 把上游 HTTP 状态映射为对外错误（中文提示 + 已清理的上游信息）。 */
export function mapGitHttpStatus(provider: GitProviderId, status: number, detail = ''): GitServiceError {
  const name = GIT_PROVIDER_NAMES[provider];
  if (status === 401) {
    return new GitServiceError(401, 'AUTH', withDetail(`${name} 身份验证失败，请检查访问令牌是否有效或已过期`, detail));
  }
  if (status === 403) {
    return new GitServiceError(403, 'FORBIDDEN', withDetail(`没有权限执行该操作，请检查 ${name} 访问令牌的权限范围`, detail));
  }
  if (status === 404) {
    return new GitServiceError(404, 'NOT_FOUND', withDetail(`未找到对应的 ${name} 仓库或文件，请检查仓库名称与访问权限`, detail));
  }
  if (status === 429) {
    return new GitServiceError(429, 'RATE_LIMIT', withDetail(`${name} 请求过于频繁，已触发限流，请稍后重试`, detail));
  }
  if (status === 409) {
    return new GitServiceError(409, 'CONFLICT', withDetail(`${name} 远程内容已发生变化，请先拉取最新数据后重试`, detail));
  }
  if (status === 400 || status === 422) {
    return new GitServiceError(400, 'VALIDATION', withDetail(`${name} 拒绝了本次请求，请检查填写内容后重试`, detail));
  }
  return new GitServiceError(502, 'UPSTREAM', withDetail(`${name} 服务暂时不可用，请稍后重试`, detail));
}

async function callGitApi(
  ctx: GitContext,
  provider: GitProviderId,
  token: string | null,
  spec: GitCallSpec
): Promise<GitHttpResult> {
  const name = GIT_PROVIDER_NAMES[provider];
  if (ctx.signal?.aborted) throw cancelledError(provider);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortReason: 'timeout' | 'cancelled' | null = null;
  let removeAbortListener: () => void = () => {};

  // AbortController 让真实 fetch 及时取消；Promise.race 保证注入的 fetch 超时也生效。
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abortReason = 'timeout';
      controller.abort();
      reject(timeoutError(provider));
    }, ctx.timeoutMs);
  });
  // 客户端断开时不仅要提前释放并发槽位，还必须中止仍在排队/执行的上游请求，
  // 避免被抛弃的 Git 写入继续持有大载荷并占用多轮上游调用。
  const cancelled = new Promise<never>((_, reject) => {
    const onAbort = () => {
      abortReason = 'cancelled';
      controller.abort();
      reject(cancelledError(provider));
    };
    if (ctx.signal?.aborted) {
      onAbort();
      return;
    }
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    removeAbortListener = () => ctx.signal?.removeEventListener('abort', onAbort);
  });

  const work = (async (): Promise<GitHttpResult> => {
    let response: Response;
    try {
      response = await ctx.fetchImpl(spec.url, {
        method: spec.method,
        headers: spec.headers,
        body: spec.body,
        redirect: 'follow',
        signal: controller.signal
      });
    } catch {
      if (abortReason === 'cancelled') throw cancelledError(provider);
      if (controller.signal.aborted) throw timeoutError(provider);
      throw new GitServiceError(502, 'NETWORK', `无法连接 ${name}，请检查网络后重试`);
    }

    let raw: string;
    try {
      raw = await readLimitedResponseText(response, provider);
    } catch (error) {
      if (error instanceof GitServiceError) throw error;
      if (abortReason === 'cancelled') throw cancelledError(provider);
      if (controller.signal.aborted) throw timeoutError(provider);
      throw new GitServiceError(502, 'NETWORK', `读取 ${name} 的响应失败，请检查网络后重试`);
    }

    let data: unknown = null;
    if (raw) {
      try {
        data = JSON.parse(raw) as unknown;
      } catch {
        data = null;
      }
    }

    const ok = response.status >= 200 && response.status < 300;
    const message = ok ? '' : truncate(redactGitSecrets(extractGitErrorMessage(raw), token), 280);
    return { status: response.status, ok, data, raw, message };
  })();

  try {
    return await Promise.race([work, timeout, cancelled]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    removeAbortListener();
  }
}

type ConflictDetector = (res: GitHttpResult) => string | null;

function upstreamFormatError(provider: GitProviderId): GitServiceError {
  return new GitServiceError(502, 'UPSTREAM', `${GIT_PROVIDER_NAMES[provider]} 返回的数据格式异常，请稍后重试`);
}

/** 2xx 返回 JSON 对象；非 2xx 先看是否满足冲突条件，否则按统一规则映射。 */
function ensureOk(provider: GitProviderId, res: GitHttpResult, detectConflict?: ConflictDetector): Record<string, unknown> {
  if (res.ok) {
    const obj = asRecord(res.data);
    if (!obj) {
      throw upstreamFormatError(provider);
    }
    return obj;
  }
  const conflictHint = detectConflict?.(res) ?? null;
  if (conflictHint) throw new GitServiceError(409, 'CONFLICT', withDetail(conflictHint, res.message));
  throw mapGitHttpStatus(provider, res.status, res.message);
}

/* ------------------------------ 各平台请求头 ------------------------------ */

const GITHUB_JSON_ACCEPT = 'application/vnd.github+json';
const GITHUB_RAW_ACCEPT = 'application/vnd.github.raw+json';
const GITHUB_OBJECT_ACCEPT = 'application/vnd.github.object+json';

function githubHeaders(token: string, jsonBody = false, accept = GITHUB_JSON_ACCEPT): Record<string, string> {
  return {
    'User-Agent': GIT_USER_AGENT,
    Authorization: `Bearer ${token}`,
    Accept: accept,
    'X-GitHub-Api-Version': '2022-11-28',
    ...(jsonBody ? { 'Content-Type': 'application/json' } : {})
  };
}

function giteeHeaders(contentType?: string): Record<string, string> {
  return {
    'User-Agent': GIT_USER_AGENT,
    Accept: 'application/json',
    ...(contentType ? { 'Content-Type': contentType } : {})
  };
}

function gitlabHeaders(token: string, jsonBody = false): Record<string, string> {
  // GitLab OAuth 2.0 访问令牌（通常为 64 位十六进制）必须走 Bearer；PAT/项目/组令牌仍使用 PRIVATE-TOKEN。
  const isPat = /^(?:glpat-|gldt-|glptt-|glft-|glrt-|glsoat-)/i.test(token);
  return {
    'User-Agent': GIT_USER_AGENT,
    ...(isPat ? { 'PRIVATE-TOKEN': token } : { Authorization: `Bearer ${token}` }),
    Accept: 'application/json',
    ...(jsonBody ? { 'Content-Type': 'application/json' } : {})
  };
}

/* ------------------------------ 仓库信息归一化 ------------------------------ */

export interface RepoFallback {
  owner?: string;
  name?: string;
}

/** GitHub 仓库响应 -> GitRepoInfo。 */
export function normalizeGitHubRepo(input: unknown, fallback: RepoFallback = {}): GitRepoInfo {
  const repo = asRecord(input) ?? {};
  const ownerObj = asRecord(repo.owner);
  const owner = text(ownerObj?.login).trim() || (fallback.owner ?? '').trim();
  const name = text(repo.name).trim() || (fallback.name ?? '').trim();
  return {
    provider: 'github',
    id: text(repo.id).trim(),
    owner,
    name,
    fullName: text(repo.full_name).trim() || (owner && name ? `${owner}/${name}` : ''),
    branch: text(repo.default_branch).trim() || GIT_DEFAULT_BRANCHES.github,
    url: text(repo.html_url).trim(),
    private: Boolean(repo.private),
    description: text(repo.description).trim()
  };
}

/** Gitee 仓库响应 -> GitRepoInfo（owner 优先 owner.login，其次 namespace.path；name 优先 path）。 */
export function normalizeGiteeRepo(input: unknown, fallback: RepoFallback = {}): GitRepoInfo {
  const repo = asRecord(input) ?? {};
  const ownerObj = asRecord(repo.owner);
  const namespaceObj = asRecord(repo.namespace);
  const owner =
    text(ownerObj?.login).trim() || text(namespaceObj?.path).trim() || (fallback.owner ?? '').trim();
  const name = text(repo.path).trim() || text(repo.name).trim() || (fallback.name ?? '').trim();
  return {
    provider: 'gitee',
    id: text(repo.id).trim(),
    owner,
    name,
    fullName: text(repo.full_name).trim() || (owner && name ? `${owner}/${name}` : ''),
    branch: text(repo.default_branch).trim() || GIT_DEFAULT_BRANCHES.gitee,
    url: text(repo.html_url).trim(),
    private: Boolean(repo.private),
    description: text(repo.description).trim()
  };
}

/** GitLab 项目响应 -> GitRepoInfo（owner 优先 namespace.full_path，其次从 path_with_namespace 截取）。 */
export function normalizeGitLabRepo(input: unknown, fallback: RepoFallback = {}): GitRepoInfo {
  const repo = asRecord(input) ?? {};
  const namespaceObj = asRecord(repo.namespace);
  const name = text(repo.path).trim() || text(repo.name).trim() || (fallback.name ?? '').trim();
  const fullFromPath = text(repo.path_with_namespace).trim();
  const fullName = fullFromPath || [fallback.owner, name].filter(Boolean).join('/');

  let owner = text(namespaceObj?.full_path).trim();
  if (!owner) {
    if (fullFromPath && name && fullFromPath.toLowerCase().endsWith(`/${name.toLowerCase()}`)) {
      owner = fullFromPath.slice(0, -(name.length + 1));
    } else if (fullFromPath.includes('/')) {
      owner = fullFromPath.slice(0, fullFromPath.lastIndexOf('/'));
    } else {
      owner = (fallback.owner ?? '').trim();
    }
  }

  return {
    provider: 'gitlab',
    id: text(repo.id).trim(),
    owner,
    name,
    fullName,
    branch: text(repo.default_branch).trim() || GIT_DEFAULT_BRANCHES.gitlab,
    url: text(repo.web_url).trim(),
    private: repo.visibility === 'private',
    description: text(repo.description).trim()
  };
}

function gitlabProjectRef(repo: RepoRef): string {
  return repo.id || `${repo.owner}/${repo.name}`;
}

/* ------------------------------ 业务操作 ------------------------------ */

async function verifyAccount(ctx: GitContext, rawReq: unknown): Promise<GitVerifyResponse> {
  const req = requireObject(rawReq);
  const provider = normalizeProvider(req.provider);
  const token = requireToken(req.token);
  const base = ctx.apiBases[provider];

  if (provider === 'github') {
    const res = await callGitApi(ctx, provider, token, {
      method: 'GET',
      url: `${base}/user`,
      headers: githubHeaders(token)
    });
    const data = ensureOk(provider, res);
    const login = text(data.login).trim();
    return {
      account: {
        provider,
        login,
        name: text(data.name).trim() || login,
        avatarUrl: text(data.avatar_url).trim(),
        htmlUrl: text(data.html_url).trim()
      }
    };
  }

  if (provider === 'gitee') {
    const res = await callGitApi(ctx, provider, token, {
      method: 'GET',
      url: `${base}/user?access_token=${encodeURIComponent(token)}`,
      headers: giteeHeaders()
    });
    const data = ensureOk(provider, res);
    const login = text(data.login).trim();
    return {
      account: {
        provider,
        login,
        name: text(data.name).trim() || login,
        avatarUrl: text(data.avatar_url).trim(),
        htmlUrl: text(data.html_url).trim()
      }
    };
  }

  const res = await callGitApi(ctx, provider, token, {
    method: 'GET',
    url: `${base}/user`,
    headers: gitlabHeaders(token)
  });
  const data = ensureOk(provider, res);
  const login = text(data.username).trim();
  return {
    account: {
      provider,
      login,
      name: text(data.name).trim() || login,
      avatarUrl: text(data.avatar_url).trim(),
      htmlUrl: text(data.web_url).trim()
    }
  };
}

async function createRepository(ctx: GitContext, rawReq: unknown): Promise<GitCreateRepoResponse> {
  const req = requireObject(rawReq);
  const provider = normalizeProvider(req.provider);
  const token = requireToken(req.token);
  const name = validateName(req.name, '仓库名称 name', false);
  const description = optionalText(req.description, '仓库描述 description');
  const base = ctx.apiBases[provider];

  if (provider === 'github') {
    const res = await callGitApi(ctx, provider, token, {
      method: 'POST',
      url: `${base}/user/repos`,
      headers: githubHeaders(token, true),
      body: JSON.stringify({ name, description, private: true, auto_init: true })
    });
    const data = ensureOk(provider, res, (r) =>
      r.status === 422 && /already exists/i.test(r.message) ? REPO_EXISTS_MESSAGE : null
    );
    return { repo: normalizeGitHubRepo(data) };
  }

  if (provider === 'gitee') {
    const form = new URLSearchParams({
      access_token: token,
      name,
      description,
      private: 'true',
      auto_init: 'true'
    }).toString();
    const res = await callGitApi(ctx, provider, token, {
      method: 'POST',
      url: `${base}/user/repos`,
      headers: giteeHeaders('application/x-www-form-urlencoded'),
      body: form
    });
    const data = ensureOk(provider, res, (r) =>
      (r.status === 422 || r.status === 400) &&
      /already (?:exists|exist|been taken)|已存在|已经存在|同名|冲突/i.test(r.message)
        ? REPO_EXISTS_MESSAGE
        : null
    );
    return { repo: normalizeGiteeRepo(data, { name }) };
  }

  const res = await callGitApi(ctx, provider, token, {
    method: 'POST',
    url: `${base}/projects`,
    headers: gitlabHeaders(token, true),
    body: JSON.stringify({
      name,
      path: name,
      description,
      visibility: 'private',
      initialize_with_readme: true
    })
  });
  const data = ensureOk(provider, res, (r) =>
    r.status === 400 && /already been taken|already exists/i.test(r.message) ? REPO_EXISTS_MESSAGE : null
  );
  return { repo: normalizeGitLabRepo(data, { name }) };
}

async function getRepository(ctx: GitContext, rawReq: unknown): Promise<GitGetRepoResponse> {
  const req = requireObject(rawReq);
  const provider = normalizeProvider(req.provider);
  const token = requireToken(req.token);
  const owner = validateName(req.owner, '仓库所有者 owner', provider === 'gitlab');
  const repoName = validateName(req.repo, '仓库名称 repo', false);
  const repoId = optionalId(req.repoId, '仓库 ID repoId');
  const base = ctx.apiBases[provider];

  if (provider === 'github') {
    const res = await callGitApi(ctx, provider, token, {
      method: 'GET',
      url: `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`,
      headers: githubHeaders(token)
    });
    return { repo: normalizeGitHubRepo(ensureOk(provider, res)) };
  }

  if (provider === 'gitee') {
    const res = await callGitApi(ctx, provider, token, {
      method: 'GET',
      url: `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}?access_token=${encodeURIComponent(token)}`,
      headers: giteeHeaders()
    });
    return { repo: normalizeGiteeRepo(ensureOk(provider, res), { owner, name: repoName }) };
  }

  const projectRef = repoId ?? `${owner}/${repoName}`;
  const res = await callGitApi(ctx, provider, token, {
    method: 'GET',
    url: `${base}/projects/${encodeURIComponent(projectRef)}`,
    headers: gitlabHeaders(token)
  });
  return { repo: normalizeGitLabRepo(ensureOk(provider, res), { owner, name: repoName }) };
}

const MISSING_FILE: GitFileInfo = { exists: false, content: null, version: null, revision: null };

/** GitHub Contents API 在 JSON 中正常返回正文时会带 base64 内容；大文件则返回 encoding:"none" 且 content 为空。 */
function githubContentsBase64(data: Record<string, unknown>): string | null {
  const content = data.content;
  if (typeof content !== 'string') return null;
  const encoding = text(data.encoding).trim().toLowerCase();
  if (encoding && encoding !== 'base64') return null;
  // 空正文且 size > 0 时视为上游未返回正文（大文件），而不是空文件；兼容未声明 encoding 的响应。
  if (content === '') {
    const size = typeof data.size === 'number' && Number.isFinite(data.size) ? data.size : 0;
    if (size > 0) return null;
  }
  return content;
}

/** 判断是否为 GitHub Contents API 的 JSON 文件信封，避免把信封（或其中的 Base64 字段）误当文件正文。 */
function isGitHubContentsEnvelope(data: Record<string, unknown>): boolean {
  return (
    typeof data.sha === 'string' &&
    typeof data.type === 'string' &&
    (typeof data.name === 'string' || typeof data.path === 'string') &&
    ('content' in data || 'encoding' in data)
  );
}

/** GitHub 文件读取的一致性校验重试次数（含首次读取）。 */
const GITHUB_FILE_READ_ATTEMPTS = 3;
/** GitHub Contents API 对文件返回的 sha 是 40 位十六进制的 git blob SHA-1。 */
const GITHUB_BLOB_SHA_RE = /^[0-9a-f]{40}$/i;
const FILE_READ_CONFLICT_MESSAGE = '远程文件在读取期间发生变化，请稍后重试';

/** 纯 JS 的 SHA-1（不依赖 node:crypto，让同一份代码可被 Android WebView 桥接复用）。 */
function sha1Hex(bytes: Uint8Array): string {
  const paddedLength = (((bytes.length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes, 0);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bytes.length / 0x20000000), false);
  view.setUint32(paddedLength - 4, (bytes.length << 3) >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const words = new Uint32Array(80);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) words[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 80; i += 1) {
      const x = words[i - 3] ^ words[i - 8] ^ words[i - 14] ^ words[i - 16];
      words[i] = ((x << 1) | (x >>> 31)) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i += 1) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = ((((a << 5) | (a >>> 27)) >>> 0) + f + e + k + words[i]) >>> 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  return [h0, h1, h2, h3, h4].map((value) => value.toString(16).padStart(8, '0')).join('');
}

/**
 * 计算 git blob 对象的 SHA-1（"blob <字节数>\0" + 正文）。GitHub Contents API 返回的文件 sha 即该值，
 * 因此可以用它直接确认 raw 正文与元数据版本是否对应。仅依赖 TextEncoder 等 Web API。
 */
function gitBlobSha1(content: string): string {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(content);
  const header = encoder.encode(`blob ${bytes.length}\0`);
  const blob = new Uint8Array(header.length + bytes.length);
  blob.set(header, 0);
  blob.set(bytes, header.length);
  return sha1Hex(blob);
}

type GitHubFileMetadata = { missing: true } | { missing: false; sha: string | null };

async function getGitHubFileMetadata(ctx: GitContext, token: string, url: string): Promise<GitHubFileMetadata> {
  const res = await callGitApi(ctx, 'github', token, {
    method: 'GET',
    url,
    headers: githubHeaders(token, false, GITHUB_OBJECT_ACCEPT)
  });
  if (res.status === 404) return { missing: true };
  if (!res.ok) throw mapGitHttpStatus('github', res.status, res.message);
  const data = asRecord(res.data);
  return { missing: false, sha: (data && text(data.sha).trim()) || null };
}

type GitHubContentCheck = 'matched' | 'mismatch' | 'missing';

/**
 * 确认 raw 正文与版本标识对应：
 * - 标准 40 位 git blob SHA：直接对正文计算 git blob SHA-1 比较（同一 sha 必然对应同一正文）；
 * - 非标准 sha（自建 / 模拟服务）：读取正文后再取一次元数据，要求前后版本一致。
 */
async function verifyGitHubRawContent(
  ctx: GitContext,
  token: string,
  url: string,
  version: string | null,
  content: string
): Promise<GitHubContentCheck> {
  if (!version) return 'mismatch';
  if (GITHUB_BLOB_SHA_RE.test(version)) {
    const byteLength = new TextEncoder().encode(content).length;
    if (byteLength <= MAX_SYNC_SHA1_BYTES) {
      return gitBlobSha1(content) === version.toLowerCase() ? 'matched' : 'mismatch';
    }
    // 超大正文避免在主线程同步跑纯 JS SHA-1：改用读取后的元数据确认远端版本仍未变化。
    const meta = await getGitHubFileMetadata(ctx, token, url);
    if (meta.missing) return 'missing';
    return meta.sha !== null && meta.sha === version ? 'matched' : 'mismatch';
  }
  const meta = await getGitHubFileMetadata(ctx, token, url);
  if (meta.missing) return 'missing';
  return meta.sha !== null && meta.sha === version ? 'matched' : 'mismatch';
}

/**
 * 读取 GitHub Contents API 文件，并保证返回的正文与 version / revision 严格对应。
 *
 * 首次 JSON 请求即可得到 base64 正文时，正文与 sha 来自同一个响应，天然一致。
 * 大文件（>1MB）或 JSON 媒体类型被 403 / 415 拒绝时需改用 raw 媒体类型读取正文：
 * - 版本未知时，先在读取正文前取一次元数据作为“读取前版本”；
 * - raw 正文返回后按版本类型校验（git blob SHA-1，或读取后元数据与读取前版本一致）；
 * - 不一致说明读取期间远端被更新或缓存不同步：丢弃正文并重读，多次仍不一致则返回 409 CONFLICT。
 *   绝不把旧正文与新版本号配对返回，避免后续 putFile 拿新版本号把旧快照写回。
 */
async function readGitHubRepositoryFile(ctx: GitContext, token: string, url: string): Promise<GitGetFileResponse> {
  for (let attempt = 0; attempt < GITHUB_FILE_READ_ATTEMPTS; attempt += 1) {
    const res = await callGitApi(ctx, 'github', token, { method: 'GET', url, headers: githubHeaders(token) });
    if (res.status === 404) return { file: { ...MISSING_FILE } };

    let version: string | null = null;
    if (res.ok) {
      const data = ensureOk('github', res);
      const base64 = githubContentsBase64(data);
      version = text(data.sha).trim() || null;
      if (base64 !== null) {
        // 正文与 sha 来自同一个响应；缺少 sha 时无法作为可安全写回的基线。
        if (!version) throw upstreamFormatError('github');
        return { file: { exists: true, content: decodeUpstreamFileContent('github', base64), version, revision: version } };
      }
      // 正文未随 JSON 返回（>1MB 的 GitHub 大文件）：保留 sha，改用 raw 媒体类型读取正文并校验。
    } else if (res.status !== 403 && res.status !== 415) {
      throw mapGitHttpStatus('github', res.status, res.message);
    }

    // 首响应未携带 sha（如 415）时，先取“读取前版本”。非标准 sha 无法用正文哈希校验，
    // 因此 raw 之后还会再取一次元数据，要求前后版本一致。
    if (!version) {
      const before = await getGitHubFileMetadata(ctx, token, url);
      if (before.missing) return { file: { ...MISSING_FILE } };
      version = before.sha;
    }

    const rawRes = await callGitApi(ctx, 'github', token, {
      method: 'GET',
      url,
      headers: githubHeaders(token, false, GITHUB_RAW_ACCEPT)
    });
    if (rawRes.status === 404) return { file: { ...MISSING_FILE } };
    if (!rawRes.ok) throw mapGitHttpStatus('github', rawRes.status, rawRes.message);

    const rawData = asRecord(rawRes.data);
    if (rawData && isGitHubContentsEnvelope(rawData)) {
      // 上游忽略了 raw Accept，仍返回 JSON 信封：只接受可解码的 Base64 正文，绝不把信封 JSON 当文件正文。
      const base64 = githubContentsBase64(rawData);
      if (base64 === null) throw upstreamFormatError('github');
      const content = decodeUpstreamFileContent('github', base64);
      const envelopeVersion = text(rawData.sha).trim() || null;
      if (envelopeVersion) {
        // 正文与 sha 来自同一个响应，天然一致。
        return { file: { exists: true, content, version: envelopeVersion, revision: envelopeVersion } };
      }
      // 信封没有 sha：仅在已知版本能校验正文时接受。
      if (version && GITHUB_BLOB_SHA_RE.test(version) && gitBlobSha1(content) === version.toLowerCase()) {
        return { file: { exists: true, content, version, revision: version } };
      }
      continue;
    }

    const content = rawRes.raw;
    const check = await verifyGitHubRawContent(ctx, token, url, version, content);
    if (check === 'missing') return { file: { ...MISSING_FILE } };
    if (check === 'matched' && version) {
      return { file: { exists: true, content, version, revision: version } };
    }
    // 正文与版本不一致：丢弃本次正文，重新读取（最多 GITHUB_FILE_READ_ATTEMPTS 次）。
  }
  throw new GitServiceError(409, 'CONFLICT', FILE_READ_CONFLICT_MESSAGE);
}

async function getRepositoryFile(ctx: GitContext, rawReq: unknown): Promise<GitGetFileResponse> {
  const req = requireObject(rawReq);
  const provider = normalizeProvider(req.provider);
  const token = requireToken(req.token);
  const repo = validateRepo(provider, req.repo);
  const filePath = validateFilePath(req.path);
  const base = ctx.apiBases[provider];

  if (provider === 'github') {
    const url = `${base}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/contents/${encodeRepoPath(filePath)}?ref=${encodeURIComponent(repo.branch)}`;
    return readGitHubRepositoryFile(ctx, token, url);
  }

  if (provider === 'gitee') {
    const url = `${base}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/contents/${encodeRepoPath(filePath)}?access_token=${encodeURIComponent(token)}&ref=${encodeURIComponent(repo.branch)}`;
    const res = await callGitApi(ctx, provider, token, { method: 'GET', url, headers: giteeHeaders() });
    if (res.status === 404) return { file: { ...MISSING_FILE } };
    if (Array.isArray(res.data) && res.data.length === 0) return { file: { ...MISSING_FILE } };
    const data = ensureOk(provider, res);
    const sha = text(data.sha).trim() || null;
    return {
      file: { exists: true, content: decodeUpstreamFileContent('gitee', data.content), version: sha, revision: sha }
    };
  }

  const url = `${base}/projects/${encodeURIComponent(gitlabProjectRef(repo))}/repository/files/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(repo.branch)}`;
  const res = await callGitApi(ctx, provider, token, { method: 'GET', url, headers: gitlabHeaders(token) });
  if (res.status === 404) return { file: { ...MISSING_FILE } };
  const data = ensureOk(provider, res);
  return {
    file: {
      exists: true,
      content: decodeUpstreamFileContent('gitlab', data.content),
      version: text(data.blob_id).trim() || null,
      revision: text(data.last_commit_id).trim() || null
    }
  };
}

const SHA_CONFLICT_RE = /\bsha\b|already exists|does not match/i;

async function putRepositoryFile(
  baseCtx: GitContext,
  rawReq: unknown,
  options?: GitRequestOptions
): Promise<GitPutFileResponse> {
  const ctx = options?.signal ? { ...baseCtx, signal: options.signal } : baseCtx;
  const req = requireObject(rawReq);
  const provider = normalizeProvider(req.provider);
  const token = requireToken(req.token);
  const repo = validateRepo(provider, req.repo);
  const filePath = validateFilePath(req.path);
  const message = validateCommitMessage(req.message);
  const content = normalizeContentBase64(req.contentBase64);
  const version = optionalId(req.version, '文件版本 version');
  const revision = optionalId(req.revision, '文件修订 revision');
  const identity = validateCommitIdentity(req.identity);
  const base = ctx.apiBases[provider];

  if (provider === 'github') {
    const url = `${base}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/contents/${encodeRepoPath(filePath)}`;
    const body: Record<string, unknown> = { message, content, branch: repo.branch };
    if (version) body.sha = version;
    if (identity) {
      body.author = identity;
      body.committer = identity;
    }
    const res = await callGitApi(ctx, provider, token, {
      method: 'PUT',
      url,
      headers: githubHeaders(token, true),
      body: JSON.stringify(body)
    });
    const data = ensureOk(provider, res, (r) =>
      (r.status === 409 || (r.status === 422 && SHA_CONFLICT_RE.test(r.message))) ? FILE_CONFLICT_MESSAGE : null
    );
    const newVersion = text(asRecord(data.content)?.sha).trim() || null;
    return {
      version: newVersion,
      revision: newVersion,
      commit: text(asRecord(data.commit)?.sha).trim() || null
    };
  }

  if (provider === 'gitee') {
    const url = `${base}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/contents/${encodeRepoPath(filePath)}`;
    const form = new URLSearchParams({ access_token: token, content, message, branch: repo.branch });
    if (version) form.set('sha', version);
    if (identity) {
      form.set('author[name]', identity.name);
      form.set('author[email]', identity.email);
      form.set('committer[name]', identity.name);
      form.set('committer[email]', identity.email);
    }
    const method = version ? 'PUT' : 'POST';
    const res = await callGitApi(ctx, provider, token, {
      method,
      url,
      headers: giteeHeaders('application/x-www-form-urlencoded'),
      body: form.toString()
    });
    const data = ensureOk(provider, res, (r) =>
      (r.status === 409 || r.status === 422 || r.status === 400) &&
      /sha|already exists|already exist|already been taken|冲突|已存在|已经存在|conflict/i.test(r.message)
        ? FILE_CONFLICT_MESSAGE
        : null
    );
    const newVersion = text(asRecord(data.content)?.sha).trim() || text(data.sha).trim() || null;
    return {
      version: newVersion,
      revision: newVersion,
      commit: text(asRecord(data.commit)?.sha).trim() || null
    };
  }

  const url = `${base}/projects/${encodeURIComponent(gitlabProjectRef(repo))}/repository/files/${encodeURIComponent(filePath)}`;
  let lockedRevision = revision;
  if (version && !lockedRevision) {
    // GitLab Files API 的乐观锁是 last_commit_id；仅传 version 时必须先取当前 last_commit_id 补齐，
    // 否则更新会绕过并发保护并可能覆盖其他设备的提交。
    const metaRes = await callGitApi(ctx, provider, token, {
      method: 'GET',
      url: `${url}?ref=${encodeURIComponent(repo.branch)}`,
      headers: gitlabHeaders(token)
    });
    if (metaRes.status === 404) throw new GitServiceError(409, 'CONFLICT', FILE_CONFLICT_MESSAGE);
    const meta = ensureOk(provider, metaRes);
    const currentBlobId = text(meta.blob_id).trim();
    if (!currentBlobId || currentBlobId !== version) {
      // 远端 blob 已不是调用方读取到的版本：直接判冲突，不能拿最新 last_commit_id 静默覆盖其他设备的提交。
      throw new GitServiceError(409, 'CONFLICT', FILE_CONFLICT_MESSAGE);
    }
    lockedRevision = text(meta.last_commit_id).trim() || null;
    if (!lockedRevision) {
      throw new GitServiceError(409, 'CONFLICT', 'GitLab 未返回当前文件修订号，无法安全更新，请先重新拉取');
    }
  }
  const body: Record<string, unknown> = { branch: repo.branch, content, encoding: 'base64', commit_message: message };
  if (lockedRevision) body.last_commit_id = lockedRevision;
  if (identity) {
    // GitLab 文件 API 只支持自定义作者；提交者仍由令牌账号决定。
    body.author_name = identity.name;
    body.author_email = identity.email;
  }
  const method = version ? 'PUT' : 'POST';
  const res = await callGitApi(ctx, provider, token, {
    method,
    url,
    headers: gitlabHeaders(token, true),
    body: JSON.stringify(body)
  });
  const data = ensureOk(provider, res, (r) =>
    (r.status === 400 || r.status === 409) && /changed|already exists|already been taken|conflict/i.test(r.message)
      ? FILE_CONFLICT_MESSAGE
      : null
  );
  let newVersion = text(data.blob_id).trim();
  let newRevision = text(data.last_commit_id).trim();
  let commit = text(data.commit_id).trim();
  if (!newVersion || !newRevision) {
    // 真实 GitLab Files API 写接口不返回 blob_id/last_commit_id：重新读取文件元数据获取新值，
    // 绝不把写入前的旧 version/revision 回传给客户端。
    try {
      const metaRes = await callGitApi(ctx, provider, token, {
        method: 'GET',
        url: `${url}?ref=${encodeURIComponent(repo.branch)}`,
        headers: gitlabHeaders(token)
      });
      if (metaRes.ok) {
        const meta = asRecord(metaRes.data);
        if (meta) {
          if (!newVersion) newVersion = text(meta.blob_id).trim();
          if (!newRevision) newRevision = text(meta.last_commit_id).trim();
          if (!commit) commit = text(meta.commit_id).trim() || newRevision;
        }
      }
    } catch {
      // 写入已成功；元数据补查询失败时返回空版本，迫使调用方重新读取，而不是回传旧版本。
    }
  }
  if (!commit && newRevision) commit = newRevision;
  return {
    version: newVersion || null,
    revision: newRevision || null,
    commit: commit || null
  };
}

const GIT_BATCH_MAX_FILES = 100;
const GIT_BATCH_MAX_FILE_BYTES = 8 * 1024 * 1024;
const GIT_BATCH_RETRY_LIMIT = 3;

type ValidatedBatchFile = {
  path: string;
  contentBase64: string;
};

/** 批量文件只接受 UTF-8 文本（立创主图资产 JSON）；二进制内容不适用于该接口。 */
function validateBatchFiles(value: unknown): ValidatedBatchFile[] {
  if (!Array.isArray(value) || value.length === 0) throw badRequest('files 必须为非空数组');
  if (value.length > GIT_BATCH_MAX_FILES) {
    throw badRequest(`单次批量提交最多 ${GIT_BATCH_MAX_FILES} 个文件`);
  }
  const seen = new Set<string>();
  const files: ValidatedBatchFile[] = [];
  for (const raw of value) {
    const item = asRecord(raw);
    if (!item) throw badRequest('files 中的每项必须为对象');
    const filePath = validateFilePath(item.path);
    if (seen.has(filePath)) throw badRequest(`files 包含重复路径：${filePath}`);
    seen.add(filePath);
    const contentBase64 = normalizeContentBase64(item.contentBase64);
    const padding = contentBase64.endsWith('==') ? 2 : contentBase64.endsWith('=') ? 1 : 0;
    const byteLength = Math.floor((contentBase64.length * 3) / 4) - padding;
    if (byteLength > GIT_BATCH_MAX_FILE_BYTES) {
      throw badRequest(`文件内容过大：${filePath}（单个文件最多 8MB）`);
    }
    files.push({ path: filePath, contentBase64 });
  }
  return files;
}

function encodeRefSegments(ref: string): string {
  return ref
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

async function putGitHubFiles(
  ctx: GitContext,
  token: string,
  repo: RepoRef,
  message: string,
  files: ValidatedBatchFile[],
  identity: GitCommitIdentity | null
): Promise<GitPutFilesResponse> {
  const base = ctx.apiBases.github;
  const repoUrl = `${base}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  const allPaths = files.map((file) => file.path);

  for (let attempt = 0; attempt < GIT_BATCH_RETRY_LIMIT; attempt += 1) {
    const refRes = await callGitApi(ctx, 'github', token, {
      method: 'GET',
      url: `${repoUrl}/git/ref/heads/${encodeRefSegments(repo.branch)}`,
      headers: githubHeaders(token)
    });
    const headSha = text(asRecord(ensureOk('github', refRes).object)?.sha).trim();
    if (!headSha) throw upstreamFormatError('github');

    const commitRes = await callGitApi(ctx, 'github', token, {
      method: 'GET',
      url: `${repoUrl}/git/commits/${encodeURIComponent(headSha)}`,
      headers: githubHeaders(token)
    });
    const treeSha = text(asRecord(ensureOk('github', commitRes).tree)?.sha).trim();
    if (!treeSha) throw upstreamFormatError('github');

    const treeRes = await callGitApi(ctx, 'github', token, {
      method: 'GET',
      url: `${repoUrl}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
      headers: githubHeaders(token)
    });
    const treeData = ensureOk('github', treeRes);
    const existingPaths = new Set<string>();
    // 仓库文件树过大被截断时无法判断已存在文件，按全部待创建处理（内容相同，最多产生一次额外提交）。
    if (treeData.truncated !== true && Array.isArray(treeData.tree)) {
      for (const entry of treeData.tree) {
        const row = asRecord(entry);
        if (row?.type === 'blob' && typeof row.path === 'string') existingPaths.add(row.path);
      }
    }
    const missing = files.filter((file) => !existingPaths.has(file.path));
    const existing = allPaths.filter((filePath) => !missing.some((file) => file.path === filePath));
    if (missing.length === 0) return { commit: null, created: [], existing };

    const createTreeRes = await callGitApi(ctx, 'github', token, {
      method: 'POST',
      url: `${repoUrl}/git/trees`,
      headers: githubHeaders(token, true),
      body: JSON.stringify({
        base_tree: treeSha,
        tree: missing.map((file) => ({
          path: file.path,
          mode: '100644',
          type: 'blob',
          content: decodeBase64Utf8(file.contentBase64)
        }))
      })
    });
    const newTreeSha = text(ensureOk('github', createTreeRes).sha).trim();
    if (!newTreeSha) throw upstreamFormatError('github');

    const createCommitRes = await callGitApi(ctx, 'github', token, {
      method: 'POST',
      url: `${repoUrl}/git/commits`,
      headers: githubHeaders(token, true),
      body: JSON.stringify({
        message,
        tree: newTreeSha,
        parents: [headSha],
        ...(identity ? { author: identity, committer: identity } : {})
      })
    });
    const newCommitSha = text(ensureOk('github', createCommitRes).sha).trim();
    if (!newCommitSha) throw upstreamFormatError('github');

    const updateRefRes = await callGitApi(ctx, 'github', token, {
      method: 'PATCH',
      url: `${repoUrl}/git/refs/heads/${encodeRefSegments(repo.branch)}`,
      headers: githubHeaders(token, true),
      body: JSON.stringify({ sha: newCommitSha, force: false })
    });
    try {
      ensureOk('github', updateRefRes, (res) =>
        res.status === 409 || res.status === 422 ? FILE_CONFLICT_MESSAGE : null
      );
    } catch (error) {
      if (error instanceof GitServiceError && error.code === 'CONFLICT' && attempt < GIT_BATCH_RETRY_LIMIT - 1) {
        continue;
      }
      throw error;
    }
    return { commit: newCommitSha, created: missing.map((file) => file.path), existing };
  }
  throw new GitServiceError(409, 'CONFLICT', FILE_CONFLICT_MESSAGE);
}

async function listGitLabPaths(
  ctx: GitContext,
  token: string,
  repo: RepoRef,
  directory: string,
  maxPages: number
): Promise<{ paths: Set<string>; complete: boolean; pages: number }> {
  const base = ctx.apiBases.gitlab;
  const project = encodeURIComponent(gitlabProjectRef(repo));
  const paths = new Set<string>();
  if (maxPages <= 0) return { paths, complete: false, pages: 0 };
  for (let page = 1; page <= maxPages; page += 1) {
    const params = new URLSearchParams({
      ref: repo.branch,
      recursive: directory ? 'true' : 'false',
      per_page: '100',
      page: String(page)
    });
    if (directory) params.set('path', directory);
    const url = `${base}/projects/${project}/repository/tree?${params.toString()}`;
    const res = await callGitApi(ctx, 'gitlab', token, { method: 'GET', url, headers: gitlabHeaders(token) });
    if (res.status === 404) return { paths, complete: true, pages: page };
    if (!res.ok) throw mapGitHttpStatus('gitlab', res.status, res.message);
    if (!Array.isArray(res.data)) throw upstreamFormatError('gitlab');
    for (const entry of res.data) {
      const row = asRecord(entry);
      if (row?.type === 'blob' && typeof row.path === 'string') paths.add(row.path);
    }
    if (res.data.length < 100) return { paths, complete: true, pages: page };
  }
  return { paths, complete: false, pages: maxPages };
}

/** 文件树被截断/分页预算用尽时的精确兜底：HEAD 单个文件元数据判断是否存在。 */
async function gitLabFileExists(
  ctx: GitContext,
  token: string,
  repo: RepoRef,
  filePath: string
): Promise<boolean> {
  const base = ctx.apiBases.gitlab;
  const project = encodeURIComponent(gitlabProjectRef(repo));
  const url = `${base}/projects/${project}/repository/files/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(repo.branch)}`;
  const res = await callGitApi(ctx, 'gitlab', token, {
    method: 'HEAD',
    url,
    headers: gitlabHeaders(token)
  });
  if (res.status === 404) return false;
  if (!res.ok) throw mapGitHttpStatus('gitlab', res.status, res.message);
  return true;
}

async function putGitLabFiles(
  ctx: GitContext,
  token: string,
  repo: RepoRef,
  message: string,
  files: ValidatedBatchFile[],
  identity: GitCommitIdentity | null
): Promise<GitPutFilesResponse> {
  const base = ctx.apiBases.gitlab;
  const project = encodeURIComponent(gitlabProjectRef(repo));
  const directories = Array.from(
    new Set(files.map((file) => (file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '')))
  );
  const allPaths = files.map((file) => file.path);

  for (let attempt = 0; attempt < GIT_BATCH_RETRY_LIMIT; attempt += 1) {
    const existingPaths = new Set<string>();
    const completeDirectories = new Set<string>();
    // 所有目录共享一个分页预算（100 页/次提交），彻底避免“目录数 × 100 页 × 重试”的请求放大；
    // 预算耗尽或文件树未完整枚举时，对剩余请求路径逐一做精确存在性检查，不会因超过 10,000 条而静默截断。
    let pageBudget = 100;
    for (const directory of directories) {
      const listing = await listGitLabPaths(ctx, token, repo, directory, pageBudget);
      for (const found of listing.paths) existingPaths.add(found);
      pageBudget -= listing.pages;
      if (listing.complete) completeDirectories.add(directory);
    }
    for (const file of files) {
      if (existingPaths.has(file.path)) continue;
      const directory = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
      if (completeDirectories.has(directory)) continue;
      if (await gitLabFileExists(ctx, token, repo, file.path)) existingPaths.add(file.path);
    }
    const missing = files.filter((file) => !existingPaths.has(file.path));
    const existing = allPaths.filter((filePath) => !missing.some((file) => file.path === filePath));
    if (missing.length === 0) return { commit: null, created: [], existing };

    const url = `${base}/projects/${project}/repository/commits`;
    const body: Record<string, unknown> = {
      branch: repo.branch,
      commit_message: message,
      actions: missing.map((file) => ({
        action: 'create',
        file_path: file.path,
        content: file.contentBase64,
        encoding: 'base64'
      }))
    };
    if (identity) {
      body.author_name = identity.name;
      body.author_email = identity.email;
    }
    const res = await callGitApi(ctx, 'gitlab', token, {
      method: 'POST',
      url,
      headers: gitlabHeaders(token, true),
      body: JSON.stringify(body)
    });
    try {
      const data = ensureOk('gitlab', res, (r) =>
        (r.status === 400 || r.status === 409) &&
        /already exists|already been taken|changed|conflict|已存在/i.test(r.message)
          ? FILE_CONFLICT_MESSAGE
          : null
      );
      return {
        commit: text(data.id).trim() || text(data.short_id).trim() || null,
        created: missing.map((file) => file.path),
        existing
      };
    } catch (error) {
      if (error instanceof GitServiceError && error.code === 'CONFLICT' && attempt < GIT_BATCH_RETRY_LIMIT - 1) {
        continue;
      }
      throw error;
    }
  }
  throw new GitServiceError(409, 'CONFLICT', FILE_CONFLICT_MESSAGE);
}

async function putRepositoryFiles(
  baseCtx: GitContext,
  rawReq: unknown,
  options?: GitRequestOptions
): Promise<GitPutFilesResponse> {
  const ctx = options?.signal ? { ...baseCtx, signal: options.signal } : baseCtx;
  const req = requireObject(rawReq);
  const provider = normalizeProvider(req.provider);
  const token = requireToken(req.token);
  const repo = validateRepo(provider, req.repo);
  const message = validateCommitMessage(req.message);
  const files = validateBatchFiles(req.files);
  const identity = validateCommitIdentity(req.identity);
  if (provider === 'github') return putGitHubFiles(ctx, token, repo, message, files, identity);
  if (provider === 'gitlab') return putGitLabFiles(ctx, token, repo, message, files, identity);
  throw new GitServiceError(400, 'BAD_REQUEST', 'Gitee 暂不支持多文件批量提交，请使用逐文件同步');
}

/* ------------------------------ 服务工厂 ------------------------------ */

const defaultGitFetch: GitFetchLike = (url, init) => globalThis.fetch(url, init);

/**
 * 创建 Git 同步服务。fetchImpl 默认使用原生 fetch，可注入假实现做单测；
 * 返回对象完全不依赖真实网络即可测试。
 */
export function createGitService(fetchImpl: GitFetchLike = defaultGitFetch, options: GitServiceOptions = {}): GitService {
  const rawTimeout = Number(options.timeoutMs);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.floor(rawTimeout) : GIT_REQUEST_TIMEOUT_MS;
  const apiBases: Record<GitProviderId, string> = { ...GIT_API_BASES };
  for (const provider of ['github', 'gitee', 'gitlab'] as const) {
    const override = options.baseUrls?.[provider]?.trim();
    if (override) apiBases[provider] = override.replace(/\/+$/, '');
  }
  const ctx: GitContext = { fetchImpl, timeoutMs, apiBases };
  return {
    verify: (request) => verifyAccount(ctx, request),
    createRepo: (request) => createRepository(ctx, request),
    getRepo: (request) => getRepository(ctx, request),
    getFile: (request) => getRepositoryFile(ctx, request),
    putFile: (request, options) => putRepositoryFile(ctx, request, options),
    putFiles: (request, options) => putRepositoryFiles(ctx, request, options)
  };
}
