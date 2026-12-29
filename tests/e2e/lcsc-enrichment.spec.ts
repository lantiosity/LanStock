import { expect, test, type Page, type Route } from '@playwright/test';
import fs from 'node:fs/promises';
import { manualInbound } from './helpers';

const DETAIL_IMAGE_URL = 'https://assets.lanstock.test/ne555-detail.svg';
const SEARCH_IMAGE_URL = 'https://assets.lanstock.test/ne555-search.svg';
const MISSING_IMAGE_URL = 'https://assets.lanstock.test/missing.svg';
const SVG_IMAGE =
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" fill="#dff3e4"/></svg>';

function makeProduct(over: Record<string, unknown> = {}) {
  return {
    lcscCode: 'C7593',
    mpn: 'NE555DR',
    brand: 'TI(德州仪器)',
    pkg: 'SOIC-8',
    category: '555定时器/计时器',
    description: '精密定时器 NE555，4.5V~16V',
    stock: 120,
    price: 0.38,
    priceTiers: [
      { start: 1, end: 9, price: 0.5 },
      { start: 10, end: -1, price: 0.38 }
    ],
    minBuy: 1,
    moq: 1,
    unit: '个',
    stockStatus: 'yes',
    productUrl: 'https://item.szlcsc.com/8070.html',
    imageUrl: DETAIL_IMAGE_URL,
    datasheetUrl: 'https://datasheet.example/ne555.pdf',
    params: { 工作电压: '4.5V~16V', 输出电流: '200mA' },
    isMro: false,
    supplier: '立创商城',
    minPackageQty: 1,
    minPackageUnit: '个',
    ...over
  };
}

function fulfillJson(route: Route, body: unknown) {
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
}

async function mockImages(page: Page) {
  await page.route('https://assets.lanstock.test/**', (route) =>
    route.fulfill({ status: 200, contentType: 'image/svg+xml', body: SVG_IMAGE })
  );
}

async function mockLcscProduct(
  page: Page,
  product = makeProduct(),
  delayMs = 0,
  detailProduct: Record<string, unknown> = product
) {
  await mockImages(page);
  await page.route(
    /\/api\/lcsc\/(product|detail|item)\//,
    async (route) => {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith('/api/lcsc/item/')) {
        return fulfillJson(route, { item: detailProduct });
      }
      const code = decodeURIComponent(pathname.split('/').pop() || '').toUpperCase();
      if (pathname.startsWith('/api/lcsc/detail/')) {
        return fulfillJson(route, { item: code === product.lcscCode ? detailProduct : null });
      }
      return fulfillJson(route, { item: code === product.lcscCode ? product : null });
    }
  );
}

async function expectLoadedImage(locator: ReturnType<Page['locator']>) {
  await expect(locator).toHaveAttribute('src', /.+/);
  await expect
    .poll(() =>
      locator.evaluate((el) => {
        const img = el as HTMLImageElement;
        return img.complete && img.naturalWidth > 0;
      })
    )
    .toBe(true);
}

test.describe('立创主图、参数补全与图标偏好', () => {
  test('库存导入自动补全主图与参数，未勾选价格时保留表格单价，并可手动切回内置类目图标', async ({ page }) => {
    await mockLcscProduct(page);
    const csvPath = test.info().outputPath('inventory-enrich.csv');
    await fs.writeFile(
      csvPath,
      [
        '立创编号,型号,品牌,封装,分类,描述,库存数量,库存单价(¥),库位,批次,安全库存,供应商',
        'C7593,NE555DR,,,旧分类,原始描述,10,9.99,A-01,,0,立创商城',
        'C7593,NE555DR,,,旧分类,原始描述,2,9.99,A-02,,0,立创商城',
        'C0001,UNKNOWN-1,,,其他,未知商品,5,2.5,A-03,,0,立创商城'
      ].join('\n'),
      'utf8'
    );

    await page.goto('/data');
    await page.locator('.import-card .file-drop input[type=file]').setInputFiles(csvPath);
    await expect(page.locator('.import-preview-table tbody tr')).toHaveCount(3);
    const priceCheckbox = page.locator('#import-lcsc-price');
    await expect(priceCheckbox).toBeVisible();
    await expect(priceCheckbox).not.toBeChecked();
    await expect(page.locator('.import-lcsc-auto')).toContainText('自动补全立创主图、规格参数与类目');

    await page.getByRole('button', { name: /确认合并累加库存（3 行）/ }).click();
    const modal = page.locator('.modal-content');
    await expect(modal).toContainText('含立创编号的行会自动补全立创主图、参数与类目');
    await expect(modal).toContainText('未勾选“从立创商城导入价格”');
    await modal.locator('.modal-foot .btn-primary').click();
    await expect(modal).toBeHidden({ timeout: 20_000 });

    const success = page.locator('.inline-alert.tone-success');
    await expect(success).toContainText('合并累加库存完成');
    await expect(success).toContainText('立创资料：补全 2 行（1/2 个编号）');
    await expect(success).toContainText('1 个编号未查到或查询失败');
    await expect(success).not.toContainText('按立创阶梯价写入');

    await page.goto('/inventory');
    await page.locator('.inventory-filters .filter-search input').fill('C7593');
    const rows = page.locator('.inventory-row');
    await expect(rows).toHaveCount(2);
    for (const row of await rows.all()) {
      await expect(row.locator('.item-glyph')).toHaveClass(/has-image/);
      await expectLoadedImage(row.locator('.item-glyph img.item-glyph-img'));
      await expect(row.locator('.item-glyph img')).toHaveAttribute('src', DETAIL_IMAGE_URL);
      await expect(row).toContainText('¥9.99');
      await expect(row.locator('.cell-category')).toHaveText('555定时器/计时器');
    }

    await rows.filter({ hasText: 'A-01' }).locator('.item-mpn-btn').click();
    const drawer = page.locator('.drawer-panel');
    await expect(drawer).toBeVisible();
    await expectLoadedImage(drawer.locator('.item-drawer-hero .item-glyph img'));
    await expect(drawer.locator('.drawer-code-row .badge').filter({ hasText: '555定时器/计时器' })).toHaveCount(1);
    await expect(drawer.locator('.param-grid')).toContainText('工作电压');
    await expect(drawer.locator('.param-grid')).toContainText('4.5V~16V');
    await expect(drawer.locator('.param-grid')).toContainText('输出电流');
    await expect(drawer.locator('.param-grid')).toContainText('200mA');
    await expect(drawer).toContainText('关键参数 2 项');

    const toggle = drawer.locator('.icon-mode-toggle');
    await expect(toggle).toHaveText('用类目图标');
    await toggle.click();
    await expect(page.locator('.toast-title', { hasText: '已切换为内置类目图标' })).toBeVisible();
    await expect(drawer.locator('.item-drawer-hero .item-glyph img')).toHaveCount(0);
    await expect(drawer.locator('.item-drawer-hero .item-glyph svg')).toHaveCount(1);
    await expect(toggle).toHaveText('用立创主图');
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    await page.reload();
    await page.locator('.inventory-filters .filter-search input').fill('C7593');
    const builtinRow = page.locator('.inventory-row', { hasText: 'A-01' });
    const imageRow = page.locator('.inventory-row', { hasText: 'A-02' });
    await expect(builtinRow.locator('.item-glyph')).not.toHaveClass(/has-image/);
    await expect(builtinRow.locator('.item-glyph img')).toHaveCount(0);
    await expect(builtinRow.locator('.item-glyph svg')).toHaveCount(1);
    await expectLoadedImage(imageRow.locator('.item-glyph img'));

    await builtinRow.locator('.item-mpn-btn').click();
    await expect(drawer.locator('.icon-mode-toggle')).toHaveText('用立创主图');
    await drawer.locator('.icon-mode-toggle').click();
    await expect(page.locator('.toast-title', { hasText: '已切换为立创主图' })).toBeVisible();
    await expectLoadedImage(drawer.locator('.item-drawer-hero .item-glyph img'));
  });

  test('库存导入勾选“从立创商城导入价格”时按数量匹配阶梯价，其余行保留原价', async ({ page }) => {
    // 模拟真实生产路径：详情接口不含人民币阶梯价，价格需另查搜索接口。
    await mockLcscProduct(page, makeProduct(), 300, { ...makeProduct(), price: 0, priceTiers: [] });
    const csvPath = test.info().outputPath('inventory-price.csv');
    await fs.writeFile(
      csvPath,
      [
        '立创编号,型号,库存数量,库存单价(¥),库位',
        'C7593,NE555DR,10,9.99,P-01',
        'C7593,NE555DR,3,9.99,P-02',
        'C0001,UNKNOWN-1,5,2.5,P-03',
        ',NO-CODE,7,1.23,P-04'
      ].join('\n'),
      'utf8'
    );

    await page.goto('/data');
    await page.locator('.import-card .file-drop input[type=file]').setInputFiles(csvPath);
    await expect(page.locator('.import-preview-table tbody tr')).toHaveCount(4);
    const priceCheckbox = page.locator('#import-lcsc-price');
    await expect(priceCheckbox).not.toBeChecked();
    await priceCheckbox.check();
    await expect(page.locator('.import-lcsc-option')).toHaveClass(/is-checked/);

    await page.getByRole('button', { name: /确认合并累加库存（4 行）/ }).click();
    const modal = page.locator('.modal-content');
    await expect(modal).toContainText('已勾选“从立创商城导入价格”');
    await expect(modal).toContainText('按每行导入数量匹配立创阶梯价写入单价');
    await modal.locator('.modal-foot .btn-primary').click();
    await expect(page.locator('.import-enrich-progress')).toContainText('正在从立创商城补全主图与参数');
    await expect(page.locator('.import-confirm-actions .btn-primary')).toContainText('补全立创资料');
    await expect(modal).toBeHidden({ timeout: 20_000 });

    const success = page.locator('.inline-alert.tone-success');
    await expect(success).toContainText('立创资料：补全 2 行（1/2 个编号）');
    await expect(success).toContainText('按立创阶梯价写入 2 行单价，1 行保留原价');

    await page.goto('/inventory');
    const search = page.locator('.inventory-filters .filter-search input');
    await search.fill('C7593');
    const rows = page.locator('.inventory-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: 'P-01' })).toContainText('¥0.38');
    await expect(rows.filter({ hasText: 'P-02' })).toContainText('¥0.50');
    await expect(rows.filter({ hasText: 'P-01' }).locator('.item-glyph img')).toHaveAttribute('src', DETAIL_IMAGE_URL);

    await search.fill('C0001');
    await expect(page.locator('.inventory-row')).toHaveCount(1);
    await expect(page.locator('.inventory-row')).toContainText('¥2.50');
    await expect(page.locator('.inventory-row .item-glyph img')).toHaveCount(0);
    await expect(page.locator('.inventory-row .item-glyph svg')).toHaveCount(1);
    await expect(page.locator('.inventory-row .cell-category')).toHaveText('其他');

    await search.fill('NO-CODE');
    await expect(page.locator('.inventory-row')).toHaveCount(1);
    await expect(page.locator('.inventory-row')).toContainText('¥1.23');
    await expect(page.locator('.inventory-row .item-glyph img')).toHaveCount(0);
  });

  test('立创价格接口限流时显示等待提示，可跳过剩余价格并保留原价完成导入', async ({ page }) => {
    await mockLcscProduct(page, makeProduct(), 0, { ...makeProduct(), price: 0, priceTiers: [] });
    await page.route('**/api/lcsc/product/C7593', (route) =>
      route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'LCSC_UPSTREAM',
            message: '立创商城返回异常响应（HTTP 418），请稍后重试'
          }
        })
      })
    );
    const csvPath = test.info().outputPath('inventory-price-skip.csv');
    await fs.writeFile(
      csvPath,
      ['立创编号,型号,库存数量,库存单价(¥),库位', 'C7593,NE555DR,10,9.99,SKIP-01'].join('\n'),
      'utf8'
    );

    await page.goto('/data');
    await page.locator('.import-card .file-drop input[type=file]').setInputFiles(csvPath);
    await expect(page.locator('.import-preview-table tbody tr')).toHaveCount(1);
    await page.locator('#import-lcsc-price').check();
    await page.getByRole('button', { name: /确认合并累加库存（1 行）/ }).click();
    const modal = page.locator('.modal-content');
    await modal.locator('.modal-foot .btn-primary').click();

    const progress = page.locator('.import-enrich-progress');
    await expect(progress).toContainText('立创价格接口限流，等待约', { timeout: 15_000 });
    const skipButton = page.getByRole('button', { name: '跳过剩余价格' });
    await expect(skipButton).toBeVisible();
    await skipButton.click();
    await expect(modal).toBeHidden({ timeout: 15_000 });

    const success = page.locator('.inline-alert.tone-success');
    await expect(success).toContainText('立创资料：补全 1 行（1/1 个编号）');
    await expect(success).toContainText('按立创阶梯价写入 0 行单价，1 行保留原价');

    await page.goto('/inventory');
    await page.locator('.inventory-filters .filter-search input').fill('C7593');
    const row = page.locator('.inventory-row');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('¥9.99');
    await expect(row.locator('.item-glyph img')).toHaveAttribute('src', DETAIL_IMAGE_URL);
  });

  test('手动入库提交时自动补全立创主图、参数、类目与缺失资料，且保留手填单价', async ({ page }) => {
    await mockLcscProduct(page);
    await manualInbound(page, {
      mpn: 'MANUAL-NE555',
      lcscCode: 'C7593',
      qty: 2,
      unitCost: 1.23,
      location: 'M-01',
      batch: 'MAN-1'
    });
    const drawer = page.locator('.drawer-panel');
    await expectLoadedImage(drawer.locator('.item-drawer-hero .item-glyph img'));
    await expect(drawer.locator('.item-drawer-sub')).toContainText('TI(德州仪器)');
    await expect(drawer.locator('.item-drawer-sub')).toContainText('SOIC-8');
    await expect(drawer).toContainText('精密定时器 NE555');
    await expect(drawer).toContainText('关键参数 2 项');
    await expect(drawer.locator('.param-grid')).toContainText('工作电压');
    await expect(drawer.locator('.param-grid')).toContainText('4.5V~16V');
    await expect(drawer).toContainText('¥1.23');
  });

  test('立创搜索入库前补取商品详情，保存搜索接口缺失的规格参数与主图', async ({ page }) => {
    await mockLcscProduct(page);
    const searchProduct = makeProduct({ imageUrl: SEARCH_IMAGE_URL, params: {} });
    await page.route('**/api/lcsc/search**', (route) =>
      fulfillJson(route, {
        items: [searchProduct],
        page: 1,
        pageSize: 30,
        total: 1,
        totalPages: 1,
        fetchedAt: new Date().toISOString(),
        source: '立创商城'
      })
    );

    await page.goto('/inbound/lcsc?q=NE555');
    const card = page.locator('.lcsc-card');
    await expect(card).toHaveCount(1);
    await card.getByRole('button', { name: '入库' }).click();
    const modal = page.locator('.modal-content');
    await expect(modal).toBeVisible();
    await modal.locator('#lcsc-qty').fill('4');
    await modal.locator('#lcsc-loc').fill('S-01');
    await modal.locator('#lcsc-batch').fill('LC-DETAIL-1');
    await modal.locator('.modal-foot .btn-primary').click();
    await expect(modal).toBeHidden({ timeout: 20_000 });
    await expect(page.locator('.inline-alert.tone-success')).toContainText('已入库：');

    await page.goto('/inventory');
    await page.locator('.inventory-filters .filter-search input').fill('C7593');
    const row = page.locator('.inventory-row');
    await expect(row).toHaveCount(1);
    await expect(row.locator('.item-glyph img')).toHaveAttribute('src', DETAIL_IMAGE_URL);
    await expectLoadedImage(row.locator('.item-glyph img'));
    await row.locator('.item-mpn-btn').click();
    const drawer = page.locator('.drawer-panel');
    await expect(drawer).toContainText('关键参数 2 项');
    await expect(drawer.locator('.param-grid')).toContainText('工作电压');
    await expect(drawer.locator('.param-grid')).toContainText('4.5V~16V');
    await expect(drawer.locator('.param-grid')).toContainText('输出电流');
  });

  test('订单导入确认时自动补全主图与参数，并保留订单单价', async ({ page }) => {
    await mockLcscProduct(page, makeProduct(), 300);
    const csvPath = test.info().outputPath('order-enrich.csv');
    await fs.writeFile(
      csvPath,
      [
        '订单编号,SO20261230001',
        '下单时间,2026-12-29 10:00:00',
        '商品编号,厂家型号,商品名称,品牌,封装,订购数量(修改后),发货数量,商品单价',
        'C7593,NE555DR,精密定时器,TI(德州仪器),SOIC-8,20,20,0.45'
      ].join('\n'),
      'utf8'
    );

    await page.goto('/inbound/order');
    await page.locator('.file-drop input[type=file]').setInputFiles(csvPath);
    const row = page.locator('.order-table tbody tr');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('NE555DR');
    await page.getByRole('button', { name: /确认入库 1 项/ }).click();
    await expect(page.locator('.order-confirm-actions .btn-primary')).toContainText('正在补全资料');
    await expect(page).toHaveURL(/\/history\?focus=/, { timeout: 20_000 });

    await page.goto('/inventory');
    await page.locator('.inventory-filters .filter-search input').fill('C7593');
    const inventoryRow = page.locator('.inventory-row');
    await expect(inventoryRow).toHaveCount(1);
    await expect(inventoryRow.locator('.item-glyph img')).toHaveAttribute('src', DETAIL_IMAGE_URL);
    await expectLoadedImage(inventoryRow.locator('.item-glyph img'));
    await expect(inventoryRow).toContainText('¥0.45');
    await expect(inventoryRow.locator('.cell-category')).toHaveText('555定时器/计时器');
    await inventoryRow.locator('.item-mpn-btn').click();
    const drawer = page.locator('.drawer-panel');
    await expect(drawer).toContainText('关键参数 2 项');
    await expect(drawer.locator('.param-grid')).toContainText('工作电压');
    await expect(drawer.locator('.param-grid')).toContainText('4.5V~16V');
  });

  test('立创主图加载失败时回退为内置类目图标', async ({ page }) => {
    const broken = makeProduct({ imageUrl: MISSING_IMAGE_URL });
    await mockLcscProduct(page, broken);
    await page.route('https://assets.lanstock.test/**', (route) => route.fulfill({ status: 404, body: 'not found' }));

    await manualInbound(page, {
      mpn: 'BROKEN-IMAGE-NE555',
      lcscCode: 'C7593',
      qty: 1,
      unitCost: 0.5,
      location: 'F-01'
    });
    const drawer = page.locator('.drawer-panel');
    await expect(drawer.locator('.item-drawer-hero .item-glyph img')).toHaveCount(0);
    await expect(drawer.locator('.item-drawer-hero .item-glyph svg')).toHaveCount(1);
    await expect(drawer.locator('.item-drawer-hero .item-glyph')).not.toHaveClass(/has-image/);
    await expect(drawer.locator('.param-grid')).toContainText('工作电压');
    await expect(drawer.locator('.icon-mode-toggle')).toHaveText('用类目图标');

    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await page.goto('/inventory');
    await page.locator('.inventory-filters .filter-search input').fill('C7593');
    const row = page.locator('.inventory-row');
    await expect(row).toHaveCount(1);
    await expect(row.locator('.item-glyph img')).toHaveCount(0);
    await expect(row.locator('.item-glyph svg')).toHaveCount(1);
    await expect(row.locator('.cell-category')).toHaveText('555定时器/计时器');
  });
});
