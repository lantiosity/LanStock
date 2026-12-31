/**
 * Android 独立应用的原生 API 桥。
 *
 * 打包进 APK 的服务器逻辑（createGitService / createLcscService）原本运行在 Node 中；
 * 这里在 WebView 内复用同一份实现，把 CapacitorHttp 原生请求注入成 fetchImpl，
 * 从而在没有任何本地/远程 Node 服务的情况下，完整支持：
 *   - /api/lcsc/search、/api/lcsc/product/:code（立创查询）
 *   - /api/git/verify、/api/git/repo/create、/api/git/repo/get、
 *     /api/git/file/get、/api/git/file/put、/api/git/files/put（多端加密同步与主图批量提交所依赖的 Git 私有仓库操作）
 *
 * 请求校验与错误映射与 server/app.ts 的路由保持一致；同步文件格式与桌面端完全相同。
 */
import type {
  ApiErrorBody,
  AppUpdateChannel,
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
  SystemIdentityResponse
} from '@shared/contracts';
import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { createGitService, GitServiceError, type GitFetchLike, type GitService } from '../../../server/git';
import { createGitOAuthService, type GitOAuthService } from '../../../server/oauth';
import {
  createUpdateController,
  type UpdateController,
  type UpdateProgressCallback
} from '../../../server/update';
import {
  createLcscService,
  fetchLcscImage,
  LCSC_MAX_PAGE,
  LCSC_MIN_PAGE,
  LcscError,
  type LcscService
} from '../../../server/lcsc';
import { getUpdateAssetSources, isAppUpdateChannel, probeUpdateSources } from '@shared/update';
import { APP_VERSION } from '@shared/version';
import { createCapacitorFetch, type NativeHttpClient } from './native-http';

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };
/** 立创主图代理响应禁止脚本执行与跨源加载（与桌面 / Web 服务端代理保持一致）。 */
const IMAGE_RESPONSE_CSP = "default-src 'none'; sandbox";

type JsonObject = Record<string, unknown>;
type LcscRouteService = Pick<
  LcscService,
  'searchLcsc' | 'getLcscProduct' | 'getLcscDetail' | 'getLcscItem' | 'getLcscPrice'
>;

interface NativeSystemIdentityPlugin {
  getIdentity(): Promise<{ deviceName?: string; username?: string }>;
}

export interface AppUpdaterDownloadProgressEvent {
  fileName?: string;
  receivedBytes?: number;
  totalBytes?: number;
  progress?: number;
}

export interface AppUpdaterPluginHandle {
  getInstallPermission(): Promise<{ granted?: boolean }>;
  openInstallPermissionSettings(): Promise<void>;
  downloadApk(options: {
    /** 按测速结果排序的候选下载源；原生插件会逐个尝试并在本地校验 SHA-256。 */
    urls?: string[];
    /** 兼容旧版插件的单地址参数。 */
    url?: string;
    fileName: string;
    sha256: string;
  }): Promise<{ path?: string; sourceUrl?: string }>;
  installApk(options: { path: string }): Promise<void>;
  /** 新版原生插件在下载线程中按节流频率触发 downloadProgress；旧版插件可没有该方法。 */
  addListener?(
    eventName: 'downloadProgress',
    listener: (event: AppUpdaterDownloadProgressEvent) => void
  ): Promise<PluginListenerHandle> | PluginListenerHandle;
  /** 取消进行中的原生下载；旧版插件可没有该方法。 */
  cancelDownload?(): Promise<{ cancelled?: boolean } | void>;
}

const nativeSystemIdentity = registerPlugin<NativeSystemIdentityPlugin>('SystemIdentity');
const nativeAppUpdater = registerPlugin<AppUpdaterPluginHandle>('AppUpdater');

export interface AndroidBridgeDeps {
  /** 原生 HTTP 客户端（测试可注入假实现） */
  http?: NativeHttpClient;
  /** 立创服务（测试可注入桩） */
  lcsc?: LcscRouteService;
  /** Git 服务（测试可注入桩） */
  git?: GitService;
  /** Git OAuth 直接登录授权服务（测试可注入桩） */
  oauth?: GitOAuthService;
  /** Android 自动更新控制器（测试可注入） */
  updater?: UpdateController;
  /** Android 原生更新插件（测试可注入假实现） */
  updatePlugin?: AppUpdaterPluginHandle;
  /** 可选的 Git API 根地址覆盖（仅用于跨端联调自动化测试） */
  gitBaseUrls?: Partial<Record<GitProviderId, string>>;
  /** 构建时预配置的 OAuth Client ID（当前支持 github / gitlab） */
  oauthClientIds?: Partial<Record<GitOAuthProviderId, string>>;
  /** 可注入的 OAuth Client ID 内置默认值（测试用）；缺省使用发布构建内置值 */
  builtInOAuthClientIds?: Partial<Record<GitOAuthProviderId, string>>;
  /** 原生系统身份提供器（测试可注入）；缺省读取 Android 系统设备名与用户名 */
  systemIdentity?: () => Promise<{ deviceName?: string; username?: string }>;
}

export interface AndroidApiBridge {
  /** 处理一个 /api 请求；非 /api 请求返回 null。 */
  handle(input: RequestInfo | URL, init?: RequestInit): Promise<Response | null>;
}

export interface NativeApkDownloadRequest {
  /** 按测速结果排序的候选下载源；原生插件会逐个尝试并在本地校验 SHA-256。 */
  urls: string[];
  fileName: string;
  sha256: string;
  /** 服务端声明的安装包大小，用于没有 Content-Length 的响应换算进度。 */
  expectedSize?: number;
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') return new DOMException('更新包下载已取消', 'AbortError');
  const error = new Error('更新包下载已取消');
  error.name = 'AbortError';
  return error;
}

function requestNativeCancel(plugin: AppUpdaterPluginHandle): void {
  if (typeof plugin.cancelDownload !== 'function') return;
  try {
    void Promise.resolve(plugin.cancelDownload()).catch(() => {
      // 取消失败不阻断前端：插件仍会在线程检查点自行停止，且不会把未完成文件移动到成品路径。
    });
  } catch {
    // 同上：忽略同步抛出的取消异常。
  }
}

/**
 * 通过原生 AppUpdater 插件下载 APK：把 downloadProgress 事件转发给控制器进度回调，
 * 并在 signal 中止时调用原生 cancelDownload。取消/竞态时抛出 AbortError 且不返回文件路径，
 * 控制器不会进入 ready 或把未完成的文件交给安装流程。
 */
export async function downloadApkViaPlugin(
  plugin: AppUpdaterPluginHandle,
  request: NativeApkDownloadRequest,
  onProgress: UpdateProgressCallback,
  signal: AbortSignal
): Promise<string> {
  if (signal.aborted) throw createAbortError();
  let listener: PluginListenerHandle | void = undefined;
  let active = true;
  let inFlight = false;
  let reportedProgress = false;
  const onAbort = () => {
    active = false;
    if (inFlight) requestNativeCancel(plugin);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (typeof plugin.addListener === 'function') {
      try {
        listener = await plugin.addListener('downloadProgress', (event) => {
          if (!active || signal.aborted) return;
          const received = Number(event?.receivedBytes);
          if (!Number.isFinite(received) || received < 0) return;
          const reportedTotal = Number(event?.totalBytes);
          const total =
            Number.isFinite(reportedTotal) && reportedTotal > 0 ? reportedTotal : request.expectedSize ?? 0;
          reportedProgress = true;
          onProgress(received, total);
        });
      } catch {
        // 旧版插件或测试替身不提供进度事件时仍继续下载。
        listener = undefined;
      }
    }
    if (signal.aborted) throw createAbortError();
    inFlight = true;
    let result: { path?: string; sourceUrl?: string } | undefined;
    try {
      result = await plugin.downloadApk({
        urls: request.urls,
        fileName: request.fileName,
        sha256: request.sha256
      });
    } catch (error) {
      if (signal.aborted) throw createAbortError();
      throw error;
    } finally {
      inFlight = false;
    }
    if (signal.aborted) throw createAbortError();
    const path = typeof result?.path === 'string' ? result.path : '';
    if (!path) throw new Error('更新包下载完成但未返回文件路径');
    if (!reportedProgress && (request.expectedSize ?? 0) > 0) {
      const size = request.expectedSize ?? 0;
      onProgress(size, size);
    }
    return path;
  } finally {
    active = false;
    signal.removeEventListener('abort', onAbort);
    if (listener && typeof listener.remove === 'function') {
      try {
        await listener.remove();
      } catch {
        // 监听句柄清理失败不影响下载结果。
      }
    }
  }
}

function json(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status, headers: JSON_HEADERS });
}

function jsonError(status: number, code: string, message: string): Response {
  const body: ApiErrorBody = { error: { code, message } };
  return json(status, body);
}

function toUrl(input: RequestInfo | URL): URL {
  if (input instanceof URL) return input;
  const base = typeof window !== 'undefined' && window.location ? window.location.href : 'https://localhost/';
  if (typeof input === 'string') return new URL(input, base);
  return new URL(input.url, base);
}

function parsePageQuery(values: string[]): number {
  if (values.length === 0) return 1;
  if (values.length > 1) throw new LcscError(400, 'BAD_REQUEST', '参数 page 只能提供一个');
  const trimmed = values[0].trim();
  if (trimmed === '') return 1;
  const page = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(page) || page < LCSC_MIN_PAGE || page > LCSC_MAX_PAGE) {
    throw new LcscError(400, 'BAD_REQUEST', `参数 page 需为 ${LCSC_MIN_PAGE}-${LCSC_MAX_PAGE} 的整数`);
  }
  return page;
}

function parseJsonObject(body: BodyInit | null | undefined): JsonObject {
  if (typeof body !== 'string') {
    throw new GitServiceError(400, 'BAD_REQUEST', '请求体必须为 JSON 对象（请设置 Content-Type: application/json）');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new GitServiceError(400, 'BAD_REQUEST', '请求体不是有效的 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GitServiceError(400, 'BAD_REQUEST', '请求体必须为 JSON 对象（请设置 Content-Type: application/json）');
  }
  return parsed as JsonObject;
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

async function readRequestBody(input: RequestInfo | URL, init?: RequestInit): Promise<BodyInit | null | undefined> {
  if (init?.body !== undefined) return init.body;
  if (typeof Request !== 'undefined' && input instanceof Request) return input.clone().text();
  return undefined;
}

/** 创建可独立测试的桥接处理器。 */
export function createAndroidBridge(deps: AndroidBridgeDeps = {}): AndroidApiBridge {
  const nativeFetch: GitFetchLike = createCapacitorFetch(deps.http);
  const lcsc = deps.lcsc ?? createLcscService({ fetchImpl: nativeFetch });
  const git = deps.git ?? createGitService(nativeFetch, { baseUrls: deps.gitBaseUrls });
  const oauth =
    deps.oauth ??
    createGitOAuthService({
      fetchImpl: nativeFetch,
      clientIds: deps.oauthClientIds,
      builtInClientIds: deps.builtInOAuthClientIds
    });
  const updatePlugin = deps.updatePlugin ?? nativeAppUpdater;
  let downloadedApkPath = '';
  const updater =
    deps.updater ??
    createUpdateController({
      currentVersion: APP_VERSION,
      platform: 'android',
      arch: 'universal',
      fetchImpl: nativeFetch,
      adapter: {
        installSupported: true,
        async download(asset, _release, onProgress, signal) {
          const sources = getUpdateAssetSources(asset);
          if (sources.length === 0) throw new Error('更新包地址不受信任');
          const ordered = await probeUpdateSources(sources, nativeFetch, {
            signal,
            expectedSize: asset.size,
            // 原生 HTTP 适配会缓冲完整响应；用 HEAD 测延迟，避免探测时下载完整 APK。
            method: 'HEAD'
          });
          if (signal.aborted) throw createAbortError();
          downloadedApkPath = await downloadApkViaPlugin(
            updatePlugin,
            {
              urls: ordered.map((source) => source.url),
              fileName: asset.name,
              sha256: asset.sha256,
              expectedSize: asset.size
            },
            onProgress,
            signal
          );
        },
        async install() {
          let granted: boolean;
          try {
            granted = Boolean((await updatePlugin.getInstallPermission())?.granted);
          } catch {
            granted = false;
          }
          if (!granted) {
            try {
              await updatePlugin.openInstallPermissionSettings();
            } catch {
              // 即使无法自动打开设置页，也提示用户手动授权。
            }
            return { message: '请先在系统设置中允许 LanStock 安装未知应用，返回后再次点击“打开安装程序”。' };
          }
          if (!downloadedApkPath) throw new Error('更新包尚未下载完成，请重新下载');
          await updatePlugin.installApk({ path: downloadedApkPath });
          return { message: '已打开系统安装程序，请按提示确认安装；完成后重新打开 LanStock。' };
        }
      }
    });
  const systemIdentity = deps.systemIdentity ?? (() => nativeSystemIdentity.getIdentity());

  async function handleLcscGet(url: URL): Promise<Response> {
    if (url.pathname === '/api/lcsc/image') {
      const urlValues = url.searchParams.getAll('url');
      if (urlValues.length !== 1 || urlValues[0].trim() === '') {
        throw new LcscError(400, 'BAD_REQUEST', '缺少主图地址 url');
      }
      const image = await fetchLcscImage(urlValues[0], { fetchImpl: nativeFetch });
      const body = new Uint8Array(image.bytes.byteLength);
      body.set(image.bytes);
      return new Response(body.buffer, {
        status: 200,
        headers: {
          'Content-Type': image.contentType,
          'Content-Security-Policy': IMAGE_RESPONSE_CSP,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=86400'
        }
      });
    }
    if (url.pathname === '/api/lcsc/search') {
      const qValues = url.searchParams.getAll('q');
      if (qValues.length === 0) throw new LcscError(400, 'BAD_REQUEST', '缺少搜索关键词 q');
      if (qValues.length > 1) throw new LcscError(400, 'BAD_REQUEST', '搜索关键词 q 只能提供一个');
      if (qValues[0].trim() === '') throw new LcscError(400, 'BAD_REQUEST', '搜索关键词 q 不能为空');
      const page = parsePageQuery(url.searchParams.getAll('page'));
      const result: LcscSearchResponse = await lcsc.searchLcsc(qValues[0], page);
      return json(200, result);
    }
    if (url.pathname.startsWith('/api/lcsc/product/')) {
      const rawCode = url.pathname.slice('/api/lcsc/product/'.length);
      let code: string;
      try {
        code = decodeURIComponent(rawCode);
      } catch {
        throw new LcscError(400, 'BAD_REQUEST', '立创编号格式不正确');
      }
      const item = await lcsc.getLcscProduct(code);
      if (!item) return jsonError(404, 'NOT_FOUND', '未找到该立创编号');
      const body: LcscProductResponse = { item };
      return json(200, body);
    }
    if (url.pathname.startsWith('/api/lcsc/detail/')) {
      const rawCode = url.pathname.slice('/api/lcsc/detail/'.length);
      let code: string;
      try {
        code = decodeURIComponent(rawCode);
      } catch {
        throw new LcscError(400, 'BAD_REQUEST', '立创编号格式不正确');
      }
      const item = await lcsc.getLcscDetail(code);
      if (!item) return jsonError(404, 'NOT_FOUND', '未找到该立创编号');
      const body: LcscProductResponse = { item };
      return json(200, body);
    }
    if (url.pathname.startsWith('/api/lcsc/price/')) {
      const rawCode = url.pathname.slice('/api/lcsc/price/'.length);
      let code: string;
      try {
        code = decodeURIComponent(rawCode);
      } catch {
        throw new LcscError(400, 'BAD_REQUEST', '立创编号格式不正确');
      }
      const item = await lcsc.getLcscPrice(code);
      if (!item) return jsonError(404, 'NOT_FOUND', '未找到该立创编号');
      const body: LcscProductResponse = { item };
      return json(200, body);
    }
    if (url.pathname.startsWith('/api/lcsc/item/')) {
      const rawId = url.pathname.slice('/api/lcsc/item/'.length);
      let id: string;
      try {
        id = decodeURIComponent(rawId);
      } catch {
        throw new LcscError(400, 'BAD_REQUEST', '立创商品 ID 格式不正确');
      }
      const item = await lcsc.getLcscItem(id);
      if (!item) return jsonError(404, 'NOT_FOUND', '未找到该立创商品');
      const body: LcscProductResponse = { item };
      return json(200, body);
    }
    return jsonError(404, 'NOT_FOUND', '请求的接口不存在');
  }

  async function handleGitPost(pathname: string, body: JsonObject): Promise<Response> {
    if (pathname === '/api/git/oauth/start') {
      return json(200, await oauth.start(body));
    }
    if (pathname === '/api/git/oauth/poll') {
      return json(200, await oauth.poll(body));
    }
    if (pathname === '/api/git/oauth/refresh') {
      return json(200, await oauth.refresh(body));
    }
    if (pathname === '/api/git/verify') {
      const response: GitVerifyResponse = await git.verify({
        provider: requireProviderField(body),
        token: requireStringField(body, 'token', '访问令牌')
      });
      return json(200, response);
    }
    if (pathname === '/api/git/repo/create') {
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
      return json(200, response);
    }
    if (pathname === '/api/git/repo/get') {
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
      return json(200, response);
    }
    if (pathname === '/api/git/file/get') {
      const provider = requireProviderField(body);
      const token = requireStringField(body, 'token', '访问令牌');
      const repo = requireRecordField(body, 'repo', '仓库信息');
      const filePath = requireStringField(body, 'path', '文件路径');
      const response: GitGetFileResponse = await git.getFile({
        provider,
        token,
        repo: repo as unknown as GitRepoInfo,
        path: filePath
      });
      return json(200, response);
    }
    if (pathname === '/api/git/file/put') {
      const provider = requireProviderField(body);
      const token = requireStringField(body, 'token', '访问令牌');
      const repo = requireRecordField(body, 'repo', '仓库信息');
      const filePath = requireStringField(body, 'path', '文件路径');
      const message = requireStringField(body, 'message', '提交说明');
      if (typeof body.contentBase64 !== 'string') {
        throw new GitServiceError(400, 'BAD_REQUEST', '缺少文件内容（contentBase64）');
      }
      const response: GitPutFileResponse = await git.putFile({
        provider,
        token,
        repo: repo as unknown as GitRepoInfo,
        path: filePath,
        message,
        contentBase64: body.contentBase64,
        version: body.version as string | null | undefined,
        revision: body.revision as string | null | undefined,
        ...(body.identity !== undefined
          ? { identity: body.identity as GitPutFileRequest['identity'] }
          : {})
      });
      return json(200, response);
    }
    if (pathname === '/api/git/files/put') {
      const provider = requireProviderField(body);
      const token = requireStringField(body, 'token', '访问令牌');
      const repo = requireRecordField(body, 'repo', '仓库信息');
      const message = requireStringField(body, 'message', '提交说明');
      if (!Array.isArray(body.files) || body.files.length === 0) {
        throw new GitServiceError(400, 'BAD_REQUEST', '缺少待提交文件列表（files）');
      }
      if (!git.putFiles) {
        throw new GitServiceError(400, 'BAD_REQUEST', '当前 Git 服务不支持多文件批量提交');
      }
      const response: GitPutFilesResponse = await git.putFiles({
        provider,
        token,
        repo: repo as unknown as GitRepoInfo,
        message,
        files: body.files as GitPutFilesRequest['files'],
        ...(body.identity !== undefined
          ? { identity: body.identity as GitPutFilesRequest['identity'] }
          : {})
      });
      return json(200, response);
    }
    return jsonError(404, 'NOT_FOUND', '请求的接口不存在');
  }

  return {
    async handle(input, init) {
      const url = toUrl(input);
      if (url.pathname !== '/api' && !url.pathname.startsWith('/api/')) return null;
      const method = (init?.method ?? (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')).toUpperCase();
      try {
        if (method === 'GET' && url.pathname === '/api/health') {
          const body: HealthResponse = { ok: true, version: APP_VERSION, time: new Date().toISOString() };
          return json(200, body);
        }
        if (method === 'GET' && url.pathname === '/api/system/identity') {
          let identity: { deviceName?: string; username?: string } | null = null;
          try {
            identity = await systemIdentity();
          } catch {
            identity = null;
          }
          const deviceName = typeof identity?.deviceName === 'string' ? identity.deviceName : '';
          const username = typeof identity?.username === 'string' ? identity.username : '';
          const body: SystemIdentityResponse = {
            available: Boolean(deviceName.trim() || username.trim()),
            deviceName,
            username
          };
          return json(200, body);
        }
        if (method === 'GET' && url.pathname === '/api/git/oauth/status') {
          return json(200, oauth.status());
        }
        if (method === 'GET' && url.pathname === '/api/update/status') {
          return json(200, updater.getStatus());
        }
        if (method === 'POST' && url.pathname === '/api/update/check') {
          let channel: AppUpdateChannel | undefined;
          const rawBody = await readRequestBody(input, init);
          if (rawBody !== undefined && rawBody !== null && rawBody !== '') {
            const body = parseJsonObject(rawBody);
            if (isAppUpdateChannel(body.channel)) channel = body.channel;
          }
          return json(200, await updater.check(channel));
        }
        if (method === 'POST' && url.pathname === '/api/update/download') {
          return json(200, await updater.download());
        }
        if (method === 'POST' && url.pathname === '/api/update/install') {
          return json(200, await updater.install());
        }
        if (method === 'GET' && url.pathname.startsWith('/api/lcsc/')) {
          return await handleLcscGet(url);
        }
        if (method === 'POST' && url.pathname.startsWith('/api/git/')) {
          const body = parseJsonObject(await readRequestBody(input, init));
          return await handleGitPost(url.pathname, body);
        }
        return jsonError(404, 'NOT_FOUND', '请求的接口不存在');
      } catch (error) {
        if (error instanceof LcscError) return jsonError(error.status, error.code, error.message);
        if (error instanceof GitServiceError) return jsonError(error.status, error.code, error.message);
        console.error('[lanstock] 原生桥接处理请求失败：', error instanceof Error ? error.name : typeof error);
        return jsonError(500, 'INTERNAL_ERROR', '服务器内部错误，请稍后重试');
      }
    }
  };
}

declare global {
  interface ImportMetaEnv {
    /**
     * 仅 Android 联调构建（scripts/build-android.mjs --e2e）为 'true'：允许读取 VITE_GIT_API_BASE_* 覆盖。
     * 正式发布构建由构建脚本显式置空；这里仍要求严格等于 'true'，避免 .env* 文件或进程环境意外开启覆盖。
     */
    readonly VITE_LANSTOCK_E2E?: string;
  }
}

/**
 * 解析 Git API 基址覆盖：只有联调构建显式设置 VITE_LANSTOCK_E2E=true 时才生效。
 * 正式发布构建不设置该标志（build-android.mjs 会显式置空并清除 VITE_GIT_API_BASE_*），
 * 因此即使环境变量或 .env* 文件里残留覆盖地址，正式桥接也只会使用官方 API 基址。
 * 参数按位置传入（联调标志、GitHub 基址、Gitee 基址、GitLab 基址），避免正式产物里残留
 * 环境变量名字面量，也便于构建时被静态折叠。
 */
export function resolveGitBaseUrls(
  e2eFlag: string | undefined,
  githubBase?: string,
  giteeBase?: string,
  gitlabBase?: string
): Partial<Record<GitProviderId, string>> {
  if (e2eFlag !== 'true') return {};
  return {
    ...(githubBase ? { github: githubBase } : {}),
    ...(giteeBase ? { gitee: giteeBase } : {}),
    ...(gitlabBase ? { gitlab: gitlabBase } : {})
  };
}

/**
 * 在 Android WebView 中安装 fetch 拦截器：仅接管同源 /api 请求，其余请求保持原样。
 * 必须在渲染 React 应用之前调用。
 */
export function installAndroidBridge(deps: AndroidBridgeDeps = {}): void {
  if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  // 逐项读取 import.meta.env 以便 Vite 在构建时静态替换：正式构建中联调标志为 ""，
  // 覆盖地址会被折叠/忽略，不会编入正式桥接。
  const gitBaseUrls = resolveGitBaseUrls(
    import.meta.env.VITE_LANSTOCK_E2E,
    import.meta.env.VITE_GIT_API_BASE_GITHUB,
    import.meta.env.VITE_GIT_API_BASE_GITEE,
    import.meta.env.VITE_GIT_API_BASE_GITLAB
  );
  const oauthClientIds: Partial<Record<GitOAuthProviderId, string>> = {
    ...(import.meta.env.VITE_GITHUB_OAUTH_CLIENT_ID ? { github: import.meta.env.VITE_GITHUB_OAUTH_CLIENT_ID } : {}),
    ...(import.meta.env.VITE_GITLAB_OAUTH_CLIENT_ID ? { gitlab: import.meta.env.VITE_GITLAB_OAUTH_CLIENT_ID } : {})
  };
  const bridge = createAndroidBridge({ gitBaseUrls, oauthClientIds, ...deps });
  const originalFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let url: URL;
    try {
      url = toUrl(input);
    } catch {
      return originalFetch(input, init);
    }
    if (url.origin === window.location.origin && (url.pathname === '/api' || url.pathname.startsWith('/api/'))) {
      return bridge.handle(input, init).then((response) => response ?? originalFetch(input, init));
    }
    return originalFetch(input, init);
  };
}
