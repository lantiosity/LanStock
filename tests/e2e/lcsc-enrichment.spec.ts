import { expect, test, type Page, type Route } from '@playwright/test';
import fs from 'node:fs/promises';
import { expandOperationCard, manualInbound } from './helpers';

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
    /\/api\/lcsc\/(product|detail|item|price)\//,
    async (route) => {
      if (delayMs > 0) await new Promise((resolve) => { setTimeout(resolve, delayMs); });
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

  test('库存导入勾选“从立创商城导入价格”时仅为零单价行按数量匹配阶梯价，已有非 0 价格保留原价', async ({ page }) => {
    // 模拟真实生产路径：详情接口不含人民币阶梯价，价格由快速价格接口在库存保存后后台补全。
    await mockLcscProduct(page, makeProduct(), 300, { ...makeProduct(), price: 0, priceTiers: [] });
    const csvPath = test.info().outputPath('inventory-price.csv');
    await fs.writeFile(
      csvPath,
      [
        '立创编号,型号,库存数量,库存单价(¥),库位',
        'C7593,NE555DR,10,0,P-01',
        'C7593,NE555DR,3,0,P-02',
        'C7593,NE555DR,4,5.55,P-03',
        'C0001,UNKNOWN-1,5,0,P-04',
        ',NO-CODE,7,1.23,P-05'
      ].join('\n'),
      'utf8'
    );

    await page.goto('/data');
    await page.locator('.import-card .file-drop input[type=file]').setInputFiles(csvPath);
    await expect(page.locator('.import-preview-table tbody tr')).toHaveCount(5);
    const priceCheckbox = page.locator('#import-lcsc-price');
    await expect(priceCheckbox).not.toBeChecked();
    await priceCheckbox.check();
    await expect(page.locator('.import-lcsc-option')).toHaveClass(/is-checked/);

    await page.getByRole('button', { name: /确认合并累加库存（5 行）/ }).click();
    const modal = page.locator('.modal-content');
    await expect(modal).toContainText('已勾选“从立创商城导入价格”');
    await expect(modal).toContainText(
      '库存会先保存；随后仅对库存单价为 0 的条目在后台按当前库存数量匹配立创阶梯价'
    );
    await expect(modal).toContainText('已有非 0 单价');
    await modal.locator('.modal-foot .btn-primary').click();
    await expect(page.locator('.import-enrich-progress')).toContainText('正在从立创商城补全主图与参数');
    await expect(page.locator('.import-confirm-actions .btn-primary')).toContainText('补全立创资料');
    await expect(modal).toBeHidden({ timeout: 20_000 });

    const success = page.locator('.inline-alert.tone-success');
    await expect(success).toContainText('立创资料：补全 3 行（1/2 个编号）');
    await expect(success).toContainText(
      '立创价格：库存已保存，正在后台为 3 个零单价条目补全阶梯价，可继续操作或切换页面。'
    );
    const priceToast = page.locator('.toast', { hasText: '立创价格后台补全完成' });
    await expect(priceToast.locator('.toast-desc')).toContainText('已为 2 个零价格条目写入立创阶梯价', {
      timeout: 15_000
    });
    await expect(priceToast.locator('.toast-desc')).toContainText('另有 1 个条目未获取到价格，已保留原价');

    await page.goto('/inventory');
    const search = page.locator('.inventory-filters .filter-search input');
    await search.fill('C7593');
    const rows = page.locator('.inventory-row');
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: 'P-01' })).toContainText('¥0.38');
    await expect(rows.filter({ hasText: 'P-02' })).toContainText('¥0.50');
    await expect(rows.filter({ hasText: 'P-03' })).toContainText('¥5.55');
    await expect(rows.filter({ hasText: 'P-01' }).locator('.item-glyph img')).toHaveAttribute('src', DETAIL_IMAGE_URL);
    await expect(rows.filter({ hasText: 'P-03' }).locator('.item-glyph img')).toHaveAttribute('src', DETAIL_IMAGE_URL);

    await search.fill('C0001');
    await expect(page.locator('.inventory-row')).toHaveCount(1);
    await expect(page.locator('.inventory-row')).toContainText('¥0.00');
    await expect(page.locator('.inventory-row .item-glyph img')).toHaveCount(0);
    await expect(page.locator('.inventory-row .item-glyph svg')).toHaveCount(1);
    await expect(page.locator('.inventory-row .cell-category')).toHaveText('其他');

    await search.fill('NO-CODE');
    await expect(page.locator('.inventory-row')).toHaveCount(1);
    await expect(page.locator('.inventory-row')).toContainText('¥1.23');
    await expect(page.locator('.inventory-row .item-glyph img')).toHaveCount(0);
  });

  test('库存导入先保存，不等待价格；切换页面或刷新后仍保留库存，随后后台补全价格', async ({ page }) => {
    test.setTimeout(90_000);
    const product = makeProduct();
    await mockImages(page);
    await page.route('**/api/lcsc/detail/C7593', (route) => fulfillJson(route, { item: product }));
    let priceRequests = 0;
    let releasePrice!: () => void;
    const priceGate = new Promise<void>((resolve) => {
      releasePrice = resolve;
    });
    await page.route('**/api/lcsc/price/C7593', async (route) => {
      priceRequests += 1;
      await priceGate;
      try {
        await fulfillJson(route, { item: product });
      } catch {
        // 刷新页面时旧请求会被浏览器中止，忽略已失效路由的响应失败。
      }
    });
    const csvPath = test.info().outputPath('inventory-price-background.csv');
    await fs.writeFile(
      csvPath,
      [
        '立创编号,型号,库存数量,库存单价(¥),库位',
        'C7593,NE555DR,10,0,SAFE-01',
        'C7593,NE555DR,10,0,SAFE-02'
      ].join('\n'),
      'utf8'
    );

    await page.goto('/data');
    await page.locator('.import-card .file-drop input[type=file]').setInputFiles(csvPath);
    await expect(page.locator('.import-preview-table tbody tr')).toHaveCount(2);
    await page.locator('#import-lcsc-price').check();
    await page.getByRole('button', { name: /确认合并累加库存（2 行）/ }).click();
    const modal = page.locator('.modal-content');
    await expect(modal).toContainText('库存会先保存；随后仅对库存单价为 0 的条目在后台按当前库存数量匹配立创阶梯价');
    await modal.locator('.modal-foot .btn-primary').click();

    // 价格接口一直未返回，但导入应在补全资料后立即保存并关闭确认框，不等待价格。
    await expect(modal).toBeHidden({ timeout: 10_000 });
    const success = page.locator('.inline-alert.tone-success');
    await expect(success).toContainText('立创资料：补全 2 行（1/1 个编号）');
    await expect(success).toContainText(
      '立创价格：库存已保存，正在后台为 2 个零单价条目补全阶梯价，可继续操作或切换页面。'
    );
    await expect.poll(() => priceRequests, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);

    // 价格尚未返回时切换页面，库存已经存在且保持原单价 0。
    await page.goto('/inventory');
    const search = page.locator('.inventory-filters .filter-search input');
    await search.fill('C7593');
    await expect(page.locator('.inventory-row')).toHaveCount(2);
    await expect(page.locator('.inventory-row', { hasText: 'SAFE-01' })).toContainText('¥0.00');
    await expect(page.locator('.inventory-row', { hasText: 'SAFE-02' })).toContainText('¥0.00');

    // 直接刷新页面（等价于彻底离开导入流程）：库存仍在，随后由启动后的后台任务补全价格。
    await page.reload();
    await expect(search).toBeVisible();
    await search.fill('C7593');
    await expect(page.locator('.inventory-row')).toHaveCount(2);
    await expect(page.locator('.inventory-row', { hasText: 'SAFE-01' })).toContainText('¥0.00');
    await expect(page.locator('.inventory-row', { hasText: 'SAFE-02' })).toContainText('¥0.00');
    releasePrice();
    await expect(page.locator('.inventory-row', { hasText: 'SAFE-01' })).toContainText('¥0.38', { timeout: 20_000 });
    await expect(page.locator('.inventory-row', { hasText: 'SAFE-02' })).toContainText('¥0.38');
    await expect(page.locator('.inventory-row', { hasText: 'SAFE-01' }).locator('.item-glyph img')).toHaveAttribute(
      'src',
      DETAIL_IMAGE_URL
    );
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
    await expect(page.locator('.order-confirm-actions .btn-primary')).toBeDisabled();
    await expect(page.locator('#order-location')).toBeDisabled();
    await expect(page.locator('#order-batch')).toBeDisabled();
    await expect(row.locator('input[type=number]').first()).toBeDisabled();
    await expect(page.getByRole('button', { name: '重新选择' })).toBeDisabled();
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

  test('订单预览手动补全期间锁定编辑，完成后保留用户修改的数量与单价', async ({ page }) => {
    await mockLcscProduct(page, makeProduct(), 1200);
    const csvPath = test.info().outputPath('order-enrich-edit.csv');
    await fs.writeFile(
      csvPath,
      [
        '订单编号,SO20261230002',
        '下单时间,2026-12-29 10:00:00',
        '商品编号,厂家型号,商品名称,品牌,封装,订购数量(修改后),发货数量,商品单价',
        'C7593,NE555DR,旧描述,TI(德州仪器),SOIC-8,20,20,0.45'
      ].join('\n'),
      'utf8'
    );

    await page.goto('/inbound/order');
    await page.locator('.file-drop input[type=file]').setInputFiles(csvPath);
    const row = page.locator('.order-table tbody tr');
    await expect(row).toHaveCount(1);
    const qtyInput = row.locator('input[type=number]').nth(0);
    const priceInput = row.locator('input[type=number]').nth(1);
    await qtyInput.fill('7');
    await priceInput.fill('2.5');

    await page.getByRole('button', { name: /从立创补全资料/ }).click();
    await expect(page.getByRole('button', { name: /补全中/ })).toBeDisabled();
    await expect(row.locator('input[type=checkbox]')).toBeDisabled();
    await expect(qtyInput).toBeDisabled();
    await expect(priceInput).toBeDisabled();
    await expect(page.locator('#order-location')).toBeDisabled();
    await expect(page.getByRole('button', { name: '重新选择' })).toBeDisabled();
    await expect(page.locator('.order-confirm-actions .btn-primary')).toBeDisabled();

    await expect(row).toContainText('已补全', { timeout: 20_000 });
    await expect(qtyInput).toBeEnabled();
    await expect(priceInput).toBeEnabled();
    await expect(qtyInput).toHaveValue('7');
    await expect(priceInput).toHaveValue('2.5');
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

  test('后台空闲自动补全缺失的立创资料，并只为零价格条目补全阶梯价', async ({ page }) => {
    test.setTimeout(60_000);
    const product7593 = makeProduct();
    const product8734 = makeProduct({
      lcscCode: 'C8734',
      mpn: 'STM32F103C8T6',
      brand: 'ST(意法半导体)',
      pkg: 'LQFP-48',
      category: '微控制器(MCU)',
      description: '主流增强型 ARM Cortex-M3 MCU',
      imageUrl: 'https://assets.lanstock.test/stm32-detail.svg',
      productUrl: 'https://item.szlcsc.com/7454.html',
      datasheetUrl: 'https://datasheet.example/stm32.pdf',
      params: { 工作电压: '2.0V~3.6V', 内核: 'Cortex-M3' },
      price: 8.2,
      priceTiers: [
        { start: 1, end: 9, price: 9.5 },
        { start: 10, end: 99, price: 8.2 },
        { start: 100, end: -1, price: 7.8 }
      ]
    });
    const byCode: Record<string, unknown> = { C7593: product7593, C8734: product8734 };
    await mockImages(page);
    let phase: 'import' | 'background' = 'import';
    let detailCalls = 0;
    const priceCalls: string[] = [];
    await page.route(/\/api\/lcsc\/(product|detail|item|price)\//, async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const code = decodeURIComponent(pathname.split('/').pop() || '').toUpperCase();
      if (pathname.startsWith('/api/lcsc/detail/')) {
        detailCalls += 1;
        if (phase === 'import') {
          return route.fulfill({
            status: 502,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 'LCSC_UPSTREAM', message: '立创商城暂时不可用' } })
          });
        }
        await new Promise((resolve) => { setTimeout(resolve, 250); });
        return fulfillJson(route, { item: byCode[code] ?? null });
      }
      if (pathname.startsWith('/api/lcsc/product/')) {
        if (phase === 'import') {
          return route.fulfill({
            status: 502,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 'LCSC_UPSTREAM', message: '立创商城暂时不可用' } })
          });
        }
        return fulfillJson(route, { item: byCode[code] ?? null });
      }
      if (pathname.startsWith('/api/lcsc/price/')) {
        priceCalls.push(code);
        return fulfillJson(route, { item: byCode[code] ?? null });
      }
      return fulfillJson(route, { item: byCode[code] ?? null });
    });

    const csvPath = test.info().outputPath('inventory-background-enrich.csv');
    await fs.writeFile(
      csvPath,
      [
        '立创编号,型号,库存数量,库存单价(¥),库位',
        'C7593,NE555DR,10,0,BG-01',
        'C8734,STM32F103C8T6,50,5.55,BG-02'
      ].join('\n'),
      'utf8'
    );
    await page.goto('/data');
    await page.locator('.import-card .file-drop input[type=file]').setInputFiles(csvPath);
    await expect(page.locator('.import-preview-table tbody tr')).toHaveCount(2);
    await page.getByRole('button', { name: /确认合并累加库存（2 行）/ }).click();
    const modal = page.locator('.modal-content');
    await modal.locator('.modal-foot .btn-primary').click();
    await expect(modal).toBeHidden({ timeout: 20_000 });
    await expect(page.locator('.inline-alert.tone-success')).toContainText(
      '立创资料：补全 0 行（0/2 个编号），2 个编号未查到或查询失败'
    );
    phase = 'background';

    // 导入阶段详情失败后，应用空闲时会自动重试并补全资料；无需前往库存页手动触发。
    await page.goto('/inventory');
    const search = page.locator('.inventory-filters .filter-search input');
    await search.fill('C7593');
    const ne555Row = page.locator('.inventory-row');
    await expect(ne555Row).toHaveCount(1);
    await expect(ne555Row.locator('.item-glyph img')).toHaveAttribute('src', DETAIL_IMAGE_URL, { timeout: 20_000 });
    await expect(ne555Row).toContainText('¥0.38', { timeout: 20_000 });
    await expect(ne555Row.locator('.cell-category')).toHaveText('555定时器/计时器');

    await search.fill('C8734');
    const stmRow = page.locator('.inventory-row');
    await expect(stmRow).toHaveCount(1);
    await expect(stmRow.locator('.item-glyph img')).toHaveAttribute(
      'src',
      'https://assets.lanstock.test/stm32-detail.svg',
      { timeout: 20_000 }
    );
    await expect(stmRow).toContainText('¥5.55');
    await expect(stmRow.locator('.cell-category')).toHaveText('微控制器(MCU)');
    await expect
      .poll(() => priceCalls.slice().sort(), { timeout: 15_000 })
      .toEqual(['C7593']);
    expect(detailCalls).toBeGreaterThanOrEqual(4);
    expect((await page.locator('.inline-alert').count())).toBe(0);

    await page.goto('/history');
    const card = await expandOperationCard(page, '立创价格补全');
    await expect(card).toContainText('操作人 后台补全');
    await expect(card.locator('.history-lines')).toContainText('调价');
    await expect(card.locator('.history-lines')).toContainText('¥0.38');
    await expect(card.locator('.history-lines')).toContainText('原 ¥0.00');
  });

  test('库存页主动补全：显示进度、可跳过剩余价格，已有非 0 价格不导入且成本调整可撤销', async ({ page }) => {
    test.setTimeout(90_000);
    const product7593 = makeProduct();
    const product8734 = makeProduct({
      lcscCode: 'C8734',
      mpn: 'STM32F103C8T6',
      brand: 'ST(意法半导体)',
      pkg: 'LQFP-48',
      category: '微控制器(MCU)',
      description: '主流增强型 ARM Cortex-M3 MCU',
      imageUrl: 'https://assets.lanstock.test/stm32-detail.svg',
      productUrl: 'https://item.szlcsc.com/7454.html',
      datasheetUrl: 'https://datasheet.example/stm32.pdf',
      params: { 工作电压: '2.0V~3.6V', 内核: 'Cortex-M3' },
      price: 8.2,
      priceTiers: [
        { start: 1, end: 9, price: 9.5 },
        { start: 10, end: 99, price: 8.2 },
        { start: 100, end: -1, price: 7.8 }
      ]
    });
    const product1001 = makeProduct({
      lcscCode: 'C1001',
      mpn: 'UNKNOWN-1',
      brand: '示例品牌',
      pkg: 'SOP-8',
      description: '已有单价的示例物料',
      imageUrl: 'https://assets.lanstock.test/keep-detail.svg',
      productUrl: 'https://item.szlcsc.com/1001.html',
      datasheetUrl: 'https://datasheet.example/1001.pdf',
      params: { 封装形式: 'SOP-8' }
    });
    const byCode: Record<string, unknown> = { C7593: product7593, C8734: product8734, C1001: product1001 };
    await mockImages(page);
    let phase: 'setup' | 'active' = 'setup';
    let setupDetailCalls = 0;
    const setupProductCalls: string[] = [];
    const setupPriceCalls: string[] = [];
    const activeDetailCalls: string[] = [];
    const activePriceCalls: string[] = [];
    await page.route(/\/api\/lcsc\/(product|detail|item|price)\//, async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const code = decodeURIComponent(pathname.split('/').pop() || '').toUpperCase();
      const failure = () =>
        route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'LCSC_UPSTREAM', message: '立创商城返回异常响应（HTTP 418），请稍后重试' } })
        });
      if (pathname.startsWith('/api/lcsc/detail/')) {
        if (phase === 'setup') {
          setupDetailCalls += 1;
          return route.fulfill({
            status: 502,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 'LCSC_UPSTREAM', message: '立创商城暂时不可用' } })
          });
        }
        activeDetailCalls.push(code);
        await new Promise((resolve) => { setTimeout(resolve, 2000); });
        return fulfillJson(route, { item: byCode[code] ?? null });
      }
      if (pathname.startsWith('/api/lcsc/product/')) {
        if (phase === 'setup') {
          setupProductCalls.push(code);
          return route.fulfill({
            status: 502,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 'LCSC_UPSTREAM', message: '立创商城暂时不可用' } })
          });
        }
        return fulfillJson(route, { item: byCode[code] ?? null });
      }
      if (pathname.startsWith('/api/lcsc/price/')) {
        if (phase === 'setup') {
          setupPriceCalls.push(code);
          return route.fulfill({
            status: 502,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 'LCSC_UPSTREAM', message: '立创商城暂时不可用' } })
          });
        }
        activePriceCalls.push(code);
        if (code === 'C8734') return failure();
        return fulfillJson(route, { item: byCode[code] ?? null });
      }
      return fulfillJson(route, { item: byCode[code] ?? null });
    });

    const csvPath = test.info().outputPath('inventory-active-enrich.csv');
    await fs.writeFile(
      csvPath,
      [
        '立创编号,型号,库存数量,库存单价(¥),库位',
        'C7593,NE555DR,10,0,ACT-01',
        'C8734,STM32F103C8T6,50,0,ACT-02',
        'C1001,UNKNOWN-1,5,4.5,ACT-03'
      ].join('\n'),
      'utf8'
    );
    await page.goto('/data');
    await page.locator('.import-card .file-drop input[type=file]').setInputFiles(csvPath);
    await expect(page.locator('.import-preview-table tbody tr')).toHaveCount(3);
    await page.getByRole('button', { name: /确认合并累加库存（3 行）/ }).click();
    const modal = page.locator('.modal-content');
    await modal.locator('.modal-foot .btn-primary').click();
    await expect(modal).toBeHidden({ timeout: 20_000 });
    await expect(page.locator('.inline-alert.tone-success')).toContainText(
      '立创资料：补全 0 行（0/3 个编号），3 个编号未查到或查询失败'
    );

    // 等待后台空闲任务补资料与价格各尝试一次并失败（本次会话不再重试这些条目），再切到主动补全。
    await expect
      .poll(() => setupProductCalls.slice().sort(), { timeout: 20_000 })
      .toEqual(['C1001', 'C1001', 'C7593', 'C7593', 'C8734', 'C8734']);
    await expect
      .poll(() => setupPriceCalls.slice().sort(), { timeout: 20_000 })
      .toEqual(['C7593', 'C8734']);
    expect(setupDetailCalls).toBe(6);
    await page.waitForTimeout(400);
    phase = 'active';

    await page.goto('/inventory');
    const enrichButton = page.locator('.toolbar-actions').getByRole('button', { name: '补全立创信息' });
    await expect(enrichButton).toBeEnabled();
    await enrichButton.click();
    const confirmModal = page.locator('.modal-content');
    await expect(confirmModal).toContainText('主动补全库存立创信息？');
    await expect(confirmModal).toContainText('3 个条目缺少主图、参数、类目、品牌、封装、描述或链接');
    await expect(confirmModal).toContainText('2 个库存单价为 0 的条目');
    await expect(confirmModal).toContainText('1 个已有非 0 单价的条目不会导入或覆盖立创价格');
    await confirmModal.locator('.modal-foot .btn-primary').click();

    const banner = page.locator('.inventory-page .inline-alert');
    await expect(banner).toContainText('正在补全库存立创信息');
    await expect(banner).toContainText(/正在处理 \d+\/3 个立创编号/);
    await expect(banner).toContainText('等待立创价格接口限流', { timeout: 15_000 });
    await expect(page.locator('.toolbar-actions').getByRole('button', { name: /等待立创价格/ })).toBeVisible();
    await banner.getByRole('button', { name: '跳过剩余价格' }).click();
    await expect(banner).toBeHidden({ timeout: 15_000 });

    const stoppedToast = page.locator('.toast', { hasText: '已停止立创信息补全' });
    await expect(stoppedToast.locator('.toast-desc')).toContainText('补全资料 3 条');
    await expect(stoppedToast.locator('.toast-desc')).toContainText('写入立创价 1 条');
    await expect(stoppedToast.locator('.toast-desc')).toContainText('1 条未获取到立创价');
    await expect(stoppedToast.locator('.toast-desc')).toContainText('1 条已有非 0 价格未改动');
    expect(activeDetailCalls.slice().sort()).toEqual(['C1001', 'C7593', 'C8734']);
    expect(activePriceCalls.slice().sort()).toEqual(['C7593', 'C8734']);

    const search = page.locator('.inventory-filters .filter-search input');
    await search.fill('C7593');
    const ne555Row = page.locator('.inventory-row');
    await expect(ne555Row).toHaveCount(1);
    await expect(ne555Row).toContainText('¥0.38');
    await expect(ne555Row.locator('.item-glyph img')).toHaveAttribute('src', DETAIL_IMAGE_URL);
    await expect(ne555Row.locator('.cell-category')).toHaveText('555定时器/计时器');

    await search.fill('C8734');
    const stmRow = page.locator('.inventory-row');
    await expect(stmRow).toHaveCount(1);
    await expect(stmRow).toContainText('¥0.00');
    await expect(stmRow.locator('.item-glyph img')).toHaveAttribute(
      'src',
      'https://assets.lanstock.test/stm32-detail.svg'
    );
    await expect(stmRow.locator('.cell-category')).toHaveText('微控制器(MCU)');
    await stmRow.locator('.item-mpn-btn').click();
    const drawer = page.locator('.drawer-panel');
    await expect(drawer).toContainText('ST(意法半导体)');
    await expect(drawer.locator('.param-grid')).toContainText('内核');
    await expect(drawer.locator('.param-grid')).toContainText('Cortex-M3');
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    await search.fill('C1001');
    const keptRow = page.locator('.inventory-row');
    await expect(keptRow).toHaveCount(1);
    await expect(keptRow).toContainText('¥4.50');
    await expect(keptRow.locator('.item-glyph img')).toHaveAttribute(
      'src',
      'https://assets.lanstock.test/keep-detail.svg'
    );
    await expect(keptRow.locator('.cell-category')).toHaveText('555定时器/计时器');

    // 成本调整单显示为“调价”，可在流水撤销并恢复原移动均价。
    await page.goto('/history');
    const card = await expandOperationCard(page, '立创价格补全');
    const line = card.locator('.history-lines tbody tr');
    await expect(line).toContainText('调价');
    await expect(line).toContainText('¥0.38');
    await expect(line).toContainText('原 ¥0.00');
    await expect(line.locator('.history-delta')).toHaveText('—');
    await card.getByRole('button', { name: '撤销此单' }).click();
    const undoModal = page.locator('.modal-content');
    await expect(undoModal).toContainText('撤销这张成本调整单？');
    await expect(undoModal).toContainText('只会恢复调整前的移动均价，不会改变库存数量');
    await undoModal.getByRole('button', { name: '确认撤销并生成冲正单' }).click();
    await expect(
      page.locator('.toast', { hasText: '已撤销并生成冲正单' }).locator('.toast-desc')
    ).toContainText('移动均价已恢复为调整前数值', { timeout: 15_000 });

    await page.goto('/inventory');
    const restoredSearch = page.locator('.inventory-filters .filter-search input');
    await restoredSearch.fill('C7593');
    await expect(page.locator('.inventory-row')).toContainText('¥0.00');
    await restoredSearch.fill('C1001');
    await expect(page.locator('.inventory-row')).toContainText('¥4.50');
  });
});
