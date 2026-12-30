import { expect, test } from '@playwright/test';
import { seedDemo } from './helpers';

test.describe('外观主题与关于页面', () => {
  test.use({ viewport: { width: 1440, height: 1000 } });

  test('多套配色与深色模式即时生效、持久化并在关于页面同步展示', async ({ page }) => {
    await page.goto('/settings/appearance');
    const card = page.locator('.appearance-card');
    await expect(card).toBeVisible();
    await expect(page.locator('[data-theme-option]')).toHaveCount(4);
    await expect(page.locator('[data-mode-option]')).toHaveCount(3);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'forest');
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'light');
    await expect(card.locator('.theme-palette-info strong')).toHaveText(['森林绿', '海湾蓝', '紫罗兰', '赤陶橙']);
    await expect(card.locator('.theme-mode-text strong')).toHaveText(['浅色', '深色', '跟随系统']);
    await expect.poll(() => page.evaluate(() => localStorage.getItem('lanstock.theme.v1'))).toContain('"forest"');

    await page.locator('[data-theme-option="ocean"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'ocean');
    await expect(page.locator('[data-theme-option="ocean"]')).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('.appearance-status')).toContainText('海湾蓝 · 浅色模式');
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--brand').trim())).toBe('#1b4f6e');
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#12374f');
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(237, 242, 245)');

    await page.locator('[data-mode-option="dark"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await expect(page.locator('[data-mode-option="dark"]')).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('.appearance-status')).toContainText('海湾蓝 · 深色模式');
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#0c141a');
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('lanstock.theme.v1') || '{}'))).toEqual({
      palette: 'ocean',
      mode: 'dark'
    });
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(12, 20, 26)');
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.querySelector('.appearance-card')!).backgroundColor)).toBe('rgb(19, 32, 41)');
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.querySelector('.appearance-card')!).color)).toBe('rgb(228, 237, 243)');
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('dark');

    // 刷新后保持配色与深色模式。
    await page.reload();
    await expect(page.locator('.appearance-card')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'ocean');
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await expect(page.locator('[data-theme-option="ocean"]')).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('[data-mode-option="dark"]')).toHaveAttribute('aria-checked', 'true');

    // 侧栏“关于”入口与关于页面信息。
    await page.locator('.sidebar .nav-item', { hasText: '关于' }).click();
    await expect(page).toHaveURL(/\/about$/);
    await expect(page.getByRole('heading', { level: 1, name: '关于 LanStock' })).toBeVisible();
    await expect(page.locator('.about-hero')).toBeVisible();
    await expect(page.locator('.about-info-list')).toContainText('v0.2.0-alpha.5');
    await expect(page.locator('[data-testid="about-runtime"]')).toContainText('Web / PWA');
    await expect(page.locator('[data-testid="about-theme"]')).toContainText('海湾蓝');
    await expect(page.locator('[data-testid="about-theme"]')).toContainText('深色');
    await expect(page.locator('.about-value-item')).toHaveCount(4);
    await expect(page.locator('.about-feature-item')).toHaveCount(6);
    await expect(page.locator('.about-stack-group')).toHaveCount(4);
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.querySelector('.about-section')!).backgroundColor)).toBe('rgb(19, 32, 41)');

    await page.locator('.about-inline-link').click();
    await expect(page).toHaveURL(/\/settings\/appearance$/);
    await page.getByRole('button', { name: '恢复默认' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'forest');
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'light');
    await expect(page.locator('[data-theme-option="forest"]')).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('[data-mode-option="light"]')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('button', { name: '恢复默认' })).toBeHidden();
  });

  test('跟随系统模式随 prefers-color-scheme 自动切换并持久化', async ({ page }) => {
    await page.goto('/settings/appearance');
    await page.locator('[data-mode-option="system"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme-mode', 'system');
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'light');
    await expect(page.locator('[data-mode-option="system"]')).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('.appearance-card')).toContainText('当前系统为浅色外观');
    await expect(page.locator('.appearance-status')).toContainText('森林绿 · 浅色模式');
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#153e35');

    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await expect(page.locator('.appearance-card')).toContainText('当前系统为深色外观');
    await expect(page.locator('.appearance-status')).toContainText('森林绿 · 深色模式');
    await expect(page.locator('[data-mode-option="system"]')).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#0e1413');
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(14, 20, 19)');
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('lanstock.theme.v1') || '{}'))).toEqual({
      palette: 'forest',
      mode: 'system'
    });

    // 重新加载时仍按系统深色显示，系统切回浅色后实时跟随。
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme-mode', 'system');
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'light');
    await expect(page.locator('.appearance-status')).toContainText('森林绿 · 浅色模式');
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#153e35');
  });
});

test.describe('移动端关于页入口', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test('通过更多面板进入关于页面并适配移动端布局', async ({ page }) => {
    await seedDemo(page);
    await page.locator('.mobile-nav-item', { hasText: '更多' }).click();
    const sheet = page.locator('.mobile-more-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('.sheet-link')).toHaveCount(6);
    await sheet.locator('.sheet-link', { hasText: '关于 LanStock' }).click();
    await expect(page).toHaveURL(/\/about$/);
    await expect(page.getByRole('heading', { level: 1, name: '关于 LanStock' })).toBeVisible();
    await expect(page.locator('.about-hero')).toBeVisible();
    await expect(page.locator('.about-value-item')).toHaveCount(4);
    await expect(page.locator('.about-feature-item')).toHaveCount(6);
    await expect(page.locator('[data-testid="about-theme"]')).toContainText('森林绿');
    await expect(page.locator('[data-testid="about-theme"]')).toContainText('浅色');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(2);
    await page.screenshot({ path: test.info().outputPath('about-mobile.png'), fullPage: false });
  });
});
