import Papa from 'papaparse';
import type { HistoryCompaction, Item, Movement, Operation, SyncData } from '@/types';
import { downloadBlob, formatDateTime, localDateTimeKey, timestampForFile } from './format';
import { cleanText, roundCost } from './normalize';

export type ExportColumn<T> = {
  key: Extract<keyof T, string>;
  header: string;
  width?: number;
  numFmt?: string;
  wrap?: boolean;
};

export type ExportSheet<T> = {
  name: string;
  columns: ExportColumn<T>[];
  rows: T[];
};

export type InventoryExportRecord = {
  lcscCode: string;
  mpn: string;
  brand: string;
  pkg: string;
  category: string;
  description: string;
  stock: number;
  unitCost: number;
  location: string;
  batch: string;
  minStock: number;
  supplier: string;
  moq: number;
  datasheetUrl: string;
  productUrl: string;
  notes: string;
  updatedAt: string;
};

export const INVENTORY_EXPORT_COLUMNS: ExportColumn<InventoryExportRecord>[] = [
  { key: 'lcscCode', header: '立创编号', width: 13 },
  { key: 'mpn', header: '型号', width: 24 },
  { key: 'brand', header: '品牌', width: 18 },
  { key: 'pkg', header: '封装', width: 16 },
  { key: 'category', header: '分类', width: 22 },
  { key: 'description', header: '描述', width: 36, wrap: true },
  { key: 'stock', header: '库存数量', width: 12, numFmt: '#,##0' },
  { key: 'unitCost', header: '库存单价(¥)', width: 14, numFmt: '0.0000' },
  { key: 'location', header: '库位', width: 14 },
  { key: 'batch', header: '批次', width: 16 },
  { key: 'minStock', header: '安全库存', width: 12, numFmt: '#,##0' },
  { key: 'supplier', header: '供应商', width: 14 },
  { key: 'moq', header: '最小起订量', width: 12, numFmt: '#,##0' },
  { key: 'datasheetUrl', header: '数据手册', width: 28 },
  { key: 'productUrl', header: '商品链接', width: 28 },
  { key: 'notes', header: '备注', width: 24, wrap: true },
  { key: 'updatedAt', header: '信息更新时间', width: 20 }
];

export function toInventoryExportRecords(items: Item[]): InventoryExportRecord[] {
  return items.map((item) => ({
    lcscCode: item.lcscCode,
    mpn: item.mpn,
    brand: item.brand,
    pkg: item.pkg,
    category: item.category,
    description: item.description,
    stock: item.stock,
    unitCost: item.unitCost,
    location: item.location,
    batch: item.batch,
    minStock: item.minStock,
    supplier: item.supplier,
    moq: item.moq,
    datasheetUrl: item.datasheetUrl,
    productUrl: item.productUrl,
    notes: item.notes,
    updatedAt: formatDateTime(item.updatedAt)
  }));
}

/**
 * CSV 公式注入防护（OWASP CSV Injection）。
 *
 * 文本单元格以 `=`、`+`、`-`、`@` 开头（允许前置空白 / 制表 / 回车 / 换行），
 * 或以制表 / 回车 / 换行开头时，前置一个单引号，避免 Excel / WPS 等把用户数据当作公式执行。
 * 只处理字符串，数值类型原样保留（负数数量、金额等不会被误转义成文本）。
 */
const CSV_CONTROL_PREFIX = /^[\t\r\n]/;

/** 跳过前导空白/控制字符后判断首个有效字符是否为公式触发符，避免在正则中内嵌控制字符范围。 */
function hasCsvFormulaPrefix(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char.charCodeAt(0) <= 0x1f || /\s/.test(char)) continue;
    return char === '=' || char === '+' || char === '-' || char === '@';
  }
  return false;
}

function sanitizeCsvCell(value: unknown): unknown {
  if (typeof value !== 'string' || value === '') return value;
  if (hasCsvFormulaPrefix(value) || CSV_CONTROL_PREFIX.test(value)) return `'${value}`;
  return value;
}

function csvString(columns: { header: string }[], rows: Array<Record<string, unknown>>): string {
  const fields = columns.map((c) => c.header);
  const data = rows.map((row) => columns.map((c) => sanitizeCsvCell(row[c.header] ?? '')));
  return '\uFEFF' + Papa.unparse({ fields, data }, { newline: '\r\n' });
}

function valuesForSheet<T>(columns: ExportColumn<T>[], rows: T[]): Array<Record<string, unknown>> {
  return rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const col of columns) out[col.header] = (row as Record<string, unknown>)[col.key] ?? '';
    return out;
  });
}

/** 通用 Excel 工作簿生成器：带品牌表头、冻结首行、筛选、列宽与数字格式。 */
export async function buildWorkbookBlob<T>(sheets: ExportSheet<T>[]): Promise<Blob> {
  const mod = await import('exceljs');
  const ExcelJS = ((mod as unknown as { default?: typeof import('exceljs') }).default ?? mod) as typeof import('exceljs');
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'LanStock';
  workbook.created = new Date();
  for (const sheetDef of sheets) {
    const sheet = workbook.addWorksheet(sheetDef.name, {
      views: [{ state: 'frozen', ySplit: 1 }],
      properties: { defaultRowHeight: 20 }
    });
    sheet.columns = sheetDef.columns.map((col) => ({
      header: col.header,
      key: col.key,
      width: col.width ?? 16
    }));
    const header = sheet.getRow(1);
    header.height = 26;
    header.eachCell((cell) => {
      cell.font = { name: 'Microsoft YaHei', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153E35' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = { bottom: { style: 'thin', color: { argb: 'FF0C2A24' } } };
    });
    for (const row of sheetDef.rows) {
      const added = sheet.addRow(row as Record<string, unknown>);
      added.height = 22;
      added.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        const col = sheetDef.columns[colNumber - 1];
        cell.font = { name: 'Microsoft YaHei', size: 10, color: { argb: 'FF1E2A26' } };
        cell.alignment = {
          vertical: 'middle',
          horizontal: col?.numFmt ? 'right' : 'left',
          wrapText: Boolean(col?.wrap)
        };
        if (col?.numFmt) cell.numFmt = col.numFmt;
        cell.border = { bottom: { style: 'hair', color: { argb: 'FFE3DED2' } } };
      });
    }
    if (sheetDef.rows.length > 0) {
      sheet.autoFilter = {
        from: { row: 1, column: 1 },
        to: { row: 1, column: sheetDef.columns.length }
      };
    }
  }
  const buffer = await workbook.xlsx.writeBuffer();
  return new Blob([buffer as unknown as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

export function buildCsvBlob<T>(columns: ExportColumn<T>[], rows: T[]): Blob {
  const csv = csvString(columns, valuesForSheet(columns, rows));
  return new Blob([csv], { type: 'text/csv;charset=utf-8' });
}

export function inventoryJsonPayload(items: Item[], extra?: Record<string, unknown>): string {
  return JSON.stringify(
    {
      format: 'lanstock-inventory',
      version: 1,
      exportedAt: new Date().toISOString(),
    generator: 'LanStock',
      ...extra,
      items: toInventoryExportRecords(items).map((r) => ({ ...r, updatedAt: r.updatedAt === '—' ? '' : r.updatedAt }))
    },
    null,
    2
  );
}

export type InventoryExportFormat = 'csv' | 'xlsx' | 'json';

export async function exportInventory(items: Item[], format: InventoryExportFormat, baseName = 'lanstock-inventory'): Promise<void> {
  const records = toInventoryExportRecords(items);
  const stamp = timestampForFile();
  if (format === 'csv') {
    await downloadBlob(buildCsvBlob(INVENTORY_EXPORT_COLUMNS, records), `${baseName}-${stamp}.csv`);
    return;
  }
  if (format === 'json') {
    await downloadBlob(new Blob([inventoryJsonPayload(items)], { type: 'application/json;charset=utf-8' }), `${baseName}-${stamp}.json`);
    return;
  }
  const blob = await buildWorkbookBlob([{ name: '库存清单', columns: INVENTORY_EXPORT_COLUMNS, rows: records }]);
  await downloadBlob(blob, `${baseName}-${stamp}.xlsx`);
}

/* ------------------------------ 流水导出 ------------------------------ */

export type ActivityExportRecord = {
  time: string;
  operationTitle: string;
  direction: string;
  method: string;
  actor: string;
  item: string;
  lcscCode: string;
  mpn: string;
  location: string;
  batch: string;
  delta: number;
  unitCost: number;
  amount: number;
  project: string;
  note: string;
};

const ACTIVITY_COLUMNS: ExportColumn<ActivityExportRecord>[] = [
  { key: 'time', header: '时间', width: 20 },
  { key: 'operationTitle', header: '单据', width: 28 },
  { key: 'direction', header: '方向', width: 10 },
  { key: 'method', header: '方式', width: 14 },
  { key: 'actor', header: '操作人', width: 12 },
  { key: 'item', header: '物料', width: 28 },
  { key: 'lcscCode', header: '立创编号', width: 12 },
  { key: 'mpn', header: '型号', width: 22 },
  { key: 'location', header: '库位', width: 12 },
  { key: 'batch', header: '批次', width: 14 },
  { key: 'delta', header: '数量变动', width: 12, numFmt: '#,##0' },
  { key: 'unitCost', header: '单位成本(¥)', width: 14, numFmt: '0.0000' },
  { key: 'amount', header: '金额(¥)', width: 14, numFmt: '#,##0.00' },
  { key: 'project', header: '项目', width: 16 },
  { key: 'note', header: '备注', width: 28, wrap: true }
];

const DIRECTION_LABEL = {
  in: '入库',
  out: '出库',
  undo: '冲正',
  price: '调价',
  gain: '盘盈',
  loss: '盘亏'
} as const;

const METHOD_LABEL: Record<string, string> = {
  order: '订单导入',
  scan: '扫码',
  lcsc: '立创商城',
  manual: '手动',
  import: '数据导入',
  quick: '手动出库',
  bom: 'BOM 配料',
  bulk: '批量出库',
  count: '库存盘点',
  undo: '撤销冲正',
  system: '系统'
};

/** 流水导出“方向”列：冲正优先；入库 / 出库按类型；盘点调整再按数量变动区分调价、盘盈、盘亏。 */
function activityDirection(m: Movement): string {
  if (m.isReversal) return DIRECTION_LABEL.undo;
  if (m.type === 'in') return DIRECTION_LABEL.in;
  if (m.type === 'out') return DIRECTION_LABEL.out;
  if (m.delta === 0) return DIRECTION_LABEL.price;
  return m.delta > 0 ? DIRECTION_LABEL.gain : DIRECTION_LABEL.loss;
}

export function buildActivityExportRows(
  operations: Operation[],
  movements: Movement[],
  items: Item[]
): ActivityExportRecord[] {
  const opMap = new Map(operations.map((op) => [op.id, op]));
  const itemMap = new Map(items.map((item) => [item.id, item]));
  const reversed = new Set(operations.map((op) => op.reversesOperationId).filter(Boolean) as string[]);
  return movements
    .slice()
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((m) => {
      const op = opMap.get(m.operationId);
      const item = itemMap.get(m.itemId);
      const method = op?.method ?? m.source;
      const direction = activityDirection(m);
      const title = op?.title ?? '未知单据';
      return {
        time: formatDateTime(m.createdAt),
        operationTitle: op && reversed.has(op.id) ? `${title}（已冲正）` : title,
        direction,
        method: METHOD_LABEL[method] ?? method,
        actor: m.actor,
        item: m.itemLabel,
        lcscCode: item?.lcscCode || m.itemMeta?.lcscCode || '',
        mpn: item?.mpn || m.itemMeta?.mpn || '',
        location: m.itemMeta?.location || item?.location || '',
        batch: m.itemMeta?.batch || item?.batch || '',
        delta: m.delta,
        unitCost: m.unitCost,
        amount: roundCost(Math.abs(m.delta) * m.unitCost),
        project: m.project || op?.project || '',
        note: m.note || op?.note || ''
      };
    });
}

export async function exportActivity(format: 'csv' | 'xlsx', rows: ActivityExportRecord[]): Promise<void> {
  const stamp = timestampForFile();
  if (format === 'csv') {
    await downloadBlob(buildCsvBlob(ACTIVITY_COLUMNS, rows), `lanstock-activity-${stamp}.csv`);
    return;
  }
  const blob = await buildWorkbookBlob([{ name: '出入库流水', columns: ACTIVITY_COLUMNS, rows }]);
  await downloadBlob(blob, `lanstock-activity-${stamp}.xlsx`);
}

/* ------------------------------ 模板与模板下载 ------------------------------ */

export type TemplateKind = 'inventory' | 'order' | 'bom' | 'bulk-outbound';

const TEMPLATE_HEADERS: Record<TemplateKind, string[]> = {
  inventory: [
    '立创编号', '型号', '品牌', '封装', '分类', '描述', '库存数量', '库存单价(¥)', '库位', '批次',
    '安全库存', '供应商', '最小起订量', '数据手册', '商品链接', '备注'
  ],
  order: ['订单编号', '商品编号', '厂家型号', '商品名称', '品牌', '封装', '订购数量(修改后)', '发货数量', '商品单价'],
  bom: ['Comment', 'Designator', 'Footprint', 'Quantity', 'Manufacturer Part', 'Supplier Part', 'Description'],
  'bulk-outbound': ['立创编号', '型号', '出库数量', '备注']
};

export async function downloadTemplateCsv(kind: TemplateKind): Promise<void> {
  let rows: Array<Array<string | number>>;
  if (kind === 'inventory') {
    rows = [
      ['', 'SAMPLE-RES-10K', '示例品牌', '0603', '电阻', '10kΩ 1% 0.1W 示例行，请替换为真实数据', 500, 0.012, 'A-01', '', 100, '手动录入', 5000, '', '', '库位可按实际修改'],
      ['', 'SAMPLE-MCU-001', '示例品牌', 'LQFP-48', '集成电路', '示例集成电路行，可删除后导入自己的数据', 20, 8.5, 'A-02', 'BATCH-01', 5, '立创商城', 1, '', '', '']
    ];
  } else if (kind === 'order') {
    rows = [
      ['SO20260000000001', '', 'SAMPLE-RES-10K', '贴片电阻 10kΩ 1% 0603', '示例品牌', '0603', 100, 100, 0.012]
    ];
  } else if (kind === 'bom') {
    rows = [
      ['10k', 'R1, R2', '0603', 2, 'SAMPLE-RES-10K', '', '贴片电阻'],
      ['100nF', 'C1, C2', '0603', 2, 'SAMPLE-CAP-100N', '', '贴片电容']
    ];
  } else {
    rows = [['', 'SAMPLE-RES-10K', 10, '示例：填写库内已有物料的立创编号或型号']];
  }
  const csv = '\uFEFF' + Papa.unparse({ fields: TEMPLATE_HEADERS[kind], data: rows }, { newline: '\r\n' });
  await downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `lanstock-${kind}-template.csv`);
}

/* ------------------------------ 完整本地备份 ------------------------------ */

export type LocalBackupPayload = {
  format: 'lanstock-backup';
  version: 1;
  exportedAt: string;
  workspaceName?: string;
  data: {
    items: Item[];
    movements: Movement[];
    operations: Operation[];
    itemAliases?: Record<string, string>;
    suppressedMovementIds?: string[];
    suppressedItemIds?: string[];
    suppressedOperationIds?: string[];
    sourceKeySuppressedMovementIds?: string[];
    historyCompaction?: HistoryCompaction;
  };
};

/** 构造完整备份载荷（含完整备份所需的别名、抑制流水与历史压缩元数据）。 */
export function buildLocalBackupPayload(
  snapshot: SyncData,
  workspaceName: string,
  exportedAt = new Date().toISOString()
): LocalBackupPayload {
  return {
    format: 'lanstock-backup',
    version: 1,
    exportedAt,
    workspaceName,
    data: {
      items: snapshot.items,
      movements: snapshot.movements,
      operations: snapshot.operations,
      itemAliases: snapshot.itemAliases ?? {},
      suppressedMovementIds: snapshot.suppressedMovementIds ?? [],
      suppressedItemIds: snapshot.suppressedItemIds ?? [],
      suppressedOperationIds: snapshot.suppressedOperationIds ?? [],
      sourceKeySuppressedMovementIds: snapshot.sourceKeySuppressedMovementIds ?? [],
      ...(snapshot.historyCompaction ? { historyCompaction: snapshot.historyCompaction } : {})
    }
  };
}

export async function downloadJsonFile(data: unknown, filename: string): Promise<void> {
  await downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' }), filename);
}

export function backupFileName(): string {
  return `lanstock-backup-${timestampForFile()}.json`;
}

export function parseBackupFile(text: string): LocalBackupPayload {
  let raw: unknown;
  try {
    raw = JSON.parse(cleanText(text));
  } catch {
    throw new Error('备份文件不是有效的 JSON');
  }
  if (!raw || typeof raw !== 'object') throw new Error('备份文件格式不正确');
  const obj = raw as Record<string, unknown>;
  const data = obj.format === 'lanstock-backup' ? (obj.data as Record<string, unknown> | undefined) : undefined;
  if (!data || !Array.isArray(data.items) || !Array.isArray(data.movements) || !Array.isArray(data.operations)) {
    throw new Error('备份文件缺少 items / movements / operations 数据，可能不是 LanStock 的完整备份');
  }
  return raw as LocalBackupPayload;
}

export function localNow(): string {
  return localDateTimeKey(new Date());
}
