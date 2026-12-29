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
    name: 'LanStock-0.3.0-windows-x64-portable.zip',
    url: 'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-windows-x64-portable.zip',
    size: 12_345_678,
    sha256: 'a'.repeat(64),
    sources: [
      {
        id: 'github',
        label: 'GitHub 官方',
        url: 'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-windows-x64-portable.zip',
        kind: 'github'
      },
      {
        id: 'mirror:gh-proxy.com',
        label: 'gh-proxy.com 镜像',
        url: 'https://gh-proxy.com/https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-windows-x64-portable.zip',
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

async function mockDesktopUpdate(page: Page) {
  let phase = 'idle';
  let progress = 0;
  let pollCount = 0;
  let checkCalls = 0;
  let downloadCalls = 0;
  let installCalls = 0;
  const current = () => statusBody(phase, { progress });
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
    return fulfillJson(route, current());
  });
  await page.route('**/api/update/download', (route) => {
    downloadCalls += 1;
    phase = 'downloading';
    progress = 35;
    pollCount = 0;
    return fulfillJson(route, current());
  });
  await page.route('**/api/update/install', (route) => {
    installCalls += 1;
    phase = 'ready';
    return fulfillJson(route, statusBody('ready', { message: '正在退出并应用 v0.3.0 更新…' }));
  });
  return {
    counts: () => ({ checkCalls, downloadCalls, installCalls })
  };
}

test.describe('软件自动更新', () => {
  test('Web / PWA 设置页显示当前版本、部署更新说明与发布页入口', async ({ page }) => {
    await page.goto('/settings');
    const card = page.locator('#software-update');
    await expect(card).toBeVisible();
    await expect(card).toContainText('软件更新');
    await expect(card).toContainText(`v${APP_VERSION}`);
    await expect(card).toContainText('Web / PWA');
    await expect(card).toContainText('GitHub 与 Gitee');
    await expect(card).toContainText('下载前对 Gitee、GitHub 官方与镜像测速');
    await expect(card).toContainText('Web / PWA 版本更新方式');
    await expect(card).toContainText('由部署服务器提供');
    await expect(card.getByRole('link', { name: /打开发布页/ })).toHaveAttribute(
      'href',
      'https://github.com/lantiosity/LanStock/releases'
    );
  });

  test('原生桌面版启动后自动检查、后台下载并校验，设置页与悬浮提示可确认重启更新', async ({ page }) => {
    const mock = await mockDesktopUpdate(page);
    await page.goto('/settings');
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
    await page.goto('/settings');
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
});
