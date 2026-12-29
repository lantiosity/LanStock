import type { AppUpdateAsset, AppUpdatePlatform, AppUpdateRelease, AppUpdateStatus } from '../shared/contracts';
import {
  UPDATE_GITEE_RELEASES_API_URL,
  UPDATE_RELEASES_API_URL,
  findUpdateChecksumSources,
  parseSha256Sums,
  selectUpdateReleaseFromChannels,
  type UpdateChannelPayloads
} from '../shared/update';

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
  /** 当前运行时的 Electron 版本（如 process.versions.electron）；用于优先匹配同版本的 OTA 增量包。 */
  electronVersion?: string;
  adapter?: UpdateAdapter | null;
  fetchImpl?: UpdateFetchLike;
  /** 仅测试或镜像环境覆盖 GitHub 更新清单地址。 */
  releasesUrl?: string;
  /** 仅测试或镜像环境覆盖 Gitee 更新清单地址；传 null 可禁用 Gitee 元数据源。 */
  giteeReleasesUrl?: string | null;
  now?: () => Date;
  /** 单个元数据源的请求超时，默认 20 秒。 */
  timeoutMs?: number;
  /** 首个元数据源成功后再等待另一来源的宽限时间，默认 2000 毫秒。 */
  metadataGraceMs?: number;
};

export type UpdateController = {
  getStatus(): AppUpdateStatus;
  /** 并行读取 GitHub 与 Gitee 官方 Releases 并选择高于当前版本的最新发布。 */
  check(): Promise<AppUpdateStatus>;
  /** 启动后台下载并立即返回状态；随后通过 getStatus 轮询进度与结果。 */
  download(): Promise<AppUpdateStatus>;
  /** 启动安装 / 重启。 */
  install(): Promise<AppUpdateStatus>;
};

const UPDATE_CHECK_TIMEOUT_MS = 20_000;
const UPDATE_METADATA_GRACE_MS = 2_000;
const UPDATE_CHECKSUM_TIMEOUT_MS = 10_000;

type MetadataChannel = 'github' | 'gitee';

type MetadataSource = {
  channel: MetadataChannel;
  label: string;
  url: string;
  headers: Record<string, string>;
};

type MetadataSuccess = {
  channel: MetadataChannel;
  label: string;
  ok: true;
  payload: unknown[];
  elapsedMs: number;
};

type MetadataFailure = {
  channel: MetadataChannel;
  label: string;
  ok: false;
  error: string;
  elapsedMs: number;
};

type MetadataResult = MetadataSuccess | MetadataFailure;

function cloneStatus(status: AppUpdateStatus): AppUpdateStatus {
  return {
    ...status,
    update: status.update
      ? {
          ...status.update,
          asset: status.update.asset
            ? {
                ...status.update.asset,
                sources: status.update.asset.sources?.map((source) => ({ ...source }))
              }
            : null
        }
      : null
  };
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return fallback;
}

function httpErrorMessage(status: number, label: string): string {
  if (status === 403 || status === 429) {
    return `检查更新失败：${label} 更新服务暂时不可用或请求过于频繁，请稍后重试`;
  }
  if (status === 404) return `检查更新失败：${label} 未找到可用的更新源`;
  return `检查更新失败（${label} HTTP ${status}），请稍后重试`;
}

async function fetchMetadataSource(
  source: MetadataSource,
  fetchImpl: UpdateFetchLike,
  timeoutMs: number,
  externalSignal?: AbortSignal
): Promise<MetadataResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const failed = (error: string): MetadataFailure => ({
    channel: source.channel,
    label: source.label,
    ok: false,
    error,
    elapsedMs: Date.now() - startedAt
  });
  try {
    let response: Response;
    try {
      response = await fetchImpl(source.url, {
        method: 'GET',
        headers: source.headers,
        signal: controller.signal
      });
    } catch (error) {
      if (externalSignal?.aborted) return failed('检查更新已取消');
      if (controller.signal.aborted) return failed('检查更新超时，请检查网络后重试');
      return failed(
        error instanceof Error && error.name === 'AbortError'
          ? '检查更新已取消'
          : '无法连接更新服务器，请检查网络后重试'
      );
    }
    if (!response.ok) {
      return failed(httpErrorMessage(response.status, source.label));
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return failed('更新服务返回了无法识别的数据，请稍后重试');
    }
    if (!Array.isArray(payload)) return failed('更新服务返回了无法识别的数据，请稍后重试');
    return {
      channel: source.channel,
      label: source.label,
      ok: true,
      payload,
      elapsedMs: Date.now() - startedAt
    };
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * 并行请求所有官方元数据源；首个成功后仅再等待宽限时间，避免离线或缓慢来源长时间阻塞检查。
 * 元数据仅取自 GitHub / Gitee 官方接口；镜像只用于加速安装包下载。
 */
async function collectMetadata(
  sources: MetadataSource[],
  fetchImpl: UpdateFetchLike,
  timeoutMs: number,
  graceMs: number,
  canFinishEarly: (results: MetadataResult[]) => boolean
): Promise<MetadataResult[]> {
  if (sources.length === 0) return [];
  if (sources.length === 1) return [await fetchMetadataSource(sources[0], fetchImpl, timeoutMs)];
  const controllers = sources.map(() => new AbortController());
  return new Promise<MetadataResult[]>((resolve) => {
    const results: MetadataResult[] = [];
    let pending = sources.length;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let graceEvaluated = false;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (hardTimer) clearTimeout(hardTimer);
      for (const controller of controllers) controller.abort();
      resolve(results);
    };
    hardTimer = setTimeout(finish, timeoutMs + graceMs + 200);
    sources.forEach((source, index) => {
      void fetchMetadataSource(source, fetchImpl, timeoutMs, controllers[index].signal).then((result) => {
        if (finished) return;
        results.push(result);
        pending -= 1;
        if (result.ok && !graceTimer && !graceEvaluated) {
          graceTimer = setTimeout(() => {
            graceTimer = null;
            graceEvaluated = true;
            // 宽限期结束时若已能给出当前平台的更新，则无需等待缓慢或不可达的其他来源；
            // 若尚不能（例如 Gitee 只有 Android 资产而当前是桌面端），继续等待剩余官方来源。
            if (canFinishEarly(results)) finish();
          }, graceMs);
        }
        if (pending === 0) finish();
      });
    });
  });
}

async function resolveMissingDigest(
  release: AppUpdateRelease,
  channels: UpdateChannelPayloads,
  fetchImpl: UpdateFetchLike,
  timeoutMs: number,
  currentVersion: string
): Promise<void> {
  const asset = release.asset;
  if (!asset || asset.sha256) return;
  const sources = findUpdateChecksumSources(channels, release.version);
  if (sources.length === 0) return;
  const controllers = sources.map(() => new AbortController());
  const timers: ReturnType<typeof setTimeout>[] = [];
  let resolvedDigest = '';
  try {
    const attempts = sources.map(async (source, index) => {
      const timer = setTimeout(() => controllers[index].abort(), Math.min(timeoutMs, UPDATE_CHECKSUM_TIMEOUT_MS));
      timers.push(timer);
      try {
        const response = await fetchImpl(source.url, {
          method: 'GET',
          headers: {
            Accept: 'text/plain',
            'User-Agent': `LanStock/${currentVersion}`
          },
          redirect: 'follow',
          signal: controllers[index].signal
        });
        if (!response.ok) throw new Error('checksum unavailable');
        const text = await response.text();
        const digest = parseSha256Sums(text).get(asset.name);
        if (!digest) throw new Error('checksum missing');
        resolvedDigest = digest;
        return digest;
      } finally {
        clearTimeout(timer);
      }
    });
    await Promise.any(attempts);
  } catch {
    // 没有任何已发布的校验清单包含当前安装包时保持空摘要，下载前会被拒绝。
  } finally {
    for (const controller of controllers) controller.abort();
    for (const timer of timers) clearTimeout(timer);
  }
  if (resolvedDigest) asset.sha256 = resolvedDigest;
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
  const giteeReleasesUrl =
    options.giteeReleasesUrl === undefined ? UPDATE_GITEE_RELEASES_API_URL : options.giteeReleasesUrl;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS;
  const metadataGraceMs = options.metadataGraceMs ?? UPDATE_METADATA_GRACE_MS;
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
      if (
        status.phase === 'checking' ||
        status.phase === 'downloading' ||
        status.phase === 'installing' ||
        status.phase === 'ready'
      ) {
        return cloneStatus(status);
      }
      status.phase = 'checking';
      status.error = '';
      status.message = '正在检查更新…';
      const userAgent = `LanStock/${options.currentVersion}`;
      const metadataSources: MetadataSource[] = [
        {
          channel: 'github',
          label: 'GitHub',
          url: releasesUrl,
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': userAgent,
            'X-GitHub-Api-Version': '2022-11-28'
          }
        }
      ];
      if (giteeReleasesUrl) {
        metadataSources.push({
          channel: 'gitee',
          label: 'Gitee',
          url: giteeReleasesUrl,
          headers: {
            Accept: 'application/json',
            'User-Agent': userAgent
          }
        });
      }
      try {
        const canFinishEarly = (currentResults: MetadataResult[]): boolean => {
          const currentChannels: UpdateChannelPayloads = {};
          for (const result of currentResults) {
            if (result.ok) currentChannels[result.channel] = result.payload;
          }
          return (
            selectUpdateReleaseFromChannels(
              currentChannels,
              options.currentVersion,
              options.platform,
              options.arch,
              { electronVersion: options.electronVersion }
            ) !== null
          );
        };
        const results = await collectMetadata(
          metadataSources,
          fetchImpl,
          timeoutMs,
          metadataGraceMs,
          canFinishEarly
        );
        const successes = results.filter((result): result is MetadataSuccess => result.ok);
        const failures = results.filter((result): result is MetadataFailure => !result.ok);
        if (successes.length === 0) {
          status.checkedAt = now().toISOString();
          const detail =
            failures.length === 0
              ? '检查更新失败，请稍后重试'
              : failures.length === 1
                ? failures[0].error
                : `所有更新源均不可用：${failures.map((failure) => failure.error).join('；')}`;
          setError('检查更新失败', detail);
          return cloneStatus(status);
        }
        const channels: UpdateChannelPayloads = {};
        for (const success of successes) {
          channels[success.channel] = success.payload;
        }
        const release = selectUpdateReleaseFromChannels(
          channels,
          options.currentVersion,
          options.platform,
          options.arch,
          { electronVersion: options.electronVersion }
        );
        if (release?.asset && !release.asset.sha256) {
          await resolveMissingDigest(release, channels, fetchImpl, timeoutMs, options.currentVersion);
        }
        status.checkedAt = now().toISOString();
        status.progress = 0;
        if (!release) {
          status.phase = 'up-to-date';
          status.update = null;
          status.message =
            failures.length > 0 ? '当前已是最新版本（部分更新源暂不可用）' : '当前已是最新版本';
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
      }
      return cloneStatus(status);
    },

    async download() {
      if (!adapter || status.phase === 'downloading') return cloneStatus(status);
      const release = status.update;
      // 下载失败会进入 error 并保留 update / asset：允许直接重试下载，无需重新检查更新。
      // ready（已校验的安装包）、installing、checking 等状态仍保持原有守卫。
      const retryingFailedDownload = status.phase === 'error';
      if ((status.phase !== 'available' && !retryingFailedDownload) || !release || !release.asset) {
        return cloneStatus(status);
      }
      if (!installSupported) {
        setError('无法下载更新', '当前运行形态不支持应用内安装更新');
        return cloneStatus(status);
      }
      if (!release.asset.sha256) {
        setError('无法下载更新', '该更新包缺少 SHA-256 校验值，无法安全下载');
        return cloneStatus(status);
      }
      const seq = ++downloadSeq;
      // 重新开始下载时中止上一次残留的下载信号，并生成全新的 AbortController。
      abortController?.abort();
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
