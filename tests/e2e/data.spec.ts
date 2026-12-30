import { expect, test } from '@playwright/test';
import fs from 'node:fs/promises';
import ExcelJS from 'exceljs';
import { closeDrawer, seedDemo } from './helpers';

test.describe('数据中心', () => {
  test('CSV 导入向导：列映射、合并累加、盘点覆盖与 CSV / Excel / JSON 导出', async ({ page }) => {
    const outDir = test.info().outputPath();
    await fs.mkdir(outDir, { recursive: true });
    const firstCsv = test.info().outputPath('inventory-first.csv');
    await fs.writeFile(
      firstCsv,
      [
        '立创编号,型号,品牌,封装,分类,描述,库存数量,库存单价(¥),库位,批次,安全库存,供应商,最小起订量,数据手册,商品链接,备注',
        'C25804,0603WAF1002T5E,UNI-ROYAL(厚声),0603,电阻,10kΩ ±1% 100mW,500,0.0043,A-01,,100,立创商城,5000,,,首批',
        ',TEST-CAP-100N,测试品牌,0603,电容,100nF 50V X7R,80,0.02,B-02,LOT-C,20,手动,1000,,,第二批'
      ].join('\n'),
      'utf8'
    );

    await page.goto('/data');
    await expect(page.locator('.import-card')).toContainText('导入库存数据');
    await page.locator('.import-card .file-drop input[type=file]').setInputFiles(firstCsv);
    await expect(page.locator('.import-preview-table')).toBeVisible();
    await expect(page.locator('.import-preview-table tbody tr')).toHaveCount(2);
    await expect(page.locator('.import-preview-table .badge', { hasText: '可导入' })).toHaveCount(2);
    await expect(page.locator('.mapping-row select').first()).toHaveValue('lcscCode');
    // 确认映射和方式
    await page.getByRole('button', { name: /确认合并累加库存（2 行）/ }).click();
    const modal = page.locator('.modal-content');
    await expect(modal).toContainText('确认合并累加库存');
    await modal.locator('.modal-foot .btn-primary').click();
    await expect(modal).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('.inline-alert.tone-success')).toContainText('合并累加库存完成');

    // 校验首次导入结果
    await page.goto('/inventory');
    await expect(page.locator('.workspace-count')).toHaveText('2');
    await expect(page.locator('.inventory-row')).toHaveCount(2);
    await expect(page.locator('.inventory-row', { hasText: '0603WAF1002T5E' })).toContainText('500');
    await expect(page.locator('.inventory-row', { hasText: 'TEST-CAP-100N' })).toContainText('80');
    await expect(page.locator('.inventory-row', { hasText: 'TEST-CAP-100N' })).toContainText('B-02');

    // 第二份文件：自定义表头，需要手动映射
    const customCsv = test.info().outputPath('inventory-custom.csv');
    await fs.writeFile(customCsv, ['我的料号,我的数量,放哪', 'CUSTOM-X1,7,S-02'].join('\n'), 'utf8');
    await page.goto('/data');
    await page.locator('.import-card .file-drop input[type=file]').setInputFiles(customCsv);
    await expect(page.locator('.mapping-row')).toHaveCount(3);
    await expect(page.locator('.import-mapping .mapping-error')).toContainText('至少需要');
    await page.locator('.mapping-row select').nth(0).selectOption('mpn');
    await page.locator('.mapping-row select').nth(1).selectOption('qty');
    await page.locator('.mapping-row select').nth(2).selectOption('location');
    await expect(page.locator('.import-preview-table tbody tr')).toHaveCount(1);
    await expect(page.locator('.import-preview-table tbody tr')).toContainText('CUSTOM-X1');
    await expect(page.locator('.import-preview-table tbody tr')).toContainText('S-02');
    await page.getByRole('button', { name: /确认合并累加库存（1 行）/ }).click();
    await page.locator('.modal-content .modal-foot .btn-primary').click();
    await expect(page.locator('.modal-content')).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('.inline-alert.tone-success')).toContainText('合并累加库存完成');

    // 第三份文件：盘点覆盖（1 行覆盖库存，1 行新增）
    const countCsv = test.info().outputPath('inventory-count.csv');
    await fs.writeFile(
      countCsv,
      [
        '立创编号,型号,库存数量,库位,备注',
        'C25804,0603WAF1002T5E,450,A-01,盘点后',
        'C12345,COUNT-NEW-PART,5,T-09,盘点新增'
      ].join('\n'),
      'utf8'
    );
    await page.locator('.import-card .file-drop input[type=file]').setInputFiles(countCsv);
    await expect(page.locator('.import-preview-table tbody tr')).toHaveCount(2);
    const countMode = page.locator('.import-mode-card', { hasText: '盘点覆盖库存' });
    await countMode.click();
    await expect(countMode).toHaveClass(/is-active/);
    await page.getByRole('button', { name: /确认盘点覆盖库存（2 行）/ }).click();
    await expect(page.locator('.modal-content')).toContainText('盘点覆盖库存');
    await page.locator('.modal-content .modal-foot .btn-accent').click();
    await expect(page.locator('.modal-content')).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('.inline-alert.tone-success')).toContainText('盘点覆盖库存完成');

    await page.goto('/inventory');
    await expect(page.locator('.workspace-count')).toHaveText('4');
    const search = page.locator('.inventory-filters .filter-search input');
    await search.fill('C25804');
    await expect(page.locator('.inventory-row')).toHaveCount(1);
    await expect(page.locator('.inventory-row .stock-cell-top strong')).toHaveText(/450/);
    await search.fill('COUNT-NEW-PART');
    await expect(page.locator('.inventory-row')).toHaveCount(1);
    await expect(page.locator('.inventory-row .stock-cell-top strong')).toHaveText(/5/);
    await expect(page.locator('.inventory-row')).toContainText('T-09');

    // 三种格式导出
    await page.goto('/data');
    const exportCsv = page.locator('.export-option', { hasText: 'CSV 表格' });
    const [csvDownload] = await Promise.all([page.waitForEvent('download'), exportCsv.click()]);
    expect(csvDownload.suggestedFilename()).toMatch(/^lanstock-inventory-\d{8}-\d{4}\.csv$/);
    const csvFile = test.info().outputPath('export.csv');
    await csvDownload.saveAs(csvFile);
    const csvText = await fs.readFile(csvFile, 'utf8');
    expect(csvText).toContain('立创编号,型号');
    expect(csvText).toContain('CUSTOM-X1');
    expect(csvText).toContain('COUNT-NEW-PART');

    const exportXlsx = page.locator('.export-option', { hasText: 'Excel 工作簿' });
    const [xlsxDownload] = await Promise.all([page.waitForEvent('download'), exportXlsx.click()]);
    expect(xlsxDownload.suggestedFilename()).toMatch(/\.xlsx$/);
    const xlsxFile = test.info().outputPath('export.xlsx');
    await xlsxDownload.saveAs(xlsxFile);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(xlsxFile);
    const sheet = workbook.getWorksheet('库存清单');
    expect(sheet).toBeTruthy();
    expect(sheet!.rowCount).toBe(5);
    expect(sheet!.getRow(1).getCell(1).value).toBe('立创编号');
    expect(sheet!.getRow(1).getCell(7).value).toBe('库存数量');
    const allValues: string[] = [];
    sheet!.eachRow((row) => row.eachCell((cell) => allValues.push(String(cell.value ?? ''))));
    expect(allValues).toContain('CUSTOM-X1');
    expect(allValues).toContain('0603WAF1002T5E');

    const exportJson = page.locator('.export-option', { hasText: 'JSON 数据' });
    const [jsonDownload] = await Promise.all([page.waitForEvent('download'), exportJson.click()]);
    const jsonFile = test.info().outputPath('export.json');
    await jsonDownload.saveAs(jsonFile);
    const parsed = JSON.parse(await fs.readFile(jsonFile, 'utf8'));
    expect(parsed.format).toBe('lanstock-inventory');
    expect(parsed.items).toHaveLength(4);
    expect(parsed.items.find((i: { mpn: string }) => i.mpn === 'CUSTOM-X1')).toMatchObject({
      stock: 7,
      location: 'S-02',
      unitCost: 0
    });
  });

  test('完整备份导出、变更后恢复备份', async ({ page }) => {
    await seedDemo(page);
    await page.goto('/data');
    const [backupDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: /导出完整备份/ }).click()
    ]);
    expect(backupDownload.suggestedFilename()).toMatch(/^lanstock-backup-\d{8}-\d{4}\.json$/);
    const backupPath = test.info().outputPath('lanstock-backup.json');
    await backupDownload.saveAs(backupPath);
    const backup = JSON.parse(await fs.readFile(backupPath, 'utf8'));
    expect(backup).toMatchObject({ format: 'lanstock-backup', version: 1 });
    expect(backup.data.items).toHaveLength(13);
    expect(backup.data.movements.length).toBeGreaterThan(10);
    expect(backup.data.operations.length).toBeGreaterThan(5);
    expect(JSON.stringify(backup)).not.toContain('passphrase');
    expect(JSON.stringify(backup)).not.toContain('token');

    // 备份后新增一个物料
    await page.goto('/inbound/manual');
    await page.locator('#manual-mpn').fill('AFTER-BACKUP-01');
    await page.locator('#manual-qty').fill('11');
    await page.locator('#manual-loc').fill('Z-99');
    await page.locator('.form-actions .btn-primary').click();
    await expect(page).toHaveURL(/\/inventory\?item=/, { timeout: 15_000 });
    await expect(page.locator('.drawer-panel')).toBeVisible();
    await closeDrawer(page);
    await expect(page.locator('.workspace-count')).toHaveText('14');

    await page.goto('/data');
    await page.locator('.backup-card .file-drop input[type=file]').setInputFiles(backupPath);
    const modal = page.locator('.modal-content');
    await expect(modal).toContainText('用备份替换本机库存数据');
    await expect(modal).toContainText('13');
    await modal.getByRole('button', { name: '确认恢复备份' }).click();
    await expect(modal).toBeHidden({ timeout: 20_000 });
    await expect(page.locator('.toast-title', { hasText: '备份已恢复' })).toBeVisible();

    await page.goto('/inventory');
    await expect(page.locator('.workspace-count')).toHaveText('13');
    await page.locator('.inventory-filters .filter-search input').fill('AFTER-BACKUP-01');
    await expect(page.locator('.inventory-empty-card')).toContainText('没有符合条件的物料');
    await page.locator('.inventory-filters .filter-search input').fill('C8734');
    await expect(page.locator('.inventory-row')).toHaveCount(1);
    await expect(page.locator('.inventory-row .stock-cell-top strong')).toHaveText(/6/);
  });
});
