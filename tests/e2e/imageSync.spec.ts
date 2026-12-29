import { expect, test, type Page, type Route } from '@playwright/test';
import { closeDrawer, manualInbound } from './helpers';
import { createFakeGitRemote, type FakeGitRemote } from './fakeGit';

const PASS = 'lanstock-sync-pass-2026';
const IMAGE_URL =
  'https://alimg.szlcsc.com/upload/public/product/middle/20261229/e2e-main.svg';
const IMAGE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" fill="#2e7d32"/></svg>';

function makeProduct() {
  return {
    lcscCode: 'C7593',
    mpn: 'NE555DR',
    brand: 'TI(德州仪器)',
    pkg: 'SOIC-8',
    category: '555定时器/计时器',
    description: '精密定时器 NE555',
    stock: 120,
    price: 0,
    priceTiers: [],
    minBuy: 1,
    moq: 1,
    unit: '个',
    stockStatus: 'yes',
    productUrl: 'https://item.szlcsc.com/8070.html',
    imageUrl: IMAGE_URL,
    datasheetUrl: 'https://datasheet.example/ne555.pdf',
    params: { 工作电压: '4.5V~16V', 输出电流: '200mA' },
    isMro: false,
    supplier: '立创商城',
    minPackageQty: 1,
    minPackageUnit: '个'
  };
}

function fulfillJson(route: Route, body: unknown) {
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
}

function fulfillImage(route: Route) {
  return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: IMAGE_SVG });
}

async function mockDetail(page: Page) {
  const product = makeProduct();
  await page.route('**/api/lcsc/detail/C7593', (route) => fulfillJson(route, { item: product }));
  await page.route('**/api/lcsc/item/8070', (route) => fulfillJson(route, { item: product }));
}

async function verifyAccount(page: Page, remote: FakeGitRemote, token = remote.validToken): Promise<void> {
  await page.locator('#sync-token').fill(token);
  await page.getByRole('button', { name: '验证并登录' }).click();
  await expect(page.locator('.account-card')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.account-card')).toContainText('lan-dev');
}

async function createAndConnect(page: Page, remote: FakeGitRemote, passphrase = PASS): Promise<void> {
  await verifyAccount(page, remote);
  await page.locator('#sync-repo-name').fill('lanstock-sync');
  await page.locator('#sync-pass').fill(passphrase);
  await page.locator('#sync-pass2').fill(passphrase);
  const put = page.waitForResponse(
    (r) => r.url().includes('/api/git/file/put') && r.request().method() === 'POST' && r.ok(),
    { timeout: 30_000 }
  );
  await page.getByRole('button', { name: /创建私有仓库并开始同步/ }).click();
  await put;
  await expect(page.locator('.connected-hero')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.sync-status-copy strong')).toHaveText('所有设备数据已同步', { timeout: 20_000 });
}

async function joinExisting(page: Page, remote: FakeGitRemote, passphrase: string): Promise<void> {
  await verifyAccount(page, remote);
  await page.locator('.segmented-tabs').getByRole('tab', { name: /绑定已有仓库/ }).click();
  await page.locator('#sync-existing-repo').fill('lan-dev/lanstock-sync');
  await page.locator('#sync-pass').fill(passphrase);
  await page.locator('#sync-pass2').fill(passphrase);
  const put = page.waitForResponse(
    (r) => r.url().includes('/api/git/file/put') && r.request().method() === 'POST' && r.ok(),
    { timeout: 30_000 }
  );
  await page.getByRole('button', { name: /绑定仓库并开始同步/ }).click();
  await put;
  await expect(page.locator('.connected-hero')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.sync-status-copy strong')).toHaveText('所有设备数据已同步', { timeout: 20_000 });
}

async function disableAutoSync(page: Page): Promise<void> {
  const sw = page.getByRole('switch', { name: '自动同步' });
  if ((await sw.getAttribute('aria-checked')) === 'true') {
    await sw.click();
    await expect(sw).toHaveAttribute('aria-checked', 'false');
    await page.waitForTimeout(300);
  }
}

async function syncNowAndWait(page: Page): Promise<void> {
  await expect(page.locator('.connected-hero')).toBeVisible({ timeout: 15_000 });
  const put = page.waitForResponse(
    (r) => r.url().includes('/api/git/file/put') && r.request().method() === 'POST' && r.ok(),
    { timeout: 30_000 }
  );
  await page.getByRole('button', { name: '立即同步' }).click();
  await put;
  await expect(page.locator('.sync-status-copy strong')).toHaveText('所有设备数据已同步', { timeout: 20_000 });
  await page.waitForTimeout(350);
}

async function openInventoryItem(page: Page, keyword: string): Promise<void> {
  await page.goto('/inventory');
  await page.locator('.inventory-filters .filter-search input').fill(keyword);
  await expect(page.locator('.inventory-row')).toHaveCount(1);
}

test.describe('文本完整同步与立创主图空闲同步', () => {
  test('文本字段完整同步到另一设备，主图空闲上传并在另一设备空闲拉取缓存', async ({ browser }) => {
    test.setTimeout(150_000);
    const remote = createFakeGitRemote();
    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();
    await remote.attach(pageA);
    await remote.attach(pageB);

    // A：配置 Git 同步，模拟立创详情与主图代理
    await mockDetail(pageA);
    await pageA.route('https://alimg.szlcsc.com/**', (route) => fulfillImage(route));
    await pageA.route('**/api/lcsc/image**', (route) => fulfillImage(route));
    await pageA.goto('/sync');
    await createAndConnect(pageA, remote, PASS);
    await disableAutoSync(pageA);

    // A：手动入库一个带立创主图与参数、手工成本的物料
    await manualInbound(pageA, {
      mpn: 'NE555DR',
      lcscCode: 'C7593',
      qty: 10,
      unitCost: 2,
      location: 'IMG-01',
      batch: 'IMG-A'
    });
    const drawerA = pageA.locator('.drawer-panel');
    await expect(drawerA.locator('.param-grid')).toContainText('工作电压');
    await expect(drawerA.locator('.param-grid')).toContainText('4.5V~16V');
    await closeDrawer(pageA);

    // 主图独立资产在空闲时上传到同步仓库：不进入文本同步文件
    await expect.poll(() => remote.state.assets.size, { timeout: 25_000 }).toBe(1);
    const [assetPath, assetFile] = Array.from(remote.state.assets.entries())[0];
    const asset = JSON.parse(assetFile.content) as {
      format: string;
      version: number;
      id: string;
      url: string;
      dataUrl: string;
      contentType: string;
    };
    expect(assetPath).toBe(`lanstock-images/${asset.id}.json`);
    expect(asset).toMatchObject({
      format: 'lanstock-image',
      version: 1,
      url: IMAGE_URL,
      contentType: 'image/svg+xml'
    });
    expect(asset.dataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(remote.state.assetPutCalls).toBe(1);
    // 文本同步文件仍是加密快照，不混入图片二进制
    expect(remote.state.content).toContain('"encrypted":true');
    expect(remote.state.content).not.toContain('data:image/svg+xml');

    // A：手动同步文本（参数、成本、库存、主图地址等）
    await pageA.goto('/sync');
    await syncNowAndWait(pageA);

    // B：立创主图直连与图片代理均不可用，只能依赖空闲资产同步
    await pageB.route('https://alimg.szlcsc.com/**', (route) => route.abort());
    await pageB.route('**/api/lcsc/image**', (route) => route.fulfill({ status: 500, body: 'no proxy' }));
    await pageB.goto('/sync');
    await joinExisting(pageB, remote, PASS);
    await expect(pageB.locator('.workspace-count')).toHaveText('1', { timeout: 20_000 });

    // B：库存、成本、估值、参数与主图均与 A 一致
    await openInventoryItem(pageB, 'C7593');
    const rowB = pageB.locator('.inventory-row');
    await expect(rowB).toContainText('¥2.00');
    await expect(rowB).toContainText('¥20.00');
    await expect(rowB.locator('.stock-cell-top strong')).toContainText('10');
    await expect(rowB.locator('.cell-category')).toHaveText('555定时器/计时器');
    await expect(rowB.locator('.item-glyph img')).toHaveAttribute('src', /^data:image\/svg\+xml;base64,/, {
      timeout: 25_000
    });

    await rowB.locator('.item-mpn-btn').click();
    const drawerB = pageB.locator('.drawer-panel');
    await expect(drawerB).toContainText('关键参数 2 项');
    await expect(drawerB.locator('.param-grid')).toContainText('工作电压');
    await expect(drawerB.locator('.param-grid')).toContainText('4.5V~16V');
    await expect(drawerB.locator('.param-grid')).toContainText('输出电流');
    await expect(drawerB.locator('.param-grid')).toContainText('200mA');
    await expect(drawerB.locator('.item-metrics')).toContainText('¥2.00');
    await expect(drawerB.locator('.item-metrics')).toContainText('¥20.00');
    await closeDrawer(pageB);
    // B 只从远端资产仓库拉取，不应重复上传
    expect(remote.state.assetPutCalls).toBe(1);

    // B：刷新页面且网络图片不可用时，仍从本机 IndexedDB 缓存显示主图
    await pageB.reload();
    await pageB.locator('.inventory-filters .filter-search input').fill('C7593');
    await expect(pageB.locator('.inventory-row')).toHaveCount(1);
    await expect(pageB.locator('.inventory-row .item-glyph img')).toHaveAttribute(
      'src',
      /^data:image\/svg\+xml;base64,/,
      { timeout: 20_000 }
    );

    await contextA.close();
    await contextB.close();
  });

  test('未配置同步时也会在空闲时从立创下载主图并缓存，离线刷新仍可显示', async ({ page }) => {
    test.setTimeout(90_000);
    let proxyCalls = 0;
    await mockDetail(page);
    await page.route('https://alimg.szlcsc.com/**', (route) => fulfillImage(route));
    await page.route('**/api/lcsc/image**', (route) => {
      proxyCalls += 1;
      return fulfillImage(route);
    });

    await manualInbound(page, {
      mpn: 'NE555DR',
      lcscCode: 'C7593',
      qty: 3,
      unitCost: 1.5,
      location: 'LOCAL-IMG-01'
    });
    const drawer = page.locator('.drawer-panel');
    await expect(drawer.locator('.item-drawer-hero .item-glyph img')).toHaveAttribute(
      'src',
      /^data:image\/svg\+xml;base64,/,
      { timeout: 20_000 }
    );
    expect(proxyCalls).toBeGreaterThan(0);

    // 断开主图网络后刷新，仍能使用 IndexedDB 中的缓存图
    await page.unroute('https://alimg.szlcsc.com/**');
    await page.unroute('**/api/lcsc/image**');
    await page.route('https://alimg.szlcsc.com/**', (route) => route.abort());
    await page.route('**/api/lcsc/image**', (route) => route.abort());
    await page.goto('/inventory');
    await page.locator('.inventory-filters .filter-search input').fill('C7593');
    await expect(page.locator('.inventory-row')).toHaveCount(1);
    await expect(page.locator('.inventory-row .item-glyph img')).toHaveAttribute(
      'src',
      /^data:image\/svg\+xml;base64,/,
      { timeout: 20_000 }
    );
  });
});
