import { expect, type Page } from '@playwright/test';

export async function seedDemo(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('把每一颗元件');
  await page.getByRole('button', { name: /载入演示数据/ }).first().click();
  await expect(page.locator('.demo-banner')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.dash-top')).toBeVisible();
  // 演示数据会逐笔写入并触发多次刷新；等到全部 13 个条目都进入界面后再继续
  await expect(page.locator('.workspace-count')).toHaveText('13', { timeout: 20_000 });
  await expect(page.locator('.restock-row')).toHaveCount(3);
}

export type ManualInboundData = {
  mpn: string;
  lcscCode?: string;
  brand?: string;
  pkg?: string;
  category?: string;
  description?: string;
  qty?: number;
  unitCost?: number;
  location?: string;
  batch?: string;
  minStock?: number;
  moq?: number;
  supplier?: string;
  notes?: string;
};

/** 在手动入库页填写并提交，返回新库存条目的 URL。 */
export async function manualInbound(page: Page, data: ManualInboundData): Promise<string> {
  await page.goto('/inbound/manual');
  await page.locator('#manual-mpn').fill(data.mpn);
  if (data.lcscCode) await page.locator('#manual-code').fill(data.lcscCode);
  if (data.brand) await page.locator('#manual-brand').fill(data.brand);
  if (data.pkg) await page.locator('#manual-pkg').fill(data.pkg);
  if (data.category) await page.locator('#manual-category').selectOption({ label: data.category });
  if (data.description) await page.locator('#manual-desc').fill(data.description);
  if (data.qty !== undefined) await page.locator('#manual-qty').fill(String(data.qty));
  if (data.unitCost !== undefined) await page.locator('#manual-cost').fill(String(data.unitCost));
  if (data.location) await page.locator('#manual-loc').fill(data.location);
  if (data.batch !== undefined) await page.locator('#manual-batch').fill(data.batch);
  if (data.minStock !== undefined) await page.locator('#manual-min').fill(String(data.minStock));
  if (data.moq !== undefined) await page.locator('#manual-moq').fill(String(data.moq));
  if (data.supplier) await page.locator('#manual-supplier').fill(data.supplier);
  if (data.notes) await page.locator('#manual-notes').fill(data.notes);
  await page.locator('.form-actions .btn-primary').click();
  await expect(page).toHaveURL(/\/inventory\?item=/, { timeout: 15_000 });
  await expect(page.locator('.drawer-panel')).toBeVisible();
  return page.url();
}

export async function closeDrawer(page: Page): Promise<void> {
  await page.keyboard.press('Escape');
  await expect(page.locator('.drawer-panel')).toBeHidden();
}

/**
 * 在流水页找到标题匹配的单据卡片并确保它处于展开状态。
 * 页面在无 focus 时会自动展开最新一张卡片，这里等自动展开稳定后再决定是否点击，避免重复切换。
 */
export async function expandOperationCard(page: Page, title: string) {
  const card = page.locator('.history-card', { hasText: title }).first();
  await expect(card).toBeVisible();
  await page.waitForTimeout(350);
  const isOpen = await card.evaluate((el) => el.classList.contains('is-open'));
  if (!isOpen) {
    await card.locator('.history-card-head').click();
  }
  await expect(card).toHaveClass(/is-open/);
  return card;
}
