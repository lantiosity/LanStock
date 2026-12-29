import { describe, expect, it, vi } from 'vitest';
import type { AppUpdateAsset, AppUpdateRelease } from '@shared/contracts';
import {
  compareUpdateVersions,
  isPrereleaseVersion,
  parseUpdateVersion,
  selectUpdateRelease
} from '../../shared/update';
import { createUpdateController, type UpdateAdapter } from '../../server/update';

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
  await new Promise((resolve) => setTimeout(resolve, 0));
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

  it('按平台 / 架构选择资产：Windows、Linux arm 映射 armv7l、Android，并用 GitHub digest 校验值', () => {
    expect(selectUpdateRelease(RELEASES, '0.2.0-alpha.2', 'windows', 'arm64')?.asset?.name).toBe(
      'LanStock-0.2.0-windows-arm64-portable.zip'
    );
    expect(selectUpdateRelease(RELEASES, '0.2.0-alpha.2', 'linux', 'arm')?.asset?.name).toBe(
      'LanStock-0.2.0-linux-armv7l.tar.gz'
    );
    expect(selectUpdateRelease(RELEASES, '0.2.0-alpha.2', 'android', 'universal')?.asset).toEqual({
      name: 'LanStock-0.2.0-android-universal.apk',
      url: 'https://github.com/lantiosity/LanStock/releases/download/v0.2.0/LanStock-0.2.0-android-universal.apk',
      size: 12345,
      sha256: 'a'.repeat(64)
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
    const noDigest = releaseFor('0.3.0', {
      assets: [
        {
          name: 'LanStock-0.3.0-android-universal.apk',
          size: 100,
          browser_download_url:
            'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-android-universal.apk'
        }
      ]
    });
    expect(selectUpdateRelease([noDigest], '0.2.0-alpha.2', 'android', 'universal')?.asset?.sha256).toBe('');
  });
});

describe('自动更新控制器', () => {
  function makeAdapter(over: Partial<UpdateAdapter> = {}) {
    const download = vi.fn(async (_asset: AppUpdateAsset, _release: AppUpdateRelease, onProgress: (r: number, t: number) => void) => {
      onProgress(50, 100);
      onProgress(100, 100);
    });
    const install = vi.fn(async () => ({ message: '已打开系统安装程序，请按提示确认安装。' }));
    return { download, install, adapter: { installSupported: true, download, install, ...over } as UpdateAdapter };
  }

  function makeController(adapter: UpdateAdapter | null, fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>) {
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
      fetchImpl: async () => new Response(JSON.stringify([releaseFor('0.2.1', {
        assets: [
          {
            name: releaseWithNoDigest.asset!.name,
            size: 100,
            browser_download_url: releaseWithNoDigest.asset!.url
          }
        ]
      })]), { status: 200 })
    });
    await noDigest.check();
    const result = await noDigest.download();
    expect(result.phase).toBe('error');
    expect(result.error).toContain('缺少 SHA-256 校验值');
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
