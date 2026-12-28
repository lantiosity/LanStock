import { expect, test, type Route } from '@playwright/test';
import { createFakeGitRemote } from './fakeGit';

const OAUTH_STATUS_ENABLED = {
  providers: {
    github: { enabled: true },
    gitee: { enabled: false },
    gitlab: { enabled: false }
  }
};

const OAUTH_STATUS_DISABLED = {
  providers: {
    github: { enabled: false },
    gitee: { enabled: false },
    gitlab: { enabled: false }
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
  test('GitHub 直接授权登录：打开授权页、展示一次性代码、自动轮询换令牌并完成账号登录', async ({ page }) => {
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
      else await fulfillJson(route, { status: 'success', token: remote.validToken });
    });

    await page.goto('/sync');
    const loginButton = page.getByRole('button', { name: /使用 GitHub 授权登录/ });
    await expect(loginButton).toBeEnabled({ timeout: 15_000 });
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

  test('尚无预配置 Client ID 时：界面引导配置 OAuth Client ID，保存后可用本机 Client ID 完成授权', async ({ page }) => {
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
    await page.route('**/api/git/oauth/status', (route) => fulfillJson(route, OAUTH_STATUS_DISABLED));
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
    await expect(loginButton).toBeDisabled();
    await page.locator('.oauth-setup summary').click();
    await page.locator('#oauth-client-id').fill('runtime-client-id-123456');
    await page.getByRole('button', { name: '保存并启用' }).click();
    await expect(page.locator('.oauth-local-note')).toContainText('runtime-client-id-123456');
    await expect(loginButton).toBeEnabled();

    await loginButton.click();
    await expect(page.locator('.account-card')).toContainText('lan-dev', { timeout: 15_000 });
    expect(startBody).toEqual({ provider: 'github', clientId: 'runtime-client-id-123456' });
    expect(pollBody).toEqual({ provider: 'github', deviceCode: 'device-code-e2e', clientId: 'runtime-client-id-123456' });
    expect(
      await page.evaluate(() => localStorage.getItem('lanstock.oauth.clientId.github'))
    ).toBe('runtime-client-id-123456');
  });
});
