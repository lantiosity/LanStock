/**
 * CapacitorHttp 适配层：把 Android 原生 HTTP 请求包装成标准 fetch 形状，
 * 供现有的 Git / 立创服务代码（server/git.ts、server/lcsc.ts）原样复用。
 *
 * 关键点：
 * - 原生插件绕过 WebView 的 CORS 限制，因此独立 Android 应用不需要任何中心代理服务器；
 * - 原生插件遇到 JSON 响应会自动解析为对象，这里统一还原成 Response 文本，保留状态码与响应头；
 * - 尊重调用方传入的 AbortSignal（服务端代码依赖它实现超时取消）。
 */
import { CapacitorHttp, type HttpOptions, type HttpResponse } from '@capacitor/core';

export interface NativeHttpClient {
  request(options: HttpOptions): Promise<HttpResponse>;
}

const NATIVE_TIMEOUT_MS = 25_000;
/** 立创主图代理允许的最大原始字节数；原生层会缓冲，但 JS 侧在 Base64 解码/复制前尽早拒绝。 */
const NATIVE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

function normalizeHeaders(input: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  if (input instanceof Headers) {
    input.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(input)) {
    for (const [key, value] of input) out[key] = value;
    return out;
  }
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = String(value);
  }
  return out;
}

async function normalizeBody(body: BodyInit | null | undefined): Promise<string | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (typeof Blob !== 'undefined' && body instanceof Blob) return body.text();
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(body);
  return String(body);
}

function responseBodyText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data === null || data === undefined) return '';
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

function decodeBase64Bytes(input: string): Uint8Array | null {
  try {
    const binary = atob(input.trim());
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function buildResponse(response: HttpResponse, binary = false): Response {
  const headers = new Headers();
  for (const [key, raw] of Object.entries(response.headers ?? {})) {
    if (raw === undefined || raw === null) continue;
    try {
      headers.set(key, Array.isArray(raw) ? raw.join(', ') : String(raw));
    } catch {
      // 某些原生实现会返回非法头名称，忽略即可。
    }
  }
  if (!headers.has('content-type')) headers.set('content-type', 'application/json; charset=utf-8');

  const status = Number.isFinite(response.status) && response.status > 0 ? response.status : 502;
  const hasNoBody = status === 204 || status === 205 || status === 304;
  if (binary && !hasNoBody && status >= 200 && status < 300) {
    // CapacitorHttp 在原生层对 arraybuffer / blob 响应返回 Base64 字符串；
    // 这里还原为字节数组，交由标准 Response 暴露 arrayBuffer()。
    let bytes: Uint8Array | null = null;
    if (response.data instanceof ArrayBuffer) bytes = new Uint8Array(response.data);
    else if (ArrayBuffer.isView(response.data)) {
      bytes = new Uint8Array(response.data.buffer, response.data.byteOffset, response.data.byteLength);
    } else if (typeof response.data === 'string') bytes = decodeBase64Bytes(response.data);
    if (bytes) {
      const body = new Uint8Array(bytes.byteLength);
      body.set(bytes);
      return new Response(body.buffer, { status, headers });
    }
  }
  const bodyText = responseBodyText(response.data);
  return new Response(hasNoBody ? null : bodyText, { status, headers });
}

/** 创建标准 fetch 形状的原生 HTTP 客户端（默认使用 CapacitorHttp）。 */
export function createCapacitorFetch(
  client: NativeHttpClient = CapacitorHttp
): (input: string, init?: RequestInit) => Promise<Response> {
  return async (input: string, init: RequestInit = {}): Promise<Response> => {
    if (init.signal?.aborted) throw abortError();
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = normalizeHeaders(init.headers);
    const data = await normalizeBody(init.body);
    const accept = Object.entries(headers)
      .filter(([key]) => key.toLowerCase() === 'accept')
      .map(([, value]) => value.toLowerCase())
      .join(',');
    // 图片代理与更新包测速需要原始字节；更新包完整下载由原生 AppUpdater 插件完成。
    const binary = accept.includes('image/') || accept.includes('application/octet-stream');

    const options: HttpOptions = {
      url: input,
      method,
      headers,
      responseType: binary ? 'arraybuffer' : 'text',
      connectTimeout: NATIVE_TIMEOUT_MS,
      readTimeout: NATIVE_TIMEOUT_MS,
      // 调用方要求手动处理重定向（如立创图片逐跳主机校验）时，必须关闭原生自动跟随。
      ...(init.redirect === 'manual' ? { disableRedirects: true } : {})
    };
    if (data !== undefined) options.data = data;

    const pending = client.request(options);
    const response = await raceAbort(pending, init.signal ?? null);
    if (binary && method !== 'HEAD' && accept.includes('image/')) {
      const header = Object.entries(response.headers ?? {}).find(
        ([key]) => key.toLowerCase() === 'content-length'
      )?.[1];
      const declared = Number(Array.isArray(header) ? header[0] : header);
      const base64Bytes = typeof response.data === 'string' ? response.data.length : 0;
      const estimatedBytes = base64Bytes > 0 ? Math.floor((base64Bytes * 3) / 4) : 0;
      if ((Number.isFinite(declared) && declared > NATIVE_IMAGE_MAX_BYTES) || estimatedBytes > NATIVE_IMAGE_MAX_BYTES) {
        throw new Error('主图响应超过大小限制');
      }
    }
    return buildResponse(response, binary);
  };
}
