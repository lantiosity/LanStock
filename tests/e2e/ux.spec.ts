import { expect, test } from '@playwright/test';
import { closeDrawer, seedDemo } from './helpers';

test.describe('全局体验', () => {
  test('全局搜索（Ctrl+K）：定位库存物料与功能页面', async ({ page }) => {
    await seedDemo(page);
    await page.keyboard.press('Control+k');
    const palette = page.locator('.command-content');
    await expect(palette).toBeVisible();
    const input = palette.locator('.command-input');
    await input.fill('STM32F103C8T6');
    await expect(palette).toContainText('库存物料');
    const itemResult = palette.locator('.command-item', { hasText: 'STM32F103C8T6' }).first();
    await expect(itemResult).toContainText('C8734');
    await itemResult.click();
    await expect(page).toHaveURL(/\/inventory\?item=/);
    await expect(page.locator('.drawer-panel')).toBeVisible();
    await expect(page.locator('.drawer-panel')).toContainText('STM32F103C8T6');
    await closeDrawer(page);

    await page.keyboard.press('Control+k');
    await expect(palette).toBeVisible();
    await palette.locator('.command-input').fill('扫码入库');
    await palette.locator('.command-item', { hasText: '扫描包装二维码入库' }).first().click();
    await expect(page).toHaveURL(/\/inbound\/scan$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('扫码入库');
  });

  test('库存批量打印物料标签（二维码 + 型号）', async ({ page, context }) => {
    await context.addInitScript(() => {
      window.print = () => undefined;
    });
    await seedDemo(page);
    await page.goto('/inventory');
    const row = page.locator('.inventory-row', { hasText: 'STM32F103C8T6' });
    await row.locator('input[type=checkbox]').check();
    const printButton = page.getByRole('button', { name: /打印标签 \(1\)/ });
    await expect(printButton).toBeEnabled();
    const popupPromise = context.waitForEvent('page');
    await printButton.click();
    const popup = await popupPromise;
    await popup.waitForLoadState('domcontentloaded');
    await expect(popup.locator('.label')).toHaveCount(1);
    await expect(popup.locator('.mpn')).toHaveText('STM32F103C8T6');
    await expect(popup.locator('.code')).toHaveText('C8734');
    await expect(popup.locator('.qr')).toHaveAttribute('src', /^data:image\/png;base64,/);
    await expect(popup.locator('.chip', { hasText: 'A-01' })).toBeVisible();
    await expect(popup.locator('.label .tag')).toHaveText('单片机(MCU/MPU/SOC)');
    await expect(popup.locator('.print-toolbar')).toBeVisible();
    await expect(popup.locator('.print-toolbar')).toContainText('95 × 40 mm');
    const columns = await popup.locator('.label-grid').evaluate((element) => getComputedStyle(element).gridTemplateColumns);
    expect(columns.trim().split(/\s+/)).toHaveLength(2);
    // 打印媒体下隐藏预览工具栏与页眉，标签按 A4 版式输出。
    await popup.emulateMedia({ media: 'print' });
    await expect(popup.locator('.print-toolbar')).toBeHidden();
    await expect(popup.locator('.print-head')).toBeHidden();
    const printPadding = await popup.locator('.sheet').evaluate((element) => getComputedStyle(element).paddingLeft);
    expect(printPadding).toBe('0px');
    await expect(popup.locator('.label')).toBeVisible();
    await popup.close();
  });
});

test.describe('移动端布局', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test('底部导航、库存卡片、抽屉与更多面板；页面无横向溢出', async ({ page }) => {
    await seedDemo(page);
    await expect(page.locator('.sidebar')).toBeHidden();
    await expect(page.locator('.mobile-nav')).toBeVisible();
    await expect(page.locator('.mobile-nav-item')).toHaveCount(5);
    await expect(page.locator('.hero-panel')).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('mobile-dashboard.png'), fullPage: false });

    for (const path of ['/', '/inventory', '/inbound', '/inbound/manual', '/outbound', '/outbound/quick', '/history', '/sync', '/storage', '/data', '/settings', '/about']) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(350);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `移动端横向溢出：${path}`).toBeLessThanOrEqual(2);
    }

    await page.goto('/inventory');
    await expect(page.locator('.inventory-table-wrap')).toBeHidden();
    await expect(page.locator('.inv-card')).toHaveCount(13);
    await page.locator('.inv-card', { hasText: 'STM32F103C8T6' }).click();
    await expect(page.locator('.drawer-panel')).toBeVisible();
    await expect(page.locator('.drawer-panel')).toContainText('STM32F103C8T6');
    await page.locator('.drawer-panel').getByRole('button', { name: '关闭' }).click();
    await expect(page.locator('.drawer-panel')).toBeHidden();

    await page.locator('.mobile-nav-item', { hasText: '更多' }).click();
    const sheet = page.locator('.mobile-more-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('.sheet-link')).toHaveCount(6);
    await expect(sheet.locator('.sheet-link', { hasText: '团队服务器' })).toBeVisible();
    await expect(sheet.locator('.sheet-link', { hasText: '关于 LanStock' })).toBeVisible();
    await sheet.locator('.sheet-link', { hasText: '出入库流水' }).click();
    await expect(page).toHaveURL(/\/history$/);
    await expect(page.locator('.history-card').first()).toBeVisible();

    await page.locator('.mobile-nav-item', { hasText: '入库' }).click();
    await expect(page).toHaveURL(/\/inbound$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('入库工作台');
  });

  test('点击按钮、链接及其子元素不叠加 Android/移动端系统蓝色点击高亮', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.mobile-nav-item').first()).toBeVisible();
    const samples = await page.evaluate(() => {
      const selectors = ['.mobile-nav-item', '.mobile-nav-item *', '.topbar-search', '.topbar-mobile-brand'];
      return selectors.map((selector) => {
        const element = document.querySelector(selector);
        return {
          selector,
          present: Boolean(element),
          tapHighlight: element
            ? getComputedStyle(element).getPropertyValue('-webkit-tap-highlight-color').trim()
            : null
        };
      });
    });
    for (const sample of samples) {
      expect(sample.present, sample.selector).toBe(true);
      expect(sample.tapHighlight, sample.selector).toMatch(/^(transparent|rgba\(0, 0, 0, 0\))$/);
    }
  });

  test('顶部状态栏与底部手势区安全区：顶栏、页面内容、Toast 与底部导航不被系统区域遮挡', async ({ page }) => {
    await seedDemo(page);
    await page.goto('/inventory');
    await expect(page.locator('.topbar')).toBeVisible();
    await expect(page.locator('.inv-card')).toHaveCount(13);
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--safe-top', '32px');
      document.documentElement.style.setProperty('--safe-bottom', '24px');
    });

    const readLayout = () =>
      page.evaluate(() => {
        const measure = (selector: string) => {
          const element = document.querySelector(selector);
          if (!element) return null;
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return {
            top: rect.top,
            bottom: rect.bottom,
            height: rect.height,
            paddingTop: style.paddingTop,
            paddingBottom: style.paddingBottom,
            zIndex: Number(style.zIndex) || 0
          };
        };
        return {
          shellPaddingTop: getComputedStyle(document.querySelector('.app-shell')!).paddingTop,
          scrim: measure('.app-status-bar-scrim'),
          topbar: measure('.topbar'),
          brand: measure('.topbar-mobile-brand'),
          page: measure('.page-container'),
          toast: measure('.toast-region'),
          nav: measure('.mobile-nav'),
          navItem: measure('.mobile-nav-item'),
          scrollY: window.scrollY,
          innerHeight: window.innerHeight
        };
      });

    const layout = await readLayout();
    expect(layout.shellPaddingTop).toBe('32px');
    expect(layout.scrim).toMatchObject({ top: 0, height: 32 });
    expect(layout.topbar).toMatchObject({ top: 32, bottom: 90, height: 58 });
    expect(layout.brand!.top).toBeGreaterThanOrEqual(32);
    expect(layout.brand!.bottom).toBeLessThanOrEqual(90);
    expect(layout.page!.top).toBeGreaterThanOrEqual(90);
    expect(layout.toast!.top).toBeCloseTo(100, 0);
    expect(layout.nav).toMatchObject({ bottom: 844, height: 88 });
    expect(layout.nav!.paddingBottom).toBe('24px');
    expect(layout.navItem!.bottom).toBeLessThanOrEqual(layout.innerHeight - 24);
    expect(layout.scrim!.zIndex).toBeGreaterThan(layout.topbar!.zIndex);

    // 滚动后顶栏仍停留在状态栏安全区下方，顶部遮罩继续盖住状态栏区域。
    await page.evaluate(() => window.scrollTo(0, 600));
    await page.waitForTimeout(150);
    const scrolled = await readLayout();
    expect(scrolled.scrollY).toBeGreaterThan(0);
    expect(scrolled.topbar!.top).toBeCloseTo(32, 0);
    expect(scrolled.topbar!.bottom).toBeCloseTo(90, 0);
    expect(scrolled.scrim).toMatchObject({ top: 0, height: 32 });
  });
});
