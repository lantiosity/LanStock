import { expect, test, type Route } from '@playwright/test';
import { createFakeGitRemote } from './fakeGit';

const GITHUB_APP_ID = 'Iv23li54BRuqUgV8BknB';
const GITLAB_APP_ID = '8def0eb7feb6fe1e04aede3dbb311a9a761b99e86e63c61089c1fe3fc00a20a2';
const INSTALL_URL = 'https://github.com/apps/lanstock-sync/installations/new';
const ANDROID_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/141.0 Mobile Safari/537.36';

const OAUTH_STATUS_ENABLED = {
  providers: {
    github: { enabled: true, customizable: true, installUrl: INSTALL_URL },
    gitee: { enabled: false, customizable: false },
    gitlab: { enabled: true, customizable: true }
  }
};

const OAUTH_STATUS_DISABLED = {
  providers: {
    github: { enabled: false, customizable: true },
    gitee: { enabled: false, customizable: false },
    gitlab: { enabled: false, customizable: true }
  }
};

function fulfillJson(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

function startResponse(provider: 'github' | 'gitlab' = 'github') {
  return {
    provider,
    deviceCode: 'device-code-e2e',
    userCode: 'ABCD-EFGH',
    verificationUri: provider === 'github' ? 'https://github.com/login/device' : 'https://gitlab.com/oauth/device',
    verificationUriComplete: null,
    expiresIn: 300,
    interval: 1
  };
}

test.describe('同步中心：直接登录授权（OAuth 设备授权）', () => {
  test('GitHub App 直接授权登录：内置配置直接可用、自动打开授权页、展示一次性代码并完成账号登录', async ({ page }) => {
    const remote = createFakeGitRemote();
    await remote.attach(page);
    await page.addInitScript(() => {
      const opened: string[] = [];
      (window as unknown as { __oauthOpened: string[] }).__oauthOpened = opened;
      window.open = (url?: string | URL) => {
        opened.push(String(url ?? ''));
        return null;
      };
    });
    let pollCalls = 0;
    const pollBodies: Array<Record<string, unknown>> = [];
    const startBodies: Array<Record<string, unknown>> = [];
    await page.route('**/api/git/oauth/status', (route) => fulfillJson(route, OAUTH_STATUS_ENABLED));
    await page.route('**/api/git/oauth/start', async (route) => {
      startBodies.push((route.request().postDataJSON() as Record<string, unknown>) ?? {});
      await fulfillJson(route, startResponse('github'));
    });
    await page.route('**/api/git/oauth/poll', async (route) => {
      pollCalls++;
      pollBodies.push((route.request().postDataJSON() as Record<string, unknown>) ?? {});
      if (pollCalls === 1) await fulfillJson(route, { status: 'pending' });
      else {
        await fulfillJson(route, {
          status: 'success',
          token: remote.validToken,
          refreshToken: 'ghr-e2e-refresh-token',
          expiresIn: 28_800
        });
      }
    });

    await page.goto('/sync');
    const loginButton = page.getByRole('button', { name: /使用 GitHub 授权登录/ });
    await expect(loginButton).toBeEnabled({ timeout: 15_000 });
    await expect(page.locator('.oauth-setup summary')).toHaveText('自定义 OAuth Client ID（可选）');
    await expect(page.locator('#oauth-client-id')).toHaveValue('');
    await expect(page.locator('.oauth-install-guide a')).toHaveAttribute('href', INSTALL_URL);
    expect(await page.content()).not.toContain(GITHUB_APP_ID);
    expect(await page.content()).not.toContain(GITLAB_APP_ID);

    // 安装入口通过外部浏览器打开，不在当前应用/页面内导航。
    await page.locator('.oauth-install-guide a').click();
    await expect(page).toHaveURL(/\/sync$/);
    const openedAfterInstall = await page.evaluate(
      () => (window as unknown as { __oauthOpened: string[] }).__oauthOpened
    );
    expect(openedAfterInstall).toContain(INSTALL_URL);

    await loginButton.click();

    await expect(page.getByTestId('oauth-user-code')).toHaveText('ABCD-EFGH');
    await expect(page.locator('.oauth-url a')).toHaveAttribute('href', 'https://github.com/login/device');
    await expect(page.locator('.oauth-flow')).toContainText('等待授权确认');
    const opened = await page.evaluate(() => (window as unknown as { __oauthOpened: string[] }).__oauthOpened);
    expect(opened).toContain('https://github.com/login/device');
    expect(startBodies).toEqual([{ provider: 'github' }]);

    await expect(page.locator('.account-card')).toContainText('lan-dev', { timeout: 15_000 });
    await expect(page.locator('.account-card')).toContainText('已登录');
    await expect(page.locator('.oauth-flow')).toHaveCount(0);
    expect(pollCalls).toBeGreaterThanOrEqual(2);
    expect(pollBodies.every((body) => body.provider === 'github' && body.deviceCode === 'device-code-e2e')).toBe(true);
    expect(pollBodies[0].clientId).toBeUndefined();
    expect(remote.state.verifyCalls).toBeGreaterThanOrEqual(1);
  });

  test('已内置默认 Client ID 时仍保留自定义入口：本机自定义会覆盖内置值并随 start / poll 发送', async ({ page }) => {
    const remote = createFakeGitRemote();
    await remote.attach(page);
    await page.addInitScript(() => {
      (window as unknown as { __oauthOpened: string[] }).__oauthOpened = [];
      window.open = (url?: string | URL) => {
        (window as unknown as { __oauthOpened: string[] }).__oauthOpened.push(String(url ?? ''));
        return null;
      };
    });
    let startBody: Record<string, unknown> = {};
    let pollBody: Record<string, unknown> = {};
    await page.route('**/api/git/oauth/status', (route) => fulfillJson(route, OAUTH_STATUS_ENABLED));
    await page.route('**/api/git/oauth/start', async (route) => {
      startBody = (route.request().postDataJSON() as Record<string, unknown>) ?? {};
      await fulfillJson(route, startResponse('github'));
    });
    await page.route('**/api/git/oauth/poll', async (route) => {
      pollBody = (route.request().postDataJSON() as Record<string, unknown>) ?? {};
      await fulfillJson(route, { status: 'success', token: remote.validToken });
    });

    await page.goto('/sync');
    const loginButton = page.getByRole('button', { name: /使用 GitHub 授权登录/ });
    await expect(loginButton).toBeEnabled({ timeout: 15_000 });
    await expect(page.locator('.oauth-install-guide')).toBeVisible();
    await page.locator('.oauth-setup summary').click();
    await expect(page.locator('#oauth-client-id')).toHaveValue('');
    await page.locator('#oauth-client-id').fill('runtime-client-id-123456');
    await page.getByRole('button', { name: '保存并启用' }).click();
    await expect(page.locator('.oauth-local-note')).toContainText('runtime-client-id-123456');
    await expect(page.locator('.oauth-install-guide')).toHaveCount(0);
    await expect(loginButton).toBeEnabled();

    await loginButton.click();
    await expect(page.locator('.account-card')).toContainText('lan-dev', { timeout: 15_000 });
    expect(startBody).toEqual({ provider: 'github', clientId: 'runtime-client-id-123456' });
    expect(pollBody).toEqual({ provider: 'github', deviceCode: 'device-code-e2e', clientId: 'runtime-client-id-123456' });
    expect(await page.evaluate(() => localStorage.getItem('lanstock.oauth.clientId.github'))).toBe(
      'runtime-client-id-123456'
    );
  });

  test.describe('手机端授权', () => {
    test.use({ userAgent: ANDROID_USER_AGENT });

    test('先显示设备码且不自动拉起浏览器，用户手动点击后才打开授权页面', async ({ page }) => {
      const remote = createFakeGitRemote();
      await remote.attach(page);
      await page.addInitScript(() => {
        const opened: string[] = [];
        (window as unknown as { __oauthOpened: string[] }).__oauthOpened = opened;
        window.open = (url?: string | URL) => {
          opened.push(String(url ?? ''));
          return null;
        };
      });
      await page.route('**/api/git/oauth/status', (route) => fulfillJson(route, OAUTH_STATUS_ENABLED));
      await page.route('**/api/git/oauth/start', (route) => fulfillJson(route, startResponse('github')));
      await page.route('**/api/git/oauth/poll', (route) => fulfillJson(route, { status: 'pending' }));

      await page.goto('/sync');
      const loginButton = page.getByRole('button', { name: /使用 GitHub 授权登录/ });
      await expect(loginButton).toBeEnabled({ timeout: 15_000 });
      await loginButton.click();

      await expect(page.getByTestId('oauth-user-code')).toHaveText('ABCD-EFGH');
      await expect(page.locator('.oauth-flow')).toContainText('手机端不会自动打开浏览器');
      await expect(page.locator('.oauth-waiting')).toContainText('请先复制一次性代码，再手动打开授权页面');
      const openedBefore = await page.evaluate(() => (window as unknown as { __oauthOpened: string[] }).__oauthOpened);
      expect(openedBefore).toEqual([]);

      await page.getByRole('button', { name: '打开授权页面' }).click();
      const openedAfter = await page.evaluate(() => (window as unknown as { __oauthOpened: string[] }).__oauthOpened);
      expect(openedAfter).toEqual(['https://github.com/login/device']);
    });
  });

  test('服务端未提供内置默认且未配置 Client ID 时：引导填写本机 Client ID，保存后可完成授权', async ({ page }) => {
    const remote = createFakeGitRemote();
    await remote.attach(page);
    await page.addInitScript(() => {
      window.open = () => null;
    });
    let startBody: Record<string, unknown> = {};
    await page.route('**/api/git/oauth/status', (route) => fulfillJson(route, OAUTH_STATUS_DISABLED));
    await page.route('**/api/git/oauth/start', async (route) => {
      startBody = (route.request().postDataJSON() as Record<string, unknown>) ?? {};
      await fulfillJson(route, startResponse('github'));
    });
    await page.route('**/api/git/oauth/poll', (route) => fulfillJson(route, { status: 'success', token: remote.validToken }));

    await page.goto('/sync');
    const loginButton = page.getByRole('button', { name: /使用 GitHub 授权登录/ });
    await expect(loginButton).toBeDisabled();
    await page.locator('.oauth-setup summary').click();
    await page.locator('#oauth-client-id').fill('runtime-client-id-123456');
    await page.getByRole('button', { name: '保存并启用' }).click();
    await expect(page.locator('.oauth-local-note')).toContainText('runtime-client-id-123456');
    await expect(loginButton).toBeEnabled();

    await loginButton.click();
    await expect(page.locator('.account-card')).toContainText('lan-dev', { timeout: 15_000 });
    expect(startBody).toEqual({ provider: 'github', clientId: 'runtime-client-id-123456' });
  });

  test('OAuth 启动请求未返回时禁用平台切换，迟到响应不会串到其他平台', async ({ page }) => {
    await page.addInitScript(() => {
      window.open = () => null;
    });
    await page.route('**/api/git/oauth/status', (route) => fulfillJson(route, OAUTH_STATUS_ENABLED));
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let markStartSeen!: () => void;
    const startSeen = new Promise<void>((resolve) => {
      markStartSeen = resolve;
    });
    await page.route('**/api/git/oauth/start', async (route) => {
      markStartSeen();
      await startGate;
      await fulfillJson(route, startResponse('github'));
    });
    await page.route('**/api/git/oauth/poll', (route) => fulfillJson(route, { status: 'pending' }));

    await page.goto('/sync');
    const loginButton = page.getByRole('button', { name: /使用 GitHub 授权登录/ });
    await expect(loginButton).toBeEnabled({ timeout: 15_000 });
    await loginButton.click();
    await startSeen;

    await expect(page.getByRole('radio', { name: /GitHub/ })).toBeDisabled();
    await expect(page.getByRole('radio', { name: /GitLab/ })).toBeDisabled();
    await expect(page.getByRole('radio', { name: /Gitee/ })).toBeDisabled();

    releaseStart();
    await expect(page.getByTestId('oauth-user-code')).toHaveText('ABCD-EFGH');
    await expect(page.getByRole('radio', { name: /GitHub/ })).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('.account-card')).toHaveCount(0);
  });
});
