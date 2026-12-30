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
      const target = window as Window & { __labelPrintCalls?: number };
      target.__labelPrintCalls = 0;
      // 预览窗口会继承本 stub，记录自动打印与手动点击打印的调用次数，避免弹出真实打印对话框。
      window.print = () => {
        target.__labelPrintCalls = (target.__labelPrintCalls ?? 0) + 1;
      };
    });
    const cspViolations: string[] = [];
    context.on('page', (popupPage) => {
      popupPage.on('console', (message) => {
        if (/Content Security Policy/i.test(message.text())) cspViolations.push(message.text());
      });
    });
    await seedDemo(page);
    // 生产静态服务（pnpm start）对页面下发 CSP：script-src 'self'，不含 unsafe-inline。
    const csp = (await page.request.get('/')).headers()['content-security-policy'] ?? '';
    const scriptSrc = csp
      .split(';')
      .map((directive) => directive.trim())
      .find((directive) => directive.startsWith('script-src '));
    expect(scriptSrc).toBe("script-src 'self'");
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
    const printCalls = () =>
      popup.evaluate(() => (window as Window & { __labelPrintCalls?: number }).__labelPrintCalls ?? 0);
    // 标签文档已移除内联脚本；生产 CSP 生效时自动打印仍由 opener 侧在加载完成后触发。
    await expect(popup.locator('script')).toHaveCount(0);
    await expect(popup.locator('[onclick], [onload]')).toHaveCount(0);
    expect(await popup.locator('#label-print-btn').getAttribute('onclick')).toBeNull();
    await expect.poll(printCalls, { timeout: 10_000 }).toBe(1);
    // 点击预览窗口中的“打印 / 另存为 PDF”：opener 侧绑定的 click 监听器调用 print()。
    await popup.locator('#label-print-btn').click();
    await expect.poll(printCalls).toBe(2);
    expect(cspViolations, '生产 CSP 不应拦截标签预览的打印交互').toEqual([]);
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

  test('物料抽屉外部资料链接走统一外部浏览器入口：Web 在新标签页打开且不离开当前页', async ({ page }) => {
    await page.addInitScript(() => {
      const target = window as Window & { __openedExternalUrls?: string[] };
      target.__openedExternalUrls = [];
      window.open = ((url?: string | URL, targetName?: string, features?: string) => {
        target.__openedExternalUrls?.push(`${String(url)}|${targetName ?? ''}|${features ?? ''}`);
        return null;
      }) as typeof window.open;
    });
    await seedDemo(page);
    await page.goto('/inventory');
    await page.locator('.inventory-row', { hasText: 'STM32F103C8T6' }).click();
    const drawer = page.locator('.drawer-panel');
    await expect(drawer).toBeVisible();
    const productLink = drawer.locator('.drawer-link', { hasText: '立创商城商品页' });
    // 保留 href / target 供复制链接与可访问性使用，点击时由统一 helper 打开。
    await expect(productLink).toHaveAttribute('href', 'https://item.szlcsc.com/9243.html');
    await expect(productLink).toHaveAttribute('target', '_blank');
    await productLink.click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as Window & { __openedExternalUrls?: string[] }).__openedExternalUrls ?? [])
      )
      .toEqual(['https://item.szlcsc.com/9243.html|_blank|noopener,noreferrer']);
    await expect(page).toHaveURL(/\/inventory\?item=/);
    await expect(drawer).toBeVisible();
  });

  test('扫码出库：纯型号、立创编号与包装码都能匹配库存并进入出库表单', async ({ page }) => {
    await seedDemo(page);
    await page.goto('/outbound/scan');
    const input = page.getByLabel('扫码枪或粘贴条码内容');
    const submit = page.getByRole('button', { name: '识别并出库' });

    // 含空白的长文本不会被误当型号：停留在扫码页并给出无法识别提示。
    await input.fill('hello world, no part here');
    await submit.click();
    await expect(page).toHaveURL(/\/outbound\/scan$/);
    await expect(page.locator('.scan-result-card')).toContainText('无法识别');

    // 纯型号：按 MPN 匹配库存并预填 1 件。
    await input.fill('STM32F103C8T6');
    await submit.click();
    await expect(page).toHaveURL(/\/outbound\/quick\?item=[^&]+&qty=1$/);
    await expect(page.locator('.outbound-selected-item')).toContainText('STM32F103C8T6');
    await expect(page.locator('.qty-input-wrap input')).toHaveValue('1');

    // 立创包装码：仍按包装数量预填（不超过该条目可用库存）。
    await page.goto('/outbound/scan');
    await input.fill('{on:SO-E2E-1,pc:C8734,pm:STM32F103C8T6,qty:5,pdi:E2E-PKG-1}');
    await submit.click();
    await expect(page).toHaveURL(/\/outbound\/quick\?item=[^&]+&qty=5$/);
    await expect(page.locator('.outbound-selected-item')).toContainText('STM32F103C8T6');

    // 纯立创编号：仍按编号匹配库存，数量默认 1 件。
    await page.goto('/outbound/scan');
    await input.fill('C8734');
    await submit.click();
    await expect(page).toHaveURL(/\/outbound\/quick\?item=[^&]+&qty=1$/);
    await expect(page.locator('.outbound-selected-item')).toContainText('STM32F103C8T6');
  });

  test('设置页“上次启动”只在挂载时取值，重渲染不会刷新时间', async ({ page }) => {
    await page.goto('/settings/workspace');
    const foot = page.locator('.settings-note-foot');
    await expect(foot).toContainText('上次启动：');
    const initialText = (await foot.textContent()) ?? '';
    // 将页面内 Date.now 拨快 10 分钟后触发一次重渲染：若每次渲染都读取 Date.now()，这里会显示新时间。
    await page.evaluate(() => {
      const realNow = Date.now.bind(Date);
      const jumped = realNow() + 10 * 60_000;
      Date.now = () => jumped;
    });
    await page.locator('#set-workspace').fill('稳定性验证');
    await expect(page.locator('.settings-saved-hint')).toContainText('有尚未保存的修改');
    await expect(foot).toHaveText(initialText);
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

    for (const path of ['/', '/inventory', '/inbound', '/inbound/manual', '/outbound', '/outbound/quick', '/history', '/sync', '/storage', '/data', '/settings', '/settings/appearance', '/settings/workspace', '/settings/data', '/settings/update', '/about']) {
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
