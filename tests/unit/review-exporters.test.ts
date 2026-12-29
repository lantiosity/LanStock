import { describe, expect, it } from 'vitest';
import Papa from 'papaparse';
import type { Item, Movement, Operation } from '@/types';
import {
  INVENTORY_EXPORT_COLUMNS,
  buildActivityExportRows,
  buildCsvBlob,
  toInventoryExportRecords,
  type ExportColumn
} from '@/lib/exporters';

function makeItem(over: Partial<Item> = {}): Item {
  return {
    id: 'item-export-1',
    lcscCode: 'C8734',
    mpn: 'STM32F103C8T6',
    brand: 'ST(意法半导体)',
    pkg: 'LQFP-48',
    category: '集成电路',
    description: 'MCU',
    params: {},
    datasheetUrl: '',
    productUrl: '',
    imageUrl: '',
    supplier: '立创商城',
    location: 'A-01',
    batch: 'B-01',
    stock: 10,
    minStock: 2,
    unitCost: 9.12,
    moq: 1,
    notes: '',
    createdAt: '2026-12-28T08:00:00.000Z',
    updatedAt: '2026-12-29T06:15:00.000Z',
    deletedAt: null,
    lww: '1',
    ...over
  };
}

function makeOperation(over: Partial<Operation> = {}): Operation {
  return {
    id: 'op-1',
    kind: 'adjust',
    method: 'manual',
    title: '测试单据',
    ref: '',
    project: '',
    actor: '测试员',
    note: '',
    createdAt: '2026-12-29T08:00:00.000Z',
    ...over
  };
}

function makeMovement(over: Partial<Movement> = {}): Movement {
  return {
    id: 'm-1',
    operationId: 'op-1',
    itemId: 'item-export-1',
    itemLabel: 'STM32F103C8T6',
    itemMeta: { mpn: 'STM32F103C8T6', lcscCode: 'C8734', pkg: 'LQFP-48', location: 'A-01', batch: 'B-01' },
    type: 'adjust',
    delta: 0,
    unitCost: 1,
    project: '',
    createdAt: '2026-12-29T08:00:00.000Z',
    actor: '测试员',
    note: '',
    source: 'system',
    ...over
  };
}

describe('CSV 导出公式注入防护（L-1）', () => {
  it('文本以 = + - @ 开头（含前导空白/制表/回车）时前置单引号，数值类型保持原样', async () => {
    type Row = { name: string; qty: number; note: string };
    const columns: ExportColumn<Row>[] = [
      { key: 'name', header: '名称' },
      { key: 'qty', header: '数量' },
      { key: 'note', header: '备注' }
    ];
    const rows: Row[] = [
      { name: '=HYPERLINK("http://evil.example","点我")', qty: 10, note: '+cmd|calc' },
      { name: '-1+1', qty: -5, note: '@SUM(A1:A2)' },
      { name: '  =2+2', qty: 0, note: '\t=3+3' },
      { name: '\r=4+4', qty: 1, note: '  -5' },
      { name: '\tplain-tab', qty: 2, note: '\rplain-cr' },
      { name: '正常型号 STM32F103C8T6', qty: 3, note: '普通备注' }
    ];

    const blob = buildCsvBlob(columns, rows);
    // 保留 UTF-8 BOM（EF BB BF），Excel 直接打开不乱码；Blob.text() 解码时会自动去掉 BOM。
    expect(Array.from(new Uint8Array(await blob.arrayBuffer()).slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const csv = await blob.text();
    // 数值类型（含负数）不得被前置单引号转成文本。
    expect(csv).toContain(',-5,');

    const parsed = Papa.parse<Array<string | number>>(csv.replace(/^\uFEFF/, ''), {
      dynamicTyping: true,
      skipEmptyLines: true
    });
    expect(parsed.errors).toEqual([]);
    expect(parsed.data[0]).toEqual(['名称', '数量', '备注']);
    const data = parsed.data.slice(1);
    expect(data).toEqual([
      ['\'=HYPERLINK("http://evil.example","点我")', 10, '\'+cmd|calc'],
      ["'-1+1", -5, "'@SUM(A1:A2)"],
      ["'  =2+2", 0, "'\t=3+3"],
      ["'\r=4+4", 1, "'  -5"],
      ["'\tplain-tab", 2, "'\rplain-cr"],
      ['正常型号 STM32F103C8T6', 3, '普通备注']
    ]);
  });

  it('库存导出保持列映射与数值字段不变，仅对文本字段转义', async () => {
    const item = makeItem({
      lcscCode: 'C8734',
      mpn: '=1+1',
      brand: '+brand',
      pkg: '-pkg',
      category: '@cat',
      description: '  =desc',
      location: '\t=loc',
      batch: '\r=batch',
      supplier: ' =supplier',
      notes: '+note',
      stock: 10,
      unitCost: 9.12,
      minStock: 2,
      moq: 1
    });
    const records = toInventoryExportRecords([item]);
    const csv = await buildCsvBlob(INVENTORY_EXPORT_COLUMNS, records).text();
    const parsed = Papa.parse<Record<string, string | number>>(csv.replace(/^\uFEFF/, ''), {
      header: true,
      dynamicTyping: true,
      skipEmptyLines: true
    });
    expect(parsed.errors).toEqual([]);
    expect(parsed.meta.fields).toEqual(INVENTORY_EXPORT_COLUMNS.map((column) => column.header));
    const row = parsed.data[0];
    expect(row['立创编号']).toBe('C8734');
    expect(row['型号']).toBe("'=1+1");
    expect(row['品牌']).toBe("'+brand");
    expect(row['封装']).toBe("'-pkg");
    expect(row['分类']).toBe("'@cat");
    expect(row['描述']).toBe("'  =desc");
    expect(row['库位']).toBe("'\t=loc");
    expect(row['批次']).toBe("'\r=batch");
    expect(row['供应商']).toBe("' =supplier");
    expect(row['备注']).toBe("'+note");
    expect(row['库存数量']).toBe(10);
    expect(row['库存单价(¥)']).toBe(9.12);
    expect(row['安全库存']).toBe(2);
    expect(row['最小起订量']).toBe(1);
  });
});

describe('流水导出的方向与金额（L-2）', () => {
  const operations: Operation[] = [
    makeOperation({ id: 'op-in', kind: 'inbound', method: 'manual', title: '手动入库', createdAt: '2026-12-29T08:00:00.000Z' }),
    makeOperation({ id: 'op-out', kind: 'outbound', method: 'quick', title: '手动出库', createdAt: '2026-12-29T08:01:00.000Z' }),
    makeOperation({ id: 'op-count', kind: 'adjust', method: 'count', title: '库存盘点', createdAt: '2026-12-29T08:02:00.000Z' }),
    makeOperation({ id: 'op-price', kind: 'adjust', method: 'import', title: '成本补全', createdAt: '2026-12-29T08:03:00.000Z' }),
    makeOperation({
      id: 'op-rev',
      kind: 'reversal',
      method: 'undo',
      title: '撤销冲正',
      reversesOperationId: 'op-out',
      createdAt: '2026-12-29T08:04:00.000Z'
    })
  ];
  const movements: Movement[] = [
    makeMovement({ id: 'm-in', operationId: 'op-in', type: 'in', delta: 10, unitCost: 1.25, createdAt: '2026-12-29T08:00:00.000Z' }),
    makeMovement({ id: 'm-out', operationId: 'op-out', type: 'out', delta: -4, unitCost: 2, createdAt: '2026-12-29T08:01:00.000Z' }),
    makeMovement({ id: 'm-gain', operationId: 'op-count', type: 'adjust', delta: 3, unitCost: 1, createdAt: '2026-12-29T08:02:00.000Z' }),
    makeMovement({ id: 'm-loss', operationId: 'op-count', type: 'adjust', delta: -2, unitCost: 1, createdAt: '2026-12-29T08:02:30.000Z' }),
    makeMovement({ id: 'm-price', operationId: 'op-price', type: 'adjust', delta: 0, unitCost: 3.5, note: '成本补全', createdAt: '2026-12-29T08:03:00.000Z' }),
    makeMovement({
      id: 'm-undo',
      operationId: 'op-rev',
      type: 'adjust',
      delta: 0,
      unitCost: 2,
      isReversal: true,
      note: '冲正调价',
      createdAt: '2026-12-29T08:04:00.000Z'
    })
  ];

  it('delta === 0 的盘点调整标记为“调价”，不再归为盘盈；冲正仍优先标记为“冲正”', () => {
    const rows = buildActivityExportRows(operations, movements, [makeItem()]);
    expect(rows.map((row) => row.direction)).toEqual(['入库', '出库', '盘盈', '盘亏', '调价', '冲正']);
    expect(rows.map((row) => row.delta)).toEqual([10, -4, 3, -2, 0, 0]);
  });

  it('数量变动保持数值，金额按 |delta| × 单位成本计算，单据标题/方式/冲正标记正确', () => {
    const rows = buildActivityExportRows(operations, movements, [makeItem()]);
    const byDelta = new Map(rows.map((row) => [`${row.direction}:${row.delta}:${row.operationTitle}`, row]));
    expect(byDelta.get('入库:10:手动入库')).toMatchObject({
      method: '手动',
      delta: 10,
      unitCost: 1.25,
      amount: 12.5,
      lcscCode: 'C8734',
      mpn: 'STM32F103C8T6'
    });
    expect(byDelta.get('出库:-4:手动出库（已冲正）')).toMatchObject({
      method: '手动出库',
      delta: -4,
      amount: 8
    });
    expect(byDelta.get('盘盈:3:库存盘点')).toMatchObject({ method: '库存盘点', amount: 3 });
    expect(byDelta.get('盘亏:-2:库存盘点')).toMatchObject({ method: '库存盘点', amount: 2 });
    expect(byDelta.get('调价:0:成本补全')).toMatchObject({ method: '数据导入', amount: 0, note: '成本补全' });
    expect(byDelta.get('冲正:0:撤销冲正')).toMatchObject({ method: '撤销冲正', amount: 0, note: '冲正调价' });
    // 调价流水的数量变动 0 作为 number 保留在导出记录中（CSV 不会转义数值 0）。
    for (const row of rows) expect(typeof row.delta).toBe('number');
  });
});
