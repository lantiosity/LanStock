import { expect, test } from '@playwright/test';

test.describe('立创商城在线检索', () => {
  test.setTimeout(120_000);

  test('在线搜索 NE555、真实翻页、按数量阶梯价入库并进入库存', async ({ page }) => {
    await page.goto('/inbound/lcsc?q=NE555');
    await expect(page.locator('.lcsc-card').first()).toBeVisible({ timeout: 45_000 });
    await expect(page.locator('.lcsc-card').first()).toContainText('NE555');
    await expect(page.locator('.lcsc-card').first().locator('.code-tag')).toContainText(/^C\d+$/);
    await expect(page.locator('.lcsc-data-note')).toContainText('人民币参考价');
    const firstPageFirstCode = (await page.locator('.lcsc-card .code-tag').first().innerText()).trim();
    const firstPageCount = await page.locator('.lcsc-card').count();
    expect(firstPageCount).toBeGreaterThan(0);
    expect(firstPageCount).toBeLessThanOrEqual(30);

    // NE555 的结果超过一页：验证真实翻页会返回不同的商品
    const pagination = page.locator('.pagination-bar');
    await expect(pagination).toBeVisible();
    await expect(pagination).toContainText('第 1 /');
    await page.locator('.pagination-num').filter({ hasText: /^2$/ }).click();
    await expect(page).toHaveURL(/page=2/);
    await expect(page.locator('.lcsc-results-meta')).toContainText('第 2 /');
    await expect(page.locator('.lcsc-card').first()).toBeVisible({ timeout: 45_000 });
    const secondPageFirstCode = (await page.locator('.lcsc-card .code-tag').first().innerText()).trim();
    expect(secondPageFirstCode).not.toBe(firstPageFirstCode);
    await page.locator('.pagination-btn', { hasText: '上一页' }).click();
    await expect(page).not.toHaveURL(/page=2/);
    await expect(page.locator('.lcsc-results-meta')).toContainText('第 1 /');
    await expect(page.locator('.lcsc-card').first()).toBeVisible({ timeout: 45_000 });
    expect((await page.locator('.lcsc-card .code-tag').first().innerText()).trim()).toBe(firstPageFirstCode);

    // 第一张卡片入库
    const firstCard = page.locator('.lcsc-card').first();
    const code = firstPageFirstCode;
    const model = (await firstCard.locator('.lcsc-title h3').innerText()).trim();
    await firstCard.getByRole('button', { name: '入库' }).click();
    const modal = page.locator('.modal-content');
    await expect(modal).toBeVisible();
    await expect(modal).toContainText(model);
    await modal.locator('#lcsc-qty').fill('2');
    await modal.locator('#lcsc-loc').fill('LC-E2E');
    await modal.locator('#lcsc-batch').fill('LC-ONLINE');
    await modal.locator('#lcsc-notes').fill('在线搜索入库');
    await modal.locator('.modal-foot .btn-primary').click();
    await expect(modal).toBeHidden({ timeout: 20_000 });
    await expect(page.locator('.inline-alert.tone-success')).toContainText('已入库：');

    await page.goto('/inventory');
    await page.locator('.inventory-filters .filter-search input').fill('LC-E2E');
    await expect(page.locator('.inventory-row')).toHaveCount(1);
    await expect(page.locator('.inventory-row')).toContainText(code);
    await expect(page.locator('.inventory-row .stock-cell-top strong')).toHaveText(/2/);
    await expect(page.locator('.inventory-row')).toContainText('LC-ONLINE');
  });
});
