import { expect, test, type Page } from '@playwright/test';

const ITEM_COUNT = 600;
const PAGE_SIZE = 60;

/** 直接写入大量库存记录，用于验证列表页在真实大数据量下不会挂载两份完整列表。 */
async function seedLargeInventory(page: Page, count: number): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 20_000 });
  await page.evaluate(async (total) => {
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
            category: '电阻',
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
  }, count);
  await page.goto('/inventory');
  await expect(page.locator('.inventory-summary')).toContainText(String(count), { timeout: 20_000 });
}

test.describe('库存列表大数据性能', () => {
  test.use({ viewport: { width: 1440, height: 1000 } });

  test('桌面端只挂载表格视图，分页上限生效，连续切换状态页签后结果正确', async ({ page }) => {
    test.setTimeout(120_000);
    await seedLargeInventory(page, ITEM_COUNT);

    await expect(page.locator('.inventory-row')).toHaveCount(PAGE_SIZE);
    await expect(page.locator('.inv-card')).toHaveCount(0);
    await expect(page.locator('.inventory-load-more')).toContainText(`已显示 ${PAGE_SIZE} / ${ITEM_COUNT} 条`);

    await page.getByRole('button', { name: /加载更多/ }).click();
    await expect(page.locator('.inventory-row')).toHaveCount(PAGE_SIZE * 2);

    const started = Date.now();
    for (let round = 0; round < 2; round += 1) {
      for (const label of ['待补货', '库存正常', '全部在库']) {
        await page.locator('.status-tab', { hasText: label }).click();
        await expect(page.locator('.status-tab[aria-selected="true"]')).toContainText(label);
      }
    }
    expect(Date.now() - started).toBeLessThan(15_000);

    await page.locator('.status-tab', { hasText: '待补货' }).click();
    await expect(page).toHaveURL(/status=restock/);
    await expect(page.locator('.inventory-row')).toHaveCount(PAGE_SIZE);
    await expect(page.locator('.inventory-load-more')).toContainText(`已显示 ${PAGE_SIZE} / 400 条`);

    await page.locator('.status-tab', { hasText: '库存正常' }).click();
    await expect(page).toHaveURL(/status=ok/);
    await expect(page.locator('.inventory-row')).toHaveCount(PAGE_SIZE);
    await expect(page.locator('.inventory-load-more')).toContainText(`已显示 ${PAGE_SIZE} / 200 条`);
  });
});

test.describe('库存列表移动端性能', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test('Android / 移动端只挂载卡片视图并在大数据量下快速切换页签', async ({ page }) => {
    test.setTimeout(120_000);
    await seedLargeInventory(page, ITEM_COUNT);

    await expect(page.locator('.inv-card')).toHaveCount(PAGE_SIZE);
    await expect(page.locator('.inventory-row')).toHaveCount(0);
    await expect(page.locator('.inventory-load-more')).toContainText(`已显示 ${PAGE_SIZE} / ${ITEM_COUNT} 条`);

    for (let round = 0; round < 2; round += 1) {
      for (const label of ['待补货', '库存正常', '全部在库']) {
        await page.locator('.status-tab', { hasText: label }).click();
        await expect(page.locator('.status-tab[aria-selected="true"]')).toContainText(label);
      }
    }
    await expect(page).toHaveURL(/\/inventory$/);
    await expect(page.locator('.inv-card')).toHaveCount(PAGE_SIZE);

    await page.locator('.status-tab', { hasText: '待补货' }).click();
    await expect(page.locator('.inv-card')).toHaveCount(PAGE_SIZE);
    await expect(page.locator('.inventory-load-more')).toContainText(`已显示 ${PAGE_SIZE} / 400 条`);
  });
});
