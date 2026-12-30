import type {
  AppUpdateAsset,
  AppUpdateChannel,
  AppUpdatePlatform,
  AppUpdateRelease,
  AppUpdateStatus
} from '../shared/contracts';
import {
  UPDATE_RELEASES_API_URL,
  defaultUpdateChannelForVersion,
  findUpdateChecksumSources,
  isAppUpdateChannel,
  isUpdateAllowedForChannel,
  parseNextLinkHeader,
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
  now?: () => Date;
  /** 单个元数据源的请求超时，默认 20 秒。 */
  timeoutMs?: number;
  /** 首个元数据源成功后再等待另一来源的宽限时间，默认 2000 毫秒。 */
  metadataGraceMs?: number;
  /**
   * 更新检查最多读取的 GitHub Releases 分页数（每页 30 条），默认 5 页，硬上限 20 页。
   * 到达上限仍有下一页且未找到可用更新时，状态会标记 releaseSearchLimited 而不是误报已是最新。
   */
  maxReleasePages?: number;
};

export type UpdateController = {
  getStatus(): AppUpdateStatus;
  /** 读取 GitHub 官方 Releases，并按更新渠道选择高于当前版本的最新发布。 */
  check(channel?: AppUpdateChannel): Promise<AppUpdateStatus>;
  /** 启动后台下载并立即返回状态；随后通过 getStatus 轮询进度与结果。 */
  download(): Promise<AppUpdateStatus>;
  /** 启动安装 / 重启。 */
  install(): Promise<AppUpdateStatus>;
};

const UPDATE_CHECK_TIMEOUT_MS = 20_000;
const UPDATE_METADATA_GRACE_MS = 2_000;
const UPDATE_CHECKSUM_TIMEOUT_MS = 10_000;
const UPDATE_RELEASES_MAX_PAGES = 5;
const UPDATE_RELEASES_PAGE_HARD_LIMIT = 20;

type MetadataChannel = 'github';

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
  /** 本次检查实际读取的发行分页数。 */
  pages: number;
  /** 达到分页上限或无法安全跟随下一页时，仍有更早的发行记录未检查。 */
  searchLimited: boolean;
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

function normalizeMaxReleasePages(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return UPDATE_RELEASES_MAX_PAGES;
  return Math.max(1, Math.min(UPDATE_RELEASES_PAGE_HARD_LIMIT, Math.trunc(value)));
}

/**
 * 计算可以安全跟随的下一页地址：仅允许与配置的清单地址同源、同路径的发行列表，
 * 且查询参数只允许 `page` / `per_page`，避免被响应头引导到其它主机或 GitHub API 端点。
 */
function trustedReleasesNextUrl(rawNext: string, currentUrl: string, configuredUrl: string): string | null {
  if (!rawNext || rawNext.includes('\\')) return null;
  let next: URL;
  let configured: URL;
  try {
    next = new URL(rawNext, currentUrl);
    configured = new URL(configuredUrl);
  } catch {
    return null;
  }
  if (next.username || next.password) return null;
  if (next.origin !== configured.origin) return null;
  if (next.pathname.toLowerCase() !== configured.pathname.toLowerCase()) return null;
  for (const key of next.searchParams.keys()) {
    if (key !== 'per_page' && key !== 'page') return null;
  }
  return next.toString();
}

type MetadataFetchOptions = {
  maxPages: number;
  /** 已读取的发行记录中是否已经能选出当前平台 / 渠道可用的更新。 */
  hasUsableRelease: (payload: unknown[]) => boolean;
};

async function fetchMetadataSource(
  source: MetadataSource,
  fetchImpl: UpdateFetchLike,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  options: MetadataFetchOptions
): Promise<MetadataResult> {
  const startedAt = Date.now();
  // 整个元数据源（含所有分页）共用同一个超时预算，避免逐页累加导致长时间挂起。
  const deadline = startedAt + Math.max(1, timeoutMs);
  const maxPages = options.maxPages;
  const payload: unknown[] = [];
  const visited = new Set<string>([source.url]);
  let currentUrl = source.url;
  const failed = (error: string): MetadataFailure => ({
    channel: source.channel,
    label: source.label,
    ok: false,
    error,
    elapsedMs: Date.now() - startedAt
  });
  const success = (pages: number, searchLimited: boolean): MetadataSuccess => ({
    channel: source.channel,
    label: source.label,
    ok: true,
    payload,
    elapsedMs: Date.now() - startedAt,
    pages,
    searchLimited
  });
  for (let page = 1; page <= maxPages; page += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return failed('检查更新超时，请检查网络后重试');
    if (externalSignal?.aborted) return failed('检查更新已取消');
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), remainingMs);
    try {
      let response: Response;
      try {
        response = await fetchImpl(currentUrl, {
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
        await response.body?.cancel().catch(() => undefined);
        return failed(httpErrorMessage(response.status, source.label));
      }
      let pagePayload: unknown;
      try {
        pagePayload = await response.json();
      } catch {
        if (externalSignal?.aborted) return failed('检查更新已取消');
        if (controller.signal.aborted) return failed('检查更新超时，请检查网络后重试');
        return failed('更新服务返回了无法识别的数据，请稍后重试');
      }
      if (!Array.isArray(pagePayload)) return failed('更新服务返回了无法识别的数据，请稍后重试');
      payload.push(...pagePayload);
      // 已找到当前渠道 / 平台可用的发布：无需继续读取更早的发行页面。
      if (options.hasUsableRelease(payload)) return success(page, false);
      const rawNext = parseNextLinkHeader(response.headers.get('link'));
      if (!rawNext) return success(page, false);
      // 仍有下一页：达到页数上限或下一页地址不可信 / 成环时，明确标记搜索范围有限。
      if (page >= maxPages) return success(page, true);
      const nextUrl = trustedReleasesNextUrl(rawNext, currentUrl, source.url);
      if (!nextUrl || visited.has(nextUrl)) return success(page, true);
      visited.add(nextUrl);
      currentUrl = nextUrl;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }
  // 循环内已在最后一页返回；保留兜底，绝不把截断的搜索结果当成“已是最新”。
  return success(maxPages, true);
}

/**
 * 请求更新元数据。元数据仅取自 GitHub 官方接口；镜像只用于加速安装包下载。
 */
async function collectMetadata(
  sources: MetadataSource[],
  fetchImpl: UpdateFetchLike,
  timeoutMs: number,
  graceMs: number,
  canFinishEarly: (results: MetadataResult[]) => boolean,
  fetchOptions: MetadataFetchOptions
): Promise<MetadataResult[]> {
  if (sources.length === 0) return [];
  if (sources.length === 1) {
    return [await fetchMetadataSource(sources[0], fetchImpl, timeoutMs, undefined, fetchOptions)];
  }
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
      void fetchMetadataSource(source, fetchImpl, timeoutMs, controllers[index].signal, fetchOptions).then(
        (result) => {
          if (finished) return;
          results.push(result);
          pending -= 1;
          if (result.ok && !graceTimer && !graceEvaluated) {
            graceTimer = setTimeout(() => {
              graceTimer = null;
              graceEvaluated = true;
              // 宽限期结束时若已能给出当前平台的更新，则无需等待其他来源。
              if (canFinishEarly(results)) finish();
            }, graceMs);
          }
          if (pending === 0) finish();
        }
      );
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
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS;
  const metadataGraceMs = options.metadataGraceMs ?? UPDATE_METADATA_GRACE_MS;
  const maxReleasePages = normalizeMaxReleasePages(options.maxReleasePages);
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
  /**
   * 最近一次 check 请求的渠道（即使检查失败也会更新），以及当前候选对应的渠道
   * （仅在成功选出候选后设置，检查开始 / 失败时清空）。download() 通过两者确认候选属于当前渠道。
   */
  let lastRequestedChannel: AppUpdateChannel | null = null;
  let candidateChannel: AppUpdateChannel | null = null;
  /** 只有对当前候选真正发起下载并失败后才记录，用于区分“下载失败可重试”与“检查失败不可下载”。 */
  let retryableDownload: { channel: AppUpdateChannel; version: string; assetUrl: string } | null = null;

  const setError = (message: string, error: string) => {
    status.phase = 'error';
    status.message = message;
    status.error = error;
    status.releaseSearchLimited = false;
  };

  return {
    getStatus() {
      return cloneStatus(status);
    },

    async check(channel?: AppUpdateChannel) {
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
      const preferredChannel = isAppUpdateChannel(channel)
        ? channel
        : defaultUpdateChannelForVersion(options.currentVersion);
      // 任何一次新的检查都先作废旧候选与下载重试资格；检查失败时不得把旧渠道的包带回来。
      status.phase = 'checking';
      status.error = '';
      status.message = '正在检查更新…';
      status.update = null;
      status.progress = 0;
      status.releaseSearchLimited = false;
      lastRequestedChannel = preferredChannel;
      candidateChannel = null;
      retryableDownload = null;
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
      try {
        const hasUsableRelease = (payload: unknown[]): boolean =>
          selectUpdateReleaseFromChannels(
            { github: payload },
            options.currentVersion,
            options.platform,
            options.arch,
            { electronVersion: options.electronVersion, channel: preferredChannel }
          ) !== null;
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
              { electronVersion: options.electronVersion, channel: preferredChannel }
            ) !== null
          );
        };
        const results = await collectMetadata(
          metadataSources,
          fetchImpl,
          timeoutMs,
          metadataGraceMs,
          canFinishEarly,
          { maxPages: maxReleasePages, hasUsableRelease }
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
          { electronVersion: options.electronVersion, channel: preferredChannel }
        );
        if (release?.asset && !release.asset.sha256) {
          await resolveMissingDigest(release, channels, fetchImpl, timeoutMs, options.currentVersion);
        }
        status.checkedAt = now().toISOString();
        status.progress = 0;
        const searchLimited = successes.some((success) => success.searchLimited);
        const pagesFetched = successes.reduce((max, success) => Math.max(max, success.pages), 0);
        if (!release) {
          status.phase = 'up-to-date';
          status.update = null;
          status.error = '';
          if (searchLimited) {
            // 达到分页上限（或无法安全跟随下一页）时，不把“已检查范围内没有更新”说成“已经最新”。
            status.releaseSearchLimited = true;
            status.message = `搜索范围有限：已检查 GitHub 最近 ${pagesFetched} 页发行记录，仍有更早的发布未检查，暂时无法确认是否已是最新；请前往 GitHub 发布页查看或稍后重试`;
          } else {
            status.releaseSearchLimited = false;
            status.message =
              failures.length > 0 ? '当前已是最新版本（部分更新源暂不可用）' : '当前已是最新版本';
          }
          return cloneStatus(status);
        }
        status.phase = 'available';
        status.update = release;
        candidateChannel = preferredChannel;
        retryableDownload = null;
        status.releaseSearchLimited = false;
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
      // 仅当当前候选确实属于最近一次成功检查、且上一次操作是“对该候选的下载失败”时，
      // error 状态才允许直接重试下载；检查失败、渠道切换后的失败只能重新检查。
      if (status.phase === 'error') {
        const canRetryFailedDownload =
          retryableDownload !== null &&
          candidateChannel !== null &&
          candidateChannel === lastRequestedChannel &&
          release?.asset != null &&
          retryableDownload.channel === candidateChannel &&
          retryableDownload.version === release.version &&
          retryableDownload.assetUrl === release.asset.url;
        if (!canRetryFailedDownload) return cloneStatus(status);
      } else if (status.phase !== 'available') {
        return cloneStatus(status);
      }
      if (!release || !release.asset) {
        return cloneStatus(status);
      }
      // 再次校验候选归属：必须由最近一次成功检查确认，且版本仍被该检查渠道接受。
      if (
        candidateChannel === null ||
        candidateChannel !== lastRequestedChannel ||
        !isUpdateAllowedForChannel(release.version, release.prerelease, candidateChannel)
      ) {
        candidateChannel = null;
        retryableDownload = null;
        status.update = null;
        setError('无法下载更新', '更新候选已失效或与当前渠道不一致，请重新检查更新');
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
      const retryCandidate = {
        channel: candidateChannel,
        version: release.version,
        assetUrl: release.asset.url
      };
      retryableDownload = null;
      status.phase = 'downloading';
      status.progress = 0;
      status.error = '';
      status.releaseSearchLimited = false;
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
          retryableDownload = null;
          status.progress = 100;
          status.phase = 'ready';
          status.message = `新版本 v${release.version} 已下载并通过校验`;
          status.error = '';
        } catch (error) {
          if (seq !== downloadSeq) return;
          status.progress = 0;
          retryableDownload = retryCandidate;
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
