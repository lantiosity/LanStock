import { expect, test, type Page } from '@playwright/test';
import { closeDrawer, manualInbound, seedDemo } from './helpers';
import { createFakeGitRemote, type FakeGitRemote } from './fakeGit';

const PASS = 'lanstock-sync-pass-2026';

async function verifyAccount(page: Page, remote: FakeGitRemote, token = remote.validToken): Promise<void> {
  await page.locator('#sync-token').fill(token);
  await page.getByRole('button', { name: '验证并登录' }).click();
  await expect(page.locator('.account-card')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.account-card')).toContainText('lan-dev');
}

async function createAndConnect(page: Page, remote: FakeGitRemote, passphrase = PASS): Promise<void> {
  await verifyAccount(page, remote);
  await page.locator('#sync-repo-name').fill('lanstock-sync');
  await page.locator('#sync-pass').fill(passphrase);
  await page.locator('#sync-pass2').fill(passphrase);
  const put = page.waitForResponse(
    (r) => r.url().includes('/api/git/file/put') && r.request().method() === 'POST' && r.ok(),
    { timeout: 30_000 }
  );
  await page.getByRole('button', { name: /创建私有仓库并开始同步/ }).click();
  await put;
  await expect(page.locator('.connected-hero')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.sync-status-copy strong')).toHaveText('所有设备数据已同步', { timeout: 20_000 });
}

async function joinExisting(page: Page, remote: FakeGitRemote, passphrase: string, expectSuccess = true): Promise<void> {
  await verifyAccount(page, remote);
  await page.locator('.segmented-tabs').getByRole('tab', { name: /绑定已有仓库/ }).click();
  await page.locator('#sync-existing-repo').fill('lan-dev/lanstock-sync');
  await page.locator('#sync-pass').fill(passphrase);
  await page.locator('#sync-pass2').fill(passphrase);
  if (expectSuccess) {
    const put = page.waitForResponse(
      (r) => r.url().includes('/api/git/file/put') && r.request().method() === 'POST' && r.ok(),
      { timeout: 30_000 }
    );
    await page.getByRole('button', { name: /绑定仓库并开始同步/ }).click();
    await put;
    await expect(page.locator('.connected-hero')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.sync-status-copy strong')).toHaveText('所有设备数据已同步', { timeout: 20_000 });
  } else {
    await page.getByRole('button', { name: /绑定仓库并开始同步/ }).click();
    await expect(page.locator('.connected-hero')).toBeVisible({ timeout: 20_000 });
  }
}

async function disableAutoSync(page: Page): Promise<void> {
  const sw = page.getByRole('switch', { name: '自动同步' });
  if ((await sw.getAttribute('aria-checked')) === 'true') {
    await sw.click();
    await expect(sw).toHaveAttribute('aria-checked', 'false');
    await page.waitForTimeout(300);
  }
}

async function syncNowAndWait(page: Page): Promise<void> {
  await expect(page.locator('.connected-hero')).toBeVisible({ timeout: 15_000 });
  const put = page.waitForResponse(
    (r) => r.url().includes('/api/git/file/put') && r.request().method() === 'POST' && r.ok(),
    { timeout: 30_000 }
  );
  await page.getByRole('button', { name: '立即同步' }).click();
  await put;
  await expect(page.locator('.sync-status-copy strong')).toHaveText('所有设备数据已同步', { timeout: 20_000 });
  await page.waitForTimeout(350);
}

test.describe('多端同步（模拟私有仓库）', () => {
  test.setTimeout(120_000);

  test('创建私有仓库、加密上传、第二设备加入、离线双向合并与设备列表', async ({ browser }) => {
    const remote = createFakeGitRemote();
    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();
    await remote.attach(pageA);
    await remote.attach(pageB);

    // A：演示数据 → 登录 → 创建私有仓库 → 首次加密同步
    await seedDemo(pageA);
    await pageA.goto('/sync');
    await createAndConnect(pageA, remote, PASS);
    expect(remote.state.repoCreated).toBe(true);
    expect(remote.state.repoName).toBe('lanstock-sync');
    expect(remote.state.exists).toBe(true);
    expect(remote.state.content).toContain('"encrypted":true');
    expect(remote.state.content).not.toContain('STM32F103C8T6');
    expect(remote.state.content).not.toContain('lanstock-sync-pass-2026');
    await expect(pageA.locator('.device-row')).toHaveCount(1);
    await expect(pageA.locator('.sync-log-row').first()).toContainText('初始化云端');
    await disableAutoSync(pageA);
    // 同步提交使用当前设备名与设备派生邮箱，而不是同步账号的显示名
    expect(remote.state.lastIdentity).toEqual({
      name: expect.any(String),
      email: expect.stringMatching(/^lanstock\+[A-Za-z0-9._-]+@lanstock\.local$/)
    });
    expect(remote.state.lastIdentity?.name.length).toBeGreaterThan(0);
    expect(remote.state.lastIdentity?.name).not.toBe('Lan Dev');

    // B：全新设备（空库）登录并绑定同一个私有仓库，使用相同口令拉取数据
    await pageB.goto('/sync');
    await joinExisting(pageB, remote, PASS, true);
    await expect(pageB.locator('.workspace-count')).toHaveText('13', { timeout: 20_000 });
    await pageB.goto('/inventory');
    await expect(pageB.locator('.inventory-row')).toHaveCount(13);
    await expect(pageB.locator('.inventory-row', { hasText: 'STM32F103C8T6' })).toContainText('6');
    await pageB.goto('/sync');
    await expect(pageB.locator('.connected-hero')).toBeVisible({ timeout: 15_000 });
    await disableAutoSync(pageB);

    // 两台设备关闭自动同步后各自离线新增物料
    await manualInbound(pageA, { mpn: 'OFFLINE-A-01', qty: 5, unitCost: 1.5, location: 'Z-01', batch: 'SYNC-A', category: '电阻' });
    await closeDrawer(pageA);
    await manualInbound(pageB, { mpn: 'OFFLINE-B-02', qty: 7, unitCost: 2, location: 'Z-02', batch: 'SYNC-B', category: '电容' });
    await closeDrawer(pageB);

    // A 先推送自己的离线变更；B 再同步时拉取 A 并推送 B；A 再次同步拉取 B
    await pageA.goto('/sync');
    await syncNowAndWait(pageA);
    expect(remote.state.content).toContain('"encrypted":true');
    expect(remote.state.content).not.toContain('OFFLINE-A-01');

    await pageB.goto('/sync');
    await syncNowAndWait(pageB);
    await expect(pageB.locator('.sync-status-copy p')).toContainText('新增 1 个物料');
    await expect(pageB.locator('.sync-log-row').first()).toContainText('双向合并');

    await pageA.goto('/sync');
    await syncNowAndWait(pageA);
    await expect(pageA.locator('.sync-status-copy p')).toContainText('新增 1 个物料');
    await expect(pageA.locator('.device-row')).toHaveCount(2);
    await expect(pageA.locator('.device-row.is-current')).toContainText('本机');
    await expect(pageA.locator('.workspace-count')).toHaveText('15');
    await expect(pageB.locator('.workspace-count')).toHaveText('15');
    await expect(pageA.locator('.sync-log-row').first()).toContainText('流水');
    await expect(pageA.locator('.sync-info-tile').first()).toContainText('流水并集');
    await pageA.screenshot({ path: test.info().outputPath('sync-connected.png'), fullPage: true });

    // 两端最终拥有彼此的离线物料
    await pageA.goto('/inventory');
    await pageA.locator('.inventory-filters .filter-search input').fill('OFFLINE-B-02');
    await expect(pageA.locator('.inventory-row')).toHaveCount(1);
    await expect(pageA.locator('.inventory-row .stock-cell-top strong')).toHaveText(/7/);
    await expect(pageA.locator('.inventory-row')).toContainText('Z-02');

    await pageB.goto('/inventory');
    await pageB.locator('.inventory-filters .filter-search input').fill('OFFLINE-A-01');
    await expect(pageB.locator('.inventory-row')).toHaveCount(1);
    await expect(pageB.locator('.inventory-row .stock-cell-top strong')).toHaveText(/5/);
    await expect(pageB.locator('.inventory-row')).toContainText('Z-01');

    // 远端仍为密文
    expect(remote.state.content).toContain('"encrypted":true');
    expect(remote.state.content).not.toContain('OFFLINE-A-01');
    expect(remote.state.content).not.toContain('OFFLINE-B-02');

    await contextA.close();
    await contextB.close();
  });

  test('绑定已有仓库时输错口令：提示失败且不污染本地，安全设置中更正口令后成功拉取', async ({ browser }) => {
    const remote = createFakeGitRemote();
    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();
    await remote.attach(pageA);
    await remote.attach(pageB);

    await seedDemo(pageA);
    await pageA.goto('/sync');
    await createAndConnect(pageA, remote, PASS);
    const encryptedBefore = remote.state.content;

    await pageB.goto('/sync');
    await joinExisting(pageB, remote, 'wrong-pass-000', false);
    const errorAlert = pageB.locator('.inline-alert', { hasText: '上次同步失败' });
    await expect(errorAlert).toBeVisible({ timeout: 20_000 });
    await expect(errorAlert).toContainText(/口令/);
    await expect(pageB.locator('.workspace-count')).toHaveText('0');

    // 在安全设置里输入正确口令并保存
    await pageB.locator('.connected-controls').getByRole('button', { name: '安全设置' }).click();
    const modal = pageB.locator('.modal-content');
    await expect(modal).toContainText('安全与同步口令');
    await modal.locator('#sec-pass').fill(PASS);
    await modal.locator('#sec-pass2').fill(PASS);
    const put = pageB.waitForResponse(
      (r) => r.url().includes('/api/git/file/put') && r.request().method() === 'POST' && r.ok(),
      { timeout: 30_000 }
    );
    await modal.locator('.modal-foot').getByRole('button', { name: '保存并同步' }).click();
    await put;
    await expect(modal).toBeHidden({ timeout: 20_000 });
    await expect(pageB.locator('.sync-status-copy strong')).toHaveText('所有设备数据已同步', { timeout: 20_000 });
    await expect(pageB.locator('.workspace-count')).toHaveText('13', { timeout: 20_000 });
    await pageB.goto('/inventory');
    await expect(pageB.locator('.inventory-row')).toHaveCount(13);
    expect(remote.state.content).not.toBe(encryptedBefore);
    expect(remote.state.content).not.toContain('STM32F103C8T6');

    await contextA.close();
    await contextB.close();
  });
});
