import type {
  AppUpdateAsset,
  AppUpdateChannel,
  AppUpdatePlatform,
  AppUpdateRelease,
  AppUpdateSource,
  AppUpdateSourceKind
} from './contracts';

/** 公开的 LanStock 仓库与官方更新源；自动更新读取 GitHub 的公开 Releases。 */
export const UPDATE_REPOSITORY = 'lantiosity/LanStock';
export const UPDATE_RELEASES_API_URL = `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases?per_page=30`;
export const UPDATE_DOWNLOAD_PREFIX = `https://github.com/${UPDATE_REPOSITORY}/releases/download/`;
/** 下载加速镜像（仅代理 GitHub 官方下载地址，不参与可信元数据 / 摘要读取）。 */
export const UPDATE_GITHUB_MIRROR_PREFIXES = [
  'https://gh-proxy.com/',
  'https://gh-proxy.org/',
  'https://ghproxy.net/'
] as const;
export const UPDATE_CHECKSUM_MANIFEST_NAME = 'SHA256SUMS.txt';
export const UPDATE_CHANNELS: readonly AppUpdateChannel[] = ['alpha', 'rc', 'release'];

export type ParsedUpdateVersion = {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<number | string>;
};

const UPDATE_VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

/** 解析语义化版本（允许前缀 v 与构建元数据）；非法版本返回 null。 */
export function parseUpdateVersion(raw: string): ParsedUpdateVersion | null {
  const match = UPDATE_VERSION_RE.exec(String(raw ?? '').trim());
  if (!match) return null;
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease };
}

function comparePrerelease(a: Array<number | string>, b: Array<number | string>): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    if (typeof left === 'number' && typeof right === 'number') return left < right ? -1 : 1;
    if (typeof left === 'number') return -1;
    if (typeof right === 'number') return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

/** 比较两个语义化版本：a < b 返回 -1，相等返回 0，a > b 返回 1。 */
export function compareUpdateVersions(a: string, b: string): number {
  const left = parseUpdateVersion(a);
  const right = parseUpdateVersion(b);
  if (!left || !right) return a.localeCompare(b);
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

/** 当前版本是否为预发布版本（如 0.2.0-alpha.2）。 */
export function isPrereleaseVersion(version: string): boolean {
  return (parseUpdateVersion(version)?.prerelease.length ?? 0) > 0;
}

export function isAppUpdateChannel(value: unknown): value is AppUpdateChannel {
  return value === 'alpha' || value === 'rc' || value === 'release';
}

/**
 * 从 GitHub 分页响应的 `Link` 头中提取 `rel="next"` 的下一页地址。
 * 支持多个链接、带引号 / 不带引号的 rel 以及空格分隔的多个 rel 标记；
 * 没有下一页或头部格式非法时返回 null。
 */
export function parseNextLinkHeader(header: string | null | undefined): string | null {
  if (typeof header !== 'string' || !header.trim()) return null;
  for (const part of header.split(/,(?=\s*<)/)) {
    const match = /^\s*<([^<>]*)>\s*;(.*)$/.exec(part);
    if (!match) continue;
    const rel = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,]+))/i.exec(match[2]);
    if (!rel) continue;
    const tokens = (rel[1] ?? rel[2] ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.includes('next')) continue;
    const url = match[1].trim();
    return url || null;
  }
  return null;
}

/**
 * 未保存渠道偏好时的默认值：正式版使用 Release，RC 使用 RC，alpha / beta 等使用 Alpha。
 * 这样升级前的版本类型与默认更新范围保持一致。
 */
export function defaultUpdateChannelForVersion(version: string): AppUpdateChannel {
  const parsed = parseUpdateVersion(version);
  if (!parsed || parsed.prerelease.length === 0) return 'release';
  return String(parsed.prerelease[0]).toLowerCase() === 'rc' ? 'rc' : 'alpha';
}

/** 版本所属发布阶段：正式版 < RC < Alpha（其他预发布标识按 Alpha 处理）。 */
export function updateVersionChannel(version: string, prereleaseFlag = false): AppUpdateChannel {
  const parsed = parseUpdateVersion(version);
  if (!parsed) return 'alpha';
  if (parsed.prerelease.length === 0) return prereleaseFlag ? 'alpha' : 'release';
  return String(parsed.prerelease[0]).toLowerCase() === 'rc' ? 'rc' : 'alpha';
}

/**
 * 按用户选择的更新渠道筛选可接收的发布版本：
 * Alpha 接收 alpha / beta / RC / 正式版，RC 接收 RC / 正式版，Release 只接收正式版。
 */
export function isUpdateAllowedForChannel(
  releaseVersion: string,
  prereleaseFlag: boolean,
  channel: AppUpdateChannel
): boolean {
  const rank: Record<AppUpdateChannel, number> = { release: 0, rc: 1, alpha: 2 };
  return rank[updateVersionChannel(releaseVersion, prereleaseFlag)] <= rank[channel];
}

export type UpdateArchiveMatcher = {
  suffix: string;
  packageKind: NonNullable<AppUpdateAsset['packageKind']>;
};

/** Linux 架构标签：Node 的 arm 统一映射为 armv7l；不支持的架构返回 null。 */
function linuxArchLabel(arch: string): 'x64' | 'arm64' | 'armv7l' | null {
  const label = arch === 'arm' || arch === 'armv7l' ? 'armv7l' : arch;
  return label === 'x64' || label === 'arm64' || label === 'armv7l' ? label : null;
}

/** 清洗 Electron 版本号（trim、去掉开头 v、仅允许 [0-9A-Za-z.+-]）；空或非法返回空串。 */
export function normalizeElectronVersion(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/^v/i, '');
  return /^[0-9A-Za-z.+-]+$/.test(trimmed) ? trimmed : '';
}

/**
 * 当前平台 / 架构可接受的完整包资产后缀，按优先级从高到低排列：
 * Windows 新 zip 完整包优先于历史 7z 兼容包；Linux 新 tar.xz 完整包优先于旧 tar.gz；Android 仅 universal APK。
 */
function archiveSuffix(platform: AppUpdatePlatform, arch: string): string[] {
  if (platform === 'windows') {
    if (arch !== 'x64' && arch !== 'arm64') return [];
    return [`-windows-${arch}-portable.zip`, `-windows-${arch}-portable.7z`];
  }
  if (platform === 'linux') {
    const label = linuxArchLabel(arch);
    if (!label) return [];
    return [`-linux-${label}.tar.xz`, `-linux-${label}.tar.gz`];
  }
  if (platform === 'android') return ['-android-universal.apk'];
  return [];
}

/** OTA 增量包只含 resources/app，后缀携带 Electron 版本，必须与当前运行时精确匹配。 */
function otaArchiveSuffix(platform: AppUpdatePlatform, arch: string, electronVersion: string): string | null {
  if (platform === 'windows') {
    if (arch !== 'x64' && arch !== 'arm64') return null;
    return `-windows-${arch}-ota-electron${electronVersion}.tar.xz`;
  }
  if (platform === 'linux') {
    const label = linuxArchLabel(arch);
    return label ? `-linux-${label}-ota-electron${electronVersion}.tar.xz` : null;
  }
  return null;
}

/**
 * 按优先级返回当前平台 / 架构可匹配的资产后缀及包类型。
 * 提供了合法 electronVersion 时 OTA 后缀排在完整包之前；否则只返回完整包后缀。
 */
function archiveSuffixes(
  platform: AppUpdatePlatform,
  arch: string,
  electronVersion?: string
): UpdateArchiveMatcher[] {
  const suffixes = archiveSuffix(platform, arch);
  if (suffixes.length === 0) return [];
  const matchers: UpdateArchiveMatcher[] = [];
  const electron = normalizeElectronVersion(electronVersion);
  if (electron) {
    const otaSuffix = otaArchiveSuffix(platform, arch, electron);
    if (otaSuffix) matchers.push({ suffix: otaSuffix, packageKind: 'ota' });
  }
  for (const suffix of suffixes) matchers.push({ suffix, packageKind: 'full' });
  return matchers;
}

function isTrustedHttpsOrigin(url: URL, hostname: string): boolean {
  return (
    url.protocol === 'https:' &&
    url.hostname.toLowerCase() === hostname &&
    !url.username &&
    !url.password &&
    !url.port
  );
}

/**
 * 提取 URL 中未经 WHATWG URL 规范化的原始 path（不含 query / fragment）。
 * `new URL()` 会折叠 `.` / `..` 与 `%2e%2e` 片段，仅检查规范化后的 pathname 会丢失原始穿越信息，
 * 因此安全校验必须回到原始字符串。
 */
function rawUrlPathOf(value: string): string {
  const schemeEnd = value.indexOf('://');
  if (schemeEnd < 0) return '';
  const rest = value.slice(schemeEnd + 3);
  const start = rest.search(/[/?#]/);
  if (start < 0 || rest[start] !== '/') return '';
  const pathPart = rest.slice(start);
  const end = pathPart.search(/[?#]/);
  return end < 0 ? pathPart : pathPart.slice(0, end);
}

/**
 * 判断 URL 是否包含路径穿越或编码绕过：
 * - 反斜杠（WHATWG URL 会把 https URL 中的 `\` 当作 `/`）；
 * - 原始 `.` / `..` 片段；
 * - 百分号编码（含多层编码）后的 `.` / `..`、`/`、`\`；
 * - 无法完整解码的百分号序列按不可信处理。
 */
function hasUnsafeUrlPath(value: string): boolean {
  if (value.includes('\\')) return true;
  let current = rawUrlPathOf(value);
  if (!current) return false;
  for (let round = 0; round < 4; round += 1) {
    for (const segment of current.split('/')) {
      if (!segment) continue;
      if (segment === '.' || segment === '..') return true;
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        return true;
      }
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) return true;
    }
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (next === current) return false;
    current = next;
  }
  // 经过多层编码仍未稳定，按可疑地址拒绝。
  return true;
}

/** 仅接受 GitHub 官方仓库 Release 资产地址（规范化 path 必须位于 releases/download 下）。 */
export function isTrustedGithubAssetUrl(value: string): boolean {
  if (typeof value !== 'string' || !value || value.includes('\\')) return false;
  try {
    const url = new URL(value);
    if (!isTrustedHttpsOrigin(url, 'github.com') || hasUnsafeUrlPath(value)) return false;
    const prefix = `/${UPDATE_REPOSITORY}/releases/download/`.toLowerCase();
    const pathname = url.pathname.toLowerCase();
    return pathname.startsWith(prefix) && pathname.length > prefix.length;
  } catch {
    return false;
  }
}

function mirrorHostOf(prefix: string): string {
  try {
    return new URL(prefix).hostname.toLowerCase();
  } catch {
    return prefix.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
  }
}

/**
 * 返回匹配的镜像前缀；镜像地址中内嵌的官方 GitHub 地址按与官方地址相同的规则校验
 * （含路径穿越 / 编码绕过），并复核镜像主机与协议。
 */
function trustedMirrorPrefixOf(value: string): string | null {
  if (typeof value !== 'string' || !value || value.includes('\\')) return null;
  for (const prefix of UPDATE_GITHUB_MIRROR_PREFIXES) {
    if (!value.startsWith(prefix)) continue;
    const embeddedOfficialUrl = value.slice(prefix.length);
    if (!isTrustedGithubAssetUrl(embeddedOfficialUrl)) continue;
    try {
      const url = new URL(value);
      const base = new URL(prefix);
      if (
        url.protocol !== 'https:' ||
        url.hostname.toLowerCase() !== base.hostname.toLowerCase() ||
        url.username ||
        url.password ||
        url.port ||
        hasUnsafeUrlPath(value)
      ) {
        continue;
      }
      return prefix;
    } catch {
      continue;
    }
  }
  return null;
}

function isTrustedMirrorAssetUrl(value: string): boolean {
  return trustedMirrorPrefixOf(value) !== null;
}

/** 仅允许官方 GitHub 资产地址，或内置镜像代理的 GitHub 官方资产地址。 */
export function isTrustedUpdateSourceUrl(value: string): boolean {
  return isTrustedGithubAssetUrl(value) || isTrustedMirrorAssetUrl(value);
}

function buildGithubMirrorSources(officialUrl: string): AppUpdateSource[] {
  if (!isTrustedGithubAssetUrl(officialUrl)) return [];
  return UPDATE_GITHUB_MIRROR_PREFIXES.map((prefix) => {
    const host = mirrorHostOf(prefix);
    return {
      id: `mirror:${host}`,
      label: `${host} 镜像`,
      url: `${prefix}${officialUrl}`,
      kind: 'github-mirror' as const
    };
  }).filter((source) => isTrustedMirrorAssetUrl(source.url));
}

function sourceForLegacyUrl(url: string): AppUpdateSource | null {
  if (isTrustedGithubAssetUrl(url)) {
    return { id: 'github', label: 'GitHub 官方', url, kind: 'github' };
  }
  const mirrorPrefix = trustedMirrorPrefixOf(url);
  if (mirrorPrefix) {
    const host = mirrorHostOf(mirrorPrefix);
    return { id: `mirror:${host}`, label: `${host} 镜像`, url, kind: 'github-mirror' };
  }
  return null;
}

/**
 * 读取资产的全部可信下载源并去重。
 * 新协议直接使用 asset.sources；旧协议或测试数据只有 url 时根据白名单还原为单源。
 */
export function getUpdateAssetSources(asset: AppUpdateAsset): AppUpdateSource[] {
  const result: AppUpdateSource[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(asset.sources) ? asset.sources : []) {
    if (!raw || typeof raw.url !== 'string' || !isTrustedUpdateSourceUrl(raw.url)) continue;
    if (seen.has(raw.url)) continue;
    seen.add(raw.url);
    const kind: AppUpdateSourceKind =
      raw.kind === 'github' || raw.kind === 'github-mirror'
        ? raw.kind
        : sourceForLegacyUrl(raw.url)?.kind ?? 'github';
    result.push({
      id: typeof raw.id === 'string' && raw.id ? raw.id : `source-${result.length + 1}`,
      label: typeof raw.label === 'string' && raw.label ? raw.label : raw.url,
      url: raw.url,
      kind
    });
  }
  if (result.length === 0) {
    const legacy = sourceForLegacyUrl(asset.url);
    if (legacy) result.push(legacy);
  }
  return result;
}

function parseDigest(record: Record<string, unknown>): string {
  const digest = typeof record.digest === 'string' ? record.digest.trim() : '';
  const digestMatch = /^sha256:([0-9a-f]{64})$/i.exec(digest);
  if (digestMatch) return digestMatch[1].toLowerCase();
  const plain = typeof record.sha256 === 'string' ? record.sha256.trim() : '';
  return /^[0-9a-f]{64}$/i.test(plain) ? plain.toLowerCase() : '';
}

type Channel = 'github';

type ChannelAsset = {
  channel: Channel;
  name: string;
  url: string;
  size: number;
  sha256: string;
};

type ChannelRelease = {
  channel: Channel;
  version: string;
  tagName: string;
  name: string;
  notes: string;
  htmlUrl: string;
  publishedAt: string;
  prerelease: boolean;
  draft: boolean;
  assets: ChannelAsset[];
  checksumAssets: ChannelAsset[];
};

type MergedRelease = {
  version: string;
  tagName: string;
  name: string;
  notes: string;
  htmlUrl: string;
  publishedAt: string;
  prerelease: boolean;
  draft: boolean;
  assets: Map<string, ChannelAsset[]>;
  checksumAssets: ChannelAsset[];
};

export type UpdateChannelPayloads = {
  github?: unknown;
};

/**
 * 发布说明链接只接受本仓库在 GitHub 官方域名下的地址；
 * 其余（`javascript:`、任意域、非 https 等）回退到本仓库的 tag 地址，避免上游元数据注入不安全链接。
 */
function trustedReleaseHtmlUrl(value: unknown, tagName: string): string {
  const fallback = `https://github.com/${UPDATE_REPOSITORY}/releases/tag/${encodeURIComponent(tagName)}`;
  if (typeof value !== 'string') return fallback;
  const candidate = value.trim();
  if (!candidate || candidate.includes('\\')) return fallback;
  try {
    const url = new URL(candidate);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      hasUnsafeUrlPath(candidate)
    ) {
      return fallback;
    }
    const pathname = url.pathname.toLowerCase();
    return url.hostname.toLowerCase() === 'github.com' &&
      pathname.startsWith(`/${UPDATE_REPOSITORY}/`.toLowerCase())
      ? candidate
      : fallback;
  } catch {
    return fallback;
  }
}

function normalizeChannelRelease(raw: unknown, channel: Channel): ChannelRelease | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const tagName = typeof record.tag_name === 'string' ? record.tag_name.trim() : '';
  const parsed = parseUpdateVersion(tagName);
  if (!parsed) return null;
  const version = tagName.replace(/^v/i, '');
  const rawAssets = Array.isArray(record.assets) ? record.assets : [];
  const assets: ChannelAsset[] = [];
  const checksumAssets: ChannelAsset[] = [];
  for (const rawAsset of rawAssets) {
    if (!rawAsset || typeof rawAsset !== 'object') continue;
    const assetRecord = rawAsset as Record<string, unknown>;
    const name = typeof assetRecord.name === 'string' ? assetRecord.name : '';
    const url = typeof assetRecord.browser_download_url === 'string' ? assetRecord.browser_download_url : '';
    if (!name || !url) continue;
    const trusted = isTrustedGithubAssetUrl(url);
    if (!trusted) continue;
    const size = Number(assetRecord.size);
    const asset: ChannelAsset = {
      channel,
      name,
      url,
      size: Number.isFinite(size) && size > 0 ? Math.trunc(size) : 0,
      sha256: parseDigest(assetRecord)
    };
    if (name === UPDATE_CHECKSUM_MANIFEST_NAME) checksumAssets.push(asset);
    assets.push(asset);
  }
  const htmlUrl = trustedReleaseHtmlUrl(record.html_url, tagName);
  return {
    channel,
    version,
    tagName,
    name: typeof record.name === 'string' ? record.name : '',
    notes: typeof record.body === 'string' ? record.body : '',
    htmlUrl,
    publishedAt:
      typeof record.published_at === 'string'
        ? record.published_at
        : typeof record.created_at === 'string'
          ? record.created_at
          : '',
    prerelease: Boolean(record.prerelease) || parsed.prerelease.length > 0,
    draft: Boolean(record.draft),
    assets,
    checksumAssets
  };
}

function mergeReleasePayloads(channels: UpdateChannelPayloads): MergedRelease[] {
  const merged = new Map<string, MergedRelease>();
  const payload = channels.github;
  if (!Array.isArray(payload)) return [];
  for (const raw of payload) {
    const release = normalizeChannelRelease(raw, 'github');
    if (!release) continue;
    const existing = merged.get(release.version);
    if (!existing) {
      const assets = new Map<string, ChannelAsset[]>();
      for (const asset of release.assets) {
        const list = assets.get(asset.name);
        if (list) list.push(asset);
        else assets.set(asset.name, [asset]);
      }
      merged.set(release.version, {
        version: release.version,
        tagName: release.tagName,
        name: release.name,
        notes: release.notes,
        htmlUrl: release.htmlUrl,
        publishedAt: release.publishedAt,
        prerelease: release.prerelease,
        draft: release.draft,
        assets,
        checksumAssets: [...release.checksumAssets]
      });
      continue;
    }
    for (const asset of release.assets) {
      const list = existing.assets.get(asset.name);
      if (list) list.push(asset);
      else existing.assets.set(asset.name, [asset]);
    }
    existing.checksumAssets.push(...release.checksumAssets);
    existing.prerelease = existing.prerelease || release.prerelease;
    existing.draft = existing.draft && release.draft;
    existing.tagName = release.tagName || existing.tagName;
    existing.name = release.name || existing.name;
    existing.notes = release.notes || existing.notes;
    existing.htmlUrl = release.htmlUrl || existing.htmlUrl;
    existing.publishedAt = release.publishedAt || existing.publishedAt;
  }
  return [...merged.values()];
}

function selectMergedAsset(
  release: MergedRelease,
  platform: AppUpdatePlatform,
  arch: string,
  electronVersion?: string
): AppUpdateAsset | null {
  const matchers = archiveSuffixes(platform, arch, electronVersion);
  if (matchers.length === 0) return null;
  // 按后缀优先级（OTA → 新完整包 → 旧完整包）查找，而不是按 API 返回的资产顺序。
  for (const matcher of matchers) {
    for (const [name, assets] of release.assets) {
      if (!name.endsWith(matcher.suffix)) continue;
      const github = assets.find((asset) => asset.channel === 'github');
      if (!github) continue;
      const sources: AppUpdateSource[] = [];
      const seen = new Set<string>();
      for (const source of [
        { id: 'github', label: 'GitHub 官方', url: github.url, kind: 'github' as const },
        ...buildGithubMirrorSources(github.url)
      ]) {
        if (seen.has(source.url)) continue;
        seen.add(source.url);
        sources.push(source);
      }
      return {
        name,
        url: github.url,
        size: github.size,
        sha256: github.sha256,
        packageKind: matcher.packageKind,
        sources
      };
    }
  }
  return null;
}

type NormalizedRelease = AppUpdateRelease & { draft: boolean; rawAssets: unknown };

/**
 * 从单一 GitHub Release 的资产列表中选择当前平台 / 架构安装包，并附带官方与镜像来源。
 * 查找顺序遵循后缀优先级：匹配 Electron 版本的 OTA → 新完整包 → 旧完整包，不依赖资产数组顺序。
 */
export function selectUpdateAsset(
  rawAssets: unknown,
  platform: AppUpdatePlatform,
  arch: string,
  electronVersion?: string
): AppUpdateAsset | null {
  if (!Array.isArray(rawAssets)) return null;
  const matchers = archiveSuffixes(platform, arch, electronVersion);
  if (matchers.length === 0) return null;
  for (const matcher of matchers) {
    for (const raw of rawAssets) {
      if (!raw || typeof raw !== 'object') continue;
      const record = raw as Record<string, unknown>;
      const name = typeof record.name === 'string' ? record.name : '';
      const url = typeof record.browser_download_url === 'string' ? record.browser_download_url : '';
      if (!name || !name.endsWith(matcher.suffix)) continue;
      if (!isTrustedGithubAssetUrl(url)) continue;
      const size = Number(record.size);
      return {
        name,
        url,
        size: Number.isFinite(size) && size > 0 ? Math.trunc(size) : 0,
        sha256: parseDigest(record),
        packageKind: matcher.packageKind,
        sources: [
          { id: 'github', label: 'GitHub 官方', url, kind: 'github' },
          ...buildGithubMirrorSources(url)
        ]
      };
    }
  }
  return null;
}

/**
 * 从单一 GitHub Releases 列表中选择当前平台 / 架构的最高版本安装包。
 * 保留该导出用于兼容旧调用；可显式传入渠道，默认按当前版本类型选择更新渠道。
 */
export function selectUpdateRelease(
  releases: unknown,
  currentVersion: string,
  platform: AppUpdatePlatform,
  arch: string,
  electronVersion?: string,
  channel?: AppUpdateChannel
): AppUpdateRelease | null {
  return selectUpdateReleaseFromChannels({ github: releases }, currentVersion, platform, arch, {
    electronVersion,
    channel
  });
}

/**
 * 从 GitHub 官方 Releases 中选择高于当前版本且符合更新渠道的最新发布：
 * - 忽略草稿与无法解析的标签；
 * - Alpha 渠道接受 Alpha / Beta / RC / 正式版，RC 渠道接受 RC / 正式版，Release 渠道只接受正式版；
 * - 未显式指定渠道时按当前版本类型选择默认渠道；
 * - 安装包下载地址使用 GitHub 官方与 GitHub 镜像；
 * - 资产按后缀优先级选择：匹配 electronVersion 的 OTA → 新完整包 → 旧完整包，不依赖接口返回的资产顺序；
 * - 无平台安装包的版本被忽略；按语义化版本选择，而不是按接口顺序或发布时间。
 */
export function selectUpdateReleaseFromChannels(
  channels: UpdateChannelPayloads,
  currentVersion: string,
  platform: AppUpdatePlatform,
  arch: string,
  options: { electronVersion?: string; channel?: AppUpdateChannel } = {}
): AppUpdateRelease | null {
  const current = parseUpdateVersion(currentVersion);
  if (!current || platform === 'web') return null;
  const channel = options.channel ?? defaultUpdateChannelForVersion(currentVersion);
  const electronVersion = options?.electronVersion;
  const candidates: NormalizedRelease[] = [];
  for (const release of mergeReleasePayloads(channels)) {
    if (release.draft) continue;
    if (!isUpdateAllowedForChannel(release.version, release.prerelease, channel)) continue;
    if (compareUpdateVersions(release.version, currentVersion) <= 0) continue;
    const asset = selectMergedAsset(release, platform, arch, electronVersion);
    if (!asset) continue;
    candidates.push({
      version: release.version,
      tagName: release.tagName,
      name: release.name,
      notes: release.notes,
      htmlUrl: release.htmlUrl,
      publishedAt: release.publishedAt,
      prerelease: release.prerelease,
      asset,
      draft: false,
      rawAssets: null
    });
  }
  candidates.sort((a, b) => compareUpdateVersions(b.version, a.version));
  if (candidates.length === 0) return null;
  const { draft: _draft, rawAssets: _rawAssets, ...release } = candidates[0];
  return release;
}

/** 查找指定版本 GitHub 官方 Release 中的 SHA256SUMS.txt 下载源（不使用镜像）。 */
export function findUpdateChecksumSources(channels: UpdateChannelPayloads, version: string): AppUpdateSource[] {
  const sources: AppUpdateSource[] = [];
  const seen = new Set<string>();
  for (const release of mergeReleasePayloads(channels)) {
    if (compareUpdateVersions(release.version, version) !== 0) continue;
    for (const asset of release.checksumAssets) {
      if (seen.has(asset.url) || !isTrustedUpdateSourceUrl(asset.url)) continue;
      seen.add(asset.url);
      sources.push({ id: 'github', label: 'GitHub 官方', url: asset.url, kind: 'github' });
    }
  }
  return sources;
}

/** 解析 SHA256SUMS.txt（支持 `sha256sum` 与二进制模式的 * 前缀，取路径 basename）。 */
export function parseSha256Sums(text: string): Map<string, string> {
  const result = new Map<string, string>();
  const conflicted = new Set<string>();
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const file = match[2].trim().replace(/\\/g, '/').split('/').pop();
    if (!file) continue;
    const digest = match[1].toLowerCase();
    if (conflicted.has(file)) continue;
    const previous = result.get(file);
    if (previous && previous !== digest) {
      result.delete(file);
      conflicted.add(file);
      continue;
    }
    if (!previous) result.set(file, digest);
  }
  return result;
}

/* --------------------------- 下载源测速（Range） --------------------------- */

export type UpdateFetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type ProbeUpdateSourcesOptions = {
  signal?: AbortSignal;
  /** 单个来源的探测超时（含连接与读取），默认 4 秒。 */
  timeoutMs?: number;
  /** Range 探测读取的字节数，默认 64 KiB。 */
  sampleBytes?: number;
  /** 安装包预期大小；已知大小时据此拒绝明显不完整的探测响应。 */
  expectedSize?: number;
  /**
   * 探测方式：GET（带 Range，小样本测速）或 HEAD（仅测首字节延迟）。
   * Android 原生 HTTP 适配会缓冲整个响应，因此使用 HEAD 避免探测阶段下载完整 APK。
   */
  method?: 'GET' | 'HEAD';
};

async function probeOneSource(
  url: string,
  fetchImpl: UpdateFetchLike,
  signal: AbortSignal,
  sampleBytes: number,
  expectedSize: number,
  method: 'GET' | 'HEAD'
): Promise<boolean> {
  if (!isTrustedUpdateProbeUrl(url)) return false;
  let current = url;
  let redirects = 0;
  let response: Response;
  const redirectStatuses = new Set([301, 302, 303, 307, 308]);
  for (;;) {
    response = await fetchImpl(current, {
      method,
      headers: {
        Accept: 'application/octet-stream',
        'User-Agent': 'LanStock-Updater',
        ...(method === 'GET' ? { Range: `bytes=0-${sampleBytes - 1}` } : {})
      },
      redirect: 'manual',
      signal
    });
    if (!redirectStatuses.has(response.status)) break;
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => undefined);
    if (!location || redirects >= 5) return false;
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return false;
    }
    if (!isTrustedUpdateProbeUrl(next.toString())) return false;
    redirects += 1;
    current = next.toString();
  }
  if (method === 'HEAD') {
    await response.body?.cancel().catch(() => undefined);
    return response.ok;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return false;
  }
  if (!response.body) return false;
  const reader = response.body.getReader();
  let received = 0;
  try {
    while (received < sampleBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) received += value.byteLength;
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return false;
  }
  await reader.cancel().catch(() => undefined);
  if (received <= 0) return false;
  if (expectedSize > 0) return received >= Math.min(sampleBytes, expectedSize);
  return true;
}

/**
 * 更新探测只允许访问官方 GitHub 资产 / CDN 或内置镜像源；
 * 重定向逐跳校验 HTTPS、443 端口、无凭据且命中相同白名单，避免被受控镜像引向内网或回环地址。
 */
function isTrustedUpdateProbeUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return false;
    if (url.port && url.port !== '443') return false;
    const host = url.hostname.toLowerCase();
    if (host === 'github.com' || host.endsWith('.githubusercontent.com')) return true;
    return UPDATE_GITHUB_MIRROR_PREFIXES.some((prefix) => new URL(prefix).hostname.toLowerCase() === host);
  } catch {
    return false;
  }
}

/**
 * 对所有候选下载源并发进行小范围 Range 测速，返回按可达且耗时从短到长排序的来源列表。
 * 首个成功响应后仅再等待短暂宽限期即中止未完成探测，避免慢源 / 离线镜像拖慢下载启动。
 * 探测失败但未及返回的来源仍保留在列表末尾，供完整下载时继续尝试。
 */
export async function probeUpdateSources(
  sources: readonly AppUpdateSource[],
  fetchImpl: UpdateFetchLike,
  options: ProbeUpdateSourcesOptions = {}
): Promise<AppUpdateSource[]> {
  if (sources.length <= 1) return [...sources];
  if (options.signal?.aborted) return [...sources];
  const sampleBytes = Math.max(1024, Math.min(1024 * 1024, Math.trunc(options.sampleBytes ?? 64 * 1024)));
  const timeoutMs = Math.max(100, Math.trunc(options.timeoutMs ?? 4000));
  const expectedSize = Math.max(0, Math.trunc(options.expectedSize ?? 0));
  const method = options.method ?? 'GET';
  const controllers = sources.map(() => new AbortController());
  const timers: ReturnType<typeof setTimeout>[] = [];
  const outcomes: Array<{ index: number; ok: boolean; elapsedMs: number }> = [];
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let finished = false;
  let resolveOutcomes!: (value: typeof outcomes) => void;
  const outcomesPromise = new Promise<typeof outcomes>((resolve) => {
    resolveOutcomes = resolve;
  });
  const finish = () => {
    if (finished) return;
    finished = true;
    if (graceTimer) clearTimeout(graceTimer);
    for (const controller of controllers) controller.abort();
    resolveOutcomes(outcomes.slice());
  };
  const onExternalAbort = () => finish();
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  let pending = sources.length;
  sources.forEach((source, index) => {
    const controller = controllers[index];
    const startedAt = Date.now();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timers.push(timer);
    void probeOneSource(source.url, fetchImpl, controller.signal, sampleBytes, expectedSize, method)
      .then((ok) => ({ ok }))
      .catch(() => ({ ok: false }))
      .then(({ ok }) => {
        clearTimeout(timer);
        if (finished) return;
        outcomes.push({ index, ok, elapsedMs: Date.now() - startedAt });
        pending -= 1;
        if (options.signal?.aborted) {
          finish();
          return;
        }
        if (ok && !graceTimer) graceTimer = setTimeout(finish, 250);
        if (pending === 0) finish();
      });
  });
  try {
    const settled = await outcomesPromise;
    const okOrder = settled
      .filter((item) => item.ok)
      .sort((a, b) => a.elapsedMs - b.elapsedMs || a.index - b.index)
      .map((item) => item.index);
    const failOrder = settled
      .filter((item) => !item.ok)
      .sort((a, b) => a.index - b.index)
      .map((item) => item.index);
    const seen = new Set([...okOrder, ...failOrder]);
    const missingOrder = sources.map((_, index) => index).filter((index) => !seen.has(index));
    // 已确认失败的来源排在宽限期结束仍未返回的来源之后：
    // 后者只是“尚未证实可达”，仍值得在完整下载时优先尝试；确认失败的来源用于最后兜底。
    return [...okOrder, ...missingOrder, ...failOrder].map((index) => sources[index]);
  } finally {
    finished = true;
    if (graceTimer) clearTimeout(graceTimer);
    for (const timer of timers) clearTimeout(timer);
    for (const controller of controllers) controller.abort();
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
