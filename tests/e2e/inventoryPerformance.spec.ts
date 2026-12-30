import { expect, test, type Page } from '@playwright/test';

const ITEM_COUNT = 600;
const DEFAULT_PAGE_SIZE = 20;
const CATEGORIES = ['电阻', '电容', '集成电路', '连接器'];

/** 直接写入大量库存记录，用于验证列表分页、每页数量与类目排序。 */
async function seedLargeInventory(page: Page, count: number): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 20_000 });
  await page.evaluate(async ({ total, categories }) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lanstock');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('items', 'readwrite');
        const store = tx.objectStore('items');
        for (let i = 0; i < total; i += 1) {
          const stock = i % 3 === 0 ? 0 : i % 3 === 1 ? 3 : 20;
          store.put({
            id: `perf-item-${i}`,
            lcscCode: `C${100000 + i}`,
            mpn: `PERF-${String(i).padStart(4, '0')}`,
            brand: '性能测试',
            pkg: '0603',
            category: categories[i % categories.length],
            description: '库存列表性能测试数据',
            params: { 阻值: '10k' },
            datasheetUrl: '',
            productUrl: '',
            imageUrl: '',
            iconMode: 'auto',
            supplier: '立创商城',
            location: `P-${String(i % 10).padStart(2, '0')}`,
            batch: `B${i % 3}`,
            stock,
            minStock: 5,
            unitCost: 0.01,
            moq: 0,
            notes: '',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            deletedAt: null,
            lww: `0000000000001:${String(i).padStart(6, '0')}:perf`
          });
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }, { total: count, categories: CATEGORIES });

  await page.goto('/inventory');
  await page.waitForFunction(
    (count) => document.querySelector('.inventory-summary')?.textContent?.includes(String(count)),
    count,
    { timeout: 30000, polling: 100 }
  );
}

/** 在库存页保持打开时直接增删一条 IndexedDB 记录，并广播一次数据变化触发界面刷新。 */
async function setInventoryItemPresent(page: Page, id: string, present: boolean): Promise<void> {
  await page.evaluate(
    async ({ itemId, shouldPresent }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('lanstock');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const helper = window as unknown as { __lanstockE2eRemovedItem?: unknown };
      try {
        const read = db.transaction('items', 'readonly');
        const getRequest = read.objectStore('items').get(itemId);
        const item = await new Promise<unknown>((resolve, reject) => {
          getRequest.onsuccess = () => resolve(getRequest.result);
          getRequest.onerror = () => reject(getRequest.error);
        });
        if (!shouldPresent) {
          helper.__lanstockE2eRemovedItem = item;
        }
        const write = db.transaction('items', 'readwrite');
        const store = write.objectStore('items');
        if (shouldPresent) {
          if (helper.__lanstockE2eRemovedItem !== undefined) {
            store.put(helper.__lanstockE2eRemovedItem);
          }
        } else {
          store.delete(itemId);
        }
        await new Promise<void>((resolve, reject) => {
          write.oncomplete = () => resolve();
          write.onerror = () => reject(write.error);
          write.onabort = () => reject(write.error);
        });
      } finally {
        db.close();
      }
      const channel = new BroadcastChannel('lanstock-data-sync');
      channel.postMessage({ type: 'lanstock:data-changed', source: 'e2e-seed-helper', at: Date.now() });
      channel.close();
    },
    { itemId: id, shouldPresent: present }
  );
}

test.describe('库存列表分页与类目排序', () => {
  test.use({ viewport: { width: 1440, height: 1000 } });

  test('桌面端默认按类目排序，支持每页 10/20/30/50 与翻页，筛选变化回到第一页', async ({ page }) => {
    test.setTimeout(120_000);
    await seedLargeInventory(page, ITEM_COUNT);

    const pagination = page.locator('.inventory-pagination');
    await expect(page.locator('.inventory-row')).toHaveCount(DEFAULT_PAGE_SIZE);
    await expect(page.locator('.inv-card')).toHaveCount(0);
    await expect(pagination).toContainText(`第 1 / 30 页 · 共 ${ITEM_COUNT} 条`);
    await expect(page.getByLabel('每页显示数量')).toHaveValue('20');
    await expect(page.locator('.inventory-load-more')).toHaveCount(0);
    await expect(page.getByLabel('排序方式')).toHaveValue('category');

    // 每类目 150 条，每页不超过 50 条时当前页应全部来自同一类目。
    const firstPageCategories = await page.locator('.inventory-row .cell-category').allInnerTexts();
    expect(firstPageCategories).toHaveLength(DEFAULT_PAGE_SIZE);
    expect(new Set(firstPageCategories).size).toBe(1);

    // 每页 10 条：翻页生效，第二页内容与第一页不同。
    await page.getByLabel('每页显示数量').selectOption('10');
    await expect(page.locator('.inventory-row')).toHaveCount(10);
    await expect(pagination).toContainText('第 1 / 60 页');
    const firstRowPageOne = (await page.locator('.inventory-row').first().innerText()).trim();
    await page.getByRole('button', { name: '下一页' }).click();
    await expect(pagination).toContainText('第 2 / 60 页');
    await expect(page.locator('.inventory-row')).toHaveCount(10);
    const firstRowPageTwo = (await page.locator('.inventory-row').first().innerText()).trim();
    expect(firstRowPageTwo).not.toBe(firstRowPageOne);
    await page.getByRole('button', { name: '上一页' }).click();
    await expect(pagination).toContainText('第 1 / 60 页');
    expect((await page.locator('.inventory-row').first().innerText()).trim()).toBe(firstRowPageOne);

    // 每页 50 条保持类目分组；切换状态页签时页码归 1。
    await page.getByLabel('每页显示数量').selectOption('50');
    await expect(page.locator('.inventory-row')).toHaveCount(50);
    await expect(pagination).toContainText('第 1 / 12 页');
    const pageFiftyCategories = await page.locator('.inventory-row .cell-category').allInnerTexts();
    expect(new Set(pageFiftyCategories).size).toBe(1);
    await page.getByRole('button', { name: '下一页' }).click();
    await expect(pagination).toContainText('第 2 / 12 页');

    await page.locator('.status-tab', { hasText: '待补货' }).click();
    await expect(pagination).toContainText('第 1 / 8 页');
    await expect(page.locator('.inventory-row')).toHaveCount(50);
    await expect(page).toHaveURL(/status=restock/);

    const started = Date.now();
    for (let round = 0; round < 2; round += 1) {
      for (const label of ['待补货', '库存正常', '全部在库']) {
        await page.locator('.status-tab', { hasText: label }).click();
        await expect(page.locator('.status-tab[aria-selected="true"]')).toContainText(label);
        await expect(page.locator('.inventory-row')).toHaveCount(50);
      }
    }
    expect(Date.now() - started).toBeLessThan(15_000);
    await expect(page).toHaveURL(/\/inventory$/);

    await page.locator('.status-tab', { hasText: '待补货' }).click();
    await expect(pagination).toContainText('第 1 / 8 页 · 共 400 条');
    await page.locator('.status-tab', { hasText: '库存正常' }).click();
    await expect(page).toHaveURL(/status=ok/);
    await expect(pagination).toContainText('第 1 / 4 页 · 共 200 条');
    await expect(page.locator('.inventory-row')).toHaveCount(50);
  });

  test('末页因数据减少回退后，数据恢复/新增时保持当前页而不自动跳回旧末页', async ({ page }) => {
    test.setTimeout(120_000);
    const total = 41;
    await seedLargeInventory(page, total);
    const pagination = page.locator('.inventory-pagination');
    await expect(page.locator('.inventory-row')).toHaveCount(20);
    await page.getByRole('button', { name: '下一页' }).click();
    await expect(pagination).toContainText('第 2 / 3 页');
    await page.getByRole('button', { name: '下一页' }).click();
    await expect(pagination).toContainText('第 3 / 3 页');
    await expect(page.locator('.inventory-row')).toHaveCount(1);

    await setInventoryItemPresent(page, 'perf-item-40', false);
    await expect(pagination).toContainText('第 2 / 2 页');
    await expect(page.locator('.inventory-row')).toHaveCount(20);

    await setInventoryItemPresent(page, 'perf-item-40', true);
    await expect(pagination).toContainText('第 2 / 3 页');
    await expect(page.locator('.inventory-row')).toHaveCount(20);
    await page.getByRole('button', { name: '下一页' }).click();
    await expect(pagination).toContainText('第 3 / 3 页');
  });
});

test.describe('库存列表移动端分页', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test('Android / 移动端只挂载卡片视图，分页、每页数量与页签切换正常', async ({ page }) => {
    test.setTimeout(120_000);
    await seedLargeInventory(page, ITEM_COUNT);

    const pagination = page.locator('.inventory-pagination');
    await expect(page.locator('.inv-card')).toHaveCount(DEFAULT_PAGE_SIZE);
    await expect(page.locator('.inventory-row')).toHaveCount(0);
    await expect(pagination).toContainText(`第 1 / 30 页 · 共 ${ITEM_COUNT} 条`);
    await expect(page.getByLabel('每页显示数量').locator('option')).toHaveText(['10', '20', '30', '50']);
    const firstPageCategories = await page.locator('.inv-card .inv-card-category').allInnerTexts();
    expect(new Set(firstPageCategories).size).toBe(1);

    await page.getByLabel('每页显示数量').selectOption('50');
    await expect(page.locator('.inv-card')).toHaveCount(50);
    await expect(pagination).toContainText('第 1 / 12 页');
    await page.getByRole('button', { name: '下一页' }).click();
    await expect(pagination).toContainText('第 2 / 12 页');
    await expect(page.locator('.inv-card')).toHaveCount(50);

    for (let round = 0; round < 2; round += 1) {
      for (const label of ['待补货', '库存正常', '全部在库']) {
        await page.locator('.status-tab', { hasText: label }).click();
        await expect(page.locator('.status-tab[aria-selected="true"]')).toContainText(label);
      }
    }
    await expect(page).toHaveURL(/\/inventory$/);
    await expect(pagination).toContainText('第 1 / 12 页');
    await expect(page.locator('.inv-card')).toHaveCount(50);

    await page.locator('.status-tab', { hasText: '待补货' }).click();
    await expect(pagination).toContainText('第 1 / 8 页 · 共 400 条');
    await expect(page.locator('.inv-card')).toHaveCount(50);
    await expect(page.locator('.inventory-table-card')).toBeVisible();
  });

  test('移动端末页消失并恢复后保持回退后的当前页', async ({ page }) => {
    test.setTimeout(120_000);
    await seedLargeInventory(page, 41);
    const pagination = page.locator('.inventory-pagination');
    await expect(page.locator('.inv-card')).toHaveCount(20);
    await page.getByRole('button', { name: '下一页' }).click();
    await expect(pagination).toContainText('第 2 / 3 页');
    await page.getByRole('button', { name: '下一页' }).click();
    await expect(pagination).toContainText('第 3 / 3 页');
    await expect(page.locator('.inv-card')).toHaveCount(1);

    await setInventoryItemPresent(page, 'perf-item-40', false);
    await expect(pagination).toContainText('第 2 / 2 页');
    await expect(page.locator('.inv-card')).toHaveCount(20);

    await setInventoryItemPresent(page, 'perf-item-40', true);
    await expect(pagination).toContainText('第 2 / 3 页');
    await expect(page.locator('.inv-card')).toHaveCount(20);
  });
});
