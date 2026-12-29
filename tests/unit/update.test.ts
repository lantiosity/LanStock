import { describe, expect, it, vi } from 'vitest';
import type { AppUpdateAsset, AppUpdateRelease, AppUpdateSource } from '@shared/contracts';
import {
  UPDATE_GITHUB_MIRROR_PREFIXES,
  UPDATE_GITEE_DOWNLOAD_PREFIX,
  UPDATE_GITEE_RELEASES_API_URL,
  UPDATE_RELEASES_API_URL,
  compareUpdateVersions,
  findUpdateChecksumSources,
  getUpdateAssetSources,
  isTrustedGiteeAssetUrl,
  isTrustedGithubAssetUrl,
  isPrereleaseVersion,
  isTrustedUpdateSourceUrl,
  normalizeElectronVersion,
  parseSha256Sums,
  parseUpdateVersion,
  probeUpdateSources,
  selectUpdateAsset,
  selectUpdateRelease,
  selectUpdateReleaseFromChannels
} from '../../shared/update';
import { createUpdateController, type UpdateAdapter, type UpdateFetchLike } from '../../server/update';

function assetFor(version: string, name: string, sha = 'a'.repeat(64)): Record<string, unknown> {
  return {
    name,
    size: 12345,
    browser_download_url: `https://github.com/lantiosity/LanStock/releases/download/v${version}/${name}`,
    digest: `sha256:${sha}`
  };
}

function giteeAssetFor(
  version: string,
  name: string,
  over: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    name,
    browser_download_url: `${UPDATE_GITEE_DOWNLOAD_PREFIX}v${version}/${name}`,
    ...over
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

function giteeReleaseFor(
  version: string,
  over: { assets?: Record<string, unknown>[]; notes?: string; prerelease?: boolean } = {}
): Record<string, unknown> {
  const assets = over.assets ?? [giteeAssetFor(version, `LanStock-${version}-android-universal.apk`)];
  return {
    tag_name: `v${version}`,
    name: `LanStock ${version}`,
    body: over.notes ?? `Gitee release ${version}`,
    created_at: '2026-12-30T00:00:00Z',
    prerelease: over.prerelease ?? false,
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
  await new Promise((resolve) => setTimeout(resolve, 0));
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

  it('合并 GitHub 与 Gitee 同版本资产：保留两端下载源并使用 GitHub 摘要与元数据', () => {
    const name = 'LanStock-0.3.0-android-universal.apk';
    const githubUrl = `https://github.com/lantiosity/LanStock/releases/download/v0.3.0/${name}`;
    const giteeUrl = `${UPDATE_GITEE_DOWNLOAD_PREFIX}v0.3.0/${name}`;
    const merged = selectUpdateReleaseFromChannels(
      { github: [releaseFor('0.3.0')], gitee: [giteeReleaseFor('0.3.0')] },
      '0.2.0-alpha.2',
      'android',
      'universal'
    );
    expect(merged).toMatchObject({
      version: '0.3.0',
      notes: 'Release 0.3.0',
      htmlUrl: 'https://github.com/lantiosity/LanStock/releases/tag/v0.3.0'
    });
    expect(merged?.asset).toEqual({
      name,
      url: githubUrl,
      size: 12345,
      sha256: 'a'.repeat(64),
      packageKind: 'full',
      sources: [
        { id: 'gitee', label: 'Gitee', url: giteeUrl, kind: 'gitee' },
        { id: 'github', label: 'GitHub 官方', url: githubUrl, kind: 'github' },
        ...expectedMirrorSources(githubUrl)
      ]
    });
  });

  it('仅 Gitee 发布的版本可使用 Gitee 来源与校验摘要，拒绝非官方 Gitee 地址', () => {
    const name = 'LanStock-0.3.0-android-universal.apk';
    const giteeUrl = `${UPDATE_GITEE_DOWNLOAD_PREFIX}v0.3.0/${name}`;
    const onlyGitee = selectUpdateReleaseFromChannels(
      { gitee: [giteeReleaseFor('0.3.0', { assets: [giteeAssetFor('0.3.0', name, { digest: `sha256:${'d'.repeat(64)}`, size: 88 })] })] },
      '0.2.0-alpha.2',
      'android',
      'universal'
    );
    expect(onlyGitee).toMatchObject({
      version: '0.3.0',
      htmlUrl: 'https://gitee.com/ytisoitnal/lanstock/releases/tag/v0.3.0',
      asset: {
        name,
        url: giteeUrl,
        size: 88,
        sha256: 'd'.repeat(64),
        sources: [{ id: 'gitee', label: 'Gitee', url: giteeUrl, kind: 'gitee' }]
      }
    });
    const evilGitee = giteeReleaseFor('0.3.0', {
      assets: [
        {
          name,
          browser_download_url: `https://evil.example/ytisoitnal/lanstock/releases/download/v0.3.0/${name}`
        }
      ]
    });
    expect(selectUpdateReleaseFromChannels({ gitee: [evilGitee] }, '0.2.0-alpha.2', 'android', 'universal')).toBeNull();
  });

  it('两端摘要或大小冲突时丢弃不一致的 Gitee 来源；两端校验清单仅取官方地址', () => {
    const name = 'LanStock-0.3.0-android-universal.apk';
    const giteeWrongDigest = giteeReleaseFor('0.3.0', {
      assets: [giteeAssetFor('0.3.0', name, { digest: `sha256:${'f'.repeat(64)}` })]
    });
    const merged = selectUpdateReleaseFromChannels(
      { github: [releaseFor('0.3.0')], gitee: [giteeWrongDigest] },
      '0.2.0-alpha.2',
      'android',
      'universal'
    );
    expect(merged?.asset?.sha256).toBe('a'.repeat(64));
    expect(merged?.asset?.sources?.some((source) => source.kind === 'gitee')).toBe(false);
    const giteeWrongSize = giteeReleaseFor('0.3.0', {
      assets: [giteeAssetFor('0.3.0', name, { size: 999 })]
    });
    const bySize = selectUpdateReleaseFromChannels(
      { github: [releaseFor('0.3.0')], gitee: [giteeWrongSize] },
      '0.2.0-alpha.2',
      'android',
      'universal'
    );
    expect(bySize?.asset?.sources?.some((source) => source.kind === 'gitee')).toBe(false);

    const checksumName = 'SHA256SUMS.txt';
    const channels = {
      github: [releaseFor('0.3.0', { assets: [assetFor('0.3.0', checksumName)] })],
      gitee: [giteeReleaseFor('0.3.0', { assets: [giteeAssetFor('0.3.0', checksumName)] })]
    };
    const checksumSources = findUpdateChecksumSources(channels, '0.3.0');
    expect(checksumSources).toEqual([
      {
        id: 'gitee',
        label: 'Gitee',
        url: `${UPDATE_GITEE_DOWNLOAD_PREFIX}v0.3.0/${checksumName}`,
        kind: 'gitee'
      },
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
    const giteeUrl = `${UPDATE_GITEE_DOWNLOAD_PREFIX}v0.3.0/a.apk`;
    const mixed: AppUpdateAsset = {
      ...legacy,
      sources: [
        { id: 'evil', label: 'Evil', url: 'https://evil.example/a.apk', kind: 'github-mirror' },
        { id: 'gitee', label: 'Gitee', url: giteeUrl, kind: 'gitee' },
        { id: 'dup', label: '重复', url: giteeUrl, kind: 'gitee' }
      ]
    };
    expect(getUpdateAssetSources(mixed)).toEqual([
      { id: 'gitee', label: 'Gitee', url: giteeUrl, kind: 'gitee' }
    ]);
    expect(getUpdateAssetSources({ ...legacy, url: 'https://evil.example/a.apk', sources: [] })).toEqual([]);
  });
});

describe('更新包格式与 OTA 优先级', () => {
  const version = '0.4.0';
  const electronVersion = '31.0.0';

  it('优先选择新完整包（Windows .7z / Linux .tar.xz），旧格式仍可作为回退', () => {
    const windowsZip = `LanStock-${version}-windows-x64-portable.zip`;
    const windows7z = `LanStock-${version}-windows-x64-portable.7z`;
    const windows = selectUpdateRelease(
      [releaseFor(version, { assets: [assetFor(version, windowsZip), assetFor(version, windows7z)] })],
      '0.2.0-alpha.2',
      'windows',
      'x64'
    );
    expect(windows?.asset).toMatchObject({ name: windows7z, packageKind: 'full' });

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
      [releaseFor(version, { assets: [assetFor(version, windowsZip)] })],
      '0.2.0-alpha.2',
      'windows',
      'x64'
    );
    expect(legacyWindows?.asset).toMatchObject({ name: windowsZip, packageKind: 'full' });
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

  it('合并 GitHub 与 Gitee 同版本 OTA 资产时保留两端来源与 ota 类型', () => {
    const otaName = `LanStock-${version}-linux-armv7l-ota-electron${electronVersion}.tar.xz`;
    const fullName = `LanStock-${version}-linux-armv7l.tar.xz`;
    const githubRelease = releaseFor(version, {
      assets: [assetFor(version, fullName), assetFor(version, otaName)]
    });
    const giteeRelease = giteeReleaseFor(version, {
      assets: [
        giteeAssetFor(version, fullName),
        giteeAssetFor(version, otaName, { digest: `sha256:${'a'.repeat(64)}`, size: 12345 })
      ]
    });
    const merged = selectUpdateReleaseFromChannels(
      { github: [githubRelease], gitee: [giteeRelease] },
      '0.2.0-alpha.2',
      'linux',
      'arm',
      { electronVersion }
    );
    expect(merged?.asset).toMatchObject({
      name: otaName,
      packageKind: 'ota',
      size: 12345,
      sha256: 'a'.repeat(64)
    });
    expect(merged?.asset?.sources?.map((source) => source.kind)).toEqual([
      'gitee',
      'github',
      'github-mirror',
      'github-mirror',
      'github-mirror'
    ]);
    expect(merged?.asset?.sources?.[0]?.url).toBe(`${UPDATE_GITEE_DOWNLOAD_PREFIX}v${version}/${otaName}`);
  });
});

describe('下载源测速', () => {
  function source(id: string, url: string, kind: AppUpdateSource['kind'] = 'github-mirror'): AppUpdateSource {
    return { id, label: id, url, kind };
  }

  it('并发 Range 测速，按耗时排序；宽限期未返回来源排在确认失败之前并保留为回退', async () => {
    const sources = [
      source('slow', 'https://slow.example/file'),
      source('fast', 'https://fast.example/file', 'github'),
      source('bad', 'https://bad.example/file', 'gitee'),
      source('hung', 'https://hung.example/file')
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
      await new Promise((resolve) => setTimeout(resolve, delay));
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
      source('slow', 'https://slow.example/file', 'gitee'),
      source('fast', 'https://fast.example/file', 'github')
    ];
    const calls: Array<{ method?: string; range?: string }> = [];
    const fetchImpl: UpdateFetchLike = vi.fn(async (url, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ method: init?.method, range: headers.get('range') ?? undefined });
      // HEAD 测速断言同样需要稳定的快慢差距，避免 CI 并行负载导致 5ms / 20ms 翻转。
      await new Promise((resolve) => setTimeout(resolve, url.includes('fast') ? 5 : 100));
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
  const giteeAsset = `${UPDATE_GITEE_DOWNLOAD_PREFIX}v0.3.0/${name}`;
  const mirrorPrefix = UPDATE_GITHUB_MIRROR_PREFIXES[0];

  it('合法 GitHub / Gitee / 镜像地址继续通过校验', () => {
    expect(isTrustedGithubAssetUrl(githubAsset)).toBe(true);
    expect(isTrustedGiteeAssetUrl(giteeAsset)).toBe(true);
    expect(isTrustedUpdateSourceUrl(githubAsset)).toBe(true);
    expect(isTrustedUpdateSourceUrl(giteeAsset)).toBe(true);
    for (const prefix of UPDATE_GITHUB_MIRROR_PREFIXES) {
      expect(isTrustedUpdateSourceUrl(`${prefix}${githubAsset}`)).toBe(true);
    }
    // Gitee 附件地址（attach_files）仍被接受。
    expect(isTrustedGiteeAssetUrl('https://gitee.com/ytisoitnal/lanstock/attach_files/123/download/a.apk')).toBe(true);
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

    const giteeTraversal = [
      'https://gitee.com/ytisoitnal/lanstock/releases/download/../../evil/a.apk',
      'https://gitee.com/ytisoitnal/lanstock/releases/download/%2e%2e/%2e%2e/evil/a.apk',
      'https://gitee.com/ytisoitnal/lanstock/releases/download/%252e%252e/evil/a.apk',
      'https://gitee.com/ytisoitnal/lanstock/attach_files/%2e%2e/%2e%2e/evil/a.apk',
      'https://gitee.com/ytisoitnal/lanstock/attach_files/..%5c..%5cevil.apk',
      'https://gitee.com/ytisoitnal/lanstock/releases/download/v0.3.0/..\\..\\evil.apk'
    ];
    for (const url of giteeTraversal) {
      expect(isTrustedGiteeAssetUrl(url), url).toBe(false);
      expect(isTrustedUpdateSourceUrl(url), url).toBe(false);
    }
  });

  it('拒绝非官方主机、非 https 协议、伪装镜像主机与缺少资产路径的地址', () => {
    const rejected = [
      `http://github.com/lantiosity/LanStock/releases/download/v0.3.0/${name}`,
      `https://evil.example/lantiosity/LanStock/releases/download/v0.3.0/${name}`,
      `https://github.com.evil.example/lantiosity/LanStock/releases/download/v0.3.0/${name}`,
      `https://github.com/other/repo/releases/download/v0.3.0/${name}`,
      `https://github.com/lantiosity/LanStock/releases/download/`,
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
        { id: 'gitee', label: 'Gitee', url: giteeAsset, kind: 'gitee' }
      ]
    };
    expect(getUpdateAssetSources(mixed)).toEqual([{ id: 'gitee', label: 'Gitee', url: giteeAsset, kind: 'gitee' }]);
    expect(
      getUpdateAssetSources({ name, url: mixed.sources![0]!.url, size: 100, sha256: 'a'.repeat(64), sources: [] })
    ).toEqual([]);
  });

  it('发布链接 html_url 仅保留本仓库官方 GitHub / Gitee 地址，其余回退到本仓库 tag 地址', () => {
    const githubTag = 'https://github.com/lantiosity/LanStock/releases/tag/v0.3.0';
    const giteeTag = 'https://gitee.com/ytisoitnal/lanstock/releases/tag/v0.3.0';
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

    const giteeHtml = (html_url: unknown): string | undefined => {
      const payload = giteeReleaseFor('0.3.0');
      payload.html_url = html_url;
      return selectUpdateReleaseFromChannels(
        { gitee: [payload] },
        '0.2.0-alpha.2',
        'android',
        'universal'
      )?.htmlUrl;
    };
    expect(giteeHtml(giteeTag)).toBe(giteeTag);
    for (const evil of [
      'javascript:alert(1)',
      'https://evil.example/ytisoitnal/lanstock/releases/tag/v0.3.0',
      githubTag,
      'https://gitee.com/other/repo/releases/tag/v0.3.0',
      'http://gitee.com/ytisoitnal/lanstock/releases/tag/v0.3.0',
      ''
    ]) {
      expect(giteeHtml(evil), String(evil)).toBe(giteeTag);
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
      giteeReleasesUrl: null,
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
      giteeReleasesUrl: null,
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
      giteeReleasesUrl: null,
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

  it('并行读取两个官方元数据源：合并 Gitee 下载源，并在 GitHub 失败时回退 Gitee', async () => {
    const name = 'LanStock-0.3.0-android-universal.apk';
    const githubRelease = releaseFor('0.3.0');
    const giteeRelease = giteeReleaseFor('0.3.0', {
      assets: [
        giteeAssetFor('0.3.0', name),
        giteeAssetFor('0.3.0', 'SHA256SUMS.txt')
      ]
    });
    const requests: string[] = [];
    const fetchImpl: UpdateFetchLike = async (url) => {
      requests.push(url);
      if (url === UPDATE_RELEASES_API_URL) {
        return new Response(JSON.stringify([githubRelease]), { status: 200 });
      }
      if (url === UPDATE_GITEE_RELEASES_API_URL) {
        return new Response(JSON.stringify([giteeRelease]), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    };
    const { adapter } = makeAdapter();
    const controller = createUpdateController({
      currentVersion: '0.2.0-alpha.2',
      platform: 'android',
      arch: 'universal',
      adapter,
      fetchImpl,
      now: () => new Date('2026-12-30T01:02:03.000Z')
    });
    const checked = await controller.check();
    expect(requests).toContain(UPDATE_RELEASES_API_URL);
    expect(requests).toContain(UPDATE_GITEE_RELEASES_API_URL);
    expect(checked.phase).toBe('available');
    expect(checked.update?.asset).toMatchObject({
      name,
      size: 12345,
      sha256: 'a'.repeat(64),
      sources: expect.arrayContaining([
        expect.objectContaining({ id: 'gitee', kind: 'gitee' }),
        expect.objectContaining({ id: 'github', kind: 'github' })
      ])
    });

    // GitHub 不可用（503），Gitee 提供全部发布信息但缺少 digest：从 Gitee 的 SHA256SUMS.txt 补全校验值。
    const manifest = `${'e'.repeat(64)}  android/${name}\n`;
    const giteeOnlyRequests: string[] = [];
    const giteeOnly: UpdateFetchLike = async (url) => {
      giteeOnlyRequests.push(url);
      if (url === UPDATE_RELEASES_API_URL) return new Response('unavailable', { status: 503 });
      if (url === UPDATE_GITEE_RELEASES_API_URL) {
        return new Response(JSON.stringify([giteeRelease]), { status: 200 });
      }
      if (url === `${UPDATE_GITEE_DOWNLOAD_PREFIX}v0.3.0/SHA256SUMS.txt`) {
        return new Response(manifest, { status: 200 });
      }
      return new Response('unexpected', { status: 404 });
    };
    const fallback = createUpdateController({
      currentVersion: '0.2.0-alpha.2',
      platform: 'android',
      arch: 'universal',
      adapter,
      fetchImpl: giteeOnly,
      metadataGraceMs: 10
    });
    const fallbackStatus = await fallback.check();
    expect(fallbackStatus.phase).toBe('available');
    expect(fallbackStatus.update?.asset).toMatchObject({
      name,
      url: `${UPDATE_GITEE_DOWNLOAD_PREFIX}v0.3.0/${name}`,
      sha256: 'e'.repeat(64),
      sources: [{ id: 'gitee', label: 'Gitee', kind: 'gitee' }]
    });
    expect(giteeOnlyRequests).toContain(`${UPDATE_GITEE_DOWNLOAD_PREFIX}v0.3.0/SHA256SUMS.txt`);
  });

  it('部分元数据源失败时继续使用可用来源，并在无更新时给出提示', async () => {
    const { adapter } = makeAdapter();
    const fetchImpl: UpdateFetchLike = async (url) => {
      if (url === UPDATE_RELEASES_API_URL) return new Response('forbidden', { status: 403 });
      if (url === UPDATE_GITEE_RELEASES_API_URL) return new Response('[]', { status: 200 });
      return new Response('unexpected', { status: 404 });
    };
    const controller = createUpdateController({
      currentVersion: '0.2.0-alpha.2',
      platform: 'android',
      arch: 'universal',
      adapter,
      fetchImpl
    });
    const result = await controller.check();
    expect(result.phase).toBe('up-to-date');
    expect(result.update).toBeNull();
    expect(result.error).toBe('');
    expect(result.message).toContain('部分更新源暂不可用');

    const bothFail: UpdateFetchLike = async (url) => {
      if (url === UPDATE_RELEASES_API_URL) return new Response('forbidden', { status: 403 });
      return new Response('gitee down', { status: 500 });
    };
    const failed = await createUpdateController({
      currentVersion: '0.2.0-alpha.2',
      platform: 'android',
      arch: 'universal',
      adapter,
      fetchImpl: bothFail
    }).check();
    expect(failed.phase).toBe('error');
    expect(failed.error).toContain('所有更新源均不可用');
    expect(failed.error).toContain('GitHub');
    expect(failed.error).toContain('Gitee');
    expect(failed.error).not.toContain('gitee down');
    expect(failed.checkedAt).toBeTruthy();
  });

  it('任一官方源成功后不等待悬空的另一来源；全部超时时返回超时错误', async () => {
    const { adapter } = makeAdapter();
    const hangingGitHub: UpdateFetchLike = (url, init) => {
      if (url === UPDATE_RELEASES_API_URL) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true }
          );
        });
      }
      return Promise.resolve(new Response(JSON.stringify([giteeReleaseFor('0.3.0')]), { status: 200 }));
    };
    const controller = createUpdateController({
      currentVersion: '0.2.0-alpha.2',
      platform: 'android',
      arch: 'universal',
      adapter,
      fetchImpl: hangingGitHub,
      metadataGraceMs: 20,
      timeoutMs: 2000
    });
    const startedAt = Date.now();
    const fast = await controller.check();
    expect(fast.phase).toBe('available');
    expect(fast.update?.asset?.sources?.[0]?.kind).toBe('gitee');
    expect(Date.now() - startedAt).toBeLessThan(1000);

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
      giteeReleasesUrl: null,
      timeoutMs: 20,
      metadataGraceMs: 5
    }).check();
    expect(timedOut.phase).toBe('error');
    expect(timedOut.error).toContain('超时');
  });

  it('Gitee 先返回但无当前平台可更新资产时，继续等待较慢的 GitHub 元数据', async () => {
    const { adapter } = makeAdapter();
    const fetchImpl: UpdateFetchLike = async (url) => {
      if (url === UPDATE_GITEE_RELEASES_API_URL) {
        return new Response(JSON.stringify([giteeReleaseFor('0.3.0')]), { status: 200 });
      }
      // GitHub 元数据稍后才返回，且包含 Windows 安装包（Gitee 发行版无桌面资产）
      await new Promise((resolve) => setTimeout(resolve, 60));
      return new Response(JSON.stringify([releaseFor('0.3.0')]), { status: 200 });
    };
    const controller = createUpdateController({
      currentVersion: '0.2.0-alpha.2',
      platform: 'windows',
      arch: 'x64',
      adapter,
      fetchImpl,
      metadataGraceMs: 20
    });
    const result = await controller.check();
    expect(result.phase).toBe('available');
    expect(result.update?.version).toBe('0.3.0');
    expect(result.update?.asset?.name).toBe('LanStock-0.3.0-windows-x64-portable.zip');
    expect(result.update?.asset?.sources?.some((source) => source.kind === 'github')).toBe(true);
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
