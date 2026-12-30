import { afterEach, describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import {
  applyInventoryMapping,
  filterRowsForImportMode,
  parseInventoryText,
  readInventoryFile,
  stocktakeQtyErrors
} from '@/lib/parsers/inventory-import';
import { parseOrderFile, parseOrderText } from '@/lib/parsers/orders';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import type { InboundInput } from '@/types';

const DEFAULTS = { defaultLocation: 'A-01', defaultSupplier: '立创商城', defaultMinStock: 10 };

let seq = 0;
const openDbs: LanStockDB[] = [];

function setupRepo(): InventoryRepository {
  const db = createDb(`lanstock-review-parser-${Date.now()}-${++seq}`);
  openDbs.push(db);
  return createRepository(db, new AsyncMutex());
}

afterEach(async () => {
  while (openDbs.length) {
    const db = openDbs.pop()!;
    db.close();
    await db.delete();
  }
});

async function workbookBuffer(sheets: Array<{ name: string; rows: unknown[][] }>): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook();
  for (const { name, rows } of sheets) {
    const ws = wb.addWorksheet(name);
    for (const row of rows) ws.addRow(row);
  }
  return (await wb.xlsx.writeBuffer()) as ArrayBuffer;
}

async function seedTestItem(repo: InventoryRepository, qty = 10, mpn = 'TEST', location = 'A-01'): Promise<string> {
  await repo.init();
  const input: InboundInput = {
    lcscCode: '',
    mpn,
    brand: '',
    pkg: '',
    description: '',
    category: '',
    location,
    qty,
    unitCost: 2,
    minStock: 5
  };
  const inbound = await repo.inbound([input], {
    method: 'manual',
    actor: '测试员',
    createdAt: '2026-12-01T00:00:00.000Z'
  });
  return inbound.results[0].item.id;
}

/* ------------------------------ N03：备份缺数量不得当作 0 ------------------------------ */

describe('N03 外部备份缺少数量或数量为空时不能当成 0 清空库存', () => {
  it('关联备份 inventory_items 数量留空：qtyProvided=false，显式 0 仍为 true；盘点模式标错并跳过', async () => {
    const buffer = await workbookBuffer([
      {
        name: 'components',
        rows: [
          ['id', 'partNumber', 'name', 'brand', 'packageName'],
          [1, 'C-EMPTY', 'EMPTY', 'Brand', '0603'],
          [2, 'C-ZERO', 'ZERO', 'Brand', '0603'],
          [3, 'C-TEN', 'TEN', 'Brand', '0603']
        ]
      },
      {
        name: 'inventory_items',
        rows: [
          ['id', 'componentId', 'locationId', 'quantity'],
          [1, 1, 1, ''],
          [2, 2, 1, 0],
          [3, 3, 1, 10]
        ]
      }
    ]);

    const raw = await readInventoryFile(buffer, 'lcsc_inventory_backup_empty_qty.xlsx');
    expect(raw.sourceKind).toBe('backup');
    expect(raw.rows).toHaveLength(3);
    // 数量单元格为空时保留空字符串，而不是提前写成 '0'；显式 0 保持原样。
    expect(raw.rows[0][6]).toBe('');
    expect(raw.rows[1][6]).toBe('0');
    expect(raw.rows[2][6]).toBe('10');

    const parsed = applyInventoryMapping(raw, raw.mapping, DEFAULTS);
    expect(parsed.errors).toEqual([]);
    const byMpn = new Map(parsed.rows.map((row) => [row.mpn, row]));
    expect(byMpn.get('EMPTY')).toMatchObject({ qty: 0, qtyProvided: false });
    expect(byMpn.get('ZERO')).toMatchObject({ qty: 0, qtyProvided: true });
    expect(byMpn.get('TEN')).toMatchObject({ qty: 10, qtyProvided: true });
    expect(parsed.warnings.join(' ')).toContain('未填写库存数量');

    const errors = stocktakeQtyErrors(parsed.rows);
    expect(errors).toHaveLength(1);
    expect(errors[0].rowNo).toBe(2);
    expect(errors[0].message).toContain('库存数量');
    expect(errors[0].message).toContain('跳过');

    // 盘点覆盖只保留显式填写的行；缺数量行被跳过，显式 0 行保留用于清零。
    expect(filterRowsForImportMode(parsed.rows, 'stocktake').map((row) => row.mpn)).toEqual(['ZERO', 'TEN']);
    // 合并 / 仅更新信息模式仍保留全部行（缺数量行只用于更新档案，不会改库存数量）。
    expect(filterRowsForImportMode(parsed.rows, 'merge').map((row) => row.mpn)).toEqual(['EMPTY', 'ZERO', 'TEN']);
    expect(filterRowsForImportMode(parsed.rows, 'metadata').map((row) => row.mpn)).toEqual(['EMPTY', 'ZERO', 'TEN']);
  });

  it('关联备份缺少数量列：标记为未填写库存数量并给出提示，不再声称按 0 处理', async () => {
    const buffer = await workbookBuffer([
      {
        name: 'components',
        rows: [
          ['id', 'partNumber', 'name', 'brand', 'packageName'],
          [1, 'C-NOCOL', 'NOCOL', 'Brand', '0603']
        ]
      },
      {
        name: 'inventory_items',
        rows: [
          ['id', 'componentId', 'locationId'],
          [1, 1, 1]
        ]
      }
    ]);

    const raw = await readInventoryFile(buffer, 'backup_no_qty_column.xlsx');
    expect(raw.sourceKind).toBe('backup');
    expect(raw.warnings.join(' ')).toContain('缺少数量列');
    expect(raw.warnings.join(' ')).toContain('未填写库存数量');
    expect(raw.rows).toHaveLength(1);
    expect(raw.rows[0][6]).toBe('');

    const parsed = applyInventoryMapping(raw, raw.mapping, DEFAULTS);
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows[0]).toMatchObject({ mpn: 'NOCOL', qty: 0, qtyProvided: false, location: 'A-01' });
    expect(stocktakeQtyErrors(parsed.rows)).toHaveLength(1);
    expect(filterRowsForImportMode(parsed.rows, 'stocktake')).toEqual([]);
    expect(filterRowsForImportMode(parsed.rows, 'merge')).toHaveLength(1);
  });

  it('展平备份数量为空 / 缺少数量列：保留未填写语义，显式 0 仍有效', async () => {
    const mixedCsv = [
      'partNumber,name,packageName,quantity,location',
      'C3002,FLAT-EMPTY,0603,,C-01',
      'C3003,FLAT-ZERO,0603,0,C-01',
      'C3004,FLAT-TEN,0603,10,C-01'
    ].join('\n');
    const mixedRaw = await readInventoryFile(new TextEncoder().encode(mixedCsv).buffer as ArrayBuffer, 'flat-mixed.csv');
    expect(mixedRaw.sourceKind).toBe('backup');
    expect(mixedRaw.rows.map((row) => row[6])).toEqual(['', '0', '10']);

    const mixed = applyInventoryMapping(mixedRaw, mixedRaw.mapping, DEFAULTS);
    expect(mixed.errors).toEqual([]);
    const byMpn = new Map(mixed.rows.map((row) => [row.mpn, row]));
    expect(byMpn.get('FLAT-EMPTY')).toMatchObject({ qty: 0, qtyProvided: false });
    expect(byMpn.get('FLAT-ZERO')).toMatchObject({ qty: 0, qtyProvided: true });
    expect(byMpn.get('FLAT-TEN')).toMatchObject({ qty: 10, qtyProvided: true });
    expect(stocktakeQtyErrors(mixed.rows).map((e) => e.rowNo)).toEqual([2]);
    expect(filterRowsForImportMode(mixed.rows, 'stocktake').map((row) => row.mpn)).toEqual(['FLAT-ZERO', 'FLAT-TEN']);

    // 展平备份缺少数量列（仍带 location/schema 特征列，会被识别为备份格式）。
    const noQtyCsv = ['partNumber,name,packageName,location', 'C3001,FLAT-NOQTY,0603,C-01'].join('\n');
    const noQtyRaw = await readInventoryFile(new TextEncoder().encode(noQtyCsv).buffer as ArrayBuffer, 'flat-no-qty.csv');
    expect(noQtyRaw.sourceKind).toBe('backup');
    expect(noQtyRaw.warnings.join(' ')).toContain('缺少数量列');
    expect(noQtyRaw.rows[0][6]).toBe('');
    const noQty = applyInventoryMapping(noQtyRaw, noQtyRaw.mapping, DEFAULTS);
    expect(noQty.errors).toEqual([]);
    expect(noQty.rows[0]).toMatchObject({ lcscCode: 'C3001', mpn: 'FLAT-NOQTY', qty: 0, qtyProvided: false });
    expect(filterRowsForImportMode(noQty.rows, 'stocktake')).toEqual([]);
    expect(filterRowsForImportMode(noQty.rows, 'merge')).toHaveLength(1);
  });

  it('普通表格空白行继续跳过；空数量单元格仍标记为未提供数量', () => {
    const raw = parseInventoryText(
      ['型号,库存数量,库位', 'TEST,10,A-01', ',,', 'ZERO,0,A-01', 'EMPTY,,A-01', ''].join('\n')
    );
    expect(raw.sourceKind).toBe('table');
    expect(raw.rows).toHaveLength(3);

    const parsed = applyInventoryMapping(raw, raw.mapping, DEFAULTS);
    expect(parsed.errors).toEqual([]);
    const byMpn = new Map(parsed.rows.map((row) => [row.mpn, row]));
    expect(byMpn.get('TEST')).toMatchObject({ qty: 10, qtyProvided: true });
    expect(byMpn.get('ZERO')).toMatchObject({ qty: 0, qtyProvided: true });
    expect(byMpn.get('EMPTY')).toMatchObject({ qty: 0, qtyProvided: false });
    expect(stocktakeQtyErrors(parsed.rows).map((e) => e.rowNo)).toEqual([4]);
  });

  it('已有 10 件库存时，备份缺数量行在盘点覆盖下被跳过，库存保持 10；合并模式同样不改库存', async () => {
    const repo = setupRepo();
    const itemId = await seedTestItem(repo);
    const before = await repo.loadAll();

    const csv = ['partNumber,name,packageName,quantity,location', 'C9001,TEST,0603,,A-01'].join('\n');
    const raw = await readInventoryFile(new TextEncoder().encode(csv).buffer as ArrayBuffer, 'backup-empty-qty.csv');
    expect(raw.sourceKind).toBe('backup');
    const parsed = applyInventoryMapping(raw, raw.mapping, DEFAULTS);
    expect(parsed.rows[0]).toMatchObject({ mpn: 'TEST', qty: 0, qtyProvided: false, location: 'A-01' });

    const stocktake = await repo.importRows(parsed.rows, 'stocktake', { actor: '盘点员', sourceFile: 'backup-empty-qty.csv' });
    expect(stocktake).toMatchObject({ created: 0, updated: 0, adjusted: 0, skipped: 1 });
    expect(stocktake.operation).toBeNull();
    expect(stocktake.messages.join(' ')).toContain('未填写库存数量');
    expect((await repo.db.items.get(itemId))!.stock).toBe(10);
    const afterStocktake = await repo.loadAll();
    expect(afterStocktake.movements).toHaveLength(before.movements.length);
    expect(afterStocktake.operations).toHaveLength(before.operations.length);

    // 合并模式：缺数量行只进入档案更新路径，不会把库存清零或新增入库流水。
    const merged = await repo.importRows(parsed.rows, 'merge', { actor: '测试员' });
    expect(merged.adjusted).toBe(0);
    expect((await repo.db.items.get(itemId))!.stock).toBe(10);
    const afterMerge = await repo.loadAll();
    expect(afterMerge.movements).toHaveLength(before.movements.length);
    expect(afterMerge.operations).toHaveLength(before.operations.length);
  });
});

/* ------------------------------ N07：订单发货数量为 0 的语义 ------------------------------ */

describe('N07 订单导入区分空/缺失与显式 0 的发货数量', () => {
  it('发货数量为 0 的行不会回退到订购数量：跳过并给出警告，其余行仍按发货数量入库', () => {
    const csv = [
      '商品编号,厂家型号,商品名称,品牌,封装,订购数量(修改后),发货数量,商品单价',
      'C8734,STM32F103C8T6,MCU,ST(意法半导体),LQFP-48,100,0,8.90',
      'C25804,CL10B104KB8NNNC,100nF,三星,0603,15,5,0.012'
    ].join('\n');
    const parsed = parseOrderText(csv);
    expect(parsed).not.toBeNull();
    expect(parsed!.lines).toHaveLength(1);
    expect(parsed!.lines[0]).toMatchObject({
      lcscCode: 'C25804',
      qty: 5,
      qtyOrdered: 15,
      qtyShipped: 5
    });
    expect(parsed!.lines.some((line) => line.lcscCode === 'C8734')).toBe(false);

    const warningText = parsed!.warnings.join(' ');
    expect(warningText).toContain('第 2 行');
    expect(warningText).toContain('发货数量为 0');
    expect(warningText).toContain('跳过');
    expect(warningText).not.toContain('数量为空');
  });

  it('发货数量列存在但单元格为空：才回退到订购数量，且不算作显式 0', () => {
    const csv = [
      '商品编号,厂家型号,商品名称,品牌,封装,订购数量(修改后),发货数量,商品单价',
      'C8734,STM32F103C8T6,MCU,ST,LQFP-48,100,,8.90'
    ].join('\n');
    const parsed = parseOrderText(csv);
    expect(parsed).not.toBeNull();
    expect(parsed!.lines).toHaveLength(1);
    expect(parsed!.lines[0]).toMatchObject({
      lcscCode: 'C8734',
      qty: 100,
      qtyOrdered: 100,
      qtyShipped: null
    });
    expect(parsed!.warnings).toEqual([]);
  });

  it('表内所有行发货数量均为 0 时，不再回落自由文本把订购数量当数量', async () => {
    const csv = [
      '订单编号,SO20261230001',
      '商品编号,厂家型号,商品名称,品牌,封装,订购数量(修改后),发货数量,商品单价',
      'C8734,STM32F103C8T6,MCU,ST,LQFP-48,100,0,8.90'
    ].join('\n');

    const pasted = parseOrderText(csv);
    expect(pasted).not.toBeNull();
    expect(pasted!.orderNo).toBe('SO20261230001');
    expect(pasted!.lines).toEqual([]);
    expect(pasted!.warnings.join(' ')).toContain('发货数量为 0');

    const fileParsed = await parseOrderFile(new TextEncoder().encode(csv).buffer as ArrayBuffer, 'order-zero-shipped.csv');
    expect(fileParsed.orderNo).toBe('SO20261230001');
    expect(fileParsed.lines).toEqual([]);
    expect(fileParsed.warnings.join(' ')).toContain('发货数量为 0');
  });

  it('发货数量为非法文本时警告并跳过，不回退到订购数量', () => {
    const csv = [
      '商品编号,厂家型号,商品名称,品牌,封装,订购数量(修改后),发货数量,商品单价',
      'C8734,STM32F103C8T6,MCU,ST,LQFP-48,100,abc,8.90'
    ].join('\n');
    const parsed = parseOrderText(csv);
    expect(parsed).not.toBeNull();
    expect(parsed!.lines).toEqual([]);
    expect(parsed!.warnings.join(' ')).toMatch(/发货数量.*abc.*无效/);
  });

  it('无发货数量列时仍按订购数量；订购数量为 0 跳过；无表头文本仍走自由文本解析', () => {
    const noShippedColumn = parseOrderText(
      ['商品编号,型号,数量,金额', 'C12345,TEST-PART,20,12.50', 'C12346,TEST-2,0,0'].join('\n')
    );
    expect(noShippedColumn).not.toBeNull();
    expect(noShippedColumn!.lines).toHaveLength(1);
    expect(noShippedColumn!.lines[0]).toMatchObject({
      lcscCode: 'C12345',
      qty: 20,
      qtyOrdered: 20,
      qtyShipped: null,
      unitPrice: 0.625
    });
    expect(noShippedColumn!.warnings.join(' ')).toContain('数量为空');

    const freeform = parseOrderText('C8734 STM32F103C8T6 10 8.90');
    expect(freeform).not.toBeNull();
    expect(freeform!.sourceKind).toBe('text');
    expect(freeform!.lines).toHaveLength(1);
    expect(freeform!.lines[0]).toMatchObject({ lcscCode: 'C8734', qty: 10 });
  });
});

/* ------------------------------ F06：拒绝重复目标行 ------------------------------ */

describe('F06 盘点表重复目标行在导入前拒绝，不再产生随机撤销结果', () => {
  it('两行 TEST,20 与 TEST,5 指向同一目标：解析即拒绝并给出清晰中文错误', () => {
    const table = parseInventoryText(['型号,库存数量', 'TEST,20', 'TEST,5'].join('\n'));
    expect(table.sourceKind).toBe('table');
    const parsed = applyInventoryMapping(table, table.mapping, DEFAULTS);

    const globalError = parsed.errors.find((error) => error.rowNo === 0);
    expect(globalError).toBeTruthy();
    expect(globalError!.message).toContain('重复目标行');
    expect(globalError!.message).toContain('第 2、3 行');
    expect(globalError!.message).toContain('TEST');
    expect(globalError!.message).toContain('库位 A-01');
    expect(globalError!.message).toContain('合并为一行');

    expect(parsed.rows).toEqual([]);
    expect(parsed.errors.filter((error) => error.rowNo > 0).map((error) => error.rowNo)).toEqual([2, 3]);
    for (const error of parsed.errors.filter((item) => item.rowNo > 0)) {
      expect(error.message).toContain('重复目标行');
    }
    expect(filterRowsForImportMode(parsed.rows, 'stocktake')).toEqual([]);
    expect(filterRowsForImportMode(parsed.rows, 'merge')).toEqual([]);

    // 复现报告中的最小样本（英文表头 mpn,qty）同样被拒绝。
    const reviewSample = parseInventoryText(['mpn,qty', 'TEST,20', 'TEST,5'].join('\n'));
    const reviewParsed = applyInventoryMapping(reviewSample, reviewSample.mapping, DEFAULTS);
    expect(reviewParsed.errors.some((error) => error.rowNo === 0 && error.message.includes('重复目标行'))).toBe(true);
    expect(reviewParsed.rows).toEqual([]);
  });

  it('重复目标被拒绝后调用仓储 24 次也不会改变库存或写入调整流水', async () => {
    const repo = setupRepo();
    const itemId = await seedTestItem(repo);
    const before = await repo.loadAll();

    for (let attempt = 0; attempt < 24; attempt += 1) {
      const table = parseInventoryText(['型号,库存数量', 'TEST,20', 'TEST,5'].join('\n'));
      const parsed = applyInventoryMapping(table, table.mapping, DEFAULTS);
      expect(parsed.errors.some((error) => error.rowNo === 0 && error.message.includes('重复目标行'))).toBe(true);
      expect(parsed.rows).toHaveLength(0);

      const summary = await repo.importRows(parsed.rows, 'stocktake', { actor: '盘点员' });
      expect(summary).toMatchObject({ created: 0, updated: 0, adjusted: 0, skipped: 0 });
      expect(summary.operation).toBeNull();
    }

    const after = await repo.loadAll();
    expect((await repo.db.items.get(itemId))!.stock).toBe(10);
    expect(after.movements).toHaveLength(before.movements.length);
    expect(after.operations).toHaveLength(before.operations.length);
  });

  it('多行导入中不同目标仍合法：不同库位、不同批次、不同物料、不同立创编号均可一起导入', () => {
    const table = parseInventoryText(
      ['型号,库存数量,库位,批次', 'TEST,20,A-01,L1', 'TEST,5,A-01,L2', 'TEST,8,B-02,L1', 'OTHER,3,A-01,L1'].join('\n')
    );
    const parsed = applyInventoryMapping(table, table.mapping, DEFAULTS);
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows).toHaveLength(4);
    expect(parsed.rows.map((row) => [row.mpn, row.qty, row.location, row.batch])).toEqual([
      ['TEST', 20, 'A-01', 'L1'],
      ['TEST', 5, 'A-01', 'L2'],
      ['TEST', 8, 'B-02', 'L1'],
      ['OTHER', 3, 'A-01', 'L1']
    ]);

    // 相同型号但立创编号不同：各自按编号匹配自己的条目，不属于重复目标。
    const distinctCodes = parseInventoryText(
      ['立创编号,型号,库存数量', 'C8734,STM32F103C8T6,20', 'C8735,STM32F103C8T6,5'].join('\n')
    );
    const distinctParsed = applyInventoryMapping(distinctCodes, distinctCodes.mapping, DEFAULTS);
    expect(distinctParsed.errors).toEqual([]);
    expect(distinctParsed.rows).toHaveLength(2);
  });

  it('相同立创编号（即使型号不同）或一行缺编号但型号相同：同样判定为重复目标', () => {
    const sameCode = parseInventoryText(
      ['立创编号,型号,库存数量', 'C8734,STM32F103C8T6,20', 'C8734,STM32F103CBT6,5'].join('\n')
    );
    const sameCodeParsed = applyInventoryMapping(sameCode, sameCode.mapping, DEFAULTS);
    expect(sameCodeParsed.errors.some((error) => error.rowNo === 0 && error.message.includes('重复目标行'))).toBe(true);
    expect(sameCodeParsed.rows).toEqual([]);

    const mixedIdentity = parseInventoryText(
      ['立创编号,型号,库存数量', 'C8734,STM32F103C8T6,20', ',STM32F103C8T6,5'].join('\n')
    );
    const mixedParsed = applyInventoryMapping(mixedIdentity, mixedIdentity.mapping, DEFAULTS);
    expect(mixedParsed.errors.some((error) => error.rowNo === 0 && error.message.includes('重复目标行'))).toBe(true);
    expect(mixedParsed.rows).toEqual([]);
  });

  it('未填写数量的行不参与重复判定：盘点模式仍只标记缺数量并保留显式填写的行', () => {
    const table = parseInventoryText(['型号,库存数量,库位', 'TEST,20,A-01', 'TEST,,A-01'].join('\n'));
    const parsed = applyInventoryMapping(table, table.mapping, DEFAULTS);
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows).toHaveLength(2);
    expect(stocktakeQtyErrors(parsed.rows).map((error) => error.rowNo)).toEqual([3]);
    expect(filterRowsForImportMode(parsed.rows, 'stocktake').map((row) => row.qty)).toEqual([20]);
  });
});
