import type { AppUpdateAsset, AppUpdatePlatform, AppUpdateRelease, AppUpdateStatus } from '../shared/contracts';
import { UPDATE_RELEASES_API_URL, selectUpdateRelease } from '../shared/update';

export type UpdateFetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type UpdateProgressCallback = (receivedBytes: number, totalBytes: number) => void;

export type UpdateInstallResult = { message?: string } | void;

/** 各运行形态的下载 / 安装适配器（Electron 主进程或 Android 原生插件）。 */
export type UpdateAdapter = {
  installSupported: boolean;
  /** 下载并校验安装包；失败时抛错。 */
  download(
    asset: AppUpdateAsset,
    release: AppUpdateRelease,
    onProgress: UpdateProgressCallback,
    signal: AbortSignal
  ): Promise<void>;
  /** 启动安装 / 重启流程；失败时抛错。 */
  install(release: AppUpdateRelease): Promise<UpdateInstallResult>;
};

export type UpdateControllerOptions = {
  currentVersion: string;
  platform: AppUpdatePlatform;
  arch: string;
  adapter?: UpdateAdapter | null;
  fetchImpl?: UpdateFetchLike;
  /** 仅测试或镜像环境覆盖更新清单地址。 */
  releasesUrl?: string;
  now?: () => Date;
  /** 单次检查更新请求超时，默认 20 秒。 */
  timeoutMs?: number;
};

export type UpdateController = {
  getStatus(): AppUpdateStatus;
  /** 请求 GitHub Releases 并选择高于当前版本的最新发布。 */
  check(): Promise<AppUpdateStatus>;
  /** 启动后台下载并立即返回状态；随后通过 getStatus 轮询进度与结果。 */
  download(): Promise<AppUpdateStatus>;
  /** 启动安装 / 重启。 */
  install(): Promise<AppUpdateStatus>;
};

const UPDATE_CHECK_TIMEOUT_MS = 20_000;

function cloneStatus(status: AppUpdateStatus): AppUpdateStatus {
  return {
    ...status,
    update: status.update
      ? { ...status.update, asset: status.update.asset ? { ...status.update.asset } : null }
      : null
  };
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return fallback;
}

function httpErrorMessage(status: number): string {
  if (status === 403 || status === 429) return '检查更新失败：GitHub 更新服务暂时不可用或请求过于频繁，请稍后重试';
  if (status === 404) return '检查更新失败：未找到可用的更新源';
  return `检查更新失败（HTTP ${status}），请稍后重试`;
}

/**
 * 应用自动更新控制器（运行在桌面内嵌服务或 Android 原生桥接内）。
 * 状态保存在进程内，渲染层通过 GET /api/update/status 轮询下载进度。
 */
export function createUpdateController(options: UpdateControllerOptions): UpdateController {
  const adapter = options.platform === 'web' ? null : options.adapter ?? null;
  const supported = Boolean(adapter);
  const installSupported = Boolean(adapter?.installSupported);
  const fetchImpl: UpdateFetchLike = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const releasesUrl = options.releasesUrl ?? UPDATE_RELEASES_API_URL;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS;
  const initialMessage =
    options.platform === 'web'
      ? 'Web/PWA 版本随部署服务器更新；部署新版本后刷新页面即可。'
      : !adapter
        ? '当前运行形态不支持应用内自动更新。'
        : !installSupported
          ? '当前运行形态（开发模式）可检查更新，但不支持自动安装。'
          : '';

  const status: AppUpdateStatus = {
    platform: options.platform,
    currentVersion: options.currentVersion,
    supported,
    installSupported,
    phase: 'idle',
    update: null,
    progress: 0,
    message: initialMessage,
    error: '',
    checkedAt: null
  };
  let downloadSeq = 0;
  let abortController: AbortController | null = null;

  const setError = (message: string, error: string) => {
    status.phase = 'error';
    status.message = message;
    status.error = error;
  };

  return {
    getStatus() {
      return cloneStatus(status);
    },

    async check() {
      if (!adapter) {
        status.error = '';
        return cloneStatus(status);
      }
      if (status.phase === 'downloading' || status.phase === 'installing' || status.phase === 'ready') {
        return cloneStatus(status);
      }
      status.phase = 'checking';
      status.error = '';
      status.message = '正在检查更新…';
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        let response: Response;
        try {
          response = await fetchImpl(releasesUrl, {
            method: 'GET',
            headers: {
              Accept: 'application/vnd.github+json',
              'User-Agent': `LanStock/${options.currentVersion}`,
              'X-GitHub-Api-Version': '2022-11-28'
            },
            signal: controller.signal
          });
        } catch (error) {
          if (controller.signal.aborted) throw new Error('检查更新超时，请检查网络后重试');
          throw new Error(
            error instanceof Error && error.name === 'AbortError'
              ? '检查更新已取消'
              : '无法连接更新服务器，请检查网络后重试'
          );
        }
        if (!response.ok) throw new Error(httpErrorMessage(response.status));
        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          throw new Error('更新服务返回了无法识别的数据，请稍后重试');
        }
        if (!Array.isArray(payload)) throw new Error('更新服务返回了无法识别的数据，请稍后重试');
        const release = selectUpdateRelease(payload, options.currentVersion, options.platform, options.arch);
        status.checkedAt = now().toISOString();
        status.progress = 0;
        if (!release) {
          status.phase = 'up-to-date';
          status.update = null;
          status.message = '当前已是最新版本';
          status.error = '';
          return cloneStatus(status);
        }
        status.phase = 'available';
        status.update = release;
        status.message = `发现新版本 v${release.version}`;
        status.error = '';
      } catch (error) {
        status.checkedAt = now().toISOString();
        setError('检查更新失败', errorMessage(error, '检查更新失败，请稍后重试'));
      } finally {
        clearTimeout(timer);
      }
      return cloneStatus(status);
    },

    async download() {
      if (!adapter || status.phase === 'downloading') return cloneStatus(status);
      const release = status.update;
      if (status.phase !== 'available' || !release || !release.asset) return cloneStatus(status);
      if (!installSupported) {
        setError('无法下载更新', '当前运行形态不支持应用内安装更新');
        return cloneStatus(status);
      }
      if (!release.asset.sha256) {
        setError('无法下载更新', '该更新包缺少 SHA-256 校验值，无法安全下载');
        return cloneStatus(status);
      }
      const seq = ++downloadSeq;
      abortController = new AbortController();
      const signal = abortController.signal;
      status.phase = 'downloading';
      status.progress = 0;
      status.error = '';
      status.message = `正在下载 v${release.version}…`;
      const asset = release.asset;
      void (async () => {
        try {
          await adapter.download(
            asset,
            release,
            (received, total) => {
              if (seq !== downloadSeq || status.phase !== 'downloading') return;
              const effectiveTotal = total > 0 ? total : asset.size;
              if (effectiveTotal > 0) {
                status.progress = Math.max(0, Math.min(100, Math.round((received / effectiveTotal) * 100)));
              }
            },
            signal
          );
          if (seq !== downloadSeq) return;
          status.progress = 100;
          status.phase = 'ready';
          status.message = `新版本 v${release.version} 已下载并通过校验`;
          status.error = '';
        } catch (error) {
          if (seq !== downloadSeq) return;
          status.progress = 0;
          setError('更新包下载失败', errorMessage(error, '更新包下载失败，请稍后重试'));
        }
      })();
      return cloneStatus(status);
    },

    async install() {
      if (!adapter || !status.update) return cloneStatus(status);
      if (status.phase !== 'ready') return cloneStatus(status);
      const release = status.update;
      status.phase = 'installing';
      status.error = '';
      status.message = options.platform === 'android' ? '正在打开系统安装程序…' : '正在准备重启并安装更新…';
      try {
        const result = await adapter.install(release);
        if (options.platform === 'android') {
          status.phase = 'ready';
          status.message = result?.message || '已打开系统安装程序，请按提示确认安装。';
        } else if (result?.message) {
          status.message = result.message;
        }
      } catch (error) {
        // 更新包仍然就绪：保留 ready 状态便于用户修正权限 / 锁定问题后重试安装。
        status.phase = 'ready';
        status.message = '安装更新失败，请重试';
        status.error = errorMessage(error, '安装更新失败，请稍后重试');
      }
      return cloneStatus(status);
    }
  };
}
