/**
 * LanStock 进程内速率限制辅助。
 *
 * 设计目标：
 * - 每个 createApp() 实例独立持有计数状态，并行测试之间互不影响；
 * - 固定时间窗（窗口到期自动归零），超限返回 429 + Retry-After；
 * - 仅以 Express 的 req.ip 作为来源键：app 未开启 trust proxy，
 *   X-Forwarded-For 等客户端可伪造的请求头不会被采信；若部署在反向代理之后，
 *   req.ip 会是代理地址（更严格但不会被伪造绕过），需要显式评估是否配置受信代理；
 * - 按「路由桶 + 来源」计数，不同业务接口的配额互不占用；
 * - 惰性清理过期 key 并限制最大跟踪数量，避免内存被大量来源地址无限撑大。
 */
import type { NextFunction, Request, Response } from 'express';
import type { ApiErrorBody } from '../shared/contracts';

export interface RateLimitRule {
  /** 单个时间窗内允许的最大请求数。 */
  limit: number;
  /** 时间窗长度（毫秒）。 */
  windowMs: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** 当前时间窗剩余的毫秒数。 */
  resetMs: number;
}

export interface RateLimiterOptions {
  /** 时钟注入，默认 Date.now（测试可注入固定时钟验证窗口重置）。 */
  now?: () => number;
  /** 最多跟踪的 key 数量；超出时清理过期项，仍超出则淘汰最早插入的项。 */
  maxKeys?: number;
}

export interface RateLimiter {
  consume(key: string, rule: RateLimitRule): RateLimitDecision;
  /** 清空全部计数（测试 / 管理用途）。 */
  reset(): void;
  /** 当前跟踪的 key 数量（测试用）。 */
  size(): number;
}

type BucketEntry = { windowStart: number; resetAt: number; count: number };

const DEFAULT_MAX_KEYS = 10_000;

function normalizeRule(rule: RateLimitRule): RateLimitRule {
  const limit = Number.isFinite(rule.limit) ? Math.max(1, Math.floor(rule.limit)) : 1;
  const windowMs = Number.isFinite(rule.windowMs) ? Math.max(1, Math.floor(rule.windowMs)) : 60_000;
  return { limit, windowMs };
}

/** 创建独立的内存限流器；计数状态只存在于返回实例中，不共享全局状态。 */
export function createRateLimiter(options: RateLimiterOptions = {}): RateLimiter {
  const now = options.now ?? (() => Date.now());
  const maxKeys = Math.max(1, Math.floor(options.maxKeys ?? DEFAULT_MAX_KEYS));
  const entries = new Map<string, BucketEntry>();

  function prune(current: number): void {
    for (const [key, entry] of entries) {
      if (entry.resetAt <= current) entries.delete(key);
    }
    while (entries.size > maxKeys) {
      const oldest = entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  return {
    consume(key, ruleInput) {
      const rule = normalizeRule(ruleInput);
      const current = now();
      let entry = entries.get(key);
      // 首次访问、窗口到期或时钟回拨都从新窗口开始；旧窗口计数不会结转到新窗口。
      if (!entry || current >= entry.resetAt || current < entry.windowStart) {
        if (!entry) {
          entry = { windowStart: current, resetAt: current + rule.windowMs, count: 0 };
          entries.set(key, entry);
        } else {
          // 窗口重置后刷新插入顺序，避免刚重置的活跃 key 因旧插入位置被 prune 误淘汰。
          entries.delete(key);
          entry.windowStart = current;
          entry.resetAt = current + rule.windowMs;
          entry.count = 0;
          entries.set(key, entry);
        }
        if (entries.size > maxKeys) prune(current);
      }
      entry.count += 1;
      const allowed = entry.count <= rule.limit;
      const remaining = Math.max(0, rule.limit - entry.count);
      const resetMs = Math.max(0, entry.resetAt - current);
      return { allowed, limit: rule.limit, remaining, resetMs };
    },
    reset() {
      entries.clear();
    },
    size() {
      return entries.size;
    }
  };
}

/** 各路由桶的默认阈值（每来源 IP）。 */
export const DEFAULT_RATE_LIMITS = {
  /** 立创搜索 / 详情 / 价格等查询接口：每分钟 300 次。 */
  lcsc: { limit: 300, windowMs: 60_000 },
  /** 立创主图同源代理：批量同步主图时突发量较大，单独分桶，每分钟 600 次。 */
  lcscImage: { limit: 600, windowMs: 60_000 },
  /** Git 同步代理（GitHub / Gitee / GitLab 及 OAuth）：每分钟 600 次。 */
  git: { limit: 600, windowMs: 60_000 },
  /** 团队服务器存储（Bearer 鉴权）：每分钟 600 次。 */
  storage: { limit: 600, windowMs: 60_000 }
} as const satisfies Record<string, RateLimitRule>;

export type RateLimitBucket = keyof typeof DEFAULT_RATE_LIMITS;

export const RATE_LIMIT_MESSAGE = '请求过于频繁，请稍后重试';

/**
 * 解析来源键：只使用 Express 的 req.ip（app 未开启 trust proxy，不会采信 X-Forwarded-For），
 * 缺失时回落到底层 socket 地址。
 */
export function resolveRateLimitKey(req: Request): string {
  const ip = typeof req.ip === 'string' ? req.ip.trim() : '';
  if (ip) return normalizeRateLimitIp(ip);
  const remote = req.socket?.remoteAddress;
  return typeof remote === 'string' && remote.trim() !== '' ? normalizeRateLimitIp(remote.trim()) : 'unknown';
}

/** IPv6 按 /64 前缀归并，防止同一主机轮换后 64 位地址绕过限流；IPv4 保持原地址。 */
export function normalizeRateLimitIp(raw: string): string {
  let ip = raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(':')) return ip;
  const halves = ip.split('::');
  if (halves.length > 2) return ip;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && head.length !== 8) return ip;
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 2 && missing < 1)) return ip;
  const groups = [...head, ...Array(missing).fill('0'), ...tail];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return ip;
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

export interface RateLimitMiddlewareOptions {
  limiter: RateLimiter;
  /** 路由桶名称，与来源键拼接成限流键（不同桶互不影响）。 */
  bucket: RateLimitBucket | string;
  rule: RateLimitRule;
  /** 429 响应中的中文提示，缺省使用 RATE_LIMIT_MESSAGE。 */
  message?: string;
}

/** 生成仅依赖 req.ip 与路由桶的限流中间件；超限时返回 429 + Retry-After。 */
export function rateLimitMiddleware(options: RateLimitMiddlewareOptions) {
  const { limiter, bucket, rule } = options;
  const message = options.message ?? RATE_LIMIT_MESSAGE;
  return (req: Request, res: Response, next: NextFunction): void => {
    const decision = limiter.consume(`${bucket}|${resolveRateLimitKey(req)}`, rule);
    res.setHeader('RateLimit-Limit', String(decision.limit));
    res.setHeader('RateLimit-Remaining', String(decision.remaining));
    res.setHeader('RateLimit-Reset', String(Math.max(1, Math.ceil(decision.resetMs / 1000))));
    if (decision.allowed) {
      next();
      return;
    }
    const retryAfter = Math.max(1, Math.ceil(decision.resetMs / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    const body: ApiErrorBody = { error: { code: 'RATE_LIMITED', message } };
    res.status(429).json(body);
  };
}
