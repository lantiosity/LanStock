import { expect, test } from '@playwright/test';
import { seedDemo } from './helpers';

test.describe('PWA 离线能力', () => {
  test('Service Worker 接管后断网重载，工作台与本地库存仍可用', async ({ page, context }) => {
    await seedDemo(page);
    const sw = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return { supported: false, active: false, controller: false };
      const registration = await navigator.serviceWorker.ready;
      // 等待 clientsClaim 完成接管
      await new Promise((resolve) => { setTimeout(resolve, 900); });
      return {
        supported: true,
        active: Boolean(registration.active),
        controller: Boolean(navigator.serviceWorker.controller)
      };
    });
    expect(sw.supported).toBe(true);
    expect(sw.active).toBe(true);
    expect(sw.controller).toBe(true);

    await context.setOffline(true);
    try {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 });
      await expect(page.locator('.hero-panel h1')).toContainText(/(夜深了|早上好|中午好|下午好|晚上好)，\S/, { timeout: 15_000 });
      await expect(page.locator('.workspace-count')).toHaveText('13');
      await expect(page.locator('.demo-banner')).toBeVisible();
      // 离线客户端路由与 IndexedDB 库存读取
      await page.locator('.nav-item', { hasText: '库存' }).click();
      await expect(page).toHaveURL(/\/inventory/);
      await expect(page.locator('.inventory-row')).toHaveCount(13);
      await expect(page.locator('.inventory-row', { hasText: 'STM32F103C8T6' })).toContainText('6');
    } finally {
      await context.setOffline(false);
    }
  });
});
