import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import {
  parseOrderFile,
  parseOrderFreeform,
  parseOrderMatrix,
  parseOrderText
} from '@/lib/parsers/orders';
import { parseBomMatrix, parseBomText } from '@/lib/parsers/bom';
import { parseBulkOutboundMatrix, parseBulkOutboundText } from '@/lib/parsers/bulk';
import {
  applyInventoryMapping,
  parseInventoryText,
  readInventoryFile,
  rawTableFromMatrix
} from '@/lib/parsers/inventory-import';
import { parseDelimitedText, readTableFromBuffer } from '@/lib/parsers/table';
import { backupFileName, inventoryJsonPayload, parseBackupFile } from '@/lib/exporters';

const DEFAULTS = { defaultLocation: 'A-01', defaultSupplier: '立创商城', defaultMinStock: 10 };

describe('立创/嘉立创订单表格解析', () => {
  const csv = [
    '订单编号,SO202612280012',
    '下单时间,2026-12-28 09:30:00',
    '商品编号,厂家型号,商品名称,品牌,封装,订购数量(修改后),发货数量,商品单价',
    'C8734,STM32F103C8T6,主流增强型MCU,ST(意法半导体),LQFP-48,10,10,8.90',
    'C25804,CL10B104KB8NNNC,100nF 50V X7R,三星,0603,100,98,0.012',
    ',,小计,,,,,'
  ].join('\n');

  it('识别中文表头、订单号元数据、发货数量优先与合计行忽略', () => {
    const parsed = parseOrderText(csv);
    expect(parsed).not.toBeNull();
    expect(parsed!.orderNo).toBe('SO202612280012');
    expect(parsed!.orderDate).toBe('2026-12-28 09:30:00');
    expect(parsed!.lines).toHaveLength(2);
    const [mcu, cap] = parsed!.lines;
    expect(mcu).toMatchObject({ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 10, unitPrice: 8.9 });
    expect(cap).toMatchObject({ lcscCode: 'C25804', qty: 98, qtyOrdered: 100, qtyShipped: 98, unitPrice: 0.012 });
  });

  it('缺少单价时可由金额 ÷ 数量反推；无发货数量时使用订购数量', () => {
    const matrix = parseDelimitedText(
      ['商品编号,型号,数量,金额', 'C12345,TEST-PART,20,12.50', 'C12346,TEST-2,0,0'].join('\n')
    );
    const parsed = parseOrderMatrix(matrix);
    expect(parsed).not.toBeNull();
    expect(parsed!.lines).toHaveLength(1);
    expect(parsed!.lines[0].unitPrice).toBeCloseTo(0.625, 6);
    expect(parsed!.warnings.join(' ')).toContain('数量为空');
  });

  it('逐行自由文本解析：提取编号、型号、数量与单价', () => {
    const parsed = parseOrderFreeform(
      ['订单号：SO202612280099', 'C8734 STM32F103C8T6 10 8.90', 'C25804 CL10B104KB8NNNC 100 0.012'].join('\n')
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.orderNo).toBe('SO202612280099');
    expect(parsed!.lines).toHaveLength(2);
    expect(parsed!.lines[0]).toMatchObject({ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 10, unitPrice: 8.9 });
    expect(parsed!.lines[1]).toMatchObject({ lcscCode: 'C25804', mpn: 'CL10B104KB8NNNC', qty: 100, unitPrice: 0.012 });
  });

  it('支持读取 Excel 订单文件（标题行 + 表头 + 数据）', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('订单明细');
    ws.addRow(['订单编号：SO202612280777']);
    ws.addRow(['商品编号', '厂家型号', '商品名称', '数量', '单价']);
    ws.addRow(['C8734', 'STM32F103C8T6', 'MCU', 25, 8.9]);
    ws.addRow([null, null, null, null, null]);
    const buffer = (await wb.xlsx.writeBuffer()) as ArrayBuffer;
    const parsed = await parseOrderFile(buffer, 'order-SO202612280777.xlsx');
    expect(parsed.orderNo).toBe('SO202612280777');
    expect(parsed.lines).toHaveLength(1);
    expect(parsed.lines[0]).toMatchObject({ lcscCode: 'C8734', qty: 25, unitPrice: 8.9 });
  });
});

describe('BOM 解析（立创EDA / Altium / KiCad 风格）', () => {
  it('合并重复物料、累计用量，按位号反推缺失数量，跳过 DNP', () => {
    const csv = [
      'Comment,Designator,Footprint,Quantity,Manufacturer Part,Supplier Part,Description',
      '100nF,"C1, C2",0603,2,CL10B104KB8NNNC,C25804,贴片电容',
      '10k,"R1 R2",0603,,RES-10K,,贴片电阻',
      '10k,R3,0603,1,RES-10K,,贴片电阻',
      'DNP-PART,D1,SOT-23,0,,,不贴'
    ].join('\n');
    const parsed = parseBomText(csv);
    expect(parsed).not.toBeNull();
    expect(parsed!.lines).toHaveLength(2);
    expect(parsed!.lines[0]).toMatchObject({
      lcscCode: 'C25804',
      mpn: 'CL10B104KB8NNNC',
      qty: 2,
      designators: 'C1, C2',
      value: '100nF'
    });
    expect(parsed!.lines[1]).toMatchObject({ mpn: 'RES-10K', qty: 3 });
    expect(parsed!.lines[1].designators).toContain('R1 R2');
    expect(parsed!.lines[1].designators).toContain('R3');
    expect(parsed!.warnings.join(' ')).toContain('数量为 0');
  });

  it('从带标题的 Tab 文本中识别表头并提取项目名', () => {
    const text = [
      '项目名称: 主控板 V2',
      '位号\t数量\t封装\t制造商编号\t供应商编号',
      'U1\t1\tLQFP-48\tSTM32F103C8T6\tC8734',
      'R1,R2\t2\t0603\t10K\tC12345'
    ].join('\n');
    const parsed = parseBomText(text);
    expect(parsed).not.toBeNull();
    expect(parsed!.projectName).toBe('主控板 V2');
    expect(parsed!.lines).toHaveLength(2);
    expect(parsed!.lines[0].qty).toBe(1);
    expect(parsed!.lines[1]).toMatchObject({ lcscCode: 'C12345', qty: 2 });
  });

  it('只有位号、数量和值的最小 BOM 也能分组解析', () => {
    const matrix = parseDelimitedText(['Designator,Value,Footprint,Quantity', 'R1,10k,0603,1', 'R2,10k,0603,1'].join('\n'));
    const parsed = parseBomMatrix(matrix);
    expect(parsed).not.toBeNull();
    expect(parsed!.lines).toHaveLength(1);
    expect(parsed!.lines[0]).toMatchObject({ qty: 2, value: '10k', mpn: '', lcscCode: '' });
    expect(parseBomText('nothing useful here')).toBeNull();
  });
});

describe('批量出库与库存导入解析', () => {
  it('解析批量出库清单并报告无效行', () => {
    const parsed = parseBulkOutboundText(
      ['立创编号,型号,出库数量,备注', 'C8734,STM32F103C8T6,2,样机', ',CL10B104KB8NNNC,10,', 'C999,NOQTY,-1,bad'].join('\n')
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.lines).toHaveLength(2);
    expect(parsed!.lines[0]).toMatchObject({ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 2, note: '样机' });
    expect(parsed!.lines[1]).toMatchObject({ lcscCode: '', mpn: 'CL10B104KB8NNNC', qty: 10 });
    expect(parsed!.warnings.join(' ')).toContain('出库数量无效');
    expect(parseBulkOutboundMatrix(parseDelimitedText('a,b\n1,2'))).toBeNull();
  });

  it('自动映射 CSV 列并校验库存数据', () => {
    const text = [
      '立创编号,型号,品牌,封装,分类,描述,库存数量,库存单价(¥),库位,批次,安全库存,供应商,最小起订量,数据手册,商品链接,备注',
      'C25804,CL10B104KB8NNNC,三星,0603,电容,100nF 50V X7R,1000,0.0123,A-01,B01,100,立创商城,4000,,,常用物料',
      ',SAMPLE-RES-10K,示例品牌,0603,电阻,10kΩ,500,0.015,A-02,,50,,5000,,,',
      'C11111,BAD-QTY,,,,,abc,,,,,,,,,',
      ',,,,,,,,,,,,,,,,'
    ].join('\n');
    const raw = parseInventoryText(text);
    expect(raw.headers).toHaveLength(16);
    expect(raw.rows).toHaveLength(3);
    expect(raw.mapping[0]).toBe('lcscCode');
    expect(raw.mapping[6]).toBe('qty');
    expect(raw.mapping[7]).toBe('unitCost');
    expect(raw.mapping[8]).toBe('location');
    const result = applyInventoryMapping(raw, raw.mapping, DEFAULTS);
    expect(result.rows).toHaveLength(2);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].message).toContain('库存数量');
    expect(result.rows[0]).toMatchObject({
      lcscCode: 'C25804',
      mpn: 'CL10B104KB8NNNC',
      qty: 1000,
      unitCost: 0.0123,
      location: 'A-01',
      batch: 'B01',
      minStock: 100,
      moq: 4000,
      notes: '常用物料'
    });
    expect(result.rows[1]).toMatchObject({ lcscCode: '', mpn: 'SAMPLE-RES-10K', qty: 500, supplier: '' });
  });

  it('支持按字段重映射，并提示缺少识别列', () => {
    const raw = rawTableFromMatrix(parseDelimitedText('我的料号,我的数量,放哪\nX-1,20,B-02'));
    // 没有可识别表头时回退首行为表头
    expect(raw.headers).toEqual(['我的料号', '我的数量', '放哪']);
    const result = applyInventoryMapping(raw, ['mpn', 'qty', 'location'], DEFAULTS);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ mpn: 'X-1', qty: 20, location: 'B-02' });
    const missing = applyInventoryMapping(raw, [null, 'qty', 'location'], DEFAULTS);
    expect(missing.errors[0].message).toContain('至少需要');
  });

  it('解析 JSON 导出文件并映射 stock/unitCost 字段', async () => {
    const json = JSON.stringify({
      format: 'lanstock-inventory',
      items: [
        { lcscCode: 'C8734', mpn: 'STM32F103C8T6', brand: 'ST', stock: 12, unitCost: 8.5, location: 'A-01', minStock: 2, notes: 'JSON 导入' }
      ]
    });
    const buf = new TextEncoder().encode(json).buffer as ArrayBuffer;
    const raw = await readInventoryFile(buf, 'stock.json');
    expect(raw.sourceKind).toBe('json');
    expect(raw.mapping).toContain('lcscCode');
    expect(raw.mapping).toContain('qty');
    expect(raw.mapping).toContain('unitCost');
    const result = applyInventoryMapping(raw, raw.mapping, DEFAULTS);
    expect(result.errors).toEqual([]);
    expect(result.rows[0]).toMatchObject({ lcscCode: 'C8734', qty: 12, unitCost: 8.5, minStock: 2, location: 'A-01' });
  });

  it('表格读取：TSV、Excel 与不支持格式的错误提示', async () => {
    const tsv = parseDelimitedText('a\tb\n1\t2');
    expect(tsv).toEqual([['a', 'b'], ['1', '2']]);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('库存');
    ws.addRow(['立创编号', '型号', '库存数量']);
    ws.addRow(['C12345', 'X1', 7]);
    const buffer = (await wb.xlsx.writeBuffer()) as ArrayBuffer;
    const matrix = await readTableFromBuffer(buffer, 'stock.xlsx');
    expect(matrix).toEqual([['立创编号', '型号', '库存数量'], ['C12345', 'X1', '7']]);
    await expect(readTableFromBuffer(new ArrayBuffer(4), 'legacy.xls')).rejects.toThrow(/\.xls/);
  });
});

describe('导出与备份辅助', () => {
  it('JSON 导出结构可被库存导入重新解析', () => {
    const payload = JSON.parse(
      inventoryJsonPayload([
        {
          id: 'i1', lcscCode: 'C8734', mpn: 'STM32F103C8T6', brand: 'ST', pkg: 'LQFP-48', category: '集成电路',
          description: 'MCU', params: {}, datasheetUrl: '', productUrl: '', imageUrl: '', supplier: '立创商城',
          location: 'A-01', batch: '', stock: 10, minStock: 2, unitCost: 8.5, moq: 1, notes: '',
          createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', deletedAt: null, lww: 'x'
        }
      ])
    );
    expect(payload.format).toBe('lanstock-inventory');
    expect(payload.items[0]).toMatchObject({ lcscCode: 'C8734', mpn: 'STM32F103C8T6', stock: 10, unitCost: 8.5 });
    expect(backupFileName()).toMatch(/^lanstock-backup-\d{8}-\d{4}\.json$/);
  });

  it('备份解析拒绝非 LanStock 备份并接受最小合法结构', () => {
    expect(() => parseBackupFile('{"foo":1}')).toThrow(/不是有效的 JSON|缺少/);
    expect(() => parseBackupFile('not json')).toThrow(/不是有效的 JSON/);
    const ok = parseBackupFile(
      JSON.stringify({ format: 'lanstock-backup', version: 1, data: { items: [], movements: [], operations: [] } })
    );
    expect(ok.format).toBe('lanstock-backup');
  });
});
