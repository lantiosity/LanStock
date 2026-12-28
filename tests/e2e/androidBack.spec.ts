import { expect, test, type Page } from '@playwright/test';
import { seedDemo } from './helpers';

async function pressAndroidBack(page: Page): Promise<void> {
  await page.evaluate(() => window.dispatchEvent(new Event('lanstock:android-back')));
}

async function installExitCounter(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __androidBackExitCount: number }).__androidBackExitCount = 0;
    window.addEventListener('lanstock:android-back-exit', () => {
      (window as unknown as { __androidBackExitCount: number }).__androidBackExitCount += 1;
    });
  });
}

test.describe('Android 返回键：层级导航', () => {
  test('子页面返回业务父级而非上一历史页面，顶层逐级回到首页后触发退出', async ({ page }) => {
    await installExitCounter(page);
    await page.goto('/history');
    await expect(page.getByRole('heading', { level: 1, name: '出入库流水' })).toBeVisible();

    // 从流水页通过应用内导航进入入库子页：浏览器历史上一页是流水，业务父页应为入库工作台。
    await page.keyboard.press('Control+K');
    await expect(page.locator('.command-content')).toBeVisible();
    await page.locator('.command-input').fill('手动录入');
    await page.locator('.command-item', { hasText: '手动录入物料' }).click();
    await expect(page).toHaveURL(/\/inbound\/manual$/);
    await expect(page.getByRole('heading', { level: 1, name: '手动录入物料' })).toBeVisible();

    await pressAndroidBack(page);
    await expect(page).toHaveURL(/\/inbound$/);
    await expect(page.getByRole('heading', { level: 1, name: '入库工作台' })).toBeVisible();

    await pressAndroidBack(page);
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('把每一颗元件');

    await pressAndroidBack(page);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __androidBackExitCount: number }).__androidBackExitCount))
      .toBe(1);
    await expect(page).toHaveURL(/\/$/);
  });

  test('物料详情抽屉打开时返回先关闭抽屉，再返回首页', async ({ page }) => {
    await seedDemo(page);
    await page.goto('/inventory');
    await page.locator('.inventory-row .item-mpn-btn').first().click();
    await expect(page.locator('.drawer-panel')).toBeVisible();
    await expect(page).toHaveURL(/\/inventory\?item=/);

    await pressAndroidBack(page);
    await expect(page.locator('.drawer-panel')).toHaveCount(0);
    await expect(page).toHaveURL(/\/inventory$/);

    await pressAndroidBack(page);
    await expect(page).toHaveURL(/\/$/);
  });

  test.describe('移动端更多面板', () => {
    test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

    test('更多面板打开时返回先关闭面板，不离开当前页面', async ({ page }) => {
      await page.goto('/history');
      await page.locator('.mobile-nav-item', { hasText: '更多' }).click();
      const sheet = page.locator('.mobile-more-sheet');
      await expect(sheet).toBeVisible();
      await pressAndroidBack(page);
      await expect(sheet).toBeHidden();
      await expect(page).toHaveURL(/\/history$/);
    });
  });
});
