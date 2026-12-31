import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { closeDrawer, manualInbound } from './helpers';

const TOKEN = 'lanstock-e2e-team-storage-token-2026';
const SERVER_NAME = 'E2E 团队库存';
// 团队服务器只接受位图白名单：这里使用合法的 1×1 PNG，而不是会被 400 拒绝的 SVG。
const SYNC_IMAGE_URL = 'https://alimg.szlcsc.com/upload/public/product/middle/20261229/team-e2e.png';
const SYNC_IMAGE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const SYNC_PRODUCT = {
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
  imageUrl: SYNC_IMAGE_URL,
  datasheetUrl: 'https://datasheet.example/ne555.pdf',
  params: { 工作电压: '4.5V~16V', 输出电流: '200mA' },
  isMro: false,
  supplier: '立创商城',
  minPackageQty: 1,
  minPackageUnit: '个'
};

let child: ChildProcess | null = null;
let dataDir = '';
let storageUrl = '';

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

async function waitForServer(url: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      const health = await fetch(`${url}/api/health`);
      if (health.ok) {
        const status = (await (await fetch(`${url}/api/storage/status`)).json()) as { enabled: boolean; name: string };
        if (status.enabled && status.name === SERVER_NAME) return;
        lastError = `storage status unexpected: ${JSON.stringify(status)}`;
      } else {
        lastError = `health status ${health.status}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((resolve) => { setTimeout(resolve, 200); });
  }
  throw new Error(`团队服务器未就绪：${lastError}`);
}

type ServerSnapshot = {
  exists: boolean;
  revision: string | null;
  data: {
    items: Array<{
      mpn: string;
      stock: number;
      params?: Record<string, string>;
      unitCost?: number;
      imageUrl?: string;
    }>;
    movements: unknown[];
    operations: unknown[];
  } | null;
};

async function serverSnapshot(): Promise<ServerSnapshot> {
  const res = await fetch(`${storageUrl}/api/storage/data`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  expect(res.status).toBe(200);
  return (await res.json()) as ServerSnapshot;
}

async function connectTeamServer(page: Page): Promise<void> {
  await page.goto('/storage');
  await expect(page.getByRole('heading', { name: '团队服务器', level: 1 })).toBeVisible();
  // Web 版默认使用当前站点地址（由团队服务器同时提供页面与存储 API）
  await expect(page.locator('#storage-server-url')).toHaveValue(storageUrl);
  await page.locator('#storage-token').fill(TOKEN);
  await page.getByRole('button', { name: '连接并载入库存' }).click();
  await expect(page.locator('.storage-hero')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.connected-repo h2')).toHaveText(SERVER_NAME);
  await expect(page.locator('.sync-status-copy strong')).toHaveText('团队库存已同步', { timeout: 20_000 });
}

test.describe('团队服务器集中存储', () => {
  test.beforeAll(async () => {
    const port = await freePort();
    storageUrl = `http://127.0.0.1:${port}`;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lanstock-e2e-team-storage-'));
    child = spawn(process.execPath, ['dist-server/index.js'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        LANSTOCK_STORAGE_TOKEN: TOKEN,
        LANSTOCK_STORAGE_DIR: dataDir,
        LANSTOCK_STORAGE_NAME: SERVER_NAME
      },
      stdio: 'ignore'
    });
    await waitForServer(storageUrl);
  });

  test.afterAll(async () => {
    if (child) {
      const running = child;
      child = null;
      if (running.exitCode === null) {
        running.kill();
        await Promise.race([
          new Promise<void>((resolve) => { running.once('exit', () => resolve()); }),
          new Promise<void>((resolve) => { setTimeout(resolve, 3000); })
        ]);
      }
    }
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('团队成员共享库存；本地数据被清除后重新连接服务器即可恢复', async ({ browser }) => {
    test.setTimeout(120_000);
    const contextA = await browser.newContext({ baseURL: storageUrl });
    const contextB = await browser.newContext({ baseURL: storageUrl });
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    // A：连接团队服务器并新增第一个物料
    await connectTeamServer(pageA);
    await manualInbound(pageA, {
      mpn: 'TEAM-A-001',
      brand: '团队品牌',
      pkg: '0603',
      category: '电阻',
      description: '团队共享测试电阻 A',
      qty: 5,
      unitCost: 0.5,
      location: '团队-A',
      batch: 'TEAM-1'
    });
    await expect
      .poll(async () => (await serverSnapshot()).data?.items.map((item) => item.mpn) ?? [], { timeout: 20_000 })
      .toContain('TEAM-A-001');
    const snapshotA = await serverSnapshot();
    expect(snapshotA.exists).toBe(true);
    expect(snapshotA.data?.items.find((item) => item.mpn === 'TEAM-A-001')?.stock).toBe(5);
    expect(snapshotA.data?.movements.length).toBeGreaterThanOrEqual(1);

    // B：全新本地环境（相当于本地数据已被清除）连接同一服务器，拉取共享库存
    await pageB.goto('/');
    await expect(pageB.getByRole('heading', { level: 1 })).toContainText('把每一颗元件');
    await connectTeamServer(pageB);
    await pageB.goto('/inventory');
    await expect(pageB.locator('.inventory-row')).toHaveCount(1);
    await expect(pageB.locator('.inventory-row', { hasText: 'TEAM-A-001' })).toContainText('团队-A');

    // B 新增第二个物料并自动保存到服务器
    await manualInbound(pageB, {
      mpn: 'TEAM-B-002',
      brand: '团队品牌',
      pkg: '0805',
      category: '电容',
      description: '团队共享测试电容 B',
      qty: 7,
      unitCost: 0.8,
      location: '团队-B',
      batch: 'TEAM-2'
    });
    await expect
      .poll(async () => (await serverSnapshot()).data?.items.map((item) => item.mpn) ?? [], { timeout: 20_000 })
      .toContain('TEAM-B-002');

    // A 手动同步拉取 B 的新增物料
    await pageA.goto('/storage');
    await expect(pageA.locator('.storage-hero')).toBeVisible();
    const getResponse = pageA.waitForResponse(
      (res) => res.url().includes('/api/storage/data') && res.request().method() === 'GET' && res.ok()
    );
    const putResponse = pageA.waitForResponse(
      (res) => res.url().includes('/api/storage/data') && res.request().method() === 'PUT' && res.ok()
    );
    await pageA.getByRole('button', { name: '立即同步' }).click();
    await Promise.all([getResponse, putResponse]);
    await expect(pageA.locator('.sync-status-copy strong')).toHaveText('团队库存已同步', { timeout: 20_000 });
    await pageA.goto('/inventory');
    await expect(pageA.locator('.inventory-row')).toHaveCount(2);
    await expect(pageA.locator('.inventory-row', { hasText: 'TEAM-B-002' })).toHaveCount(1);

    // 使用「从服务器重新载入本机缓存」丢弃本地缓存并重新拉取（不影响服务器）
    await pageA.goto('/storage');
    await expect(pageA.locator('.storage-hero')).toBeVisible();
    const reloadGet = pageA.waitForResponse(
      (res) => res.url().includes('/api/storage/data') && res.request().method() === 'GET' && res.ok()
    );
    await pageA.getByRole('button', { name: '丢弃本机缓存并从服务器载入' }).click();
    const reloadDialog = pageA.getByRole('dialog');
    await expect(reloadDialog).toBeVisible();
    await reloadDialog.getByRole('button', { name: '重新载入本机缓存' }).click();
    await reloadGet;
    await expect(pageA.locator('.toast-title', { hasText: '已从服务器载入' })).toBeVisible({ timeout: 10_000 });
    await pageA.goto('/inventory');
    await expect(pageA.locator('.inventory-row')).toHaveCount(2);

    // 清除 A 的全部站点数据（IndexedDB / localStorage / 缓存），模拟本地数据被清除
    const origin = new URL(pageA.url()).origin;
    const cdp = await contextA.newCDPSession(pageA);
    await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
    await cdp.detach();
    await pageA.goto('/');
    await expect(pageA.locator('.empty-dashboard')).toBeVisible({ timeout: 20_000 });
    await expect(pageA.getByRole('heading', { level: 1 })).toContainText('把每一颗元件');
    await pageA.goto('/inventory');
    await expect(pageA.locator('.inventory-row')).toHaveCount(0);

    // 服务器副本不受影响；重新输入令牌连接后全部库存恢复
    const snapshotAfterClear = await serverSnapshot();
    expect(snapshotAfterClear.data?.items.map((item) => item.mpn).sort()).toEqual(['TEAM-A-001', 'TEAM-B-002']);
    await connectTeamServer(pageA);
    await pageA.goto('/inventory');
    await expect(pageA.locator('.inventory-row')).toHaveCount(2);
    await expect(pageA.locator('.inventory-row', { hasText: 'TEAM-A-001' })).toHaveCount(1);
    await expect(pageA.locator('.inventory-row', { hasText: 'TEAM-B-002' })).toHaveCount(1);

    await contextA.close();
    await contextB.close();
  });

  test('团队服务器模式下停用本地破坏性操作，并可退出回到本地模式', async ({ browser }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({ baseURL: storageUrl });
    const page = await context.newPage();
    await connectTeamServer(page);

    await page.goto('/settings');
    await expect(page.locator('.settings-nav-card', { hasText: '团队服务器' })).toContainText('已连接');
    await page.locator('.settings-nav-card', { hasText: '演示数据与本机数据' }).click();
    await expect(page).toHaveURL(/\/settings\/data$/);
    await expect(page.getByRole('button', { name: '载入演示数据', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '清除演示数据', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '清空本机数据', exact: true })).toBeDisabled();
    await expect(page.locator('.settings-note-card')).toContainText('库存、流水与单据保存在团队服务器上');

    await page.goto('/data');
    await expect(page.getByText('从备份恢复（团队服务器模式下不可用）')).toBeVisible();

    await page.goto('/sync');
    await expect(page.getByText('当前使用团队服务器存储')).toBeVisible();
    await expect(page.getByRole('button', { name: /使用 GitHub 授权登录/ })).toHaveCount(0);

    await page.goto('/storage');
    await expect(page.locator('.storage-hero')).toBeVisible();
    await page.getByRole('button', { name: '退出团队服务器', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: '退出团队服务器', exact: true }).click();
    await expect(page.getByRole('button', { name: '连接并载入库存' })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('#storage-server-url')).toHaveValue(storageUrl);

    // 退出服务器模式后，本机缓存的数据保留为本地库存；服务器副本保持不变
    await page.goto('/inventory');
    await expect(page.locator('.inventory-row')).toHaveCount(2);
    const snapshot = await serverSnapshot();
    expect(snapshot.data?.items.map((item) => item.mpn).sort()).toEqual(['TEAM-A-001', 'TEAM-B-002']);
    await context.close();
  });

  test('文本与立创主图空闲同步到团队服务器并供其他成员拉取', async ({ browser }) => {
    test.setTimeout(120_000);
    const contextA = await browser.newContext({ baseURL: storageUrl });
    const pageA = await contextA.newPage();
    await pageA.route('**/api/lcsc/detail/C7593', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ item: SYNC_PRODUCT }) })
    );
    await pageA.route('**/api/lcsc/item/8070', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ item: SYNC_PRODUCT }) })
    );
    const serveImage = (route: import('@playwright/test').Route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: SYNC_IMAGE_PNG });
    await pageA.route('https://alimg.szlcsc.com/**', serveImage);
    await pageA.route('**/api/lcsc/image**', serveImage);
    await connectTeamServer(pageA);
    await manualInbound(pageA, {
      mpn: 'TEAM-IMG-NE555',
      lcscCode: 'C7593',
      qty: 4,
      unitCost: 3,
      location: 'TEAM-IMG-01',
      batch: 'TEAM-IMG'
    });
    await closeDrawer(pageA);

    // A 空闲时上传主图资产到团队服务器（独立于团队库存快照）
    let assetFiles: string[] = [];
    await expect
      .poll(
        () => {
          try {
            assetFiles = fs
              .readdirSync(path.join(dataDir, 'images'))
              .filter((name) => name.endsWith('.json'));
            return assetFiles.length;
          } catch {
            return 0;
          }
        },
        { timeout: 25_000 }
      )
      .toBeGreaterThanOrEqual(1);
    const asset = JSON.parse(fs.readFileSync(path.join(dataDir, 'images', assetFiles[0]), 'utf8')) as {
      format: string;
      url: string;
      dataUrl: string;
      contentType: string;
    };
    expect(asset).toMatchObject({
      format: 'lanstock-image',
      url: SYNC_IMAGE_URL,
      contentType: 'image/png'
    });
    expect(asset.dataUrl).toMatch(/^data:image\/png;base64,/);

    // 文本数据（含参数、成本、库存价值）也自动保存到团队快照
    await expect
      .poll(
        async () => {
          const snapshot = await serverSnapshot();
          const item = snapshot.data?.items.find((entry) => entry.mpn === 'TEAM-IMG-NE555');
          return item
            ? {
                stock: item.stock,
                unitCost: item.unitCost,
                params: item.params,
                imageUrl: item.imageUrl
              }
            : null;
        },
        { timeout: 20_000 }
      )
      .toMatchObject({
        stock: 4,
        unitCost: 3,
        params: { 工作电压: '4.5V~16V', 输出电流: '200mA' },
        imageUrl: SYNC_IMAGE_URL
      });

    // B：立创直连与图片代理均不可用，只能从团队服务器拉取主图资产
    const contextB = await browser.newContext({ baseURL: storageUrl });
    const pageB = await contextB.newPage();
    await pageB.route('https://alimg.szlcsc.com/**', (route) => route.abort());
    await pageB.route('**/api/lcsc/image**', (route) => route.fulfill({ status: 500, body: 'no proxy' }));
    await connectTeamServer(pageB);
    await pageB.goto('/inventory');
    await pageB.locator('.inventory-filters .filter-search input').fill('C7593');
    const row = pageB.locator('.inventory-row');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('TEAM-IMG-NE555');
    await expect(row).toContainText('¥3.00');
    await expect(row).toContainText('¥12.00');
    await expect(row.locator('.item-glyph img')).toHaveAttribute('src', /^data:image\/png;base64,/, {
      timeout: 25_000
    });
    await row.locator('.item-mpn-btn').click();
    const drawer = pageB.locator('.drawer-panel');
    await expect(drawer).toContainText('关键参数 2 项');
    await expect(drawer.locator('.param-grid')).toContainText('4.5V~16V');
    await expect(drawer.locator('.param-grid')).toContainText('200mA');
    await expect(drawer.locator('.item-metrics')).toContainText('¥3.00');
    await expect(drawer.locator('.item-metrics')).toContainText('¥12.00');

    await contextA.close();
    await contextB.close();
  });
});
