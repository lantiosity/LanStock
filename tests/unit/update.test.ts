import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppUpdateAsset, AppUpdateRelease, AppUpdateSource, AppUpdateStatus } from '@shared/contracts';
import {
  UPDATE_GITHUB_MIRROR_PREFIXES,
  UPDATE_RELEASES_API_URL,
  compareUpdateVersions,
  defaultUpdateChannelForVersion,
  findUpdateChecksumSources,
  getUpdateAssetSources,
  isAppUpdateChannel,
  isTrustedGithubAssetUrl,
  isPrereleaseVersion,
  isUpdateAllowedForChannel,
  isTrustedUpdateSourceUrl,
  normalizeElectronVersion,
  parseNextLinkHeader,
  parseSha256Sums,
  parseUpdateVersion,
  probeUpdateSources,
  selectUpdateAsset,
  selectUpdateRelease,
  selectUpdateReleaseFromChannels,
  updateVersionChannel
} from '../../shared/update';
import { createUpdateController, type UpdateAdapter, type UpdateFetchLike } from '../../server/update';
import {
  checkForUpdates,
  downloadUpdate,
  getUpdateClientState,
  refreshUpdateStatus,
  resetUpdateClientForTests,
  setUpdateChannel
} from '../../src/lib/update-client';

function assetFor(version: string, name: string, sha = 'a'.repeat(64)): Record<string, unknown> {
  return {
    name,
    size: 12345,
    browser_download_url: `https://github.com/lantiosity/LanStock/releases/download/v${version}/${name}`,
    digest: `sha256:${sha}`
  };
}

function releaseFor(
  version: string,
  over: { prerelease?: boolean; draft?: boolean; assets?: Record<string, unknown>[]; notes?: string } = {}
): Record<string, unknown> {
  const assets = over.assets ?? [
    assetFor(version, `LanStock-${version}-windows-x64-portable.zip`),
    assetFor(version, `LanStock-${version}-windows-arm64-portable.zip`),
    assetFor(version, `LanStock-${version}-linux-x64.tar.gz`),
    assetFor(version, `LanStock-${version}-linux-arm64.tar.gz`),
    assetFor(version, `LanStock-${version}-linux-armv7l.tar.gz`),
    assetFor(version, `LanStock-${version}-android-universal.apk`)
  ];
  return {
    tag_name: `v${version}`,
    name: `LanStock ${version}`,
    body: over.notes ?? `Release ${version}`,
    html_url: `https://github.com/lantiosity/LanStock/releases/tag/v${version}`,
    published_at: '2026-12-29T00:00:00Z',
    prerelease: over.prerelease ?? version.includes('-'),
    draft: over.draft ?? false,
    assets
  };
}

const RELEASES = [
  releaseFor('0.1.3'),
  releaseFor('0.2.0-alpha.1'),
  releaseFor('0.2.0-alpha.2'),
  releaseFor('0.2.0-alpha.10'),
  releaseFor('0.2.0-beta.1'),
  releaseFor('0.2.0'),
  releaseFor('0.2.1', { draft: true }),
  releaseFor('9.9.9', { assets: [] })
];

function release(over: Record<string, unknown> = {}): AppUpdateRelease {
  return {
    version: '0.2.1',
    tagName: 'v0.2.1',
    name: 'LanStock 0.2.1',
    notes: '修复若干问题',
    htmlUrl: 'https://github.com/lantiosity/LanStock/releases/tag/v0.2.1',
    publishedAt: '2026-12-30T00:00:00.000Z',
    prerelease: false,
    asset: {
      name: 'LanStock-0.2.1-android-universal.apk',
      url: 'https://github.com/lantiosity/LanStock/releases/download/v0.2.1/LanStock-0.2.1-android-universal.apk',
      size: 100,
      sha256: 'b'.repeat(64)
    },
    ...over
  };
}

async function tick(): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, 0); });
}

function expectedMirrorSources(officialUrl: string): AppUpdateSource[] {
  return UPDATE_GITHUB_MIRROR_PREFIXES.map((prefix) => {
    const host = new URL(prefix).hostname;
    return {
      id: `mirror:${host}`,
      label: `${host} 镜像`,
      url: `${prefix}${officialUrl}`,
      kind: 'github-mirror' as const
    };
  });
}

describe('自动更新版本与发布选择', () => {
  it('解析语义化版本并按 SemVer 比较预发布版本', () => {
    expect(parseUpdateVersion('v0.2.0-alpha.2')).toEqual({ major: 0, minor: 2, patch: 0, prerelease: ['alpha', 2] });
    expect(parseUpdateVersion('1.2.3+build.5')).toMatchObject({ major: 1, minor: 2, patch: 3, prerelease: [] });
    expect(parseUpdateVersion('not-a-version')).toBeNull();
    expect(parseUpdateVersion('1.2')).toBeNull();
    expect(compareUpdateVersions('0.2.0-alpha.2', '0.2.0-alpha.10')).toBe(-1);
    expect(compareUpdateVersions('0.2.0-alpha.10', '0.2.0-beta.1')).toBe(-1);
    expect(compareUpdateVersions('0.2.0-beta.1', '0.2.0')).toBe(-1);
    expect(compareUpdateVersions('0.2.0', '0.2.1')).toBe(-1);
    expect(compareUpdateVersions('v0.2.0', '0.2.0')).toBe(0);
    expect(compareUpdateVersions('0.10.0', '0.9.9')).toBe(1);
    expect(isPrereleaseVersion('0.2.0-alpha.2')).toBe(true);
    expect(isPrereleaseVersion('0.2.0')).toBe(false);
  });

  it('预发布当前版本接受预发布与正式版本，稳定版只接受正式版本', () => {
    const forAlpha = selectUpdateRelease(RELEASES, '0.2.0-alpha.2', 'windows', 'x64');
    expect(forAlpha).toMatchObject({
      version: '0.2.0',
      tagName: 'v0.2.0',
      prerelease: false,
      asset: { name: 'LanStock-0.2.0-windows-x64-portable.zip' }
    });
    // 更高版本 9.9.9 没有资产、0.2.1 是草稿，均应忽略
    const onlyAlpha = RELEASES.filter((r) => Number(String(r.tag_name).replace('v', '').split('.')[1]) === 2).filter(
      (r) => String(r.tag_name).includes('-')
    );
    expect(selectUpdateRelease(onlyAlpha, '0.2.0-alpha.2', 'android', 'universal')?.version).toBe('0.2.0-beta.1');
    expect(selectUpdateRelease(onlyAlpha, '0.1.3', 'android', 'universal')).toBeNull();
    expect(selectUpdateRelease(RELEASES, '0.1.3', 'android', 'universal')?.version).toBe('0.2.0');
    expect(selectUpdateRelease(RELEASES, '0.2.0', 'android', 'universal')).toBeNull();
    expect(selectUpdateRelease(RELEASES, '0.2.0-alpha.2', 'web', 'x64')).toBeNull();
  });

  it('按平台 / 架构选择资产，并生成 GitHub 官方与镜像下载源', () => {
    expect(selectUpdateRelease(RELEASES, '0.2.0-alpha.2', 'windows', 'arm64')?.asset?.name).toBe(
      'LanStock-0.2.0-windows-arm64-portable.zip'
    );
    expect(selectUpdateRelease(RELEASES, '0.2.0-alpha.2', 'linux', 'arm')?.asset?.name).toBe(
      'LanStock-0.2.0-linux-armv7l.tar.gz'
    );
    const androidUrl =
      'https://github.com/lantiosity/LanStock/releases/download/v0.2.0/LanStock-0.2.0-android-universal.apk';
    expect(selectUpdateRelease(RELEASES, '0.2.0-alpha.2', 'android', 'universal')?.asset).toEqual({
      name: 'LanStock-0.2.0-android-universal.apk',
      url: androidUrl,
      size: 12345,
      sha256: 'a'.repeat(64),
      packageKind: 'full',
      sources: [
        { id: 'github', label: 'GitHub 官方', url: androidUrl, kind: 'github' },
        ...expectedMirrorSources(androidUrl)
      ]
    });
    expect(selectUpdateRelease(RELEASES, '0.2.0-alpha.2', 'linux', 'riscv64')).toBeNull();
    // 非官方 GitHub 地址的资产不会被选中
    const badAsset = releaseFor('0.3.0', {
      assets: [
        {
          name: 'LanStock-0.3.0-android-universal.apk',
          size: 100,
          browser_download_url: 'https://evil.example/LanStock-0.3.0-android-universal.apk',
          digest: `sha256:${'c'.repeat(64)}`
        }
      ]
    });
    expect(selectUpdateRelease([badAsset], '0.2.0-alpha.2', 'android', 'universal')).toBeNull();
    // digest 缺失时仍可发现更新，但 sha256 为空，控制器下载前会拒绝
    const noDigestUrl =
      'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-android-universal.apk';
    const noDigest = releaseFor('0.3.0', {
      assets: [
        {
          name: 'LanStock-0.3.0-android-universal.apk',
          size: 100,
          browser_download_url: noDigestUrl
        }
      ]
    });
    const selected = selectUpdateRelease([noDigest], '0.2.0-alpha.2', 'android', 'universal');
    expect(selected?.asset?.sha256).toBe('');
    expect(selected?.asset?.sources?.map((source) => source.kind)).toEqual(['github', 'github-mirror', 'github-mirror', 'github-mirror']);
  });

  it('更新渠道按 Alpha / RC / Release 筛选候选版本，默认渠道由当前版本类型决定', () => {
    const alphaOnly = [
      releaseFor('0.3.0-alpha.1'),
      releaseFor('0.3.0-beta.1')
    ];
    const rcAndStable = [...alphaOnly, releaseFor('0.3.0-rc.1'), releaseFor('0.3.0')];
    expect(selectUpdateRelease(rcAndStable, '0.2.0', 'android', 'universal', undefined, 'release')?.version).toBe('0.3.0');
    expect(selectUpdateRelease(rcAndStable, '0.2.0', 'android', 'universal', undefined, 'rc')?.version).toBe('0.3.0');
    expect(selectUpdateRelease(rcAndStable, '0.2.0', 'android', 'universal', undefined, 'alpha')?.version).toBe('0.3.0');
    expect(selectUpdateRelease(alphaOnly, '0.2.0', 'android', 'universal', undefined, 'release')).toBeNull();
    expect(selectUpdateRelease(alphaOnly, '0.2.0', 'android', 'universal', undefined, 'rc')).toBeNull();
    expect(selectUpdateRelease(alphaOnly, '0.2.0', 'android', 'universal', undefined, 'alpha')?.version).toBe('0.3.0-beta.1');
    const rcOnly = [releaseFor('0.3.0-rc.1')];
    expect(selectUpdateRelease(rcOnly, '0.2.0', 'android', 'universal', undefined, 'release')).toBeNull();
    expect(selectUpdateRelease(rcOnly, '0.2.0', 'android', 'universal', undefined, 'rc')?.version).toBe('0.3.0-rc.1');
    expect(selectUpdateRelease(rcOnly, '0.2.0', 'android', 'universal', undefined, 'alpha')?.version).toBe('0.3.0-rc.1');

    expect(updateVersionChannel('0.2.0')).toBe('release');
    expect(updateVersionChannel('0.2.0-rc.1')).toBe('rc');
    expect(updateVersionChannel('0.2.0-alpha.1')).toBe('alpha');
    expect(updateVersionChannel('0.2.0-beta.1')).toBe('alpha');
    expect(updateVersionChannel('0.2.0', true)).toBe('alpha');
    expect(isUpdateAllowedForChannel('0.2.0-rc.1', true, 'release')).toBe(false);
    expect(isUpdateAllowedForChannel('0.2.0-rc.1', true, 'rc')).toBe(true);
    expect(isUpdateAllowedForChannel('0.2.0-alpha.1', true, 'rc')).toBe(false);
    expect(isUpdateAllowedForChannel('0.2.0-alpha.1', true, 'alpha')).toBe(true);
    expect(defaultUpdateChannelForVersion('0.2.0')).toBe('release');
    expect(defaultUpdateChannelForVersion('0.2.0-rc.1')).toBe('rc');
    expect(defaultUpdateChannelForVersion('0.2.0-alpha.1')).toBe('alpha');
    expect(defaultUpdateChannelForVersion('0.2.0-beta.1')).toBe('alpha');
    expect(isAppUpdateChannel('alpha')).toBe(true);
    expect(isAppUpdateChannel('gitee')).toBe(false);
  });

  it('解析 GitHub Link 分页头中的 rel="next"', () => {
    const next = 'https://api.github.com/repos/lantiosity/LanStock/releases?per_page=30&page=2';
    expect(
      parseNextLinkHeader(
        `<${next}>; rel="next", <https://api.github.com/repos/lantiosity/LanStock/releases?per_page=30&page=5>; rel="last"`
      )
    ).toBe(next);
    expect(parseNextLinkHeader(`<${next}>; rel=next`)).toBe(next);
    expect(parseNextLinkHeader(`<${next}>; rel="prev next"`)).toBe(next);
    expect(
      parseNextLinkHeader(
        `<https://api.github.com/repos/lantiosity/LanStock/releases?per_page=30&page=1>; rel="prev", <${next}>; rel="next"`
      )
    ).toBe(next);
    expect(parseNextLinkHeader(`<${next}>; rel="last"`)).toBeNull();
    expect(parseNextLinkHeader(`<${next}>; rel="prev"`)).toBeNull();
    expect(parseNextLinkHeader('')).toBeNull();
    expect(parseNextLinkHeader(null)).toBeNull();
    expect(parseNextLinkHeader('garbage')).toBeNull();
  });

  it('校验清单只取 GitHub 官方地址，SHA256SUMS.txt 解析支持常见格式', () => {
    const checksumName = 'SHA256SUMS.txt';
    const channels = {
      github: [releaseFor('0.3.0', { assets: [assetFor('0.3.0', checksumName)] })]
    };
    const checksumSources = findUpdateChecksumSources(channels, '0.3.0');
    expect(checksumSources).toEqual([
      {
        id: 'github',
        label: 'GitHub 官方',
        url: `https://github.com/lantiosity/LanStock/releases/download/v0.3.0/${checksumName}`,
        kind: 'github'
      }
    ]);
    const parser = parseSha256Sums(
      [
        '# comment',
        `${'1'.repeat(64)}  android/LanStock-0.3.0-android-universal.apk`,
        `${'2'.repeat(64)} *desktop/LanStock-0.3.0-windows-x64-portable.zip`,
        `not-a-digest  ignored.apk`
      ].join('\n')
    );
    expect(parser.get('LanStock-0.3.0-android-universal.apk')).toBe('1'.repeat(64));
    expect(parser.get('LanStock-0.3.0-windows-x64-portable.zip')).toBe('2'.repeat(64));
    expect(parser.size).toBe(2);
  });

  it('旧协议单地址按白名单还原来源，并过滤不受信任的 sources', () => {
    const officialUrl =
      'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-android-universal.apk';
    const legacy: AppUpdateAsset = { name: 'a.apk', url: officialUrl, size: 1, sha256: 'a'.repeat(64) };
    expect(getUpdateAssetSources(legacy)).toEqual([
      { id: 'github', label: 'GitHub 官方', url: officialUrl, kind: 'github' }
    ]);
    const mixed: AppUpdateAsset = {
      ...legacy,
      sources: [
        { id: 'evil', label: 'Evil', url: 'https://evil.example/a.apk', kind: 'github-mirror' },
        { id: 'foreign', label: 'Foreign', url: 'https://gitee.com/ytisoitnal/lanstock/releases/download/v0.3.0/a.apk', kind: 'github' },
        { id: 'dup', label: '重复', url: 'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/a.apk', kind: 'github' }
      ]
    };
    expect(getUpdateAssetSources(mixed)).toEqual([
      {
        id: 'dup',
        label: '重复',
        url: 'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/a.apk',
        kind: 'github'
      }
    ]);
    expect(getUpdateAssetSources({ ...legacy, url: 'https://evil.example/a.apk', sources: [] })).toEqual([]);
  });
});

describe('自动更新控制器：渠道归属与下载重试保护', () => {
  function makeAdapter(over: Partial<UpdateAdapter> = {}) {
    const download = vi.fn(
      async (
        _asset: AppUpdateAsset,
        _release: AppUpdateRelease,
        onProgress: (r: number, t: number) => void
      ) => {
        onProgress(100, 100);
      }
    );
    const install = vi.fn(async () => ({ message: '已打开系统安装程序，请按提示确认安装。' }));
    return { download, install, adapter: { installSupported: true, download, install, ...over } as UpdateAdapter };
  }

  it('Alpha 可用后切换 Release 检查失败（HTTP 503）：旧候选被清除且不能重试下载旧包', async () => {
    const { adapter, download } = makeAdapter();
    let checks = 0;
    const fetchImpl: UpdateFetchLike = async (url) => {
      if (url !== UPDATE_RELEASES_API_URL) return new Response('unexpected', { status: 404 });
      checks += 1;
      if (checks === 1) return new Response(JSON.stringify([releaseFor('0.3.0-alpha.1')]), { status: 200 });
      return new Response('upstream unavailable', { status: 503 });
    };
    const controller = createUpdateController({
      currentVersion: '0.2.0',
      platform: 'android',
      arch: 'universal',
      adapter,
      fetchImpl
    });

    const alpha = await controller.check('alpha');
    expect(alpha.phase).toBe('available');
    expect(alpha.update?.version).toBe('0.3.0-alpha.1');

    const failed = await controller.check('release');
    expect(failed.phase).toBe('error');
    expect(failed.update).toBeNull();
    expect(failed.error).toContain('HTTP 503');
    expect(failed.releaseSearchLimited).toBe(false);
    expect(controller.getStatus().update).toBeNull();

    // 检查失败后的 error 状态只允许重新检查当前渠道，绝不能拉起旧 Alpha 候选下载。
    const retried = await controller.download();
    expect(retried).toMatchObject({ phase: 'error', update: null });
    expect(download).not.toHaveBeenCalled();
  });

  it('已确认的 Alpha 候选下载失败后仍可直接重试下载', async () => {
    const attempts: string[] = [];
    const download = vi.fn(async (asset: AppUpdateAsset) => {
      attempts.push(asset.name);
      if (attempts.length === 1) throw new Error('网络中断，下载失败');
    });
    const adapter: UpdateAdapter = { installSupported: true, download, install: vi.fn(async () => undefined) };
    const fetchImpl: UpdateFetchLike = async (url) => {
      if (url !== UPDATE_RELEASES_API_URL) return new Response('unexpected', { status: 404 });
      return new Response(JSON.stringify([releaseFor('0.3.0-alpha.1')]), { status: 200 });
    };
    const controller = createUpdateController({
      currentVersion: '0.2.0',
      platform: 'android',
      arch: 'universal',
      adapter,
      fetchImpl
    });
    await controller.check('alpha');
    expect((await controller.download()).phase).toBe('downloading');
    await tick();
    expect(controller.getStatus()).toMatchObject({
      phase: 'error',
      message: '更新包下载失败',
      error: '网络中断，下载失败',
      update: { version: '0.3.0-alpha.1' }
    });

    const retry = await controller.download();
    expect(retry.phase).toBe('downloading');
    await tick();
    expect(controller.getStatus()).toMatchObject({ phase: 'ready', progress: 100, error: '' });
    expect(attempts).toEqual([
      'LanStock-0.3.0-alpha.1-android-universal.apk',
      'LanStock-0.3.0-alpha.1-android-universal.apk'
    ]);
  });

  it('下载失败后发起新的检查：检查开始即作废旧候选，检查失败后不能再重试旧包', async () => {
    let checks = 0;
    const download = vi.fn(async () => {
      throw new Error('网络中断，下载失败');
    });
    const adapter: UpdateAdapter = { installSupported: true, download, install: vi.fn(async () => undefined) };
    const fetchImpl: UpdateFetchLike = async (url) => {
      if (url !== UPDATE_RELEASES_API_URL) return new Response('unexpected', { status: 404 });
      checks += 1;
      if (checks === 1) return new Response(JSON.stringify([releaseFor('0.3.0-alpha.1')]), { status: 200 });
      return new Response('unavailable', { status: 503 });
    };
    const controller = createUpdateController({
      currentVersion: '0.2.0',
      platform: 'android',
      arch: 'universal',
      adapter,
      fetchImpl
    });
    await controller.check('alpha');
    await controller.download();
    await tick();
    expect(controller.getStatus()).toMatchObject({ phase: 'error', update: { version: '0.3.0-alpha.1' } });

    const failedCheck = await controller.check('alpha');
    expect(failedCheck).toMatchObject({ phase: 'error', update: null });
    const retry = await controller.download();
    expect(retry).toMatchObject({ phase: 'error', update: null });
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('渠道变化后正常检查按新渠道筛选，只有新渠道确认的候选会被下载', async () => {
    let githubPayload: Record<string, unknown>[] = [releaseFor('0.3.0-alpha.1')];
    const { adapter, download } = makeAdapter();
    const fetchImpl: UpdateFetchLike = async (url) => {
      if (url !== UPDATE_RELEASES_API_URL) return new Response('unexpected', { status: 404 });
      return new Response(JSON.stringify(githubPayload), { status: 200 });
    };
    const controller = createUpdateController({
      currentVersion: '0.2.0',
      platform: 'android',
      arch: 'universal',
      adapter,
      fetchImpl
    });

    const alpha = await controller.check('alpha');
    expect(alpha).toMatchObject({ phase: 'available', update: { version: '0.3.0-alpha.1' } });

    // 切到 Release 后，同一份列表里的 Alpha 版本不再被接受。
    const releaseUpToDate = await controller.check('release');
    expect(releaseUpToDate).toMatchObject({ phase: 'up-to-date', update: null });
    expect((await controller.download()).phase).toBe('up-to-date');
    expect(download).not.toHaveBeenCalled();

    githubPayload = [releaseFor('0.3.0-alpha.1'), releaseFor('0.3.0')];
    const stable = await controller.check('release');
    expect(stable).toMatchObject({
      phase: 'available',
      update: { version: '0.3.0', prerelease: false }
    });
    expect(stable.update?.asset?.name).toBe('LanStock-0.3.0-android-universal.apk');

    expect((await controller.download()).phase).toBe('downloading');
    await tick();
    expect(download).toHaveBeenCalledTimes(1);
    expect(download.mock.calls[0][0].name).toBe('LanStock-0.3.0-android-universal.apk');
    expect(controller.getStatus().phase).toBe('ready');
  });
});

describe('GitHub Releases 分页检查', () => {
  function pageUrl(page: number): string {
    return `https://api.github.com/repos/lantiosity/LanStock/releases?per_page=30&page=${page}`;
  }

  function releasesPage(payload: unknown[], nextUrl?: string): Response {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (nextUrl) headers.link = `<${nextUrl}>; rel="next"`;
    return new Response(JSON.stringify(payload), { status: 200, headers });
  }

  function makeAdapter() {
    const download = vi.fn(async () => undefined);
    const install = vi.fn(async () => undefined);
    return { download, install, adapter: { installSupported: true, download, install } as UpdateAdapter };
  }

  function makeController(
    adapter: UpdateAdapter,
    fetchImpl: UpdateFetchLike,
    over: {
      currentVersion?: string;
      platform?: 'windows' | 'android';
      arch?: string;
      timeoutMs?: number;
      metadataGraceMs?: number;
      maxReleasePages?: number;
    } = {}
  ) {
    return createUpdateController({
      currentVersion: over.currentVersion ?? '0.2.0-rc.2',
      platform: over.platform ?? 'android',
      arch: over.arch ?? 'universal',
      adapter,
      fetchImpl,
      ...(over.timeoutMs !== undefined ? { timeoutMs: over.timeoutMs } : {}),
      ...(over.metadataGraceMs !== undefined ? { metadataGraceMs: over.metadataGraceMs } : {}),
      ...(over.maxReleasePages !== undefined ? { maxReleasePages: over.maxReleasePages } : {})
    });
  }

  it('Release 渠道在首页 30 个较新 Alpha 不适用时，跟随 Link 读取第二页找到适用正式版', async () => {
    const alphaPage = Array.from({ length: 30 }, (_, index) => releaseFor(`0.4.0-alpha.${index + 1}`));
    const stablePage = [releaseFor('0.2.0')];
    const requests: string[] = [];
    const fetchImpl: UpdateFetchLike = async (url) => {
      requests.push(url);
      if (url === UPDATE_RELEASES_API_URL) return releasesPage(alphaPage, pageUrl(2));
      if (url === pageUrl(2)) return releasesPage(stablePage);
      return new Response('unexpected', { status: 404 });
    };
    const { adapter } = makeAdapter();
    const controller = makeController(adapter, fetchImpl, {
      currentVersion: '0.2.0-rc.2',
      platform: 'windows',
      arch: 'x64'
    });

    const checked = await controller.check('release');
    expect(requests).toEqual([UPDATE_RELEASES_API_URL, pageUrl(2)]);
    expect(checked).toMatchObject({
      phase: 'available',
      releaseSearchLimited: false,
      update: { version: '0.2.0', prerelease: false }
    });
    expect(checked.update?.asset?.name).toBe('LanStock-0.2.0-windows-x64-portable.zip');
  });

  it('首页已经找到可用版本时不再请求后续页', async () => {
    const requests: string[] = [];
    const fetchImpl: UpdateFetchLike = async (url) => {
      requests.push(url);
      if (url === UPDATE_RELEASES_API_URL) {
        return releasesPage([releaseFor('0.2.0'), releaseFor('0.4.0-alpha.1')], pageUrl(2));
      }
      return releasesPage([releaseFor('0.5.0')]);
    };
    const { adapter } = makeAdapter();
    const checked = await makeController(adapter, fetchImpl).check('release');
    expect(requests).toEqual([UPDATE_RELEASES_API_URL]);
    expect(checked).toMatchObject({ phase: 'available', update: { version: '0.2.0' } });
  });

  it('到达分页上限仍有下一页且未找到适用版本时，明确标记搜索范围有限而非已是最新', async () => {
    const requests: string[] = [];
    const fetchImpl: UpdateFetchLike = async (url) => {
      requests.push(url);
      const page = url === UPDATE_RELEASES_API_URL ? 1 : Number(new URL(url).searchParams.get('page'));
      return releasesPage([releaseFor(`0.4.0-alpha.${page}`)], pageUrl(page + 1));
    };
    const { adapter } = makeAdapter();
    const checked = await makeController(adapter, fetchImpl, { maxReleasePages: 2 }).check('release');
    expect(requests).toEqual([UPDATE_RELEASES_API_URL, pageUrl(2)]);
    expect(checked).toMatchObject({
      phase: 'up-to-date',
      update: null,
      releaseSearchLimited: true
    });
    expect(checked.message).toContain('搜索范围有限');
    expect(checked.message).not.toContain('当前已是最新版本');
  });

  it('读完全部分页且没有下一页时正常报告已是最新', async () => {
    const requests: string[] = [];
    const fetchImpl: UpdateFetchLike = async (url) => {
      requests.push(url);
      if (url === UPDATE_RELEASES_API_URL) return releasesPage([releaseFor('0.4.0-alpha.1')], pageUrl(2));
      return releasesPage([releaseFor('0.4.0-alpha.2')]);
    };
    const { adapter } = makeAdapter();
    const checked = await makeController(adapter, fetchImpl).check('release');
    expect(requests).toEqual([UPDATE_RELEASES_API_URL, pageUrl(2)]);
    expect(checked).toMatchObject({
      phase: 'up-to-date',
      update: null,
      releaseSearchLimited: false,
      message: '当前已是最新版本'
    });
  });

  it('分页请求超时后中止后续请求并返回超时错误', async () => {
    const requests: string[] = [];
    const fetchImpl: UpdateFetchLike = async (url, init) => {
      requests.push(url);
      if (url === UPDATE_RELEASES_API_URL) return releasesPage([releaseFor('0.4.0-alpha.1')], pageUrl(2));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true
        });
      });
    };
    const { adapter } = makeAdapter();
    const checked = await makeController(adapter, fetchImpl, { timeoutMs: 40, metadataGraceMs: 5 }).check('release');
    expect(requests).toEqual([UPDATE_RELEASES_API_URL, pageUrl(2)]);
    expect(checked.phase).toBe('error');
    expect(checked.update).toBeNull();
    expect(checked.error).toContain('超时');
  });

  it('后续页 HTTP 错误时检查失败且不保留旧候选', async () => {
    const fetchImpl: UpdateFetchLike = async (url) => {
      if (url === UPDATE_RELEASES_API_URL) return releasesPage([releaseFor('0.4.0-alpha.1')], pageUrl(2));
      return new Response('unavailable', { status: 503 });
    };
    const { adapter } = makeAdapter();
    const controller = makeController(adapter, fetchImpl);
    const first = await controller.check('alpha');
    expect(first).toMatchObject({ phase: 'available', update: { version: '0.4.0-alpha.1' } });

    const checked = await controller.check('release');
    expect(checked.phase).toBe('error');
    expect(checked.update).toBeNull();
    expect(checked.error).toContain('HTTP 503');
    expect((await controller.download()).update).toBeNull();
    expect((await controller.download()).phase).toBe('error');
  });

  it('不可信或成环的 Link 下一页不会被跟随，并标记搜索范围有限', async () => {
    const { adapter } = makeAdapter();
    const evilRequests: string[] = [];
    const evilFetch: UpdateFetchLike = async (url) => {
      evilRequests.push(url);
      return releasesPage([releaseFor('0.4.0-alpha.1')], 'https://evil.example/repos/lantiosity/LanStock/releases?page=2');
    };
    const evilChecked = await makeController(adapter, evilFetch).check('release');
    expect(evilRequests).toEqual([UPDATE_RELEASES_API_URL]);
    expect(evilChecked).toMatchObject({ phase: 'up-to-date', update: null, releaseSearchLimited: true });

    const loopRequests: string[] = [];
    const loopFetch: UpdateFetchLike = async (url) => {
      loopRequests.push(url);
      return releasesPage([releaseFor('0.4.0-alpha.1')], UPDATE_RELEASES_API_URL);
    };
    const loopChecked = await makeController(adapter, loopFetch).check('release');
    expect(loopRequests).toEqual([UPDATE_RELEASES_API_URL]);
    expect(loopChecked).toMatchObject({ phase: 'up-to-date', update: null, releaseSearchLimited: true });

    // 只允许同路径发行列表：指向其它 GitHub API 端点的下一页同样不会跟随。
    const crossEndpointRequests: string[] = [];
    const crossEndpointFetch: UpdateFetchLike = async (url) => {
      crossEndpointRequests.push(url);
      return releasesPage(
        [releaseFor('0.4.0-alpha.1')],
        'https://api.github.com/repos/lantiosity/LanStock/tags?page=2'
      );
    };
    const crossEndpointChecked = await makeController(adapter, crossEndpointFetch).check('release');
    expect(crossEndpointRequests).toEqual([UPDATE_RELEASES_API_URL]);
    expect(crossEndpointChecked).toMatchObject({
      phase: 'up-to-date',
      update: null,
      releaseSearchLimited: true
    });
  });

  it('跨页重复版本会合并资产，第二页的校验清单仍用于补全缺失摘要', async () => {
    const name = 'LanStock-0.2.0-android-universal.apk';
    const downloadUrl = `https://github.com/lantiosity/LanStock/releases/download/v0.2.0/${name}`;
    const checksumUrl = 'https://github.com/lantiosity/LanStock/releases/download/v0.2.0/SHA256SUMS.txt';

    // 同一版本出现在两页：第一页只有 Windows 资产，合并后第二页的 Android 资产可选。
    const mergeRequests: string[] = [];
    const mergeFetch: UpdateFetchLike = async (url) => {
      mergeRequests.push(url);
      if (url === UPDATE_RELEASES_API_URL) {
        return releasesPage(
          [releaseFor('0.2.0', { assets: [assetFor('0.2.0', 'LanStock-0.2.0-windows-x64-portable.zip')] })],
          pageUrl(2)
        );
      }
      return releasesPage([
        releaseFor('0.2.0', { assets: [assetFor('0.2.0', 'LanStock-0.2.0-android-universal.apk')] })
      ]);
    };
    const { adapter } = makeAdapter();
    const merged = await makeController(adapter, mergeFetch).check('release');
    expect(mergeRequests).toEqual([UPDATE_RELEASES_API_URL, pageUrl(2)]);
    expect(merged).toMatchObject({ phase: 'available', update: { version: '0.2.0' } });
    expect(merged.update?.asset?.name).toBe('LanStock-0.2.0-android-universal.apk');

    // 第二页的正式版缺少 digest，但附带 SHA256SUMS.txt；聚合后的载荷应能补全校验值。
    const alphaPage = Array.from({ length: 30 }, (_, index) => releaseFor(`0.4.0-alpha.${index + 1}`));
    const checksumRequests: string[] = [];
    const checksumFetch: UpdateFetchLike = async (url) => {
      checksumRequests.push(url);
      if (url === UPDATE_RELEASES_API_URL) return releasesPage(alphaPage, pageUrl(2));
      if (url === pageUrl(2)) {
        return releasesPage([
          releaseFor('0.2.0', {
            assets: [
              { name, size: 12345, browser_download_url: downloadUrl },
              assetFor('0.2.0', 'SHA256SUMS.txt')
            ]
          })
        ]);
      }
      if (url === checksumUrl) return new Response(`${'f'.repeat(64)}  android/${name}\n`, { status: 200 });
      return new Response('unexpected', { status: 404 });
    };
    const checked = await makeController(adapter, checksumFetch).check('release');
    expect(checksumRequests).toEqual([UPDATE_RELEASES_API_URL, pageUrl(2), checksumUrl]);
    expect(checked).toMatchObject({
      phase: 'available',
      update: { version: '0.2.0', asset: { name, sha256: 'f'.repeat(64) } }
    });
  });
});

describe('更新客户端：渠道候选与重试保护', () => {
  const alphaUpdate: AppUpdateRelease = {
    version: '0.3.0-alpha.1',
    tagName: 'v0.3.0-alpha.1',
    name: 'LanStock 0.3.0-alpha.1',
    notes: 'Alpha 测试版本',
    htmlUrl: 'https://github.com/lantiosity/LanStock/releases/tag/v0.3.0-alpha.1',
    publishedAt: '2026-12-30T00:00:00.000Z',
    prerelease: true,
    asset: {
      name: 'LanStock-0.3.0-alpha.1-windows-x64-portable.zip',
      url: 'https://github.com/lantiosity/LanStock/releases/download/v0.3.0-alpha.1/LanStock-0.3.0-alpha.1-windows-x64-portable.zip',
      size: 1024,
      sha256: 'a'.repeat(64)
    }
  };

  function statusFor(phase: AppUpdateStatus['phase'], over: Partial<AppUpdateStatus> = {}): AppUpdateStatus {
    return {
      platform: 'windows',
      currentVersion: '0.2.0-rc.2',
      supported: true,
      installSupported: true,
      phase,
      update: null,
      progress: 0,
      message: '',
      error: '',
      checkedAt: '2026-12-30T01:02:03.000Z',
      releaseSearchLimited: false,
      ...over
    };
  }

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' }
    });
  }

  beforeEach(() => {
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem('lanstock.update.channel.v1');
    } catch {
      // 本地存储不可用时忽略。
    }
    resetUpdateClientForTests();
  });

  afterEach(() => {
    resetUpdateClientForTests();
    vi.unstubAllGlobals();
  });

  it('切换 Release 后检查返回 HTTP 503：清除旧 Alpha 候选，不能重试下载', async () => {
    setUpdateChannel('alpha');
    const calls: string[] = [];
    let checkResponse = () =>
      jsonResponse(statusFor('available', { update: alphaUpdate, message: '发现新版本 v0.3.0-alpha.1' }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (url === '/api/update/check') return checkResponse();
      if (url === '/api/update/download') {
        return jsonResponse(statusFor('downloading', { update: alphaUpdate, progress: 10 }));
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const checked = await checkForUpdates();
    expect(checked).toMatchObject({ phase: 'available', update: { version: '0.3.0-alpha.1' } });
    expect(getUpdateClientState().status?.update?.version).toBe('0.3.0-alpha.1');

    setUpdateChannel('release');
    expect(getUpdateClientState().channel).toBe('release');
    expect(getUpdateClientState().status).toMatchObject({ phase: 'idle', update: null });

    checkResponse = () =>
      new Response(JSON.stringify({ error: { message: '更新服务暂时不可用' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' }
      });
    const failed = await checkForUpdates();
    expect(failed).toBeNull();
    expect(getUpdateClientState().status).toMatchObject({
      phase: 'error',
      update: null,
      releaseSearchLimited: false
    });
    expect(getUpdateClientState().status?.error).toContain('更新服务暂时不可用');
    expect(getUpdateClientState().error).toContain('更新服务暂时不可用');

    const retried = await downloadUpdate();
    expect(retried).toMatchObject({ phase: 'error', update: null });
    expect(calls.filter((call) => call.includes('/api/update/download'))).toHaveLength(0);

    // 之后只能重新检查当前渠道。
    const rechecked = await checkForUpdates();
    expect(rechecked).toBeNull();
    expect(getUpdateClientState().status).toMatchObject({ phase: 'error', update: null });
    expect(calls.filter((call) => call.includes('/api/update/check'))).toHaveLength(3);
  });

  it('检查失败时即使服务端返回旧候选（旧服务端行为），客户端也会丢弃并拒绝下载', async () => {
    setUpdateChannel('alpha');
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === '/api/update/check') {
        return jsonResponse(
          statusFor('error', {
            update: alphaUpdate,
            message: '检查更新失败',
            error: '检查更新失败（GitHub HTTP 503），请稍后重试'
          })
        );
      }
      return jsonResponse(statusFor('error', { update: alphaUpdate, error: '不应调用下载接口' }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const checked = await checkForUpdates();
    expect(checked).toMatchObject({ phase: 'error', update: null });
    expect(getUpdateClientState().status).toMatchObject({ phase: 'error', update: null });
    expect(calls).toEqual(['/api/update/check']);

    const retried = await downloadUpdate();
    expect(retried).toMatchObject({ phase: 'error', update: null });
    expect(calls).toEqual(['/api/update/check']);
  });

  it('已确认的 Alpha 候选下载失败后仍可重试，重试成功后进入就绪', async () => {
    setUpdateChannel('alpha');
    let downloadCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/update/check') {
        return jsonResponse(statusFor('available', { update: alphaUpdate, message: '发现新版本 v0.3.0-alpha.1' }));
      }
      if (url === '/api/update/download') {
        downloadCalls += 1;
        if (downloadCalls === 1) {
          return jsonResponse(
            statusFor('error', {
              update: alphaUpdate,
              message: '更新包下载失败',
              error: '网络中断，下载失败'
            })
          );
        }
        return jsonResponse(
          statusFor('ready', {
            update: alphaUpdate,
            progress: 100,
            message: '新版本 v0.3.0-alpha.1 已下载并通过校验'
          })
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await checkForUpdates();
    const failed = await downloadUpdate();
    expect(failed).toMatchObject({
      phase: 'error',
      update: { version: '0.3.0-alpha.1' },
      error: '网络中断，下载失败'
    });
    expect(getUpdateClientState().status?.update?.asset?.sha256).toBe('a'.repeat(64));

    const ready = await downloadUpdate();
    expect(ready).toMatchObject({ phase: 'ready', update: { version: '0.3.0-alpha.1' }, progress: 100 });
    expect(downloadCalls).toBe(2);
  });

  it('检查开始立即清除旧候选；检查期间切换渠道时旧渠道响应不会被当作当前渠道结果', async () => {
    setUpdateChannel('alpha');
    let checkCount = 0;
    let resolveCheck: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/update/check') {
        checkCount += 1;
        if (checkCount === 1) {
          return jsonResponse(statusFor('available', { update: alphaUpdate, message: '发现新版本 v0.3.0-alpha.1' }));
        }
        return new Promise<Response>((resolve) => {
          resolveCheck = resolve;
        });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = await checkForUpdates();
    expect(first?.phase).toBe('available');

    const pending = checkForUpdates();
    expect(getUpdateClientState().status).toMatchObject({ phase: 'checking', update: null });
    // 检查尚未返回时切换渠道：即使响应带回旧渠道的可用版本，也不能展示或下载。
    setUpdateChannel('release');
    resolveCheck?.(jsonResponse(statusFor('available', { update: alphaUpdate, message: '发现新版本 v0.3.0-alpha.1' })));
    const second = await pending;
    expect(second).toMatchObject({ phase: 'idle', update: null });
    expect(getUpdateClientState().status).toMatchObject({ phase: 'idle', update: null });
  });

  it('刷新状态时服务端旧渠道候选不会在 Release 渠道下显示，也不会触发下载', async () => {
    setUpdateChannel('release');
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === '/api/update/status') {
        return jsonResponse(statusFor('available', { update: alphaUpdate, message: '发现新版本 v0.3.0-alpha.1' }));
      }
      return jsonResponse(statusFor('downloading', { update: alphaUpdate }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const refreshed = await refreshUpdateStatus();
    expect(refreshed).toMatchObject({ phase: 'idle', update: null });
    expect(getUpdateClientState().status).toMatchObject({ phase: 'idle', update: null });

    const download = await downloadUpdate();
    expect(download?.update ?? null).toBeNull();
    expect(calls).toEqual(['/api/update/status']);
  });

  it('搜索范围有限的状态由客户端保留标记，下载入口被拒绝且仍可重新检查', async () => {
    setUpdateChannel('release');
    const limited = statusFor('up-to-date', {
      message: '搜索范围有限：已检查 GitHub 最近 5 页发行记录，仍有更早的发布未检查',
      releaseSearchLimited: true
    });
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === '/api/update/status') return jsonResponse(limited);
      if (url === '/api/update/check') return jsonResponse(limited);
      return jsonResponse(statusFor('downloading', { update: alphaUpdate }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const refreshed = await refreshUpdateStatus();
    expect(refreshed).toMatchObject({ phase: 'up-to-date', update: null, releaseSearchLimited: true });
    expect(getUpdateClientState().status?.releaseSearchLimited).toBe(true);

    const download = await downloadUpdate();
    expect(download?.update ?? null).toBeNull();
    expect(calls).toEqual(['/api/update/status']);

    const checked = await checkForUpdates();
    expect(checked).toMatchObject({ phase: 'up-to-date', update: null, releaseSearchLimited: true });
    expect(calls).toEqual(['/api/update/status', '/api/update/check']);
  });
});

describe('更新包格式与 OTA 优先级', () => {
  const version = '0.4.0';
  const electronVersion = '31.0.0';

  it('优先选择新完整包（Windows .zip / Linux .tar.xz），历史 .7z 仍可作为回退', () => {
    const windowsZip = `LanStock-${version}-windows-x64-portable.zip`;
    const windows7z = `LanStock-${version}-windows-x64-portable.7z`;
    const windows = selectUpdateRelease(
      [releaseFor(version, { assets: [assetFor(version, windowsZip), assetFor(version, windows7z)] })],
      '0.2.0-alpha.2',
      'windows',
      'x64'
    );
    expect(windows?.asset).toMatchObject({ name: windowsZip, packageKind: 'full' });

    const linuxGz = `LanStock-${version}-linux-arm64.tar.gz`;
    const linuxXz = `LanStock-${version}-linux-arm64.tar.xz`;
    const linux = selectUpdateRelease(
      [releaseFor(version, { assets: [assetFor(version, linuxGz), assetFor(version, linuxXz)] })],
      '0.2.0-alpha.2',
      'linux',
      'arm64'
    );
    expect(linux?.asset).toMatchObject({ name: linuxXz, packageKind: 'full' });

    // 发布中只有旧格式时继续兼容回退。
    const legacyWindows = selectUpdateRelease(
      [releaseFor(version, { assets: [assetFor(version, windows7z)] })],
      '0.2.0-alpha.2',
      'windows',
      'x64'
    );
    expect(legacyWindows?.asset).toMatchObject({ name: windows7z, packageKind: 'full' });
    const legacyLinux = selectUpdateRelease(
      [releaseFor(version, { assets: [assetFor(version, linuxGz)] })],
      '0.2.0-alpha.2',
      'linux',
      'arm64'
    );
    expect(legacyLinux?.asset).toMatchObject({ name: linuxGz, packageKind: 'full' });
  });

  it('electronVersion 匹配时 OTA 优先于完整包，即使完整包在资产列表中靠前', () => {
    const fullName = `LanStock-${version}-windows-x64-portable.7z`;
    const otaName = `LanStock-${version}-windows-x64-ota-electron${electronVersion}.tar.xz`;
    const assets = [assetFor(version, fullName), assetFor(version, otaName)];
    const release = releaseFor(version, { assets });

    const selected = selectUpdateRelease([release], '0.2.0-alpha.2', 'windows', 'x64', electronVersion);
    expect(selected?.asset).toMatchObject({ name: otaName, packageKind: 'ota' });
    expect(selected?.asset?.url).toContain(otaName);

    // 直接选择单 Release 的资产与合并通道入口都按同一优先级工作。
    expect(selectUpdateAsset(assets, 'windows', 'x64', electronVersion)).toMatchObject({
      name: otaName,
      packageKind: 'ota'
    });
    const merged = selectUpdateReleaseFromChannels(
      { github: [release] },
      '0.2.0-alpha.2',
      'windows',
      'x64',
      { electronVersion }
    );
    expect(merged?.asset).toMatchObject({ name: otaName, packageKind: 'ota' });
  });

  it('electronVersion 不匹配或未提供时回退到完整包', () => {
    const fullName = `LanStock-${version}-windows-x64-portable.7z`;
    const otaName = `LanStock-${version}-windows-x64-ota-electron${electronVersion}.tar.xz`;
    const release = releaseFor(version, { assets: [assetFor(version, otaName), assetFor(version, fullName)] });

    expect(selectUpdateRelease([release], '0.2.0-alpha.2', 'windows', 'x64')?.asset).toMatchObject({
      name: fullName,
      packageKind: 'full'
    });
    expect(selectUpdateRelease([release], '0.2.0-alpha.2', 'windows', 'x64', '30.5.1')?.asset).toMatchObject({
      name: fullName,
      packageKind: 'full'
    });
    // 仅有不匹配的 OTA 时不会把 OTA 当作完整包使用。
    const otaOnly = releaseFor(version, { assets: [assetFor(version, otaName)] });
    expect(selectUpdateRelease([otaOnly], '0.2.0-alpha.2', 'windows', 'x64', '30.5.1')).toBeNull();
    expect(selectUpdateRelease([otaOnly], '0.2.0-alpha.2', 'windows', 'x64')).toBeNull();
  });

  it('Linux Node arm 映射为 armv7l，并优先匹配 armv7l OTA', () => {
    const fullName = `LanStock-${version}-linux-armv7l.tar.xz`;
    const otaName = `LanStock-${version}-linux-armv7l-ota-electron${electronVersion}.tar.xz`;
    const release = releaseFor(version, { assets: [assetFor(version, fullName), assetFor(version, otaName)] });

    const ota = selectUpdateRelease([release], '0.2.0-alpha.2', 'linux', 'arm', electronVersion);
    expect(ota?.asset).toMatchObject({ name: otaName, packageKind: 'ota' });

    const full = selectUpdateRelease([release], '0.2.0-alpha.2', 'linux', 'arm', '30.5.1');
    expect(full?.asset).toMatchObject({ name: fullName, packageKind: 'full' });

    // 显式传入 armv7l 时行为一致。
    const rawAssets = releaseFor(version, { assets: [assetFor(version, otaName)] }).assets;
    expect(selectUpdateAsset(rawAssets, 'linux', 'armv7l', electronVersion)).toMatchObject({
      name: otaName,
      packageKind: 'ota'
    });
  });

  it('清洗 electronVersion：trim、去掉开头 v，非法值不生成 OTA 后缀', () => {
    const fullName = `LanStock-${version}-windows-x64-portable.7z`;
    const otaName = `LanStock-${version}-windows-x64-ota-electron${electronVersion}.tar.xz`;
    const assets = [assetFor(version, otaName), assetFor(version, fullName)];
    const release = releaseFor(version, { assets });

    expect(normalizeElectronVersion(' v31.0.0 ')).toBe('31.0.0');
    expect(normalizeElectronVersion('31.0.0-beta.1+build.2')).toBe('31.0.0-beta.1+build.2');
    expect(normalizeElectronVersion('')).toBe('');
    expect(normalizeElectronVersion('v')).toBe('');
    expect(normalizeElectronVersion('31.0.0 beta')).toBe('');
    expect(normalizeElectronVersion('31/0/0')).toBe('');
    expect(normalizeElectronVersion(undefined)).toBe('');

    // 带空白与前缀 v 的合法版本清洗后仍可匹配 OTA。
    expect(selectUpdateRelease([release], '0.2.0-alpha.2', 'windows', 'x64', ' v31.0.0 ')?.asset).toMatchObject({
      name: otaName,
      packageKind: 'ota'
    });
    for (const invalid of ['', '   ', 'v', '31.0.0 beta', '31/0/0', '31_0_0', '31.0.0;rm']) {
      expect(selectUpdateRelease([release], '0.2.0-alpha.2', 'windows', 'x64', invalid)?.asset).toMatchObject({
        name: fullName,
        packageKind: 'full'
      });
    }
    // 只有 OTA 资产时，非法 electronVersion 不会命中任何后缀。
    const otaOnly = releaseFor(version, { assets: [assetFor(version, otaName)] });
    expect(selectUpdateRelease([otaOnly], '0.2.0-alpha.2', 'windows', 'x64', 'bad version')).toBeNull();
  });

});

describe('下载源测速', () => {
  function source(id: string, url: string, kind: AppUpdateSource['kind'] = 'github-mirror'): AppUpdateSource {
    return { id, label: id, url, kind };
  }

  it('并发 Range 测速，按耗时排序；宽限期未返回来源排在确认失败之前并保留为回退', async () => {
    const sources = [
      source('slow', 'https://gh-proxy.com/slow/file'),
      source('fast', `https://github.com/lantiosity/LanStock/releases/download/v1/fast`),
      source('bad', 'https://gh-proxy.com/bad/file'),
      source('hung', 'https://gh-proxy.com/hung/file')
    ];
    const calls: Array<{ url: string; range?: string }> = [];
    const fetchImpl: UpdateFetchLike = vi.fn(async (url, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url, range: headers.get('range') ?? undefined });
      if (url.includes('bad')) return new Response('no', { status: 500 });
      if (url.includes('hung')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true }
          );
        });
      }
      // 拉开快慢源差距，避免并行测试负载下 5ms / 30ms 的调度抖动导致排序翻转。
      const delay = url.includes('fast') ? 5 : 80;
      await new Promise((resolve) => { setTimeout(resolve, delay); });
      return new Response(new Uint8Array(1024), { status: 206 });
    });
    const ordered = await probeUpdateSources(sources, fetchImpl, {
      expectedSize: 4096,
      sampleBytes: 1024,
      timeoutMs: 1000
    });
    // fast / slow 已确认可达；hung 只是宽限期结束时尚未返回（仍值得先尝试）；bad 已确认失败（排最后兜底）。
    expect(ordered.map((item) => item.id)).toEqual(['fast', 'slow', 'hung', 'bad']);
    expect(calls.map((call) => call.range)).toEqual([
      'bytes=0-1023',
      'bytes=0-1023',
      'bytes=0-1023',
      'bytes=0-1023'
    ]);
    // 单源无需发起探测请求
    const singleFetch = vi.fn<UpdateFetchLike>();
    await expect(probeUpdateSources([sources[0]], singleFetch)).resolves.toEqual([sources[0]]);
    expect(singleFetch).not.toHaveBeenCalled();
  });

  it('HEAD 模式仅测首字节延迟，不发送 Range 或读取正文', async () => {
    const sources = [
      source('slow', 'https://gh-proxy.com/slow/file'),
      source('fast', `https://github.com/lantiosity/LanStock/releases/download/v1/fast`)
    ];
    const calls: Array<{ method?: string; range?: string }> = [];
    const fetchImpl: UpdateFetchLike = vi.fn(async (url, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ method: init?.method, range: headers.get('range') ?? undefined });
      // HEAD 测速断言同样需要稳定的快慢差距，避免 CI 并行负载导致 5ms / 20ms 翻转。
      await new Promise((resolve) => { setTimeout(resolve, url.includes('fast') ? 5 : 100); });
      return new Response(null, { status: 200, headers: { 'content-length': '11854601' } });
    });
    const ordered = await probeUpdateSources(sources, fetchImpl, {
      method: 'HEAD',
      expectedSize: 11854601,
      timeoutMs: 1000
    });
    expect(ordered.map((item) => item.id)).toEqual(['fast', 'slow']);
    expect(calls).toEqual([
      { method: 'HEAD', range: undefined },
      { method: 'HEAD', range: undefined }
    ]);
  });
});

describe('更新源地址与发布链接校验', () => {
  const name = 'LanStock-0.3.0-android-universal.apk';
  const githubAsset = `https://github.com/lantiosity/LanStock/releases/download/v0.3.0/${name}`;
  const giteeAsset = `https://gitee.com/ytisoitnal/lanstock/releases/download/v0.3.0/${name}`;
  const mirrorPrefix = UPDATE_GITHUB_MIRROR_PREFIXES[0];

  it('合法 GitHub 与镜像地址通过校验，Gitee 更新地址被拒绝', () => {
    expect(isTrustedGithubAssetUrl(githubAsset)).toBe(true);
    expect(isTrustedUpdateSourceUrl(githubAsset)).toBe(true);
    expect(isTrustedUpdateSourceUrl(giteeAsset)).toBe(false);
    expect(isTrustedUpdateSourceUrl('https://gitee.com/ytisoitnal/lanstock/attach_files/123/download/a.apk')).toBe(false);
    for (const prefix of UPDATE_GITHUB_MIRROR_PREFIXES) {
      expect(isTrustedUpdateSourceUrl(`${prefix}${githubAsset}`)).toBe(true);
    }
  });

  it('拒绝路径穿越、编码绕过与反斜杠（官方资产与镜像内嵌官方地址）', () => {
    const githubTraversal = [
      'https://github.com/lantiosity/LanStock/releases/download/../../evil/releases/download/v0.3.0/a.apk',
      'https://github.com/lantiosity/LanStock/releases/download/%2e%2e/%2e%2e/evil/a.apk',
      'https://github.com/lantiosity/LanStock/releases/download/%2E%2E/%2E%2E/evil/a.apk',
      'https://github.com/lantiosity/LanStock/releases/download/%252e%252e/%252e%252e/evil/a.apk',
      'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/..%2f..%2fevil.apk',
      'https://github.com/lantiosity/LanStock/releases/download/v0.3.0%5c..%5c..%5cevil.apk',
      'https://github.com/lantiosity/LanStock/releases/download/%2e/file.apk',
      'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/../v0.3.0/evil.apk',
      'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/..\\..\\evil.apk'
    ];
    for (const url of githubTraversal) {
      expect(isTrustedGithubAssetUrl(url), url).toBe(false);
      expect(isTrustedUpdateSourceUrl(url), url).toBe(false);
      expect(isTrustedUpdateSourceUrl(`${mirrorPrefix}${url}`), `mirror:${url}`).toBe(false);
    }

  });

  it('拒绝非官方主机、非 https 协议、伪装镜像主机与缺少资产路径的地址', () => {
    const rejected = [
      `http://github.com/lantiosity/LanStock/releases/download/v0.3.0/${name}`,
      `https://evil.example/lantiosity/LanStock/releases/download/v0.3.0/${name}`,
      `https://github.com.evil.example/lantiosity/LanStock/releases/download/v0.3.0/${name}`,
      `https://github.com/other/repo/releases/download/v0.3.0/${name}`,
      `https://github.com/lantiosity/LanStock/releases/download/`,
      giteeAsset,
      `https://gitee.com/other/repo/releases/download/v0.3.0/${name}`,
      `${mirrorPrefix}https://github.com/other/repo/releases/download/v0.3.0/${name}`,
      `${mirrorPrefix}https://github.com.evil.example/lantiosity/LanStock/releases/download/v0.3.0/${name}`,
      `https://gh-proxy.com.evil.example/${githubAsset}`,
      `https://gh-proxy.com@evil.example/${githubAsset}`,
      `javascript:alert(1)`
    ];
    for (const url of rejected) {
      expect(isTrustedUpdateSourceUrl(url), url).toBe(false);
    }
  });

  it('恶意 browser_download_url 资产不会被选中，sources 中的穿越地址被过滤', () => {
    const evilAssets = [
      {
        name,
        size: 100,
        browser_download_url:
          'https://github.com/lantiosity/LanStock/releases/download/../../evil/releases/download/v0.3.0/a.apk',
        digest: `sha256:${'c'.repeat(64)}`
      },
      {
        name,
        size: 100,
        browser_download_url: 'https://github.com/lantiosity/LanStock/releases/download/%2e%2e/%2e%2e/evil/a.apk'
      }
    ];
    expect(
      selectUpdateRelease([releaseFor('0.3.0', { assets: evilAssets })], '0.2.0-alpha.2', 'android', 'universal')
    ).toBeNull();

    const mixed: AppUpdateAsset = {
      name,
      url: githubAsset,
      size: 100,
      sha256: 'a'.repeat(64),
      sources: [
        {
          id: 'traversal',
          label: 'Traversal',
          url: 'https://github.com/lantiosity/LanStock/releases/download/%2e%2e/%2e%2e/evil/a.apk',
          kind: 'github'
        },
        {
          id: 'mirror-traversal',
          label: 'Mirror traversal',
          url: `${mirrorPrefix}https://github.com/lantiosity/LanStock/releases/download/../../evil/a.apk`,
          kind: 'github-mirror'
        },
        { id: 'foreign', label: 'Foreign', url: giteeAsset, kind: 'github' }
      ]
    };
    expect(getUpdateAssetSources(mixed)).toEqual([
      { id: 'github', label: 'GitHub 官方', url: githubAsset, kind: 'github' }
    ]);
    expect(
      getUpdateAssetSources({ name, url: mixed.sources![0]!.url, size: 100, sha256: 'a'.repeat(64), sources: [] })
    ).toEqual([]);
  });

  it('发布链接 html_url 仅保留本仓库官方 GitHub 地址，其余回退到本仓库 tag 地址', () => {
    const githubTag = 'https://github.com/lantiosity/LanStock/releases/tag/v0.3.0';
    const githubHtml = (html_url: unknown): string | undefined => {
      const payload = releaseFor('0.3.0');
      payload.html_url = html_url;
      return selectUpdateRelease([payload], '0.2.0-alpha.2', 'android', 'universal')?.htmlUrl;
    };

    expect(githubHtml(githubTag)).toBe(githubTag);
    expect(githubHtml(` ${githubTag} `)).toBe(githubTag);
    for (const evil of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://evil.example/lantiosity/LanStock/releases/tag/v0.3.0',
      'https://github.com.evil.example/lantiosity/LanStock/releases/tag/v0.3.0',
      'https://github.com/other/repo/releases/tag/v0.3.0',
      'http://github.com/lantiosity/LanStock/releases/tag/v0.3.0',
      'https://gitee.com/ytisoitnal/lanstock/releases/tag/v0.3.0',
      '//github.com/lantiosity/LanStock/releases/tag/v0.3.0',
      undefined,
      null,
      42
    ]) {
      expect(githubHtml(evil), String(evil)).toBe(githubTag);
    }

  });
});

describe('自动更新控制器', () => {
  function makeAdapter(over: Partial<UpdateAdapter> = {}) {
    const download = vi.fn(
      async (
        _asset: AppUpdateAsset,
        _release: AppUpdateRelease,
        onProgress: (r: number, t: number) => void
      ) => {
        onProgress(50, 100);
        onProgress(100, 100);
      }
    );
    const install = vi.fn(async () => ({ message: '已打开系统安装程序，请按提示确认安装。' }));
    return { download, install, adapter: { installSupported: true, download, install, ...over } as UpdateAdapter };
  }

  function makeController(
    adapter: UpdateAdapter | null,
    fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
  ) {
    return createUpdateController({
      currentVersion: '0.2.0-alpha.2',
      platform: 'android',
      arch: 'universal',
      adapter,
      fetchImpl:
        fetchImpl ??
        (async () =>
          new Response(JSON.stringify([releaseFor('0.2.0')]), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })),
      now: () => new Date('2026-12-30T01:02:03.000Z')
    });
  }

  it('控制器传入 electronVersion 时检查更新优先选择匹配的 OTA 安装包', async () => {
    const { adapter } = makeAdapter();
    const version = '0.3.0';
    const otaName = `LanStock-${version}-windows-x64-ota-electron31.0.0.tar.xz`;
    const fullName = `LanStock-${version}-windows-x64-portable.7z`;
    const fetchImpl: UpdateFetchLike = async (url) => {
      if (url === UPDATE_RELEASES_API_URL) {
        return new Response(
          JSON.stringify([
            releaseFor(version, {
              // 完整包排在前面，验证控制器仍按后缀优先级选择 OTA。
              assets: [assetFor(version, fullName), assetFor(version, otaName)]
            })
          ]),
          { status: 200 }
        );
      }
      return new Response('unexpected', { status: 404 });
    };
    const controller = createUpdateController({
      currentVersion: '0.2.0-alpha.2',
      platform: 'windows',
      arch: 'x64',
      electronVersion: '31.0.0',
      adapter,
      fetchImpl
    });
    const checked = await controller.check();
    expect(checked.phase).toBe('available');
    expect(checked.update?.asset).toMatchObject({ name: otaName, packageKind: 'ota' });
  });

  it('检查更新 → 下载进度 → 就绪 → 安装的完整状态流转', async () => {
    const { adapter, download, install } = makeAdapter();
    const controller = makeController(adapter);
    expect(controller.getStatus()).toMatchObject({
      platform: 'android',
      currentVersion: '0.2.0-alpha.2',
      supported: true,
      installSupported: true,
      phase: 'idle'
    });

    const checked = await controller.check();
    expect(checked).toMatchObject({
      phase: 'available',
      checkedAt: '2026-12-30T01:02:03.000Z',
      update: { version: '0.2.0', asset: { name: 'LanStock-0.2.0-android-universal.apk' } }
    });
    expect(checked.update?.asset?.sources?.map((source) => source.kind)).toEqual([
      'github',
      'github-mirror',
      'github-mirror',
      'github-mirror'
    ]);

    const downloading = await controller.download();
    expect(downloading.phase).toBe('downloading');
    await tick();
    expect(download).toHaveBeenCalledTimes(1);
    expect(controller.getStatus()).toMatchObject({ phase: 'ready', progress: 100 });
    expect(controller.getStatus().message).toContain('已下载并通过校验');

    const installed = await controller.install();
    expect(install).toHaveBeenCalledTimes(1);
    expect(installed.phase).toBe('ready');
    expect(installed.message).toContain('系统安装程序');
  });

  it('下载期间上传进度并忽略重复检查；适配器失败进入 error 状态', async () => {
    let rejectDownload!: (error: Error) => void;
    let report!: (received: number, total: number) => void;
    const download = vi.fn(
      (_asset: AppUpdateAsset, _release: AppUpdateRelease, onProgress: (r: number, t: number) => void) => {
        report = onProgress;
        return new Promise<void>((_resolve, reject) => {
          rejectDownload = reject;
        });
      }
    );
    const adapter = { installSupported: true, download, install: vi.fn() } as UpdateAdapter;
    const controller = makeController(adapter);
    await controller.check();
    await controller.download();
    report(25, 100);
    expect(controller.getStatus().progress).toBe(25);
    // 下载中再次检查 / 下载被忽略
    expect((await controller.check()).phase).toBe('downloading');
    expect((await controller.download()).phase).toBe('downloading');
    rejectDownload(new Error('更新包校验失败（SHA-256 不匹配），已删除下载文件'));
    await tick();
    expect(controller.getStatus()).toMatchObject({
      phase: 'error',
      progress: 0,
      error: '更新包校验失败（SHA-256 不匹配），已删除下载文件'
    });
  });

  it('下载失败进入 error 后可直接重试下载，无需重新检查更新；重试会生成新的中止信号', async () => {
    const attempts: AbortSignal[] = [];
    let call = 0;
    const download = vi.fn(
      async (
        _asset: AppUpdateAsset,
        _release: AppUpdateRelease,
        onProgress: (received: number, total: number) => void,
        signal: AbortSignal
      ) => {
        call += 1;
        attempts.push(signal);
        if (call === 1) throw new Error('网络中断，下载失败');
        onProgress(50, 100);
        onProgress(100, 100);
      }
    );
    const install = vi.fn(async () => ({ message: '已打开系统安装程序，请按提示确认安装。' }));
    const adapter: UpdateAdapter = { installSupported: true, download, install };
    const controller = makeController(adapter);

    await controller.check();
    expect((await controller.download()).phase).toBe('downloading');
    await tick();
    expect(controller.getStatus()).toMatchObject({
      phase: 'error',
      progress: 0,
      message: '更新包下载失败',
      error: '网络中断，下载失败'
    });
    // error 状态仍保留 update / asset，可直接重试（check 调用次数保持为 1）。
    expect(controller.getStatus().update?.asset?.sha256).toBe('a'.repeat(64));

    const retry = await controller.download();
    expect(retry.phase).toBe('downloading');
    expect(retry.error).toBe('');
    expect(retry.message).toContain('正在下载 v0.2.0');
    await tick();
    expect(controller.getStatus()).toMatchObject({ phase: 'ready', progress: 100, error: '' });
    expect(download).toHaveBeenCalledTimes(2);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).not.toBe(attempts[1]);
    expect(attempts[0]!.aborted).toBe(true);
    expect(attempts[1]!.aborted).toBe(false);

    // 已就绪状态下再次 download 不会重新开始下载（ready 守卫保留）。
    expect((await controller.download()).phase).toBe('ready');
    expect(download).toHaveBeenCalledTimes(2);
  });

  it('error 状态下没有可用 update / 校验值时不会启动下载', async () => {
    const download = vi.fn(async () => undefined);
    const adapter: UpdateAdapter = { installSupported: true, download, install: vi.fn() };
    // 检查失败（无 update）后 download 保持 error，不触发适配器。
    const noUpdate = makeController(adapter, async () => new Response('forbidden', { status: 403 }));
    await noUpdate.check();
    expect((await noUpdate.download()).phase).toBe('error');
    expect(download).not.toHaveBeenCalled();

    // 缺少 SHA-256 时即使处于 error 也仍拒绝下载。
    const payload = releaseFor('0.2.1', {
      assets: [
        {
          name: 'LanStock-0.2.1-android-universal.apk',
          size: 100,
          browser_download_url:
            'https://github.com/lantiosity/LanStock/releases/download/v0.2.1/LanStock-0.2.1-android-universal.apk'
        }
      ]
    });
    const noDigest = makeController(adapter, async () => new Response(JSON.stringify([payload]), { status: 200 }));
    await noDigest.check();
    expect((await noDigest.download()).error).toContain('缺少 SHA-256 校验值');
    const afterFailure = await noDigest.download();
    expect(afterFailure.phase).toBe('error');
    expect(afterFailure.error).toContain('缺少 SHA-256 校验值');
    expect(download).not.toHaveBeenCalled();
  });

  it('无更新、HTTP 错误、网络异常与缺少校验值均给出明确状态', async () => {
    const { adapter } = makeAdapter();
    const upToDate = await makeController(
      adapter,
      async () => new Response(JSON.stringify([releaseFor('0.2.0-alpha.2')]), { status: 200 })
    ).check();
    expect(upToDate).toMatchObject({ phase: 'up-to-date', update: null, message: '当前已是最新版本' });

    const limited = await makeController(
      adapter,
      async () => new Response('rate limited', { status: 403 })
    ).check();
    expect(limited.phase).toBe('error');
    expect(limited.error).toContain('请求过于频繁');

    const network = await makeController(adapter, async () => {
      throw new TypeError('fetch failed');
    }).check();
    expect(network.phase).toBe('error');
    expect(network.error).toContain('无法连接更新服务器');

    const badJson = await makeController(adapter, async () => new Response('not json', { status: 200 })).check();
    expect(badJson.phase).toBe('error');
    expect(badJson.error).toContain('无法识别的数据');

    const releaseWithNoDigest = release({ asset: { ...release().asset!, sha256: '' } });
    const noDigest = createUpdateController({
      currentVersion: '0.2.0-alpha.2',
      platform: 'android',
      arch: 'universal',
      adapter,
      fetchImpl: async () =>
        new Response(
          JSON.stringify([
            releaseFor('0.2.1', {
              assets: [
                {
                  name: releaseWithNoDigest.asset!.name,
                  size: 100,
                  browser_download_url: releaseWithNoDigest.asset!.url
                }
              ]
            })
          ]),
          { status: 200 }
        )
    });
    await noDigest.check();
    const result = await noDigest.download();
    expect(result.phase).toBe('error');
    expect(result.error).toContain('缺少 SHA-256 校验值');
  });

  it('仅读取 GitHub 官方元数据，并在缺少摘要时读取官方 SHA256SUMS.txt 补全', async () => {
    const name = 'LanStock-0.3.0-android-universal.apk';
    const downloadUrl = `https://github.com/lantiosity/LanStock/releases/download/v0.3.0/${name}`;
    const checksumUrl = 'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/SHA256SUMS.txt';
    const payload = releaseFor('0.3.0', {
      assets: [
        { name, size: 12345, browser_download_url: downloadUrl },
        assetFor('0.3.0', 'SHA256SUMS.txt')
      ]
    });
    const requests: string[] = [];
    const fetchImpl: UpdateFetchLike = async (url) => {
      requests.push(url);
      if (url === UPDATE_RELEASES_API_URL) return new Response(JSON.stringify([payload]), { status: 200 });
      if (url === checksumUrl) return new Response(`${'e'.repeat(64)}  android/${name}\n`, { status: 200 });
      return new Response('unexpected', { status: 404 });
    };
    const { adapter } = makeAdapter();
    const checked = await createUpdateController({
      currentVersion: '0.2.0-alpha.2',
      platform: 'android',
      arch: 'universal',
      adapter,
      fetchImpl,
      now: () => new Date('2026-12-30T01:02:03.000Z')
    }).check();
    expect(requests).toEqual([UPDATE_RELEASES_API_URL, checksumUrl]);
    expect(checked.phase).toBe('available');
    expect(checked.update?.asset).toMatchObject({
      name,
      size: 12345,
      sha256: 'e'.repeat(64),
      sources: [
        { id: 'github', label: 'GitHub 官方', url: downloadUrl, kind: 'github' },
        ...expectedMirrorSources(downloadUrl)
      ]
    });
  });

  it('控制器按 Alpha / RC / Release 渠道筛选候选版本', async () => {
    const { adapter } = makeAdapter();
    const checkWith = (payload: Record<string, unknown>[], channel: 'alpha' | 'rc' | 'release') =>
      createUpdateController({
        currentVersion: '0.2.0',
        platform: 'android',
        arch: 'universal',
        adapter,
        fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200 })
      }).check(channel);
    const alphaOnly = [releaseFor('0.3.0-alpha.1'), releaseFor('0.3.0-beta.1')];
    expect((await checkWith(alphaOnly, 'release')).phase).toBe('up-to-date');
    expect((await checkWith(alphaOnly, 'rc')).phase).toBe('up-to-date');
    expect((await checkWith(alphaOnly, 'alpha')).update?.version).toBe('0.3.0-beta.1');
    const rcOnly = [releaseFor('0.3.0-rc.1')];
    expect((await checkWith(rcOnly, 'release')).phase).toBe('up-to-date');
    expect((await checkWith(rcOnly, 'rc')).update?.version).toBe('0.3.0-rc.1');
    const all = [...alphaOnly, ...rcOnly, releaseFor('0.3.0')];
    expect((await checkWith(all, 'release')).update?.version).toBe('0.3.0');
    expect((await checkWith(all, 'rc')).update?.version).toBe('0.3.0');
    expect((await checkWith(all, 'alpha')).update?.version).toBe('0.3.0');
  });

  it('GitHub 元数据长时间无响应时返回超时错误', async () => {
    const { adapter } = makeAdapter();
    const alwaysHang: UpdateFetchLike = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true }
        );
      });
    const timedOut = await createUpdateController({
      currentVersion: '0.2.0-alpha.2',
      platform: 'android',
      arch: 'universal',
      adapter,
      fetchImpl: alwaysHang,
      timeoutMs: 20,
      metadataGraceMs: 5
    }).check();
    expect(timedOut.phase).toBe('error');
    expect(timedOut.error).toContain('超时');
  });
  it('Web 运行形态不支持应用内更新且不访问更新源', async () => {
    const fetchImpl = vi.fn();
    const controller = createUpdateController({
      currentVersion: '0.2.0-alpha.2',
      platform: 'web',
      arch: '',
      adapter: null,
      fetchImpl
    });
    expect(controller.getStatus()).toMatchObject({
      platform: 'web',
      supported: false,
      installSupported: false,
      phase: 'idle'
    });
    const checked = await controller.check();
    expect(checked.supported).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
