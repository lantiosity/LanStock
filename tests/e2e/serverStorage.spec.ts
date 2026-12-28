import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { manualInbound } from './helpers';

const TOKEN = 'lanstock-e2e-team-storage-token-2026';
const SERVER_NAME = 'E2E 团队库存';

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
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`团队服务器未就绪：${lastError}`);
}

type ServerSnapshot = {
  exists: boolean;
  revision: string | null;
  data: { items: Array<{ mpn: string; stock: number }>; movements: unknown[]; operations: unknown[] } | null;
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
          new Promise<void>((resolve) => running.once('exit', () => resolve())),
          new Promise<void>((resolve) => setTimeout(resolve, 3000))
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
    await expect(page.getByRole('button', { name: '载入演示数据', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '清除演示数据', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '清空本机数据', exact: true })).toBeDisabled();
    await expect(page.locator('.settings-note-card')).toContainText('库存、流水与单据保存在团队服务器上');
    await expect(page.locator('.about-tags')).toContainText('团队服务器存储');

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
});
