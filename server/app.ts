/**
 * LanStock 后端 Express 5 应用工厂。
 *
 * createApp({ lcsc?, git?, fetchImpl?, staticDir? }) 返回配置好的 Express 实例：
 * - /api/health、/api/lcsc/*、/api/git/*、/api/storage/* 路由；
 * - 统一的中文 JSON 错误体 { error: { code, message } }；
 * - 生产环境静态托管（dist）：assets 长缓存，index / sw / manifest 不缓存，
 *   HTML 导航请求回落 index.html（/api 与带扩展名的缺失文件除外）。
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ApiErrorBody,
  GitCreateRepoResponse,
  GitGetFileResponse,
  GitGetRepoResponse,
  GitOAuthProviderId,
  GitProviderId,
  GitPutFilesRequest,
  GitPutFilesResponse,
  GitPutFileRequest,
  GitPutFileResponse,
  GitRepoInfo,
  GitVerifyResponse,
  HealthResponse,
  LcscProductResponse,
  LcscSearchResponse,
  ServerStorageStatusResponse,
  SystemIdentityResponse
} from '../shared/contracts';
import {
  LCSC_MAX_PAGE,
  LCSC_MIN_PAGE,
  LcscError,
  createLcscService,
  fetchLcscImage,
  type LcscService
} from './lcsc';
import { GitServiceError, createGitService, type GitFetchLike, type GitService } from './git';
import { createGitOAuthService, type GitOAuthService } from './oauth';
import { createServerStorage, StorageServiceError, type ServerStorageService } from './storage';
import {
  DEFAULT_RATE_LIMITS,
  createRateLimiter,
  rateLimitMiddleware,
  type RateLimitBucket,
  type RateLimitRule
} from './rate-limit';
import { createUpdateController, type UpdateController } from './update';
import {
  canExposeLocalSystemIdentity,
  sanitizeSystemIdentityText,
  type LocalSystemIdentity
} from './system-identity';
import { APP_VERSION } from '../shared/version';
import { isAppUpdateChannel } from '../shared/update';

export { APP_VERSION };
/** 普通 API 的 JSON 请求体上限：仅需要大负载的路由单独放宽，避免所有接口都接受 25MB。 */
export const JSON_BODY_LIMIT = '1mb';
/** 团队存储快照与主图资产（dataUrl 最长约 3MB、解码后最多 2MB）需要较大请求体上限。 */
export const STORAGE_JSON_BODY_LIMIT = '25mb';
/** Git file/put 可能提交完整库存快照或 base64 主图资产，保留与存储一致的较大上限。 */
export const GIT_PUT_JSON_BODY_LIMIT = '25mb';
/** Git 写入请求同时解析/执行的数量上限，限制大载荷与上游多轮请求的堆内存峰值。 */
export const MAX_CONCURRENT_GIT_WRITES = 2;
/** 等待 Git 写槽位的队列上限；超出后明确拒绝，避免无限积压与内存占用。 */
export const MAX_QUEUED_GIT_WRITES = 8;
export const DEFAULT_STATIC_DIR = 'dist';
/** 同源立创主图代理的独立 CSP：禁止脚本、插件与网络请求，并启用 sandbox。 */
export const LCSC_IMAGE_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox";

/** 仅对非 /api 路径下发的 CSP（不含 unsafe-eval；ZXing 扫码所需的 worker/blob 与摄像头由 worker-src / Permissions-Policy 放行）。 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "img-src 'self' data: blob: https:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "font-src 'self' data:",
  "frame-ancestors 'none'",
  "base-uri 'self'"
].join('; ');

/** 路由实际依赖的立创服务能力（可注入真实服务或测试桩）。 */
export type LcscRouteService = Pick<
  LcscService,
  'searchLcsc' | 'getLcscProduct' | 'getLcscDetail' | 'getLcscItem' | 'getLcscPrice'
>;

export interface CreateAppOptions {
  /** 立创服务；缺省时用 fetchImpl 创建带独立缓存的新实例 */
  lcsc?: LcscRouteService;
  /** Git 同步服务；缺省时用 fetchImpl 创建新实例 */
  git?: GitService;
  /** Git OAuth 直接登录授权服务；缺省时用 fetchImpl + oauthClientIds 创建新实例 */
  oauth?: GitOAuthService;
  /** 部署方预配置的 OAuth Client ID（当前支持 github / gitlab） */
  oauthClientIds?: Partial<Record<GitOAuthProviderId, string>>;
  /** 团队服务器存储服务；缺省为未启用（需在服务入口按环境配置创建并传入） */
  storage?: ServerStorageService;
  /** 应用自动更新控制器；桌面端注入真实下载 / 安装适配器，Web 默认不支持应用内安装 */
  updater?: UpdateController;
  /** 当前设备所在主机的系统身份；仅在直接回环访问且未经代理时返回 */
  systemIdentity?: LocalSystemIdentity | null;
  /** 覆盖静态资源 CSP 中的 connect-src；缺省为 'self'，桌面壳可允许连接远程团队服务器 */
  cspConnectSrc?: string;
  /** 注入给默认 lcsc / git 服务的 fetch 实现（测试用） */
  fetchImpl?: GitFetchLike;
  /** 生产静态目录，默认 path.resolve(process.cwd(), 'dist') */
  staticDir?: string;
  /**
   * 可选的本地客户端访问令牌（桌面 Electron 壳使用）：配置后所有请求都必须携带
   * `X-LanStock-Client` 请求头，防止本机其他进程直接访问内嵌的本地服务端口。
   * 令牌仅存在于进程内存中，不写入磁盘或响应体。
   */
  apiToken?: string;
  /**
   * 进程内限流配置（按来源 IP + 路由桶）：
   * - enabled=false 可完全关闭（测试 / 受信内网部署）；
   * - now 可注入时钟（毫秒），便于测试窗口重置；
   * - rules 可覆盖各路由桶的阈值与时间窗。
   * 限流状态随 createApp() 实例创建，不同实例之间不共享。
   */
  rateLimit?: AppRateLimitOptions;
}

export interface AppRateLimitOptions {
  enabled?: boolean;
  now?: () => number;
  rules?: Partial<Record<RateLimitBucket, Partial<RateLimitRule>>>;
}

type JsonObject = Record<string, unknown>;

/* ------------------------------ 通用小工具 ------------------------------ */

function isApiPath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return lower === '/api' || lower.startsWith('/api/');
}

function sendError(res: Response, status: number, code: string, message: string): void {
  const body: ApiErrorBody = { error: { code, message } };
  res.status(status).json(body);
}

/** 通用请求参数错误：不归属具体业务域（Git / 存储 / 立创），统一映射为 400 BAD_REQUEST。 */
export class BadRequestError extends Error {
  readonly status = 400;
  readonly code = 'BAD_REQUEST';

  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}

type RouteHandler = (req: Request, res: Response) => Promise<void> | void;

/** 把异步路由处理器的异常交给统一错误中间件。 */
function wrap(handler: RouteHandler) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch(next);
  };
}

/* ------------------------------ 请求校验 ------------------------------ */

function parsePageQuery(raw: unknown): number {
  if (raw === undefined) return 1;
  if (typeof raw !== 'string') throw new LcscError(400, 'BAD_REQUEST', '参数 page 只能提供一个');
  const trimmed = raw.trim();
  if (trimmed === '') return 1;
  const page = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(page) || page < LCSC_MIN_PAGE || page > LCSC_MAX_PAGE) {
    throw new LcscError(400, 'BAD_REQUEST', `参数 page 需为 ${LCSC_MIN_PAGE}-${LCSC_MAX_PAGE} 的整数`);
  }
  return page;
}

function readJsonObject(req: Request): JsonObject {
  const body: unknown = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestError('请求体必须为 JSON 对象（请设置 Content-Type: application/json）');
  }
  return body as JsonObject;
}

function requireProviderField(body: JsonObject): GitProviderId {
  const value = body.provider;
  if (value === 'github' || value === 'gitee' || value === 'gitlab') return value;
  if (value === undefined || value === null || value === '') {
    throw new GitServiceError(400, 'BAD_REQUEST', '缺少 Git 平台 provider');
  }
  throw new GitServiceError(400, 'BAD_REQUEST', 'provider 仅支持 github、gitee 或 gitlab');
}

function requireStringField(body: JsonObject, key: string, label: string): string {
  const value = body[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GitServiceError(400, 'BAD_REQUEST', `缺少${label}（${key}）`);
  }
  return value;
}

function requireRecordField(body: JsonObject, key: string, label: string): JsonObject {
  const value = body[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new GitServiceError(400, 'BAD_REQUEST', `缺少${label}（${key}）`);
  }
  return value as JsonObject;
}

function readBearerToken(req: Request): string {
  const header = req.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : '';
}

/* ------------------------------ 静态资源缓存策略 ------------------------------ */

const NO_CACHE_FILES = new Set(['sw.js', 'registerSW.js', 'manifest.webmanifest', 'manifest.json']);

/** assets/* 长缓存；index / sw / manifest 不缓存；其它公共资源短缓存。 */
export function staticCacheControl(relativePath: string): string {
  const rel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (rel.startsWith('assets/')) return 'public, max-age=31536000, immutable';
  const base = rel.split('/').pop() ?? '';
  if (
    rel === 'index.html' ||
    base.endsWith('.html') ||
    NO_CACHE_FILES.has(base) ||
    base.endsWith('.webmanifest') ||
    /^workbox-[^/]+\.js$/.test(base)
  ) {
    return 'no-cache';
  }
  return 'public, max-age=3600';
}

/* ------------------------------ 错误中间件辅助 ------------------------------ */

type BodyParserError = {
  status?: number;
  statusCode?: number;
  type?: string;
  expose?: boolean;
  /** body-parser 超限错误上携带的实际字节上限。 */
  limit?: number;
};

function isBodyParserError(err: unknown): err is BodyParserError {
  if (!err || typeof err !== 'object') return false;
  const type = (err as { type?: unknown }).type;
  return (
    typeof type === 'string' &&
    (type.startsWith('entity.') ||
      type.startsWith('charset.') ||
      type.startsWith('encoding.') ||
      type.startsWith('request.') ||
      type.startsWith('stream.'))
  );
}

/** 把 body-parser 的字节上限格式化为简洁的中文提示标签（1MB / 25MB 等）。 */
function describeBodyLimit(limit: unknown): string {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return '';
  const mb = limit / (1024 * 1024);
  if (Number.isInteger(mb)) return `${mb}MB`;
  const kb = limit / 1024;
  if (Number.isInteger(kb)) return `${kb}KB`;
  return `${limit} 字节`;
}

/* ------------------------------ 应用工厂 ------------------------------ */

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();

  const lcsc: LcscRouteService = options.lcsc ?? createLcscService({ fetchImpl: options.fetchImpl });
  const git: GitService = options.git ?? createGitService(options.fetchImpl);
  const oauth: GitOAuthService =
    options.oauth ?? createGitOAuthService({ fetchImpl: options.fetchImpl, clientIds: options.oauthClientIds });
  const storage: ServerStorageService = options.storage ?? createServerStorage({});
  const updater: UpdateController =
    options.updater ?? createUpdateController({ currentVersion: APP_VERSION, platform: 'web', arch: '' });
  const contentSecurityPolicy = options.cspConnectSrc
    ? CONTENT_SECURITY_POLICY.replace("connect-src 'self'", `connect-src ${options.cspConnectSrc}`)
    : CONTENT_SECURITY_POLICY;
  // 限流状态随应用实例创建，不共享全局状态；测试可注入时钟、覆盖阈值或关闭。
  const rateLimitOptions = options.rateLimit ?? {};
  const rateLimitsEnabled = rateLimitOptions.enabled !== false;
  const rateLimiter = createRateLimiter({ now: rateLimitOptions.now });
  const rateLimitRules: Record<RateLimitBucket, RateLimitRule> = {
    lcsc: { ...DEFAULT_RATE_LIMITS.lcsc, ...rateLimitOptions.rules?.lcsc },
    lcscImage: { ...DEFAULT_RATE_LIMITS.lcscImage, ...rateLimitOptions.rules?.lcscImage },
    git: { ...DEFAULT_RATE_LIMITS.git, ...rateLimitOptions.rules?.git },
    storage: { ...DEFAULT_RATE_LIMITS.storage, ...rateLimitOptions.rules?.storage }
  };

  const staticDir = path.resolve(options.staticDir ?? path.resolve(process.cwd(), DEFAULT_STATIC_DIR));
  const indexHtmlPath = path.join(staticDir, 'index.html');
  let hasIndexHtml: boolean;
  try {
    hasIndexHtml = fs.statSync(indexHtmlPath).isFile();
  } catch {
    hasIndexHtml = false;
  }

  app.disable('x-powered-by');

  // 桌面内嵌服务的进程级访问令牌：在安全响应头之后、路由与静态资源之前校验。
  const apiToken = typeof options.apiToken === 'string' && options.apiToken.length > 0 ? options.apiToken : null;

  // 安全响应头（所有响应）；API 不缓存，非 API 才下发页面 CSP；
  // 同源主图代理单独下发严格 CSP（default-src 'none'; sandbox），即使被直接导航也不会执行脚本。
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    if (isApiPath(req.path)) {
      res.setHeader('Cache-Control', 'no-store');
      const normalizedPath = req.path.toLowerCase().replace(/\/+$/, '') || '/';
      if (normalizedPath === '/api/lcsc/image') {
        res.setHeader('Content-Security-Policy', LCSC_IMAGE_CONTENT_SECURITY_POLICY);
      }
    } else {
      res.setHeader('Content-Security-Policy', contentSecurityPolicy);
    }
    next();
  });

  if (apiToken) {
    const expected = Buffer.from(apiToken, 'utf8');
    app.use((req: Request, res: Response, next: NextFunction) => {
      const supplied = req.get('x-lanstock-client') ?? '';
      const actual = Buffer.from(supplied, 'utf8');
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        sendError(res, 403, 'FORBIDDEN', '仅允许 LanStock 桌面客户端访问本地服务');
        return;
      }
      next();
    });
  }

  // 团队服务器存储允许桌面壳 / 独立客户端跨来源访问（Bearer 令牌认证、不依赖 Cookie）。
  // 在 JSON 解析之前处理预检，并让后续错误响应也带上跨源头。
  app.use('/api/storage', (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
    // 允许跨源的桌面 / Android 客户端读取限流与重试提示头。
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset'
    );
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // 速率限制只认 Express 的 req.ip（未开启 trust proxy，不采信 X-Forwarded-For），
  // 按路由桶分开计数；/api/health 不在任何限流桶内，不会被误限流。
  if (rateLimitsEnabled) {
    const lcscApiLimit = rateLimitMiddleware({
      limiter: rateLimiter,
      bucket: 'lcsc',
      rule: rateLimitRules.lcsc
    });
    const lcscImageLimit = rateLimitMiddleware({
      limiter: rateLimiter,
      bucket: 'lcscImage',
      rule: rateLimitRules.lcscImage
    });
    app.use('/api/lcsc', (req: Request, res: Response, next: NextFunction) => {
      // 在主图代理挂载点内 req.path 为去掉 /api/lcsc 前缀后的路径；图片单独分桶，避免批量主图挤占查询配额。
      const subPath = req.path.toLowerCase().replace(/\/+$/, '');
      (subPath === '/image' ? lcscImageLimit : lcscApiLimit)(req, res, next);
    });
    app.use(
      '/api/git',
      rateLimitMiddleware({ limiter: rateLimiter, bucket: 'git', rule: rateLimitRules.git })
    );
    app.use(
      '/api/storage',
      rateLimitMiddleware({ limiter: rateLimiter, bucket: 'storage', rule: rateLimitRules.storage })
    );
  }

  // JSON 请求体上限按路由区分：默认 1MB；团队存储与 Git file/put（可能包含 base64 主图或完整快照）放宽到 25MB。
  const defaultJsonParser = express.json({ limit: JSON_BODY_LIMIT });
  const storageJsonParser = express.json({ limit: STORAGE_JSON_BODY_LIMIT });
  const gitPutJsonParser = express.json({ limit: GIT_PUT_JSON_BODY_LIMIT });
  // 大请求体仅在精确路由上解析；团队存储先校验启用状态与 Bearer 令牌，再读取/解析请求体，避免未认证 OOM。
  const isLargeStorageBody = (req: Request): boolean =>
    req.method === 'PUT' &&
    /^\/api\/storage\/(?:data|assets\/[^/]+)\/?$/.test(req.originalUrl.split('?')[0]);
  const isLargeGitBody = (req: Request): boolean =>
    req.method === 'POST' && /^\/api\/git\/files?\/put\/?$/.test(req.originalUrl.split('?')[0]);
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    if (isLargeStorageBody(req) || isLargeGitBody(req)) {
      next();
      return;
    }
    defaultJsonParser(req, res, next);
  });
  const requireStorageAuth = (req: Request, _res: Response, next: NextFunction) => {
    try {
      storage.authorize(readBearerToken(req));
      next();
    } catch (error) {
      next(error);
    }
  };
  // Git 大请求体需要 Base64 解码与合并，限制同时处理数量，避免大量未认证请求并发解析造成堆内存峰值。
  type GitWriteState = {
    controller: AbortController;
    started: boolean;
    finished: boolean;
    responseDone: boolean;
    released: boolean;
    cancelled: boolean;
  };
  type GitWriteWaiter = {
    req: Request;
    res: Response;
    next: NextFunction;
    state: GitWriteState;
  };
  let activeGitWrites = 0;
  const waitingGitWrites: GitWriteWaiter[] = [];
  const gitWriteStateOf = (res: Response): GitWriteState | undefined =>
    (res.locals as { gitWriteState?: GitWriteState }).gitWriteState;
  const tryReleaseGitWriteSlot = (state: GitWriteState): void => {
    if (state.released || !state.responseDone || !state.finished) return;
    state.released = true;
    if (activeGitWrites > 0) activeGitWrites -= 1;
    drainGitWriteQueue();
  };
  function drainGitWriteQueue(): void {
    while (activeGitWrites < MAX_CONCURRENT_GIT_WRITES && waitingGitWrites.length > 0) {
      const waiter = waitingGitWrites.shift()!;
      const { req, res, next, state } = waiter;
      if (state.cancelled || res.writableEnded || res.destroyed || req.destroyed) {
        state.cancelled = true;
        state.finished = true;
        state.responseDone = true;
        continue;
      }
      activeGitWrites += 1;
      state.started = true;
      next();
    }
  }
  const markGitWriteFinished = (res: Response): void => {
    const state = gitWriteStateOf(res);
    if (!state) return;
    state.finished = true;
    tryReleaseGitWriteSlot(state);
  };
  const acquireGitWriteSlot = (req: Request, res: Response, next: NextFunction): void => {
    if (activeGitWrites >= MAX_CONCURRENT_GIT_WRITES && waitingGitWrites.length >= MAX_QUEUED_GIT_WRITES) {
      res.setHeader('Retry-After', '1');
      res.status(429).json({
        error: { code: 'RATE_LIMITED', message: 'Git 写入请求过多，请稍后重试' }
      });
      return;
    }
    const state: GitWriteState = {
      controller: new AbortController(),
      started: false,
      finished: false,
      responseDone: false,
      released: false,
      cancelled: false
    };
    (res.locals as { gitWriteState?: GitWriteState }).gitWriteState = state;
    const waiter: GitWriteWaiter = { req, res, next, state };
    res.once('finish', () => {
      state.responseDone = true;
      tryReleaseGitWriteSlot(state);
    });
    res.once('close', () => {
      if (!state.started) {
        state.cancelled = true;
        const index = waitingGitWrites.indexOf(waiter);
        if (index >= 0) waitingGitWrites.splice(index, 1);
        return;
      }
      // 客户端断开时立即中止上游请求；槽位必须等路由处理真正结束（finished）后才释放，
      // 不能在此提前减计数，否则被抛弃的后台任务会绕过并发上限。
      if (!res.writableEnded) state.controller.abort();
      state.responseDone = true;
      tryReleaseGitWriteSlot(state);
    });
    if (activeGitWrites < MAX_CONCURRENT_GIT_WRITES) {
      activeGitWrites += 1;
      state.started = true;
      next();
      return;
    }
    waitingGitWrites.push(waiter);
  };
  // 解析失败（坏 JSON / 超大请求体）不会进入业务处理器，也必须在错误响应前结束槽位占用。
  const parseGitPutBody = (req: Request, res: Response, next: NextFunction): void => {
    gitPutJsonParser(req, res, (err?: unknown) => {
      if (err) markGitWriteFinished(res);
      next(err);
    });
  };
  const wrapGitWrite = (handler: RouteHandler) =>
    wrap(async (req, res) => {
      try {
        await handler(req, res);
      } finally {
        markGitWriteFinished(res);
      }
    });

  /* ------------------------------ 健康检查 ------------------------------ */

  app.get(
    '/api/health',
    wrap((_req, res) => {
      const body: HealthResponse = { ok: true, version: APP_VERSION, time: new Date().toISOString() };
      res.json(body);
    })
  );

  app.get(
    '/api/system/identity',
    wrap((req, res) => {
      const identity = options.systemIdentity;
      if (!identity || !canExposeLocalSystemIdentity(req)) {
        const body: SystemIdentityResponse = { available: false, deviceName: '', username: '' };
        res.json(body);
        return;
      }
      const deviceName = sanitizeSystemIdentityText(identity.deviceName, 40);
      const username = sanitizeSystemIdentityText(identity.username, 30);
      const body: SystemIdentityResponse = {
        available: Boolean(deviceName || username),
        deviceName,
        username
      };
      res.json(body);
    })
  );

  /* ------------------------------ 团队服务器存储 ------------------------------ */

  app.get(
    '/api/storage/status',
    wrap((_req, res) => {
      const body: ServerStorageStatusResponse = storage.status();
      res.json(body);
    })
  );

  app.get(
    '/api/storage/data',
    wrap(async (req, res) => {
      res.json(await storage.get(readBearerToken(req)));
    })
  );

  app.put(
    '/api/storage/data',
    requireStorageAuth,
    storageJsonParser,
    wrap(async (req, res) => {
      const body = readJsonObject(req);
      const baseRevision = body.baseRevision;
      if (baseRevision !== null && typeof baseRevision !== 'string') {
        throw new StorageServiceError(400, 'BAD_REQUEST', 'baseRevision 必须为字符串或 null');
      }
      if (!Object.prototype.hasOwnProperty.call(body, 'data')) {
        throw new StorageServiceError(400, 'BAD_REQUEST', '缺少库存数据（data）');
      }
      res.json(await storage.put(readBearerToken(req), { baseRevision, data: body.data }));
    })
  );

  app.get(
    '/api/storage/assets/:id',
    wrap(async (req, res) => {
      const rawId = req.params.id;
      const id = Array.isArray(rawId) ? (rawId[0] ?? '') : rawId;
      res.json(await storage.getImageAsset(readBearerToken(req), id));
    })
  );

  app.put(
    '/api/storage/assets/:id',
    requireStorageAuth,
    storageJsonParser,
    wrap(async (req, res) => {
      const rawId = req.params.id;
      const id = Array.isArray(rawId) ? (rawId[0] ?? '') : rawId;
      const body = readJsonObject(req);
      if (!Object.prototype.hasOwnProperty.call(body, 'asset')) {
        throw new StorageServiceError(400, 'BAD_REQUEST', '缺少主图资产数据（asset）');
      }
      res.json(await storage.putImageAsset(readBearerToken(req), id, body.asset));
    })
  );

  /* ------------------------------ 立创商城代理 ------------------------------ */

  app.get(
    '/api/lcsc/search',
    wrap(async (req, res) => {
      const rawQ = req.query.q;
      if (rawQ === undefined) throw new LcscError(400, 'BAD_REQUEST', '缺少搜索关键词 q');
      if (typeof rawQ !== 'string') throw new LcscError(400, 'BAD_REQUEST', '搜索关键词 q 只能提供一个');
      if (rawQ.trim() === '') throw new LcscError(400, 'BAD_REQUEST', '搜索关键词 q 不能为空');

      const page = parsePageQuery(req.query.page);
      const result: LcscSearchResponse = await lcsc.searchLcsc(rawQ, page);
      res.json(result);
    })
  );

  app.get(
    '/api/lcsc/product/:code',
    wrap(async (req, res) => {
      const rawCode = req.params.code;
      const code = Array.isArray(rawCode) ? (rawCode[0] ?? '') : rawCode;
      const item = await lcsc.getLcscProduct(code);
      if (!item) {
        sendError(res, 404, 'NOT_FOUND', '未找到该立创编号');
        return;
      }
      const body: LcscProductResponse = { item };
      res.json(body);
    })
  );

  app.get(
    '/api/lcsc/detail/:code',
    wrap(async (req, res) => {
      const rawCode = req.params.code;
      const code = Array.isArray(rawCode) ? (rawCode[0] ?? '') : rawCode;
      const item = await lcsc.getLcscDetail(code);
      if (!item) {
        sendError(res, 404, 'NOT_FOUND', '未找到该立创编号');
        return;
      }
      const body: LcscProductResponse = { item };
      res.json(body);
    })
  );

  app.get(
    '/api/lcsc/price/:code',
    wrap(async (req, res) => {
      const rawCode = req.params.code;
      const code = Array.isArray(rawCode) ? (rawCode[0] ?? '') : rawCode;
      const item = await lcsc.getLcscPrice(code);
      if (!item) {
        sendError(res, 404, 'NOT_FOUND', '未找到该立创编号');
        return;
      }
      const body: LcscProductResponse = { item };
      res.json(body);
    })
  );

  app.get(
    '/api/lcsc/item/:id',
    wrap(async (req, res) => {
      const rawId = req.params.id;
      const id = Array.isArray(rawId) ? (rawId[0] ?? '') : rawId;
      const item = await lcsc.getLcscItem(id);
      if (!item) {
        sendError(res, 404, 'NOT_FOUND', '未找到该立创商品');
        return;
      }
      const body: LcscProductResponse = { item };
      res.json(body);
    })
  );

  app.get(
    '/api/lcsc/image',
    wrap(async (req, res) => {
      const rawUrl = req.query.url;
      const url = Array.isArray(rawUrl) ? rawUrl[0] : rawUrl;
      const image = await fetchLcscImage(url, { fetchImpl: options.fetchImpl });
      res.status(200);
      res.setHeader('Content-Type', image.contentType);
      res.setHeader('Content-Security-Policy', LCSC_IMAGE_CONTENT_SECURITY_POLICY);
      res.setHeader('Content-Length', String(image.bytes.byteLength));
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.end(Buffer.from(image.bytes));
    })
  );

  /* ------------------------------ 应用自动更新 ------------------------------ */

  app.get(
    '/api/update/status',
    wrap(async (_req, res) => {
      res.json(updater.getStatus());
    })
  );

  app.post(
    '/api/update/check',
    wrap(async (req, res) => {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const rawChannel = (body as Record<string, unknown>).channel;
      const channel = isAppUpdateChannel(rawChannel) ? rawChannel : undefined;
      res.json(await updater.check(channel));
    })
  );

  app.post(
    '/api/update/download',
    wrap(async (_req, res) => {
      res.json(await updater.download());
    })
  );

  app.post(
    '/api/update/install',
    wrap(async (_req, res) => {
      res.json(await updater.install());
    })
  );

  /* ------------------------------ Git 同步代理 ------------------------------ */

  app.post(
    '/api/git/verify',
    wrap(async (req, res) => {
      const body = readJsonObject(req);
      const provider = requireProviderField(body);
      const token = requireStringField(body, 'token', '访问令牌');
      const response: GitVerifyResponse = await git.verify({ provider, token });
      res.json(response);
    })
  );

  app.post(
    '/api/git/repo/create',
    wrap(async (req, res) => {
      const body = readJsonObject(req);
      const provider = requireProviderField(body);
      const token = requireStringField(body, 'token', '访问令牌');
      const name = requireStringField(body, 'name', '仓库名称');
      if (body.description !== undefined && body.description !== null && typeof body.description !== 'string') {
        throw new GitServiceError(400, 'BAD_REQUEST', '仓库描述 description 必须为字符串');
      }
      const response: GitCreateRepoResponse = await git.createRepo({
        provider,
        token,
        name,
        description: typeof body.description === 'string' ? body.description : undefined
      });
      res.json(response);
    })
  );

  app.post(
    '/api/git/repo/get',
    wrap(async (req, res) => {
      const body = readJsonObject(req);
      const provider = requireProviderField(body);
      const token = requireStringField(body, 'token', '访问令牌');
      const owner = requireStringField(body, 'owner', '仓库所有者');
      const repo = requireStringField(body, 'repo', '仓库名称');
      let repoId: string | null = null;
      if (body.repoId !== undefined && body.repoId !== null) {
        if (typeof body.repoId !== 'string' && typeof body.repoId !== 'number') {
          throw new GitServiceError(400, 'BAD_REQUEST', '仓库 ID repoId 格式不正确');
        }
        repoId = String(body.repoId);
      }
      const response: GitGetRepoResponse = await git.getRepo({ provider, token, owner, repo, repoId });
      res.json(response);
    })
  );

  app.post(
    '/api/git/file/get',
    wrap(async (req, res) => {
      const body = readJsonObject(req);
      const provider = requireProviderField(body);
      const token = requireStringField(body, 'token', '访问令牌');
      const repo = requireRecordField(body, 'repo', '仓库信息') as unknown as GitRepoInfo;
      const filePath = requireStringField(body, 'path', '文件路径');
      const response: GitGetFileResponse = await git.getFile({ provider, token, repo, path: filePath });
      res.json(response);
    })
  );

  app.post(
    '/api/git/file/put',
    acquireGitWriteSlot,
    parseGitPutBody,
    wrapGitWrite(async (req, res) => {
      const body = readJsonObject(req);
      const provider = requireProviderField(body);
      const token = requireStringField(body, 'token', '访问令牌');
      const repo = requireRecordField(body, 'repo', '仓库信息') as unknown as GitRepoInfo;
      const filePath = requireStringField(body, 'path', '文件路径');
      const message = requireStringField(body, 'message', '提交说明');
      if (typeof body.contentBase64 !== 'string') {
        throw new GitServiceError(400, 'BAD_REQUEST', '缺少文件内容（contentBase64）');
      }
      const response: GitPutFileResponse = await git.putFile(
        {
          provider,
          token,
          repo,
          path: filePath,
          message,
          contentBase64: body.contentBase64,
          version: body.version as string | null | undefined,
          revision: body.revision as string | null | undefined,
          ...(body.identity !== undefined
            ? { identity: body.identity as GitPutFileRequest['identity'] }
            : {})
        },
        { signal: gitWriteStateOf(res)?.controller.signal }
      );
      res.json(response);
    })
  );

  app.post(
    '/api/git/files/put',
    acquireGitWriteSlot,
    parseGitPutBody,
    wrapGitWrite(async (req, res) => {
      const body = readJsonObject(req);
      const provider = requireProviderField(body);
      const token = requireStringField(body, 'token', '访问令牌');
      const repo = requireRecordField(body, 'repo', '仓库信息') as unknown as GitRepoInfo;
      const message = requireStringField(body, 'message', '提交说明');
      if (!Array.isArray(body.files) || body.files.length === 0) {
        throw new GitServiceError(400, 'BAD_REQUEST', '缺少待提交文件列表（files）');
      }
      if (!git.putFiles) {
        throw new GitServiceError(400, 'BAD_REQUEST', '当前 Git 服务不支持多文件批量提交');
      }
      const response: GitPutFilesResponse = await git.putFiles(
        {
          provider,
          token,
          repo,
          message,
          files: body.files as GitPutFilesRequest['files'],
          ...(body.identity !== undefined
            ? { identity: body.identity as GitPutFilesRequest['identity'] }
            : {})
        },
        { signal: gitWriteStateOf(res)?.controller.signal }
      );
      res.json(response);
    })
  );

  /* ------------------------------ Git 直接登录授权（OAuth 设备授权） ------------------------------ */

  app.get(
    '/api/git/oauth/status',
    wrap((_req, res) => {
      res.json(oauth.status());
    })
  );

  app.post(
    '/api/git/oauth/start',
    wrap(async (req, res) => {
      const body = readJsonObject(req);
      res.json(await oauth.start(body));
    })
  );

  app.post(
    '/api/git/oauth/poll',
    wrap(async (req, res) => {
      const body = readJsonObject(req);
      res.json(await oauth.poll(body));
    })
  );

  app.post(
    '/api/git/oauth/refresh',
    wrap(async (req, res) => {
      const body = readJsonObject(req);
      res.json(await oauth.refresh(body));
    })
  );

  /* ------------------------------ API 404 ------------------------------ */

  app.use('/api', (_req: Request, res: Response) => {
    sendError(res, 404, 'NOT_FOUND', '请求的接口不存在');
  });

  /* ------------------------------ 生产静态托管 ------------------------------ */

  if (hasIndexHtml) {
    app.use(
      express.static(staticDir, {
        index: false,
        etag: true,
        lastModified: true,
        fallthrough: true,
        setHeaders(res, filePath) {
          res.setHeader('Cache-Control', staticCacheControl(path.relative(staticDir, filePath)));
        }
      })
    );

    // HTML 导航回落 index.html：只接受 GET/HEAD 且 Accept 含 text/html 的请求；
    // 带扩展名的路径视为缺失静态文件，不回落。
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        next();
        return;
      }
      if (isApiPath(req.path)) {
        next();
        return;
      }
      const accept = req.headers.accept ?? '';
      if (!accept.includes('text/html')) {
        next();
        return;
      }
      const lastSegment = req.path.split('/').pop() ?? '';
      if (lastSegment.includes('.')) {
        next();
        return;
      }
      res.setHeader('Cache-Control', 'no-cache');
      // cacheControl: false —— 不让 sendFile 的默认值覆盖上面设置的 no-cache。
      res.sendFile(indexHtmlPath, { cacheControl: false }, (error) => {
        if (error) next(error);
      });
    });
  }

  // 未匹配的非 API 请求（含带扩展名的缺失静态文件）：404。
  app.use((_req: Request, res: Response) => {
    sendError(res, 404, 'NOT_FOUND', '请求的资源不存在');
  });

  // 统一错误处理：只返回中文错误体，不泄露堆栈 / 令牌。
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (res.destroyed) return;
    if (err instanceof BadRequestError) {
      sendError(res, err.status, err.code, err.message);
      return;
    }
    if (err instanceof LcscError) {
      sendError(res, err.status, err.code, err.message);
      return;
    }
    if (err instanceof GitServiceError) {
      sendError(res, err.status, err.code, err.message);
      return;
    }
    if (err instanceof StorageServiceError) {
      sendError(res, err.status, err.code, err.message);
      return;
    }
    if (isBodyParserError(err)) {
      if (err.type === 'entity.too.large' || err.status === 413) {
        const label = describeBodyLimit(err.limit);
        sendError(res, 413, 'PAYLOAD_TOO_LARGE', label ? `请求体过大，超过 ${label} 限制` : '请求体过大');
        return;
      }
      if (err.type === 'entity.parse.failed') {
        sendError(res, 400, 'BAD_REQUEST', '请求体不是有效的 JSON');
        return;
      }
      const rawStatus = typeof err.status === 'number' ? err.status : 400;
      const status = rawStatus >= 400 && rawStatus < 500 ? rawStatus : 400;
      sendError(res, status, 'BAD_REQUEST', '请求体无法解析，请检查请求内容');
      return;
    }
    // 未知错误：日志只记录错误类型与路由路径（不含查询串），响应给通用提示。
    const errorName = err instanceof Error ? err.name : typeof err;
    console.error(`[lanstock] 未预期的服务端错误 (${req.method} ${req.path}): ${errorName}`);
    sendError(res, 500, 'INTERNAL_ERROR', '服务器内部错误，请稍后重试');
  });

  return app;
}

export default createApp;
