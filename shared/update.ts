import type { AppUpdateAsset, AppUpdatePlatform, AppUpdateRelease } from './contracts';

/** 公开的 LanStock 仓库与更新源；自动更新会从该仓库的 GitHub Releases 读取发布信息。 */
export const UPDATE_REPOSITORY = 'lantiosity/LanStock';
export const UPDATE_RELEASES_API_URL = `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases?per_page=30`;
export const UPDATE_DOWNLOAD_PREFIX = `https://github.com/${UPDATE_REPOSITORY}/releases/download/`;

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

function archiveSuffix(platform: AppUpdatePlatform, arch: string): string[] {
  if (platform === 'windows') {
    if (arch !== 'x64' && arch !== 'arm64') return [];
    return [`-windows-${arch}-portable.zip`];
  }
  if (platform === 'linux') {
    const label = arch === 'arm' || arch === 'armv7l' ? 'armv7l' : arch;
    if (label !== 'x64' && label !== 'arm64' && label !== 'armv7l') return [];
    return [`-linux-${label}.tar.gz`];
  }
  if (platform === 'android') return ['-android-universal.apk'];
  return [];
}

export function selectUpdateAsset(
  rawAssets: unknown,
  platform: AppUpdatePlatform,
  arch: string
): AppUpdateAsset | null {
  const suffixes = archiveSuffix(platform, arch);
  if (suffixes.length === 0 || !Array.isArray(rawAssets)) return null;
  for (const raw of rawAssets) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : '';
    const url = typeof record.browser_download_url === 'string' ? record.browser_download_url : '';
    if (!name || !suffixes.some((suffix) => name.endsWith(suffix))) continue;
    if (!url.startsWith(UPDATE_DOWNLOAD_PREFIX)) continue;
    const size = Number(record.size);
    const digest = typeof record.digest === 'string' ? record.digest : '';
    const digestMatch = /^sha256:([0-9a-fA-F]{64})$/.exec(digest);
    return {
      name,
      url,
      size: Number.isFinite(size) && size > 0 ? Math.trunc(size) : 0,
      sha256: digestMatch ? digestMatch[1].toLowerCase() : ''
    };
  }
  return null;
}

type NormalizedRelease = AppUpdateRelease & { draft: boolean; rawAssets: unknown };

function normalizeRelease(raw: unknown): NormalizedRelease | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const tagName = typeof record.tag_name === 'string' ? record.tag_name.trim() : '';
  const parsed = parseUpdateVersion(tagName);
  if (!parsed) return null;
  const version = tagName.replace(/^v/i, '');
  return {
    version,
    tagName,
    name: typeof record.name === 'string' ? record.name : '',
    notes: typeof record.body === 'string' ? record.body : '',
    htmlUrl: typeof record.html_url === 'string' ? record.html_url : '',
    publishedAt: typeof record.published_at === 'string' ? record.published_at : '',
    prerelease: Boolean(record.prerelease) || parsed.prerelease.length > 0,
    draft: Boolean(record.draft),
    asset: null,
    rawAssets: record.assets
  };
}

/**
 * 从 GitHub Releases 列表中选出高于当前版本的最新发布：
 * - 忽略草稿与无法解析的标签；
 * - 当前为预发布版本时同时接受预发布与正式版本；当前为正式版本时只接受正式版本；
 * - 只返回当前平台 / 架构存在对应安装包的最新版本（按语义化版本比较，而非时间）。
 */
export function selectUpdateRelease(
  releases: unknown,
  currentVersion: string,
  platform: AppUpdatePlatform,
  arch: string
): AppUpdateRelease | null {
  const current = parseUpdateVersion(currentVersion);
  if (!current || platform === 'web' || !Array.isArray(releases)) return null;
  const allowPrerelease = current.prerelease.length > 0;
  const candidates: NormalizedRelease[] = [];
  for (const raw of releases) {
    const release = normalizeRelease(raw);
    if (!release || release.draft) continue;
    if (!allowPrerelease && release.prerelease) continue;
    if (compareUpdateVersions(release.version, currentVersion) <= 0) continue;
    const asset = selectUpdateAsset(release.rawAssets, platform, arch);
    if (!asset) continue;
    candidates.push({ ...release, asset });
  }
  candidates.sort((a, b) => compareUpdateVersions(b.version, a.version));
  if (candidates.length === 0) return null;
  const { draft: _draft, rawAssets: _rawAssets, ...release } = candidates[0];
  return release;
}
