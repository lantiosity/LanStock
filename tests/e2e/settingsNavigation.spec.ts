import { expect, test } from '@playwright/test';
import { manualInbound } from './helpers';

test.describe('设置页分组导航', () => {
  test.use({ viewport: { width: 1440, height: 1000 } });

  test('设置枢纽按分组进入外观、工作区、数据和更新子页面并可返回', async ({ page }) => {
    await page.goto('/settings');
    await expect(page.getByRole('heading', { level: 1, name: '设置' })).toBeVisible();
    await expect(page.locator('.settings-group-title')).toHaveText(['个性化', '工作区与数据', '软件', '相关功能']);
    await expect(page.locator('.settings-nav-card')).toHaveCount(9);
    await expect(page.locator('.settings-nav-card', { hasText: '外观与主题' })).toBeVisible();
    await expect(page.locator('.settings-nav-card', { hasText: '软件更新' })).toContainText('v0.2.1');

    await page.locator('.settings-nav-card', { hasText: '外观与主题' }).click();
    await expect(page).toHaveURL(/\/settings\/appearance$/);
    await expect(page.getByRole('heading', { level: 1, name: '外观与主题' })).toBeVisible();
    await expect(page.locator('.appearance-card')).toBeVisible();
    await page.getByRole('link', { name: '返回设置' }).click();
    await expect(page).toHaveURL(/\/settings$/);

    await page.locator('.settings-nav-card', { hasText: '工作区与身份' }).click();
    await expect(page).toHaveURL(/\/settings\/workspace$/);
    await expect(page.getByRole('heading', { level: 1, name: '工作区与身份' })).toBeVisible();
    await expect(page.locator('#set-workspace')).toBeVisible();
    await page.getByRole('link', { name: '返回设置' }).click();

    await page.locator('.settings-nav-card', { hasText: '演示数据与本机数据' }).click();
    await expect(page).toHaveURL(/\/settings\/data$/);
    await expect(page.getByRole('heading', { level: 1, name: '演示数据与本机数据' })).toBeVisible();
    await expect(page.getByRole('button', { name: '载入演示数据', exact: true })).toBeVisible();
    await expect(page.locator('.settings-note-card')).toContainText('数据存在哪里');
    const capacityCard = page.locator('section[aria-labelledby="data-capacity-title"]');
    await expect(capacityCard).toBeVisible();
    await expect(capacityCard.getByRole('heading', { level: 3, name: '数据规模评估' })).toBeVisible();
    await expect(capacityCard).toContainText('建议范围内');
    await expect(capacityCard).toContainText('25.0 MiB');
    await page.getByRole('link', { name: '返回设置' }).click();

    await page.locator('.settings-nav-card', { hasText: '软件更新' }).click();
    await expect(page).toHaveURL(/\/settings\/update$/);
    await expect(page.getByRole('heading', { level: 1, name: '软件更新' })).toBeVisible();
    await expect(page.locator('#software-update')).toBeVisible();
    await page.getByRole('link', { name: '返回设置' }).click();

    await page.locator('.settings-nav-card', { hasText: '关于 LanStock' }).click();
    await expect(page).toHaveURL(/\/about$/);
    await expect(page.getByRole('heading', { level: 1, name: '关于 LanStock' })).toBeVisible();
  });

  test('未知设置子路径回落到设置枢纽', async ({ page }) => {
    await page.goto('/settings/not-a-section');
    await expect(page.getByRole('heading', { level: 1, name: '设置' })).toBeVisible();
    await expect(page.locator('.settings-nav-card')).toHaveCount(9);
  });

  test('历史流水压缩：先导出完整备份，再把旧流水转为期初结转', async ({ page }) => {
    test.setTimeout(90_000);
    await manualInbound(page, {
      mpn: 'COMPACT-E2E',
      brand: '测试品牌',
      pkg: '0603',
      category: '电阻',
      qty: 5,
      unitCost: 2,
      location: 'C-01',
      minStock: 1
    });
    await page.goto('/settings/data');
    const card = page.locator('section[aria-labelledby="data-capacity-title"]');
    await expect(card).toContainText('尚未执行历史流水期初结转');
    await card.getByRole('button', { name: /压缩历史流水/ }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('压缩历史流水');
    await page.locator('#compaction-retention').selectOption('0');
    const downloadPromise = page.waitForEvent('download');
    await dialog.getByRole('button', { name: '导出完整备份并压缩' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^lanstock-backup-.*\.json$/);
    await expect(dialog).toBeHidden({ timeout: 20_000 });
    await expect(card).toContainText('上次期初结转');
    await page.goto('/history');
    await expect(page.locator('.history-card', { hasText: '期初结转' }).first()).toBeVisible();
  });
});
