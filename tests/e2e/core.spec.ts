import { expect, test } from '@playwright/test';
import { closeDrawer, expandOperationCard, manualInbound, seedDemo } from './helpers';

const SCAN_LCSC_PRODUCT = {
  lcscCode: 'C7420365',
  mpn: 'SS34',
  brand: 'MDD(辰达半导体)',
  pkg: 'SMA(DO-214AC)',
  category: '肖特基二极管',
  description: '肖特基二极管 40V 3A SMA',
  stock: 1000,
  price: 0.08,
  priceTiers: [{ start: 1, end: -1, price: 0.08 }],
  minBuy: 1,
  moq: 1,
  unit: '个',
  stockStatus: 'yes',
  productUrl: '',
  imageUrl: '',
  datasheetUrl: '',
  params: {},
  isMro: false,
  supplier: '立创商城',
  minPackageQty: 1,
  minPackageUnit: '个'
};

test.describe('工作台与库存', () => {
  test('首次访问引导、演示数据、工作台概览与库存筛选', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('把每一颗元件');
    await expect(page.getByRole('button', { name: /载入演示数据/ }).first()).toBeVisible();
    await seedDemo(page);

    await expect(page.locator('.hero-panel h1')).toContainText(/(夜深了|早上好|中午好|下午好|晚上好)，\S/);
    await expect(page.locator('.valuation-panel')).toContainText('库存估值');
    await expect(page.locator('.flow-card')).toContainText('近 14 天出入库节奏');
    await expect(page.locator('.restock-row')).toHaveCount(3);
    await expect(page.locator('.recent-row').first()).toBeVisible();

    await page.locator('.nav-item', { hasText: '库存' }).click();
    await expect(page).toHaveURL(/\/inventory/);
    await expect(page.locator('.inventory-row')).toHaveCount(13);
    await expect(page.locator('.inventory-summary')).toContainText('5,618');

    // 搜索筛选
    const search = page.locator('.inventory-filters .filter-search input');
    await search.fill('STM32F103C8T6');
    await expect(page.locator('.inventory-row')).toHaveCount(1);
    await expect(page.locator('.inventory-row').first()).toContainText('C8734');
    await search.fill('不存在的型号XYZ');
    await expect(page.locator('.inventory-empty-card')).toContainText('没有符合条件的物料');
    await page.getByRole('button', { name: '清除全部筛选' }).click();
    await expect(page.locator('.inventory-row')).toHaveCount(13);

    // 状态筛选：待补货 3 项
    await page.locator('.status-tab', { hasText: '待补货' }).click();
    await expect(page.locator('.inventory-row')).toHaveCount(3);
    await page.locator('.status-tab', { hasText: '全部在库' }).click();

    // 打开详情抽屉，确认参数与流水
    await page.locator('.inventory-row', { hasText: 'STM32F103C8T6' }).click();
    await expect(page.locator('.drawer-panel')).toBeVisible();
    await expect(page.locator('.drawer-panel')).toContainText('ARM Cortex-M3');
    await expect(page.locator('.item-drawer-stock strong')).toHaveText('6');
    await page.locator('.drawer-tab', { hasText: '流水' }).click();
    await expect(page.locator('.movement-row').first()).toBeVisible();
    await closeDrawer(page);
  });

  test('手动入库、编辑、盘点、手动出库、撤销与归档恢复', async ({ page }) => {
    const url = await manualInbound(page, {
      mpn: 'TEST-RES-10K',
      brand: '测试品牌',
      pkg: '0603',
      category: '电阻',
      description: '10kΩ ±1% 测试电阻',
      qty: 100,
      unitCost: 0.0123,
      location: 'T-01',
      batch: 'BATCH-E2E',
      minStock: 20,
      moq: 5000,
      notes: 'E2E 初始备注'
    });
    expect(url).toContain('/inventory?item=');
    await expect(page.locator('.item-drawer-stock strong')).toHaveText('100');
    await expect(page.locator('.item-metrics')).toContainText('¥0.0123');
    await expect(page.locator('.item-metrics')).toContainText('T-01');

    // 编辑信息
    await page.locator('.drawer-tab', { hasText: '编辑信息' }).click();
    await expect(page.locator('#edit-mpn')).toHaveValue('TEST-RES-10K');
    await page.locator('#edit-notes').fill('E2E 更新备注');
    await page.locator('#edit-params').fill('阻值: 10kΩ\n精度: ±1%');
    await page.getByRole('button', { name: '保存修改' }).click();
    await expect(page.locator('.drawer-tab.is-active')).toContainText('概览');
    await expect(page.locator('.drawer-panel')).toContainText('E2E 更新备注');
    await expect(page.locator('.drawer-panel')).toContainText('阻值');

    // 盘点调整 100 -> 84（盘亏 16）
    await page.getByRole('button', { name: '盘点调整' }).click();
    await expect(page.locator('.modal-content')).toContainText('账面库存');
    await page.locator('#adjust-value').fill('84');
    await page.locator('#adjust-note').fill('E2E 月度盘点');
    await page.locator('.modal-foot .btn-primary').click();
    await expect(page.locator('.modal-content')).toBeHidden();
    await expect(page.locator('.item-drawer-stock strong')).toHaveText('84');
    await closeDrawer(page);

    // 手动出库 4 件
    await page.goto('/outbound/quick');
    await page.locator('.item-picker-trigger').first().click();
    await page.locator('.picker-search input').fill('TEST-RES-10K');
    await page.locator('.picker-row', { hasText: 'TEST-RES-10K' }).click();
    await page.locator('.qty-input-wrap input').fill('4');
    await page.locator('#quick-project').fill('E2E 样机');
    await page.locator('#quick-note').fill('样机领用 4 只');
    await expect(page.getByRole('button', { name: /确认出库 4 件/ })).toBeEnabled();
    await page.getByRole('button', { name: /确认出库 4 件/ }).click();
    await expect(page).toHaveURL(/\/history\?focus=/, { timeout: 15_000 });
    const focusedOut = page.locator('.history-card.is-focused');
    await expect(focusedOut).toContainText('E2E 样机');
    await expect(focusedOut).toContainText('-4');
    await expect(focusedOut).toContainText('TEST-RES-10K');

    // 撤销出库
    await focusedOut.getByRole('button', { name: '撤销此单' }).click();
    await expect(page.locator('.modal-content')).toContainText('撤销这张出库单');
    await page.getByRole('button', { name: '确认撤销并生成冲正单' }).click();
    await expect(page.locator('.modal-content')).toBeHidden();
    await expect(page.locator('.history-card.is-focused')).toContainText('撤销 · 手动出库 · E2E 样机');
    await expect(page.locator('.history-card.is-focused')).toContainText('冲正单');

    // 库存回到 84；再盘点为 0 后归档并恢复
    await page.goto(url);
    await expect(page.locator('.item-drawer-stock strong')).toHaveText('84');
    await page.getByRole('button', { name: '盘点调整' }).click();
    await page.locator('#adjust-value').fill('0');
    await page.locator('.modal-foot .btn-primary').click();
    await expect(page.locator('.item-drawer-stock strong')).toHaveText('0');
    await page.getByRole('button', { name: '归档', exact: true }).click();
    await page.getByRole('button', { name: '确认归档' }).click();
    await expect(page.locator('.drawer-panel')).toBeHidden();
    await page.goto('/inventory?status=archived');
    await expect(page.locator('.inventory-row', { hasText: 'TEST-RES-10K' })).toHaveCount(1);
    await page.locator('.inventory-row', { hasText: 'TEST-RES-10K' }).click();
    await page.getByRole('button', { name: '恢复物料' }).click();
    await expect(page.locator('.drawer-panel')).not.toContainText('此物料已归档');
    await closeDrawer(page);
    await page.locator('.status-tab', { hasText: '全部在库' }).click();
    await expect(page.locator('.inventory-row', { hasText: 'TEST-RES-10K' })).toHaveCount(1);
  });
});

test.describe('入库流程', () => {
  test('订单导入示例、确认入库、防重复与 CSV 文件上传', async ({ page }) => {
    await page.goto('/inbound/order');
    await page.getByRole('button', { name: /载入示例订单/ }).click();
    await page.getByRole('button', { name: /解析订单明细/ }).click();
    await expect(page.locator('.order-table tbody tr')).toHaveCount(3);
    await expect(page.locator('.preview-file-sub')).toContainText('SO20261228999');
    await expect(page.locator('.order-summary')).toContainText('230');
    await expect(page.locator('.order-summary')).toContainText('¥97.46');
    await page.getByRole('button', { name: /确认入库 3 项/ }).click();
    await expect(page).toHaveURL(/\/history\?focus=/, { timeout: 15_000 });
    const focused = page.locator('.history-card.is-focused');
    await expect(focused).toContainText('订单入库 · SO20261228999');
    await expect(focused.locator('.history-lines tbody tr')).toHaveCount(3);

    // 再次导入同一订单：应全部标记为已入库，不能确认
    await page.goto('/inbound/order');
    await page.getByRole('button', { name: /载入示例订单/ }).click();
    await page.getByRole('button', { name: /解析订单明细/ }).click();
    await expect(page.locator('.order-table tbody tr')).toHaveCount(3);
    await expect(page.locator('.inline-alert', { hasText: '检测到 3 行可能已经入库' })).toBeVisible();
    await expect(page.locator('.order-table tbody tr.is-duplicate')).toHaveCount(3);
    await expect(page.locator('.order-confirm-actions .btn-primary')).toBeDisabled();

    // CSV 上传（独立订单）
    const csvPath = test.info().outputPath('order-upload.csv');
    await import('node:fs/promises').then((fs) =>
      fs.writeFile(
        csvPath,
        [
          '订单编号,SO20261228777',
          '下单时间,2026-12-28 11:00:00',
          '商品编号,厂家型号,商品名称,品牌,封装,订购数量(修改后),发货数量,商品单价',
          'C7593,NE555DR,精密定时器,TI(德州仪器),SOIC-8,20,18,0.38',
          'C7420318,1N4148W,开关二极管,R+O(宏嘉诚),SOD-123,100,100,0.0277'
        ].join('\n'),
        'utf8'
      )
    );
    await page.goto('/inbound/order');
    await expect(page.locator('.file-drop')).toBeVisible();
    await page.locator('.file-drop input[type=file]').setInputFiles(csvPath);
    await expect(page.locator('.order-table tbody tr')).toHaveCount(2);
    await expect(page.locator('.preview-file-sub')).toContainText('SO20261228777');
    await expect(page.locator('.order-table tbody tr').first()).toContainText('NE555DR');
    // 第一行数量应取发货数量 18，而非订购数量 20
    await expect(page.locator('.order-table tbody tr').first().locator('.col-qty input')).toHaveValue('18');
    await page.getByRole('button', { name: /确认入库 2 项/ }).click();
    await expect(page).toHaveURL(/\/history\?focus=/);
    await expect(page.locator('.history-card.is-focused')).toContainText('订单入库 · SO20261228777');
  });

  test('扫码入库、立创资料补全、重复扫码拦截、撤销与重新扫码', async ({ page }) => {
    // 核心 E2E 必须离线可复现：固定立创响应，避免真实上游限流或 403 影响扫码入库断言。
    await page.route('**/*', (route) => {
      const hostname = new URL(route.request().url()).hostname;
      return hostname === '127.0.0.1' || hostname === 'localhost' ? route.continue() : route.abort();
    });
    await page.route(/\/api\/lcsc\/(?:product|detail|price)\/C7420365$/, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ item: SCAN_LCSC_PRODUCT })
      })
    );
    await page.goto('/inbound/scan');
    const gun = page.locator('.scan-gun-input textarea');
    await gun.fill('{on:SO20261228002,pc:C7420365,pm:SS34,qty:100,mc:12,cc:34,pdi:DEMO-SCAN-0001,hp:01}');
    await page.getByRole('button', { name: '识别内容' }).click();
    const pending = page.locator('.scan-pending-card');
    await expect(pending).toBeVisible();
    await expect(pending).toContainText('SS34');
    await expect(pending).toContainText('C7420365', { timeout: 30_000 });
    await expect(pending).toContainText('立创资料已带出', { timeout: 30_000 });
    await expect(pending.locator('#scan-loc')).toHaveValue('默认库位');
    await expect(pending.locator('#scan-batch')).toHaveValue('SO20261228002');
    await pending.locator('#scan-loc').fill('SC-01');
    await pending.getByRole('button', { name: /确认入库 100 件/ }).click();
    await expect(pending).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('.scan-history-row.is-success')).toHaveCount(1);
    await expect(page.locator('.scan-history-row.is-success')).toContainText('+100');

    // 再次扫描同一个 pdi：应识别为重复
    await gun.fill('{on:SO20261228002,pc:C7420365,pm:SS34,qty:100,pdi:DEMO-SCAN-0001}');
    await page.getByRole('button', { name: '识别内容' }).click();
    await expect(pending).toContainText('重复扫码');
    await expect(pending.getByRole('button', { name: /确认入库 100 件/ })).toBeDisabled();
    await expect(pending).toContainText('已入库，不能重复入库');

    // 到流水撤销刚才的入库
    await page.goto('/history');
    await page.waitForTimeout(350);
    const inboundCard = await expandOperationCard(page, '包装扫码入库 · SO20261228002');
    await inboundCard.getByRole('button', { name: '撤销此单' }).click();
    await page.getByRole('button', { name: '确认撤销并生成冲正单' }).click();
    await expect(page).toHaveURL(/focus=/);
    await expect(page.locator('.history-card.is-focused')).toContainText('撤销 · 包装扫码入库 · SO20261228002');
    await expect(page.locator('.history-card.is-focused')).toContainText('冲正单');
    await expect(page.locator('.history-card', { hasText: '包装扫码入库 · SO20261228002' }).filter({ hasText: '已冲正' }).first()).toBeVisible();

    // 撤销后 pdi 去重标识被释放，可以重新扫码入库
    await page.goto('/inbound/scan');
    await gun.fill('{on:SO20261228002,pc:C7420365,pm:SS34,qty:100,pdi:DEMO-SCAN-0001}');
    await page.getByRole('button', { name: '识别内容' }).click();
    await expect(pending).toBeVisible();
    await expect(pending).not.toContainText('重复扫码');
    await expect(pending).toContainText('立创资料已带出', { timeout: 30_000 });
    await pending.locator('#scan-loc').fill('SC-01');
    await pending.getByRole('button', { name: /确认入库 100 件/ }).click();
    await expect(pending).toBeHidden({ timeout: 15_000 });
    // 页面跳转后“本次扫码记录”会重新计数（仅保留当前页面会话内的记录）
    await expect(page.locator('.scan-history-row.is-success')).toHaveCount(1);
    await page.goto('/inventory');
    await page.locator('.inventory-filters .filter-search input').fill('C7420365');
    await expect(page.locator('.inventory-row')).toHaveCount(1);
    await expect(page.locator('.inventory-row .stock-cell-top strong')).toHaveText(/100/);
    await expect(page.locator('.inventory-row')).toContainText('SC-01');
  });
});

test.describe('出库流程', () => {
  test('BOM 配料缺料分析、允许部分出库、跨批次 FIFO 与撤销恢复', async ({ page }) => {
    await seedDemo(page);
    await page.goto('/outbound/bom');
    await page.getByRole('button', { name: /载入示例 BOM/ }).click();
    await expect(page.locator('.bom-table tbody tr')).toHaveCount(8);
    await expect(page.locator('#bom-project')).toHaveValue('环境节点主板 V1.2');
    await expect(page.locator('.order-summary')).toContainText('8 种');
    await page.locator('#bom-multiplier').fill('5');
    // 仅演示库存时 BOM 走演示池并明确提示，不再因演示隔离被仓储层按“无库存”拒绝。
    await expect(page.locator('.inline-alert', { hasText: '正在使用演示库存' })).toBeVisible();
    await expect(page.locator('.inline-alert', { hasText: '检测到缺料' })).toBeVisible();
    await expect(page.locator('.shortage-text', { hasText: '缺 1 件' })).toBeVisible();
    const confirm = page.locator('.order-confirm-actions .btn-primary');
    await expect(confirm).toBeDisabled();
    await page.locator('.bom-partial-toggle .switch').click();
    await expect(confirm).toBeEnabled();
    await expect(confirm).toContainText('确认部分出库（199 件）');
    await confirm.click();
    await expect(page).toHaveURL(/\/history\?focus=/, { timeout: 15_000 });
    const focused = page.locator('.history-card.is-focused');
    await expect(focused).toContainText('BOM 出库 · 环境节点主板 V1.2');
    await expect(focused).toContainText('项目 环境节点主板 V1.2');
    await expect(focused.locator('.history-lines tbody tr')).toHaveCount(8);

    // ESP32 入库 4 件、需求 5 件，部分出库后库存应为 0
    await page.goto('/inventory');
    const search = page.locator('.inventory-filters .filter-search input');
    await search.fill('ESP32-S3-WROOM-1-N16R8');
    await expect(page.locator('.inventory-row')).toHaveCount(1);
    await expect(page.locator('.inventory-row .stock-cell-top strong')).toHaveText(/0/);
    await expect(page.locator('.inventory-row .badge', { hasText: '缺货' })).toBeVisible();

    // 撤销出库单，库存恢复
    await page.goto('/history');
    const bomCard = await expandOperationCard(page, 'BOM 出库 · 环境节点主板 V1.2');
    await bomCard.getByRole('button', { name: '撤销此单' }).click();
    await page.getByRole('button', { name: '确认撤销并生成冲正单' }).click();
    await expect(page.locator('.history-card.is-focused')).toContainText('撤销 · BOM 出库 · 环境节点主板 V1.2');
    await page.goto('/inventory');
    await page.locator('.inventory-filters .filter-search input').fill('ESP32-S3-WROOM-1-N16R8');
    await expect(page.locator('.inventory-row .stock-cell-top strong')).toHaveText(/4/);
  });

  test('批量出库缺料拦截、部分出库与回退', async ({ page }) => {
    await seedDemo(page);
    await page.goto('/outbound/bulk');
    await page.getByRole('button', { name: /载入示例出库清单/ }).click();
    await expect(page.locator('.bulk-table tbody tr')).toHaveCount(3);
    await expect(page.locator('#bulk-project')).toHaveValue('教学套件领料清单');
    await expect(page.locator('.inline-alert', { hasText: '正在使用演示库存' })).toBeVisible();
    await expect(page.locator('.inline-alert', { hasText: '检测到缺料' })).toBeVisible();
    const confirm = page.locator('.order-confirm-actions .btn-primary');
    await expect(confirm).toBeDisabled();
    await expect(confirm).toContainText('确认部分出库');
    await page.locator('.bom-partial-toggle .switch').click();
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(page).toHaveURL(/\/history\?focus=/, { timeout: 15_000 });
    const focused = page.locator('.history-card.is-focused');
    await expect(focused).toContainText('批量出库 · 教学套件领料清单');
    await expect(focused).toContainText('批量出库');
    await focused.getByRole('button', { name: '撤销此单' }).click();
    await page.getByRole('button', { name: '确认撤销并生成冲正单' }).click();
    await expect(page.locator('.history-card.is-focused')).toContainText('撤销 · 批量出库 · 教学套件领料清单');
  });
});
