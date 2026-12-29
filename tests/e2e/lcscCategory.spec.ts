import { expect, test, type Route } from '@playwright/test';

const CATEGORY = '555定时器/计时器';

const product = {
  lcscCode: 'C7593',
  mpn: 'NE555DR',
  brand: 'TI(德州仪器)',
  pkg: 'SOIC-8',
  category: CATEGORY,
  description: '精密定时器 NE555，4.5V~16V',
  stock: 120,
  price: 0.38,
  priceTiers: [{ start: 1, end: -1, price: 0.38 }],
  minBuy: 1,
  moq: 1,
  unit: '个',
  stockStatus: 'yes',
  productUrl: 'https://item.szlcsc.com/8070.html',
  imageUrl: '',
  datasheetUrl: '',
  params: { 工作电压: '4.5V~16V', 输出电流: '200mA' },
  isMro: false,
  supplier: '立创商城',
  minPackageQty: 1,
  minPackageUnit: '个'
};

function fulfillJson(route: Route, body: unknown) {
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
}

test.describe('立创商城类目标签', () => {
  test('立创搜索卡片显示原始类目，入库后库存列表与筛选项使用该标签', async ({ page }) => {
    await page.route('**/api/lcsc/search**', (route) =>
      fulfillJson(route, {
        items: [product],
        page: 1,
        pageSize: 30,
        total: 1,
        totalPages: 1,
        fetchedAt: new Date().toISOString(),
        source: '立创商城'
      })
    );
    await page.route('**/api/lcsc/product/C7593', (route) => fulfillJson(route, { item: product }));
    await page.route('**/api/lcsc/detail/C7593', (route) => fulfillJson(route, { item: product }));
    await page.route('**/api/lcsc/item/8070', (route) => fulfillJson(route, { item: product }));

    await page.goto('/inbound/lcsc?q=NE555');
    const card = page.locator('.lcsc-card');
    await expect(card).toHaveCount(1);
    await expect(card.locator('.lcsc-tags')).toContainText(CATEGORY);
    await expect(card.locator('.lcsc-tags .badge').filter({ hasText: CATEGORY })).toHaveCount(1);

    await card.getByRole('button', { name: '入库' }).click();
    const modal = page.locator('.modal-content');
    await expect(modal).toBeVisible();
    await expect(modal).toContainText(CATEGORY);
    await modal.locator('#lcsc-qty').fill('2');
    await modal.locator('#lcsc-loc').fill('LC-CAT-1');
    await modal.locator('#lcsc-batch').fill('LC-CAT-B1');
    await modal.locator('.modal-foot .btn-primary').click();
    await expect(modal).toBeHidden({ timeout: 20_000 });
    await expect(page.locator('.inline-alert.tone-success')).toContainText('已入库：');

    await page.goto('/inventory');
    const row = page.locator('.inventory-row', { hasText: 'LC-CAT-B1' });
    await expect(row).toHaveCount(1);
    await expect(row.locator('.cell-category')).toHaveText(CATEGORY);
    await expect(row.locator('.cell-category')).toHaveAttribute('title', CATEGORY);
    await expect(page.locator('select[aria-label="按分类筛选"] option').filter({ hasText: CATEGORY })).toHaveCount(1);
  });

  test('手动入库带出立创商城类目并保留在物料详情与库存卡片中', async ({ page }) => {
    await page.route('**/api/lcsc/product/C7593', (route) => fulfillJson(route, { item: product }));
    await page.route('**/api/lcsc/detail/C7593', (route) => fulfillJson(route, { item: product }));
    await page.route('**/api/lcsc/item/8070', (route) => fulfillJson(route, { item: product }));

    await page.goto('/inbound/manual');
    await page.locator('.lcsc-assist input').fill('C7593');
    await page.getByRole('button', { name: '带出资料' }).click();
    await expect(page.locator('.lookup-result')).toContainText('NE555DR');
    await expect(page.locator('#manual-mpn')).toHaveValue('NE555DR');
    await expect(page.locator('#manual-category')).toHaveValue(CATEGORY);
    await expect(page.locator('#manual-category option').filter({ hasText: CATEGORY })).toHaveCount(1);

    await page.locator('#manual-qty').fill('3');
    await page.locator('#manual-loc').fill('LC-CAT-2');
    await page.locator('#manual-batch').fill('LC-CAT-B2');
    await page.getByRole('button', { name: '确认入库' }).click();
    await expect(page).toHaveURL(/\/inventory\?item=/, { timeout: 15_000 });
    const drawer = page.locator('.drawer-panel');
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('.drawer-code-row .badge').filter({ hasText: CATEGORY })).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    const row = page.locator('.inventory-row', { hasText: 'LC-CAT-B2' });
    await expect(row).toHaveCount(1);
    await expect(row.locator('.cell-category')).toHaveText(CATEGORY);
    await expect(row.locator('.item-glyph')).toHaveClass(/glyph-tone-green/);
  });
});
