/**
 * 客户端默认身份探测：优先使用同源 /api/system/identity 提供的本机系统信息。
 *
 * - 桌面独立版与本地 Web：由本机 Node 服务读取计算机名与系统用户名（仅回环且无代理时返回）；
 * - Android：由原生桥接返回设备名与系统用户名；
 * - 远程 Web 或无法读取系统身份时：设备名回退到浏览器平台推断，用户名回退为“我”。
 */
import type { SystemIdentityResponse } from '@shared/contracts';
import { replaceControlChars } from '@shared/control-chars';

export type SystemIdentity = {
  deviceName: string;
  username: string;
};

export type SystemIdentityOptions = {
  /** 仅测试注入；缺省使用浏览器全局 fetch */
  fetchImpl?: typeof fetch;
  /** 仅测试注入；缺省读取 navigator.userAgent */
  userAgent?: string;
  timeoutMs?: number;
};

const IDENTITY_REQUEST_TIMEOUT_MS = 2500;

export function sanitizeSystemIdentityText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const cleaned = replaceControlChars(value, ' ', { includeDel: true })
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, maxLength);
}

export function guessDeviceName(userAgent?: string): string {
  const ua = userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  if (/Android|iPhone|iPad|Mobile/i.test(ua)) return '手机端';
  if (/Macintosh/i.test(ua)) return 'Mac 电脑';
  if (/Windows/i.test(ua)) return 'Windows 电脑';
  if (/Linux/i.test(ua)) return 'Linux 电脑';
  return '我的设备';
}

async function requestSystemIdentity(options: SystemIdentityOptions): Promise<SystemIdentityResponse | null> {
  const fetchImpl =
    options.fetchImpl ??
    (typeof window !== 'undefined' && typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined);
  if (!fetchImpl) return null;
  const controller = new AbortController();
  const timeoutMs = Math.max(100, options.timeoutMs ?? IDENTITY_REQUEST_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl('/api/system/identity', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      signal: controller.signal
    });
    if (!response.ok) return null;
    const data = (await response.json()) as Partial<SystemIdentityResponse> | null;
    if (!data || data.available !== true) return null;
    return {
      available: true,
      deviceName: typeof data.deviceName === 'string' ? data.deviceName : '',
      username: typeof data.username === 'string' ? data.username : ''
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 返回清洗、截断后的默认设备名与操作人名。 */
export async function detectSystemIdentity(options: SystemIdentityOptions = {}): Promise<SystemIdentity> {
  const remote = await requestSystemIdentity(options);
  const deviceName =
    sanitizeSystemIdentityText(remote?.deviceName, 40) || guessDeviceName(options.userAgent);
  const username = sanitizeSystemIdentityText(remote?.username, 30) || '我';
  return { deviceName, username };
}
