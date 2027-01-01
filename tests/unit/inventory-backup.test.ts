import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { applyInventoryMapping, parseInventoryText, readInventoryFile } from '@/lib/parsers/inventory-import';
import { formatBackupSpecs, parseInventoryBackupMatrix } from '@/lib/parsers/inventory-backup';

const DEFAULTS = { defaultLocation: 'A-01', defaultSupplier: '立创商城', defaultMinStock: 10 };

async function workbookBuffer(sheets: Array<{ name: string; rows: unknown[][] }>): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook();
  for (const { name, rows } of sheets) {
    const ws = wb.addWorksheet(name);
    for (const row of rows) ws.addRow(row);
  }
  return (await wb.xlsx.writeBuffer()) as ArrayBuffer;
}

describe('多表库存备份导入（components / inventory_items / storage_locations）', () => {
  it('关联物料、库位与多条库存记录，保留规格参数、商品链接并提示缺失单价与异常关联', async () => {
    const buffer = await workbookBuffer([
      {
        name: 'meta',
        rows: [
          ['schemaVersion', 1],
          ['appVersionName', '1.4.0'],
          ['appVersionCode', 6]
        ]
      },
      {
        name: 'storage_locations',
        rows: [
          ['id', 'code', 'displayName', 'colorHex', 'sortMode', 'remark', 'createdAt'],
          [1, 'A1', 'A1', '', '', '默认库位', 1000],
          [2, 'B2', 'B2', '', '', '', 1001]
        ]
      },
      {
        name: 'components',
        rows: [
          ['id', 'partNumber', 'name', 'brand', 'packageName', 'category', 'specJson', 'description', 'sourceUrl', 'updatedAt', 'imagePreview'],
          [1, 'C100001', 'R-10K', 'BrandA', '0603', '电阻', '{"阻值":"10kΩ","精度":"1%"}', '10k 电阻', 'https://example.com/c100001', 1002, ''],
          [2, 'C100002', 'C-100N', 'BrandB', '0402', '电容', '{"容值":"100nF","额定电压":"16V"}', '', 'https://example.com/c100002', 1003, ''],
          [3, 'C100003', 'D-1N4148', 'BrandC', 'SOD-323', '二极管', '', '开关二极管', '', 1004, ''],
          [4, 'C100004', 'NO-STOCK', 'BrandD', '0603', '电阻', 'legacy spec', '仅建档', 'https://example.com/c100004', 1005, '']
        ]
      },
      {
        name: 'inventory_items',
        rows: [
          ['id', 'componentId', 'locationId', 'quantity', 'lastInboundAt', 'updatedAt'],
          [1, 1, 1, 10, 2000, 2001],
          [2, 1, 2, 5, 2002, 2003],
          [3, 2, 2, 0, 2004, 2005],
          [4, 3, 99, 7, 2006, 2007],
          [5, 99, 1, 3, 2008, 2009]
        ]
      }
    ]);

    const raw = await readInventoryFile(buffer, 'lcsc_inventory_backup_1229.xlsx');
    expect(raw.sourceKind).toBe('backup');
    expect(raw.headers).toHaveLength(16);
    expect(raw.mapping).toEqual([
      'lcscCode', 'mpn', 'brand', 'pkg', 'category', 'description', 'qty', 'unitCost',
      'location', 'batch', 'minStock', 'supplier', 'moq', 'datasheetUrl', 'productUrl', 'notes'
    ]);
    expect(raw.rows).toHaveLength(5);
    expect(raw.warnings.join(' ')).toContain('引用了不存在的物料');
    expect(raw.warnings.join(' ')).toContain('引用了不存在的库位');
    expect(raw.warnings.join(' ')).toContain('没有库存记录');
    expect(raw.warnings.join(' ')).toContain('库存单价将按 0 处理');

    const result = applyInventoryMapping(raw, raw.mapping, DEFAULTS);
    expect(result.errors).toEqual([]);
    expect(result.rows).toHaveLength(5);

    const firstA1 = result.rows.find((r) => r.lcscCode === 'C100001' && r.location === 'A1')!;
    expect(firstA1).toMatchObject({
      mpn: 'R-10K',
      brand: 'BrandA',
      pkg: '0603',
      category: '电阻',
      description: '10k 电阻',
      qty: 10,
      unitCost: 0,
      location: 'A1',
      supplier: '立创商城',
      productUrl: 'https://example.com/c100001',
      notes: '规格参数：阻值: 10kΩ；精度: 1%'
    });
    const firstB2 = result.rows.find((r) => r.lcscCode === 'C100001' && r.location === 'B2')!;
    expect(firstB2).toMatchObject({ qty: 5, location: 'B2' });
    const second = result.rows.find((r) => r.lcscCode === 'C100002')!;
    expect(second).toMatchObject({ mpn: 'C-100N', qty: 0, location: 'B2', description: '' });
    expect(second.notes).toContain('规格参数：容值: 100nF；额定电压: 16V');
    const third = result.rows.find((r) => r.lcscCode === 'C100003')!;
    expect(third).toMatchObject({ qty: 7, location: 'A-01', productUrl: '', notes: '' });
    const noStock = result.rows.find((r) => r.lcscCode === 'C100004')!;
    expect(noStock).toMatchObject({ mpn: 'NO-STOCK', qty: 0, location: 'A-01' });
    expect(noStock.notes).toContain('规格参数：legacy spec');
    expect(result.rows.reduce((sum, row) => sum + row.qty, 0)).toBe(22);
  });

  it('兼容标题行、重命名工作表与中英文列名、额外价格/批次/供应商等衍生字段', async () => {
    const buffer = await workbookBuffer([
      {
        name: '库位',
        rows: [
          ['库位ID', '库位编码', '库位名称', '备注'],
          [100, 'A1', '货架A1', '默认库位'],
          [200, 'B2', '货架B2', '']
        ]
      },
      {
        name: '物料',
        rows: [
          ['物料主数据'],
          ['组件ID', '立创编号', '名称', '品牌', '封装', '分类', '规格参数', '描述', '商品链接', '库存单价', '数据手册链接', '最小库存'],
          [10, 'C2001', 'R-10K', '品牌甲', '0603', '电阻', '{"阻值":"10kΩ"}', '10kΩ 电阻', 'https://item.szlcsc.com/1.html', '¥0.02', 'https://ds.example/1.pdf', 100],
          ['20', 'C2002', 'C-1U', '品牌乙', '0805', '电容', '{"容值":"1uF"}', '1uF 电容', 'https://item.szlcsc.com/2.html', '0.05', '', 50]
        ]
      },
      {
        name: '库存明细',
        rows: [
          ['库存明细记录'],
          ['组件ID', '库位ID', '数量', '批次', '供应商', '备注'],
          [10, 100, 12, 'LOT-A', '供应商甲', '首批'],
          ['20', '200', '8', '', '', '']
        ]
      }
    ]);

    const raw = await readInventoryFile(buffer, 'inventory-derived.xlsx');
    expect(raw.sourceKind).toBe('backup');
    expect(raw.rows).toHaveLength(2);
    const result = applyInventoryMapping(raw, raw.mapping, DEFAULTS);
    expect(result.errors).toEqual([]);
    expect(result.rows[0]).toMatchObject({
      lcscCode: 'C2001',
      mpn: 'R-10K',
      qty: 12,
      location: '货架A1',
      unitCost: 0.02,
      batch: 'LOT-A',
      minStock: 100,
      supplier: '供应商甲',
      datasheetUrl: 'https://ds.example/1.pdf',
      productUrl: 'https://item.szlcsc.com/1.html',
      notes: '规格参数：阻值: 10kΩ；首批'
    });
    expect(result.rows[1]).toMatchObject({
      lcscCode: 'C2002',
      mpn: 'C-1U',
      qty: 8,
      location: '货架B2',
      unitCost: 0.05,
      supplier: '立创商城',
      description: '1uF 电容'
    });
  });

  it('兼容只包含物料主数据（无库存明细）的衍生工作簿，数量标记为未填写并提示', async () => {
    const buffer = await workbookBuffer([
      {
        name: 'components',
        rows: [
          ['id', 'partNumber', 'name', 'brand', 'packageName'],
          [1, 'C3001', 'ONLY-CATALOG', 'BrandX', '0603']
        ]
      }
    ]);
    const raw = await readInventoryFile(buffer, 'components-only.xlsx');
    expect(raw.sourceKind).toBe('backup');
    expect(raw.rows).toHaveLength(1);
    expect(raw.warnings.join(' ')).toContain('未找到库存明细工作表');
    const result = applyInventoryMapping(raw, raw.mapping, DEFAULTS);
    expect(result.errors).toEqual([]);
    expect(result.rows[0]).toMatchObject({
      lcscCode: 'C3001',
      mpn: 'ONLY-CATALOG',
      qty: 0,
      qtyProvided: false,
      location: 'A-01'
    });
  });

  it('缺少库位表时不会把物料名称误当库位，库存记录使用导入默认库位', async () => {
    const buffer = await workbookBuffer([
      {
        name: 'components',
        rows: [
          ['id', 'partNumber', 'name', 'brand', 'packageName'],
          [1, 'C3501', 'NO-LOCATION-SHEET', 'BrandX', '0603']
        ]
      },
      {
        name: 'inventory_items',
        rows: [
          ['id', 'componentId', 'locationId', 'quantity'],
          [1, 1, 1, 9]
        ]
      }
    ]);
    const raw = await readInventoryFile(buffer, 'no-location-sheet.xlsx');
    expect(raw.sourceKind).toBe('backup');
    expect(raw.rows[0][8]).toBe('');
    expect(raw.warnings.join(' ')).toContain('引用了不存在的库位');
    const result = applyInventoryMapping(raw, raw.mapping, DEFAULTS);
    expect(result.rows[0]).toMatchObject({
      lcscCode: 'C3501',
      mpn: 'NO-LOCATION-SHEET',
      qty: 9,
      location: 'A-01'
    });
  });
});

describe('多表库存备份：已展平的衍生格式', () => {
  it('CSV 衍生表使用 partNumber / name / packageName / specJson / sourceUrl / quantity 表头时正确映射', async () => {
    const csv = [
      'partNumber,name,brand,packageName,category,specJson,description,sourceUrl,quantity,location,unitCost',
      'C3001,FLAT-R-1K,FlatBrand,0603,电阻,阻值=1kΩ,1k resistor,https://example.com/p1,25,C-01,0.01',
      'C3002,FLAT-C-1U,FlatBrand,0603,电容,容值=1uF,,,4,C-02,'
    ].join('\n');
    const raw = await readInventoryFile(new TextEncoder().encode(csv).buffer as ArrayBuffer, 'derived-flat.csv');
    expect(raw.sourceKind).toBe('backup');
    expect(raw.rows).toHaveLength(2);
    const result = applyInventoryMapping(raw, raw.mapping, DEFAULTS);
    expect(result.errors).toEqual([]);
    expect(result.rows[0]).toMatchObject({
      lcscCode: 'C3001',
      mpn: 'FLAT-R-1K',
      pkg: '0603',
      qty: 25,
      location: 'C-01',
      unitCost: 0.01,
      productUrl: 'https://example.com/p1',
      notes: '规格参数：阻值=1kΩ'
    });
    expect(result.rows[1]).toMatchObject({ lcscCode: 'C3002', mpn: 'FLAT-C-1U', qty: 4, location: 'C-02', unitCost: 0 });

    // 从 Excel / 网页复制同一份展平衍生表直接粘贴时，也识别为备份格式。
    const pasted = parseInventoryText(csv);
    expect(pasted.sourceKind).toBe('backup');
    expect(applyInventoryMapping(pasted, pasted.mapping, DEFAULTS).rows).toHaveLength(2);
  });

  it('单工作表 Excel 衍生格式同样识别为库存备份', async () => {
    const buffer = await workbookBuffer([
      {
        name: '库存导出',
        rows: [
          ['库存导出'],
          ['partNumber', 'name', 'brand', 'packageName', 'quantity', 'location', 'specJson'],
          ['C4001', 'XLSX-FLAT', 'BrandY', '0402', 6, 'D-01', '{"阻值":"2.2kΩ"}']
        ]
      }
    ]);
    const raw = await readInventoryFile(buffer, 'derived-flat.xlsx');
    expect(raw.sourceKind).toBe('backup');
    const result = applyInventoryMapping(raw, raw.mapping, DEFAULTS);
    expect(result.rows[0]).toMatchObject({ lcscCode: 'C4001', mpn: 'XLSX-FLAT', qty: 6, location: 'D-01' });
    expect(result.rows[0].notes).toContain('规格参数：阻值: 2.2kΩ');
  });

  it('本应用导出的标准单表 .xlsx 正确保留库存数量、库位与价格；带 ID 列也不会丢失库存', async () => {
    const headers = [
      '立创编号', '型号', '品牌', '封装', '分类', '描述', '库存数量', '库存单价（¥）',
      '库位', '批次', '安全库存', '供应商', '最小起订量', '数据手册链接', '商品链接', '备注'
    ];
    const row = [
      'C7001', 'STD-R-10K', 'StdBrand', '0603', '电阻', '标准单表导出', 12, 0.5,
      'B-02', 'LOT-1', 5, '立创商城', 100, '', 'https://example.com/p7001', '备注内容'
    ];
    for (const withId of [false, true]) {
      const buffer = await workbookBuffer([
        { name: '库存', rows: [withId ? ['id', ...headers] : headers, withId ? [1, ...row] : row] }
      ]);
      const raw = await readInventoryFile(buffer, withId ? 'inventory-with-id.xlsx' : 'inventory.xlsx');
      expect(raw.sourceKind).toBe('backup');
      const result = applyInventoryMapping(raw, raw.mapping, DEFAULTS);
      expect(result.errors).toEqual([]);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toMatchObject({
        lcscCode: 'C7001',
        mpn: 'STD-R-10K',
        qty: 12,
        unitCost: 0.5,
        location: 'B-02',
        batch: 'LOT-1',
        minStock: 5,
        supplier: '立创商城',
        moq: 100,
        productUrl: 'https://example.com/p7001',
        notes: '备注内容'
      });
    }
  });

  it('普通多列库存表不会被备份解析器劫持：名称保留为描述、型号映射正确、自定义列不丢失', async () => {
    const headers = ['立创编号', '名称', '型号', '封装', '数量', '自定义列'];
    const row = ['C9001', '通用名称', 'REAL-MPN', '0603', 7, '保留我'];
    const buffer = await workbookBuffer([{ name: '库存', rows: [headers, row] }]);
    const raw = await readInventoryFile(buffer, 'custom-inventory.xlsx');
    expect(raw.sourceKind).toBe('table');
    expect(raw.headers).toEqual(headers);
    expect(raw.rows[0]).toEqual(['C9001', '通用名称', 'REAL-MPN', '0603', '7', '保留我']);
    expect(raw.mapping).toEqual(['lcscCode', 'description', 'mpn', 'pkg', 'qty', null]);
    const result = applyInventoryMapping(raw, raw.mapping, DEFAULTS);
    expect(result.errors).toEqual([]);
    expect(result.rows[0]).toMatchObject({
      lcscCode: 'C9001',
      mpn: 'REAL-MPN',
      description: '通用名称',
      pkg: '0603',
      qty: 7
    });

    const pasted = parseInventoryText([headers.join(','), row.join(',')].join('\n'));
    expect(pasted.sourceKind).toBe('table');
    expect(pasted.headers).toEqual(headers);
    expect(pasted.mapping).toEqual(['lcscCode', 'description', 'mpn', 'pkg', 'qty', null]);

    const materialNamed = await workbookBuffer([{ name: '物料', rows: [headers, row] }]);
    const materialRaw = await readInventoryFile(materialNamed, 'material-named.xlsx');
    expect(materialRaw.sourceKind).toBe('table');
    expect(materialRaw.headers).toEqual(headers);
  });

  it('普通中文库存表仍走通用解析，不被备份解析器误判；损坏的关联工作表给出明确错误', async () => {
    const generic = await workbookBuffer([
      {
        name: '库存',
        rows: [
          ['立创编号', '型号', '库存数量'],
          ['C5001', 'GENERIC-1', 9]
        ]
      }
    ]);
    const raw = await readInventoryFile(generic, 'generic.xlsx');
    expect(raw.sourceKind).toBe('table');
    expect(applyInventoryMapping(raw, raw.mapping, DEFAULTS).rows[0]).toMatchObject({ lcscCode: 'C5001', mpn: 'GENERIC-1', qty: 9 });

    const inventoryOnly = await workbookBuffer([
      {
        name: 'inventory_items',
        rows: [
          ['id', 'componentId', 'locationId', 'quantity'],
          [1, 10, 1, 5]
        ]
      }
    ]);
    await expect(readInventoryFile(inventoryOnly, 'inventory-only.xlsx')).rejects.toThrow(/components/);

    const brokenInventory = await workbookBuffer([
      {
        name: 'components',
        rows: [
          ['id', 'partNumber', 'name', 'brand', 'packageName'],
          [1, 'C6001', 'PART-1', 'BrandZ', '0603']
        ]
      },
      {
        name: 'inventory_items',
        rows: [
          ['id', 'quantity'],
          [1, 5]
        ]
      }
    ]);
    await expect(readInventoryFile(brokenInventory, 'broken.xlsx')).rejects.toThrow(/缺少可识别的物料关联或数量列/);
  });

  it('规格 JSON 格式化：对象、数组、标量与非法文本', () => {
    expect(formatBackupSpecs('{"阻值":"10kΩ","精度":"1%"}')).toBe('阻值: 10kΩ；精度: 1%');
    expect(formatBackupSpecs('{"耐压":5,"封装":["0603","1608"]}')).toBe('耐压: 5；封装: ["0603","1608"]');
    expect(formatBackupSpecs('["第一项",2]')).toBe('第一项；2');
    expect(formatBackupSpecs('legacy spec')).toBe('legacy spec');
    expect(formatBackupSpecs('{}')).toBe('');
    expect(formatBackupSpecs('[]')).toBe('');
    expect(formatBackupSpecs('')).toBe('');
  });

  it('展开后的库存记录超过 10,000 条时拒绝导入并提示分批', () => {
    const matrix: string[][] = [['partNumber', 'name', 'packageName', 'quantity']];
    for (let i = 1; i <= 10001; i++) matrix.push([`C${i}`, `MPN-${i}`, '0603', '1']);
    expect(() => parseInventoryBackupMatrix(matrix)).toThrow(/10,000/);
  });
});
