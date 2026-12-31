import { expect, test, type Page, type Route } from '@playwright/test';
import { APP_VERSION } from '../../shared/version';

const UPDATE = {
  version: '0.3.0',
  tagName: 'v0.3.0',
  name: 'LanStock 0.3.0',
  notes: '## 更新内容\n- 自动更新端到端测试\n- 其他修复',
  htmlUrl: 'https://github.com/lantiosity/LanStock/releases/tag/v0.3.0',
  publishedAt: '2026-12-30T00:00:00Z',
  prerelease: false,
  asset: {
    name: 'LanStock-0.3.0-windows-x64-portable.7z',
    url: 'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-windows-x64-portable.7z',
    size: 12_345_678,
    sha256: 'a'.repeat(64),
    sources: [
      {
        id: 'github',
        label: 'GitHub 官方',
        url: 'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-windows-x64-portable.7z',
        kind: 'github'
      },
      {
        id: 'mirror:gh-proxy.com',
        label: 'gh-proxy.com 镜像',
        url: 'https://gh-proxy.com/https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-windows-x64-portable.7z',
        kind: 'github-mirror'
      }
    ]
  }
};

function fulfillJson(route: Route, body: unknown) {
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
}

function statusBody(
  phase: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  const hasUpdate = ['available', 'downloading', 'ready', 'installing'].includes(phase);
  return {
    platform: 'windows',
    currentVersion: APP_VERSION,
    supported: true,
    installSupported: true,
    phase,
    update: hasUpdate ? UPDATE : null,
    progress: phase === 'ready' ? 100 : phase === 'downloading' ? 35 : 0,
    message:
      phase === 'idle'
        ? ''
        : phase === 'available'
          ? '发现新版本 v0.3.0'
          : phase === 'downloading'
            ? '正在下载 v0.3.0…'
            : phase === 'ready'
              ? '新版本 v0.3.0 已下载并通过校验'
              : '正在重启并安装更新…',
    error: '',
    checkedAt: '2026-12-30T01:02:03.000Z',
    ...overrides
  };
}

type UpdateMockOptions = {
  platform?: 'windows' | 'android';
  /** 设置后安装接口返回服务端真实失败形态：phase 保持 ready，仅设置 error 字段。 */
  installFailure?: string;
  /** 前若干次下载请求返回失败（phase=error，update 保留），用于验证直接重试下载。 */
  failDownloads?: number;
};

async function mockDesktopUpdate(page: Page, options: UpdateMockOptions = {}) {
  const platform = options.platform ?? 'windows';
  let phase = 'idle';
  let progress = 0;
  let pollCount = 0;
  let checkCalls = 0;
  let downloadCalls = 0;
  let installCalls = 0;
  let failuresRemaining = options.failDownloads ?? 0;
  const current = (overrides: Record<string, unknown> = {}) =>
    statusBody(phase, { platform, progress, ...overrides });
  await page.route('**/api/update/status', (route) => {
    if (phase === 'downloading') {
      pollCount += 1;
      if (pollCount >= 2) {
        phase = 'ready';
        progress = 100;
      } else {
        progress = 70;
      }
    }
    return fulfillJson(route, current());
  });
  await page.route('**/api/update/check', (route) => {
    checkCalls += 1;
    phase = 'available';
    progress = 0;
    return fulfillJson(route, current());
  });
  await page.route('**/api/update/download', (route) => {
    downloadCalls += 1;
    if (failuresRemaining > 0) {
      failuresRemaining -= 1;
      phase = 'error';
      progress = 0;
      return fulfillJson(
        route,
        current({
          update: UPDATE,
          message: '更新包下载失败',
          error: '模拟网络中断，请稍后重试'
        })
      );
    }
    phase = 'downloading';
    progress = 35;
    pollCount = 0;
    return fulfillJson(route, current());
  });
  await page.route('**/api/update/install', (route) => {
    installCalls += 1;
    phase = 'ready';
    progress = 100;
    if (options.installFailure) {
      // 与服务端 install() 失败分支一致：保持 ready 便于重试，通过 error 字段标明失败。
      return fulfillJson(
        route,
        current({
          update: UPDATE,
          message: '安装更新失败，请重试',
          error: options.installFailure
        })
      );
    }
    return fulfillJson(route, current({ message: '正在退出并应用 v0.3.0 更新…' }));
  });
  return {
    counts: () => ({ checkCalls, downloadCalls, installCalls })
  };
}

test.describe('软件自动更新', () => {
  test('Web / PWA 设置页显示当前版本、部署更新说明与发布页入口', async ({ page }) => {
    await page.goto('/settings/update');
    const card = page.locator('#software-update');
    await expect(card).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: '软件更新' })).toBeVisible();
    await expect(card).toContainText(`v${APP_VERSION}`);
    await expect(card).toContainText('Web / PWA');
    await expect(page.locator('.page-desc')).toContainText('Alpha / RC / Release 更新渠道');
    await expect(page.locator('.page-desc')).toContainText('下载前对 GitHub 官方与镜像测速');
    await expect(card).toContainText('Web / PWA 版本更新方式');
    await expect(card).toContainText('由部署服务器提供');
    const channelGroup = card.getByRole('radiogroup', { name: '更新渠道' });
    await expect(channelGroup).toBeVisible();
    await expect(channelGroup.getByRole('radio')).toHaveText(['Alpha', 'RC', 'Release']);
    await expect(channelGroup.getByRole('radio', { name: 'Release 渠道' })).toHaveAttribute('aria-checked', 'true');
    await channelGroup.getByRole('radio', { name: 'Alpha 渠道' }).click();
    await expect(channelGroup.getByRole('radio', { name: 'Alpha 渠道' })).toHaveAttribute('aria-checked', 'true');
    expect(await page.evaluate(() => localStorage.getItem('lanstock.update.channel.v1'))).toBe('alpha');
    await expect(card.getByRole('link', { name: /打开发布页/ })).toHaveAttribute(
      'href',
      'https://github.com/lantiosity/LanStock/releases'
    );
  });

  test('原生桌面版启动后自动检查、后台下载并校验，设置页与悬浮提示可确认重启更新', async ({ page }) => {
    const mock = await mockDesktopUpdate(page);
    await page.goto('/settings/update');
    const card = page.locator('#software-update');
    await expect(card).toContainText('Windows 桌面版');
    const fab = page.locator('.update-ready-fab');
    await expect(fab).toBeVisible({ timeout: 15_000 });
    await expect(fab).toContainText('v0.3.0');
    await expect(fab).toContainText('立即更新');
    await expect(page.locator('.toast-title', { hasText: '新版本已就绪' })).toBeVisible();
    expect(mock.counts()).toEqual({ checkCalls: 1, downloadCalls: 1, installCalls: 0 });

    await expect(card).toContainText('已就绪');
    await expect(card).toContainText('LanStock 0.3.0');
    await expect(card).toContainText('自动更新端到端测试');
    await expect(card.locator('.update-source-list')).toContainText('GitHub 官方');
    await expect(card.locator('.update-source-list')).toContainText('gh-proxy.com 镜像');
    await expect(card.locator('.update-source-list')).toContainText('下载前自动测速择优');
    await expect(card.locator('.update-progress-track')).toHaveCount(0);
    await expect(card.getByRole('link', { name: /查看完整发布说明/ })).toHaveAttribute(
      'href',
      UPDATE.htmlUrl
    );
    await expect(card.getByRole('switch', { name: '自动检查并下载更新' })).toHaveAttribute('aria-checked', 'true');

    await card.getByRole('button', { name: '重启并更新' }).click();
    const modal = page.locator('.modal-content');
    await expect(modal).toContainText('重启并安装 LanStock 0.3.0？');
    await expect(modal).toContainText('本地库存、流水与设置保存在用户数据目录，不会被替换');
    await modal.getByRole('button', { name: '重启并更新' }).click();
    await expect.poll(() => mock.counts().installCalls).toBe(1);
    await expect(card).toContainText('正在退出并应用 v0.3.0 更新…');
  });

  test('关闭自动更新时仅手动检查与下载，可重新开启自动更新', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('lanstock.update.auto.v1', '0');
    });
    const mock = await mockDesktopUpdate(page);
    await page.goto('/settings/update');
    const card = page.locator('#software-update');
    await expect(card.getByRole('switch', { name: '自动检查并下载更新' })).toHaveAttribute('aria-checked', 'false');
    await expect(card.getByRole('button', { name: '检查更新' })).toBeVisible();
    expect(mock.counts()).toEqual({ checkCalls: 0, downloadCalls: 0, installCalls: 0 });

    await card.getByRole('button', { name: '检查更新' }).click();
    await expect(card).toContainText('发现新版本 v0.3.0');
    await expect(card.getByRole('button', { name: '下载更新' })).toBeVisible();
    expect(mock.counts()).toEqual({ checkCalls: 1, downloadCalls: 0, installCalls: 0 });

    await card.getByRole('button', { name: '下载更新' }).click();
    await expect(card).toContainText('已就绪', { timeout: 15_000 });
    await expect(card.getByRole('button', { name: '重启并更新' })).toBeVisible();
    expect(mock.counts()).toEqual({ checkCalls: 1, downloadCalls: 1, installCalls: 0 });

    await card.getByRole('switch', { name: '自动检查并下载更新' }).click();
    await expect(card.getByRole('switch', { name: '自动检查并下载更新' })).toHaveAttribute('aria-checked', 'true');
    expect(await page.evaluate(() => localStorage.getItem('lanstock.update.auto.v1'))).toBe('1');
  });

  test('Android 安装失败时提示错误，不误报系统安装程序已启动', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('lanstock.update.auto.v1', '0');
    });
    const mock = await mockDesktopUpdate(page, {
      platform: 'android',
      installFailure: '无法打开系统安装程序，请检查安装权限后重试'
    });
    await page.goto('/settings/update');
    const card = page.locator('#software-update');
    await expect(card).toContainText('Android 应用');
    await expect(card.getByRole('button', { name: '检查更新' })).toBeVisible();

    await card.getByRole('button', { name: '检查更新' }).click();
    await expect(card).toContainText('发现新版本 v0.3.0');
    await card.getByRole('button', { name: '下载更新' }).click();
    await expect(card).toContainText('已就绪', { timeout: 15_000 });
    await expect(card.getByRole('button', { name: '打开安装程序' })).toBeVisible();

    await card.getByRole('button', { name: '打开安装程序' }).click();
    const modal = page.locator('.modal-content');
    await expect(modal).toContainText('安装 LanStock 0.3.0？');
    await modal.getByRole('button', { name: '打开安装程序' }).click();
    await expect.poll(() => mock.counts().installCalls).toBe(1);

    await expect(page.locator('.toast-title', { hasText: '安装更新失败' })).toBeVisible();
    await expect(page.locator('.toast-title', { hasText: '系统安装程序已启动' })).toHaveCount(0);
    await expect(card).toContainText('无法打开系统安装程序，请检查安装权限后重试');
    await expect(card).toContainText('安装更新失败，请重试');
    // 服务端保持 ready，用户可在修正权限 / 锁定问题后再次点击安装。
    await expect(card.getByRole('button', { name: '打开安装程序' })).toBeVisible();
  });

  test('下载失败进入错误状态后可直接重试下载，无需重新检查更新', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('lanstock.update.auto.v1', '0');
    });
    const mock = await mockDesktopUpdate(page, { failDownloads: 1 });
    await page.goto('/settings/update');
    const card = page.locator('#software-update');
    await expect(card.getByRole('button', { name: '检查更新' })).toBeVisible();

    await card.getByRole('button', { name: '检查更新' }).click();
    await expect(card).toContainText('发现新版本 v0.3.0');
    await card.getByRole('button', { name: '下载更新' }).click();
    await expect(page.locator('.toast-title', { hasText: '下载更新失败' })).toBeVisible();
    await expect(card).toContainText('模拟网络中断，请稍后重试');
    await expect(card.getByRole('button', { name: '重试下载' })).toBeVisible();
    expect(mock.counts()).toEqual({ checkCalls: 1, downloadCalls: 1, installCalls: 0 });

    await card.getByRole('button', { name: '重试下载' }).click();
    await expect(card).toContainText('已就绪', { timeout: 15_000 });
    await expect(card.getByRole('button', { name: '重启并更新' })).toBeVisible();
    expect(mock.counts()).toEqual({ checkCalls: 1, downloadCalls: 2, installCalls: 0 });
  });

  test('原生应用切换更新渠道后按新渠道重新检查、自动下载并持久化偏好', async ({ page }) => {
    const alphaUpdate = {
      ...UPDATE,
      version: '0.4.0-alpha.1',
      tagName: 'v0.4.0-alpha.1',
      name: 'LanStock 0.4.0-alpha.1',
      prerelease: true,
      htmlUrl: 'https://github.com/lantiosity/LanStock/releases/tag/v0.4.0-alpha.1'
    };
    const checkedChannels: string[] = [];
    let phase = 'idle';
    let downloadCalls = 0;
    const current = (overrides: Record<string, unknown> = {}) =>
      statusBody(phase, {
        platform: 'windows',
        update: phase === 'available' || phase === 'ready' ? alphaUpdate : null,
        ...overrides
      });
    await page.route('**/api/update/status', (route) => fulfillJson(route, current()));
    await page.route('**/api/update/check', (route) => {
      const body = route.request().postDataJSON() as { channel?: string };
      checkedChannels.push(body?.channel ?? '');
      if (body?.channel === 'alpha') {
        phase = 'available';
        return fulfillJson(route, current());
      }
      phase = 'up-to-date';
      return fulfillJson(route, current({ message: '当前已是最新版本' }));
    });
    await page.route('**/api/update/download', (route) => {
      downloadCalls += 1;
      phase = 'ready';
      return fulfillJson(route, current({ progress: 100, message: '新版本 v0.4.0-alpha.1 已下载并通过校验' }));
    });
    await page.goto('/settings/update');
    const card = page.locator('#software-update');
    const channelGroup = card.getByRole('radiogroup', { name: '更新渠道' });
    await expect(channelGroup.getByRole('radio', { name: 'Release 渠道' })).toHaveAttribute('aria-checked', 'true');
    await expect(card).toContainText('当前已是最新版本');
    expect(checkedChannels).toEqual(['release']);
    expect(downloadCalls).toBe(0);

    await channelGroup.getByRole('radio', { name: 'Alpha 渠道' }).click();
    await expect(channelGroup.getByRole('radio', { name: 'Alpha 渠道' })).toHaveAttribute('aria-checked', 'true');
    await expect(card.locator('.update-release')).toContainText('LanStock 0.4.0-alpha.1');
    await expect(card.locator('.update-release')).toContainText('预发布');
    await expect(card).toContainText('已就绪');
    expect(checkedChannels).toEqual(['release', 'alpha']);
    expect(downloadCalls).toBe(1);
    expect(await page.evaluate(() => localStorage.getItem('lanstock.update.channel.v1'))).toBe('alpha');
  });

  test('Alpha 可用后切换 Release 检查失败只能重新检查，不显示重试下载也不会下载旧 Alpha 包', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('lanstock.update.auto.v1', '0');
      localStorage.setItem('lanstock.update.channel.v1', 'alpha');
    });
    const alphaUpdate = {
      ...UPDATE,
      version: '0.4.0-alpha.1',
      tagName: 'v0.4.0-alpha.1',
      name: 'LanStock 0.4.0-alpha.1',
      prerelease: true,
      htmlUrl: 'https://github.com/lantiosity/LanStock/releases/tag/v0.4.0-alpha.1',
      asset: {
        ...UPDATE.asset,
        name: 'LanStock-0.4.0-alpha.1-windows-x64-portable.7z',
        url: 'https://github.com/lantiosity/LanStock/releases/download/v0.4.0-alpha.1/LanStock-0.4.0-alpha.1-windows-x64-portable.7z'
      }
    };
    let phase = 'idle';
    let releaseCheckMode: 'http503' | 'stale-error' = 'http503';
    const checkedChannels: string[] = [];
    let downloadCalls = 0;
    const current = (overrides: Record<string, unknown> = {}) =>
      statusBody(phase, {
        platform: 'windows',
        update: phase === 'available' ? alphaUpdate : null,
        ...overrides
      });
    await page.route('**/api/update/status', (route) => fulfillJson(route, current()));
    await page.route('**/api/update/check', (route) => {
      const body = route.request().postDataJSON() as { channel?: string };
      const channel = body?.channel ?? '';
      checkedChannels.push(channel);
      if (channel === 'alpha') {
        phase = 'available';
        return fulfillJson(route, current());
      }
      if (releaseCheckMode === 'http503') {
        phase = 'error';
        return route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: '模拟上游更新服务暂时不可用' } })
        });
      }
      // 兼容旧服务端：检查失败仍返回 200，但状态里带着旧渠道候选 update。
      phase = 'error';
      return fulfillJson(
        route,
        current({
          update: alphaUpdate,
          message: '检查更新失败',
          error: '检查更新失败（GitHub HTTP 503），请稍后重试'
        })
      );
    });
    await page.route('**/api/update/download', (route) => {
      downloadCalls += 1;
      phase = 'downloading';
      return fulfillJson(route, current());
    });

    await page.goto('/settings/update');
    const card = page.locator('#software-update');
    const channelGroup = card.getByRole('radiogroup', { name: '更新渠道' });
    await expect(channelGroup.getByRole('radio', { name: 'Alpha 渠道' })).toHaveAttribute('aria-checked', 'true');

    await card.getByRole('button', { name: '检查更新' }).click();
    await expect(card.locator('.update-release')).toContainText('LanStock 0.4.0-alpha.1');
    await expect(card.locator('.update-release')).toContainText('预发布');
    await expect(card.getByRole('button', { name: '下载更新' })).toBeVisible();
    expect(checkedChannels).toEqual(['alpha']);
    expect(downloadCalls).toBe(0);

    // 切到 Release：新检查返回 HTTP 503。
    await channelGroup.getByRole('radio', { name: 'Release 渠道' }).click();
    await expect(page.locator('.toast-title', { hasText: '检查更新失败' })).toBeVisible();
    await expect(card).toContainText('模拟上游更新服务暂时不可用');
    await expect(card.getByRole('button', { name: '重新检查' })).toBeVisible();
    await expect(card.getByRole('button', { name: '重试下载' })).toHaveCount(0);
    await expect(card.getByRole('button', { name: '下载更新' })).toHaveCount(0);
    await expect(card.locator('.update-release')).toHaveCount(0);
    expect(checkedChannels).toEqual(['alpha', 'release']);
    expect(downloadCalls).toBe(0);

    // 旧服务端在检查失败时带回旧 Alpha 候选：客户端仍必须丢弃候选，只保留重新检查入口。
    releaseCheckMode = 'stale-error';
    await card.getByRole('button', { name: '重新检查' }).click();
    await expect(card).toContainText('检查更新失败（GitHub HTTP 503），请稍后重试');
    await expect(card.getByRole('button', { name: '重新检查' })).toBeVisible();
    await expect(card.getByRole('button', { name: '重试下载' })).toHaveCount(0);
    await expect(card.locator('.update-release')).toHaveCount(0);
    expect(checkedChannels).toEqual(['alpha', 'release', 'release']);
    expect(downloadCalls).toBe(0);
  });

  test('分页搜索达到上限时显示搜索受限，不误报已是最新版本', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('lanstock.update.auto.v1', '0');
      localStorage.setItem('lanstock.update.channel.v1', 'release');
    });
    const limitedMessage =
      '搜索范围有限：已检查 GitHub 最近 5 页发行记录，仍有更早的发布未检查，暂时无法确认是否已是最新；请前往 GitHub 发布页查看或稍后重试';
    await page.route('**/api/update/status', (route) =>
      fulfillJson(route, statusBody('idle', { platform: 'windows' }))
    );
    await page.route('**/api/update/check', (route) =>
      fulfillJson(
        route,
        statusBody('up-to-date', {
          platform: 'windows',
          message: limitedMessage,
          releaseSearchLimited: true
        })
      )
    );
    await page.route('**/api/update/download', (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: '{}' })
    );

    await page.goto('/settings/update');
    const card = page.locator('#software-update');
    await expect(card.getByRole('button', { name: '检查更新' })).toBeVisible();
    await card.getByRole('button', { name: '检查更新' }).click();

    await expect(card).toContainText(limitedMessage);
    const statusLine = card.locator('.update-status-line');
    await expect(statusLine.locator('.badge')).toHaveText('搜索受限');
    await expect(statusLine).not.toContainText('已是最新');
    await expect(card).toContainText('本次搜索范围有限，未能确认是否已是最新版本。');
    await expect(page.locator('.toast-title', { hasText: '检查完成，但搜索范围有限' })).toBeVisible();
    await expect(page.locator('.toast-title', { hasText: '当前已是最新版本' })).toHaveCount(0);
    await expect(card.getByRole('button', { name: '重新检查' })).toBeVisible();
    await expect(card.getByRole('button', { name: '下载更新' })).toHaveCount(0);
  });
});
