import { expect, test } from '@playwright/test';
import fs from 'node:fs/promises';
import ExcelJS from 'exceljs';

test.describe('多格式库存记录导入', () => {
  test('上传多表库存备份：自动关联物料与库位、合并导入并保留规格参数与商品链接', async ({ page }) => {
    await fs.mkdir(test.info().outputPath(), { recursive: true });
    const backupPath = test.info().outputPath('lcsc_inventory_backup_derived.xlsx');
    const workbook = new ExcelJS.Workbook();

    const meta = workbook.addWorksheet('meta');
    meta.addRows([
      ['schemaVersion', 1],
      ['appVersionName', '1.4.0'],
      ['appVersionCode', 6],
      ['recentLocationColors', '#C8E6C9\n#B3E5FC']
    ]);

    const locations = workbook.addWorksheet('storage_locations');
    locations.addRows([
      ['id', 'code', 'displayName', 'colorHex', 'sortMode', 'remark', 'createdAt'],
      [1, 'A1', 'A1', '', '', '默认库位', 1781016320876],
      [2, 'B2', 'B2', '', '', '', 1781761516724]
    ]);

    const components = workbook.addWorksheet('components');
    components.addRows([
      ['id', 'partNumber', 'name', 'brand', 'packageName', 'category', 'specJson', 'description', 'sourceUrl', 'updatedAt', 'imagePreview'],
      [
        1,
        'C7101',
        'R-10K',
        '测试品牌甲',
        '0603',
        '电阻',
        '{"阻值":"10kΩ","精度":"1%"}',
        '10kΩ 电阻 0603',
        'https://item.szlcsc.com/7101.html',
        1781761516724,
        ''
      ],
      [
        2,
        'C7102',
        'LED-RED',
        '测试品牌乙',
        '0805',
        '发光二极管/LED',
        '{"发光颜色":"红色","正向压降(Vf)":"2.0V"}',
        '红色 LED 0805',
        '',
        1781761516725,
        ''
      ]
    ]);

    const inventory = workbook.addWorksheet('inventory_items');
    inventory.addRows([
      ['id', 'componentId', 'locationId', 'quantity', 'lastInboundAt', 'updatedAt'],
      [1, 1, 1, 12, 1781761516726, 1781761516726],
      [2, 1, 2, 3, 1781761516727, 1781761516727],
      [3, 2, 2, 0, 1781761516728, 1781761516728]
    ]);

    await workbook.xlsx.writeFile(backupPath);

    await page.goto('/data');
    await expect(page.locator('.import-card')).toContainText('兼容了更多格式的库存记录导入');
    await expect(page.locator('.import-card')).toContainText('多表库存备份');
    await page.locator('.import-card .file-drop input[type=file]').setInputFiles(backupPath);

    await expect(page.locator('.import-preview-table')).toBeVisible();
    await expect(page.locator('.import-mapping')).toContainText('库存备份格式已自动关联工作表');
    await expect(page.locator('.mapping-row')).toHaveCount(16);
    await expect(page.locator('.mapping-row select').nth(0)).toHaveValue('lcscCode');
    await expect(page.locator('.mapping-row select').nth(1)).toHaveValue('mpn');
    await expect(page.locator('.mapping-row select').nth(6)).toHaveValue('qty');
    await expect(page.locator('.mapping-row select').nth(7)).toHaveValue('unitCost');
    await expect(page.locator('.mapping-row select').nth(8)).toHaveValue('location');
    await expect(page.locator('.mapping-row select').nth(15)).toHaveValue('notes');

    await expect(page.locator('.import-preview-table tbody tr')).toHaveCount(3);
    await expect(page.locator('.import-preview-table .badge', { hasText: '可导入' })).toHaveCount(3);
    await expect(page.locator('.mapping-warning')).toContainText('该来源未包含库存单价');
    await expect(page.locator('.mapping-warning')).toContainText('合并累加库存');

    const previewR10k = page.locator('.import-preview-table tbody tr', { hasText: 'R-10K' });
    await expect(previewR10k).toHaveCount(2);
    await expect(previewR10k.filter({ hasText: 'A1' })).toContainText('12');
    await expect(previewR10k.filter({ hasText: 'B2' })).toContainText('3');
    await expect(page.locator('.import-preview-table tbody tr', { hasText: 'LED-RED' })).toContainText('B2');

    await page.getByRole('button', { name: /确认合并累加库存（3 行）/ }).click();
    const modal = page.locator('.modal-content');
    await expect(modal).toContainText('确认合并累加库存');
    await modal.locator('.modal-foot .btn-primary').click();
    await expect(modal).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('.inline-alert.tone-success')).toContainText('合并累加库存完成');

    await page.goto('/inventory');
    await expect(page.locator('.workspace-count')).toHaveText('3');
    const r10kRows = page.locator('.inventory-row', { hasText: 'R-10K' });
    await expect(r10kRows).toHaveCount(2);
    const a1Row = r10kRows.filter({ hasText: 'A1' });
    const b2Row = r10kRows.filter({ hasText: 'B2' });
    await expect(a1Row).toContainText('12');
    await expect(b2Row).toContainText('3');
    const ledRow = page.locator('.inventory-row', { hasText: 'LED-RED' });
    await expect(ledRow).toHaveCount(1);
    await expect(ledRow).toContainText('B2');

    await a1Row.click();
    const drawer = page.locator('.drawer-panel');
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('规格参数：阻值: 10kΩ；精度: 1%');
    await expect(drawer.locator('a.drawer-link', { hasText: '立创商城商品页' })).toHaveAttribute(
      'href',
      'https://item.szlcsc.com/7101.html'
    );
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
  });
});
