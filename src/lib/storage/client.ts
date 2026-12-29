import type {
  ImageAsset,
  ServerStorageGetResponse,
  ServerStorageImageAssetResponse,
  ServerStoragePutImageAssetResponse,
  ServerStoragePutResponse,
  ServerStorageStatusResponse
} from '@shared/contracts';
import type { SyncData } from '@/types';
import type { ServerStorageTransport } from './engine';

export type ServerStorageClientErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'STORAGE_NOT_CONFIGURED'
  | 'UPSTREAM'
  | 'UNKNOWN';

export class ServerStorageClientError extends Error {
  readonly code: ServerStorageClientErrorCode | string;
  readonly status: number;

  constructor(message: string, code: ServerStorageClientErrorCode | string = 'UNKNOWN', status = 0) {
    super(message);
    this.name = 'ServerStorageClientError';
    this.code = code;
    this.status = status;
  }
}

/**
 * 校验并规范化团队服务器地址：只允许 http/https 的根地址（协议 + 主机 + 可选端口），
 * 不接受路径、查询串、哈希或内嵌账号密码。
 */
export function normalizeServerBaseUrl(input: string): string {
  const raw = input.trim();
  if (!raw) {
    throw new ServerStorageClientError('请填写团队服务器地址（例如 https://inventory.example.com）', 'BAD_REQUEST');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ServerStorageClientError('团队服务器地址格式不正确，请填写完整地址（包含 http:// 或 https://）', 'BAD_REQUEST');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ServerStorageClientError('团队服务器地址只支持 http:// 或 https://', 'BAD_REQUEST');
  }
  if (url.username || url.password) {
    throw new ServerStorageClientError('团队服务器地址不能包含用户名或密码', 'BAD_REQUEST');
  }
  if (url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new ServerStorageClientError('团队服务器地址只填写协议、主机与端口，不要带路径、查询参数或锚点', 'BAD_REQUEST');
  }
  return url.origin;
}

/** 结合当前运行形态校验团队服务器地址（HTTPS 混合内容 / Android 明文网络限制）。 */
export function assertRuntimeAllowsServerUrl(baseUrl: string): void {
  const target = import.meta.env.VITE_TARGET ?? 'web';
  let parsedOrigin = baseUrl;
  let isHttps = baseUrl.startsWith('https://');
  try {
    const parsed = new URL(baseUrl);
    parsedOrigin = parsed.origin;
    isHttps = parsed.protocol === 'https:';
  } catch {
    // 非完整 URL 时保留字符串判断；规范化入口 normalizeServerBaseUrl 已保证生产路径可解析。
  }
  // M-3：Web 端必须先执行同源检查，跨源 HTTPS 地址不能借 https:// 提前放行。
  if (target === 'web') {
    if (!isHttps && typeof window !== 'undefined' && window.location?.protocol === 'https:') {
      throw new ServerStorageClientError('当前页面通过 HTTPS 访问，团队服务器地址也必须使用 HTTPS', 'BAD_REQUEST');
    }
    if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== parsedOrigin) {
      throw new ServerStorageClientError(
        'Web 版需要直接通过团队服务器地址打开 LanStock；请访问团队服务器地址后再启用团队存储，桌面版与 Android 版可填写远程服务器地址',
        'BAD_REQUEST'
      );
    }
    return;
  }
  // 原生/桌面端允许跨源 HTTPS，Android 正式版仅允许 HTTPS。
  if (isHttps) return;
  if (target === 'android') {
    throw new ServerStorageClientError('Android 正式版仅支持 HTTPS 团队服务器地址', 'BAD_REQUEST');
  }
}

function apiUrl(baseUrl: string, pathname: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/api/storage${pathname}`;
}

function fallbackMessage(status: number): string {
  if (status === 401) return '团队服务器访问令牌无效';
  if (status === 403) return '团队服务器拒绝了本次请求';
  if (status === 404) return '该地址不是可用的 LanStock 团队服务器（未找到存储接口）';
  if (status === 409) return '团队库存已在其他设备上更新，请重新同步';
  if (status === 413) return '库存数据过大，超过服务器请求限制';
  if (status === 503) return '该服务器尚未启用团队库存存储';
  if (status >= 500) return '团队服务器内部错误，请稍后重试';
  return `团队服务器返回错误（HTTP ${status}）`;
}

async function requestJson<T>(
  baseUrl: string,
  pathname: string,
  init: RequestInit,
  options: { token?: string; timeoutMs?: number } = {}
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...((init.headers as Record<string, string> | undefined) ?? {})
  };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let res: Response;
  try {
    res = await fetch(apiUrl(baseUrl, pathname), {
      ...init,
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? 20_000)
    });
  } catch (err) {
    const aborted = err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError');
    if (aborted) throw new ServerStorageClientError('连接团队服务器超时，请检查服务器地址与网络后重试', 'TIMEOUT');
    throw new ServerStorageClientError('无法连接团队服务器，请检查服务器地址、网络以及服务器是否正在运行', 'NETWORK');
  }
  const text = await res.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!res.ok) {
    const error = (payload as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    const message = typeof error?.message === 'string' && error.message ? error.message : fallbackMessage(res.status);
    const code = typeof error?.code === 'string' && error.code ? error.code : res.status === 409 ? 'CONFLICT' : 'UNKNOWN';
    throw new ServerStorageClientError(message, code, res.status);
  }
  if (!payload || typeof payload !== 'object') {
    throw new ServerStorageClientError('团队服务器返回了无法识别的响应，请确认该地址运行的是 LanStock 服务', 'UPSTREAM', res.status);
  }
  return payload as T;
}

export async function getServerStorageStatus(baseUrl: string): Promise<ServerStorageStatusResponse> {
  const raw = await requestJson<ServerStorageStatusResponse>(baseUrl, '/status', { method: 'GET' }, { timeoutMs: 10_000 });
  if (typeof raw.enabled !== 'boolean' || typeof raw.name !== 'string') {
    throw new ServerStorageClientError('团队服务器返回的状态信息无法识别', 'UPSTREAM');
  }
  return raw;
}

export async function getServerStorageSnapshot(baseUrl: string, token: string): Promise<ServerStorageGetResponse> {
  const raw = await requestJson<ServerStorageGetResponse>(
    baseUrl,
    '/data',
    { method: 'GET' },
    { token, timeoutMs: 30_000 }
  );
  if (typeof raw.exists !== 'boolean' || (raw.revision !== null && typeof raw.revision !== 'string')) {
    throw new ServerStorageClientError('团队服务器返回的库存数据格式无法识别', 'UPSTREAM');
  }
  return raw;
}

export async function putServerStorageSnapshot(
  baseUrl: string,
  token: string,
  baseRevision: string | null,
  data: SyncData
): Promise<ServerStoragePutResponse> {
  const raw = await requestJson<ServerStoragePutResponse>(
    baseUrl,
    '/data',
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseRevision, data })
    },
    { token, timeoutMs: 30_000 }
  );
  if (typeof raw.revision !== 'string' || !raw.revision || typeof raw.updatedAt !== 'string') {
    throw new ServerStorageClientError('团队服务器返回的保存结果无法识别', 'UPSTREAM');
  }
  return raw;
}

/** 读取团队服务器缓存的立创主图资产；不存在返回 null。 */
export async function getServerImageAsset(
  baseUrl: string,
  token: string,
  id: string
): Promise<ImageAsset | null> {
  const raw = await requestJson<ServerStorageImageAssetResponse>(
    baseUrl,
    `/assets/${encodeURIComponent(id)}`,
    { method: 'GET' },
    { token, timeoutMs: 20_000 }
  );
  if (raw.asset === null) return null;
  const asset = raw.asset;
  if (
    !asset ||
    asset.format !== 'lanstock-image' ||
    asset.version !== 1 ||
    asset.id !== id ||
    typeof asset.dataUrl !== 'string' ||
    !asset.dataUrl.startsWith('data:image/')
  ) {
    throw new ServerStorageClientError('团队服务器返回的主图资产格式无法识别', 'UPSTREAM');
  }
  return asset;
}

/** 上传缓存的立创主图资产到团队服务器（按 ID 幂等覆盖）。 */
export async function putServerImageAsset(
  baseUrl: string,
  token: string,
  asset: ImageAsset
): Promise<ServerStoragePutImageAssetResponse> {
  const raw = await requestJson<ServerStoragePutImageAssetResponse>(
    baseUrl,
    `/assets/${encodeURIComponent(asset.id)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asset })
    },
    { token, timeoutMs: 30_000 }
  );
  if (raw.saved !== true || typeof raw.updatedAt !== 'string') {
    throw new ServerStorageClientError('团队服务器返回的主图保存结果无法识别', 'UPSTREAM');
  }
  return raw;
}

/** 绑定服务器地址与令牌的传输实现，供同步引擎使用。 */
export function createServerStorageTransport(baseUrl: string, token: string): ServerStorageTransport {
  return {
    getSnapshot: () => getServerStorageSnapshot(baseUrl, token),
    putSnapshot: (baseRevision, data) => putServerStorageSnapshot(baseUrl, token, baseRevision, data)
  };
}
