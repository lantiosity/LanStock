/**
 * 本机系统身份探测（仅 Node 端：桌面内嵌服务与本地 Web 服务使用）。
 *
 * 浏览器无法直接读取操作系统的计算机名与用户名；本机服务在确认请求来自本机回环地址、
 * 使用 localhost / 127.0.0.1 / [::1] Host 头且不存在反向代理转发头时，才返回这些默认名称。
 * 局域网或公网客户端始终得到 available=false，由前端回退到浏览器可推断的平台名称。
 */
import os from 'node:os';
import { replaceControlChars } from '../shared/control-chars';

export interface LocalSystemIdentity {
  deviceName: string;
  username: string;
}

export type SystemIdentityRequestLike = {
  socket?: { remoteAddress?: string };
  headers?: Record<string, string | string[] | undefined>;
};

/** 清理控制字符、压缩空白并按设置字段上限截断。 */
export function sanitizeSystemIdentityText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const cleaned = replaceControlChars(value, ' ', { includeDel: true })
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, maxLength);
}

/** 读取当前 Node 进程所在设备的名称与系统用户名，无法获取时对应字段为空串。 */
export function getLocalSystemIdentity(): LocalSystemIdentity {
  let hostname: string;
  try {
    hostname = os.hostname();
  } catch {
    hostname = '';
  }
  let username: string;
  try {
    username = os.userInfo().username;
  } catch {
    username = '';
  }
  if (!username) {
    username = process.env.USERNAME || process.env.USER || process.env.LOGNAME || '';
  }
  return {
    deviceName: sanitizeSystemIdentityText(hostname, 40),
    username: sanitizeSystemIdentityText(username, 30)
  };
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized);
}

function isLocalHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.trim().toLowerCase();
  let hostname: string;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end <= 0) return false;
    hostname = host.slice(1, end);
  } else {
    hostname = host.split(':')[0];
  }
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function hasProxyForwardingHeaders(headers: Record<string, string | string[] | undefined>): boolean {
  const names = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'via'];
  return names.some((name) => {
    const value = headers[name];
    if (Array.isArray(value)) return value.some((item) => item.trim().length > 0);
    return typeof value === 'string' && value.trim().length > 0;
  });
}

/** 只有当请求直接来自己方回环地址且未经过代理时，才允许读取本机默认身份。 */
export function canExposeLocalSystemIdentity(req: SystemIdentityRequestLike): boolean {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
  const headers = req.headers ?? {};
  if (hasProxyForwardingHeaders(headers)) return false;
  const host = headers.host;
  const hostHeader = Array.isArray(host) ? host[0] : host;
  return isLocalHostHeader(hostHeader);
}
