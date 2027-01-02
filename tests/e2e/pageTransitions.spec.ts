import { expect, test, type Page } from '@playwright/test';

async function pageTransitionStyle(page: Page): Promise<{
  direction: string | null;
  animationName: string;
  animationDuration: string;
  delay: string;
}> {
  return page.locator('.page-transition').evaluate((element) => {
    const style = window.getComputedStyle(element);
    return {
      direction: element.getAttribute('data-transition-direction'),
      animationName: style.animationName,
      animationDuration: style.animationDuration,
      delay: style.animationDelay
    };
  });
}

function durationInMs(value: string): number {
  if (value.endsWith('ms')) return Number.parseFloat(value);
  if (value.endsWith('s')) return Number.parseFloat(value) * 1000;
  return Number.parseFloat(value);
}

test.describe('页面切换动画', () => {
  test.use({ viewport: { width: 1440, height: 1000 } });

  test('点击导航前进使用右滑进入，浏览器后退使用左滑进入，导航激活态同步过渡', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.page-transition')).toBeVisible();
    await expect(page.locator('.nav-item.is-active', { hasText: '工作台' })).toBeVisible();
    expect((await pageTransitionStyle(page)).direction).toBe('forward');

    await page.locator('.nav-item', { hasText: '库存' }).click();
    await expect(page).toHaveURL(/\/inventory$/);
    await expect(page.getByRole('heading', { level: 1, name: '库存管理' })).toBeVisible();
    const forward = await pageTransitionStyle(page);
    expect(forward.direction).toBe('forward');
    expect(forward.animationName).toBe('pageEnterForward');
    expect(durationInMs(forward.animationDuration)).toBeGreaterThan(200);
    const activeNavAnimation = await page
      .locator('.nav-item.is-active', { hasText: '库存' })
      .evaluate((element) => window.getComputedStyle(element).animationName);
    expect(activeNavAnimation).toContain('navActiveIn');

    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('把每一颗元件');
    const back = await pageTransitionStyle(page);
    expect(back.direction).toBe('back');
    expect(back.animationName).toBe('pageEnterBack');
    expect(durationInMs(back.animationDuration)).toBeGreaterThan(200);
  });

  test('系统开启减少动态效果时页面与导航动画立即完成', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/');
    await expect(page.locator('.page-transition')).toBeVisible();
    expect(await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);

    await page.locator('.nav-item', { hasText: '库存' }).click();
    await expect(page).toHaveURL(/\/inventory$/);
    await expect(page.getByRole('heading', { level: 1, name: '库存管理' })).toBeVisible();
    const reduced = await pageTransitionStyle(page);
    expect(reduced.direction).toBe('forward');
    expect(durationInMs(reduced.animationDuration)).toBeLessThan(1);
    expect(durationInMs(reduced.delay)).toBe(0);
    const activeNavDuration = await page
      .locator('.nav-item.is-active', { hasText: '库存' })
      .evaluate((element) => window.getComputedStyle(element).animationDuration);
    expect(durationInMs(activeNavDuration)).toBeLessThan(1);
    await page.evaluate(() => {
      document.documentElement.dataset.target = 'android';
    });
    const androidReducedMotion = await page.locator('.page-transition').evaluate((element) => {
      return window.getComputedStyle(element).animationName;
    });
    expect(androidReducedMotion).toBe('none');
  });

  test('Android 原生目标使用更短更轻的页面滑入，继续限制整页动画开销', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.page-transition')).toBeVisible();
    await page.evaluate(() => {
      document.documentElement.dataset.target = 'android';
    });
    await page.locator('.nav-item', { hasText: '库存' }).click();
    await expect(page).toHaveURL(/\/inventory$/);
    await expect(page.getByRole('heading', { level: 1, name: '库存管理' })).toBeVisible();
    const style = await pageTransitionStyle(page);
    expect(style.direction).toBe('forward');
    expect(style.animationName).toBe('androidPageEnterForward');
    expect(durationInMs(style.animationDuration)).toBeLessThanOrEqual(250);
  });

  test('后退到库存页后更改筛选查询参数不会重新播放整页进入动画', async ({ page }) => {
    await page.goto('/inventory');
    await expect(page.getByRole('heading', { level: 1, name: '库存管理' })).toBeVisible();
    await page.locator('.nav-item', { hasText: '设置' }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByRole('heading', { level: 1, name: '设置' })).toBeVisible();
    await expect(page.locator('.page-transition')).toBeVisible();
    expect((await pageTransitionStyle(page)).direction).toBe('forward');

    await page.goBack();
    await expect(page).toHaveURL(/\/inventory$/);
    await expect(page.getByRole('heading', { level: 1, name: '库存管理' })).toBeVisible();
    const back = await pageTransitionStyle(page);
    expect(back.direction).toBe('back');
    expect(back.animationName).toBe('pageEnterBack');

    // 等后退进入动画结束后监听后续 animationstart，确保同路径查询变化不会重新触发。
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      const target = window as Window & { __pageTransitionAnimationStarts?: string[] };
      target.__pageTransitionAnimationStarts = [];
      document.addEventListener(
        'animationstart',
        (event) => {
          const element = event.target as Element | null;
          if (element instanceof Element && element.classList.contains('page-transition')) {
            target.__pageTransitionAnimationStarts!.push((event as AnimationEvent).animationName);
          }
        },
        true
      );
    });

    await page.locator('.status-tab', { hasText: '待补货' }).click();
    await expect(page).toHaveURL(/status=restock/);
    await expect(page.locator('.page-transition')).toHaveAttribute('data-transition-direction', 'back');
    const afterFilter = await pageTransitionStyle(page);
    expect(afterFilter.direction).toBe('back');
    expect(afterFilter.animationName).toBe('pageEnterBack');
    await page.locator('.status-tab', { hasText: '库存正常' }).click();
    await expect(page).toHaveURL(/status=ok/);
    await page.waitForTimeout(250);
    const starts = await page.evaluate(
      () => (window as Window & { __pageTransitionAnimationStarts?: string[] }).__pageTransitionAnimationStarts ?? []
    );
    expect(starts).toEqual([]);
  });
});

test.describe('移动端页面切换与底部导航反馈', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test('移动端页面按方向滑入，底部导航激活项显示轻量指示动画', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.page-transition')).toBeVisible();
    await page.locator('.mobile-nav-item', { hasText: '库存' }).click();
    await expect(page).toHaveURL(/\/inventory$/);
    await expect(page.getByRole('heading', { level: 1, name: '库存管理' })).toBeVisible();
    const style = await pageTransitionStyle(page);
    expect(style.direction).toBe('forward');
    expect(style.animationName).toBe('pageEnterForward');
    const indicatorAnimation = await page
      .locator('.mobile-nav-item.is-active:not(.mobile-nav-center)')
      .evaluate((element) => window.getComputedStyle(element, '::before').animationName);
    expect(indicatorAnimation).toContain('mobileIndicatorIn');
    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('把每一颗元件');
    await expect.poll(async () => (await pageTransitionStyle(page)).direction).toBe('back');
  });

  test('“更多”半屏面板从下方滑入，关闭时下滑退出后再卸载', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.page-transition')).toBeVisible();
    await page.locator('.mobile-nav-item', { hasText: '更多' }).click();
    const sheet = page.locator('.mobile-more-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet).not.toHaveClass(/is-closing/);
    const opening = await sheet.evaluate((element) => {
      const style = window.getComputedStyle(element);
      return { name: style.animationName, transform: style.transform };
    });
    expect(opening.name).toBe('sheetUp');

    await sheet.getByRole('button', { name: '关闭' }).click();
    await expect(sheet).toHaveClass(/is-closing/);
    const closing = await sheet.evaluate((element) => ({
      name: window.getComputedStyle(element).animationName,
      overlayClosing: Boolean(document.querySelector('.modal-overlay.is-closing'))
    }));
    expect(closing.name).toBe('sheetDown');
    expect(closing.overlayClosing).toBe(true);
    await expect(sheet).toHaveCount(0, { timeout: 2_000 });
    await expect(page.locator('.modal-overlay')).toHaveCount(0);
  });
});
