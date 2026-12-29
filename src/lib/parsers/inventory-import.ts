import type { Matrix } from './table';
import { detectHeaderRow, normalizeAliasMap, parseDelimitedText, readTableFromBuffer, readXlsxSheets } from './table';
import { parseInventoryBackupMatrix, parseInventoryBackupWorkbook } from './inventory-backup';
import {
  cleanLine,
  cleanText,
  normCode,
  normHeader,
  normLocation,
  normMpn,
  parseMoney,
  parseQty
} from '../normalize';

export const INVENTORY_FIELDS = [
  'lcscCode', 'mpn', 'brand', 'pkg', 'category', 'description', 'qty', 'unitCost',
  'location', 'batch', 'minStock', 'supplier', 'moq', 'datasheetUrl', 'productUrl', 'notes'
] as const;

export type InventoryField = (typeof INVENTORY_FIELDS)[number];

export const INVENTORY_FIELD_LABELS: Record<InventoryField, string> = {
  lcscCode: '立创编号',
  mpn: '型号（必填其一）',
  brand: '品牌',
  pkg: '封装',
  category: '分类',
  description: '描述',
  qty: '库存数量',
  unitCost: '库存单价（¥）',
  location: '库位',
  batch: '批次',
  minStock: '安全库存',
  supplier: '供应商',
  moq: '最小起订量',
  datasheetUrl: '数据手册链接',
  productUrl: '商品链接',
  notes: '备注'
};

export const INVENTORY_JSON_KEYS: Record<InventoryField, string[]> = {
  lcscCode: ['lcscCode', 'lcsc_code', 'lcsc', 'lcscCode', 'productCode', 'code'],
  mpn: ['mpn', 'MPN', 'manufacturerPart', 'manufacturer_part', 'model', 'partNumber'],
  brand: ['brand', 'manufacturer', 'Brand'],
  pkg: ['pkg', 'package', 'footprint', 'Package'],
  category: ['category', 'Category'],
  description: ['description', 'productName', 'Description'],
  qty: ['qty', 'stock', 'quantity', 'stockQty', 'stock_qty'],
  unitCost: ['unitCost', 'unit_cost', 'cost', 'unitPrice', 'avgCost'],
  location: ['location', 'Location'],
  batch: ['batch', 'lot', 'Batch'],
  minStock: ['minStock', 'min_stock', 'safetyStock'],
  supplier: ['supplier', 'Supplier', 'vendor'],
  moq: ['moq', 'MOQ', 'minOrder'],
  datasheetUrl: ['datasheetUrl', 'datasheet_url', 'datasheet'],
  productUrl: ['productUrl', 'product_url', 'url'],
  notes: ['notes', 'Notes', 'remark', 'comment']
};

const ALIASES_RAW: Record<InventoryField, string[]> = {
  lcscCode: ['立创编号', '商品编号', 'LCSC编号', 'LCSC Part', 'Supplier Part', '编号', '料号', 'C编号', '立创料号', '立创商城编号'],
  mpn: ['型号', '厂家型号', '制造商型号', '商品型号', 'MPN', 'Manufacturer Part', 'Model', 'Part Number', '厂家料号', '制造商料号'],
  brand: ['品牌', '厂家', '制造商', 'Brand', 'Manufacturer', '厂商'],
  pkg: ['封装', '封装规格', 'Package', 'Footprint', '封装尺寸'],
  category: ['分类', '类别', '类型', 'Category', '器件分类'],
  description: ['描述', '商品名称', '名称', 'Description', 'Product Name', '品名', '商品描述'],
  qty: ['库存数量', '数量', '库存', '当前库存', '实际库存', 'Qty', 'Quantity', 'Stock', '库存数'],
  unitCost: ['库存单价', '单价', '成本单价', 'unitCost', 'unit_cost', 'cost', 'unitPrice', '平均成本', '均价'],
  location: ['库位', '仓位', '位置', 'Location', 'storageLocation', '货位'],
  batch: ['批次', '批号', '订单号', 'Batch', 'lot', 'Lot No', '批次号'],
  minStock: ['安全库存', '最低库存', '预警值', 'minStock', 'min_stock', 'safetyStock', '低库存阈值'],
  supplier: ['供应商', 'Supplier', 'supplier', 'vendor', '采购渠道'],
  moq: ['最小起订量', '起订量', 'MOQ', 'moq', 'minOrder', '最小包装'],
  datasheetUrl: ['数据手册', '规格书', 'datasheet', 'datasheetUrl', 'datasheet_url', '规格书链接'],
  productUrl: ['商品链接', '商品URL', 'productUrl', 'product_url', '购买链接'],
  notes: ['备注', 'Notes', 'notes', 'remark', 'Comment', '说明']
};

const INVENTORY_ALIASES = normalizeAliasMap(ALIASES_RAW);

export type RawInventoryTable = {
  headers: string[];
  rows: string[][];
  mapping: Array<InventoryField | null>;
  dataStartRow: number;
  sourceKind: 'table' | 'json' | 'backup';
  warnings: string[];
};

export type ParsedInventoryRow = {
  rowNo: number;
  lcscCode: string;
  mpn: string;
  brand: string;
  pkg: string;
  category: string;
  description: string;
  /** 立创主图等由补全流程写入，普通表格导入时为空。 */
  imageUrl?: string;
  /** 立创规格参数；普通表格导入为空对象。 */
  params?: Record<string, string>;
  qty: number;
  /**
   * 是否在表格中实际填写了库存数量：
   * 未映射数量列或数量单元格为空时为 false，显式填写 0 时为 true。
   * 缺省视为 true（兼容旧调用方/旧测试数据）；盘点覆盖模式必须据此拒绝“缺少数量”的行。
   */
  qtyProvided?: boolean;
  unitCost: number;
  location: string;
  batch: string;
  minStock: number;
  supplier: string;
  moq: number;
  datasheetUrl: string;
  productUrl: string;
  notes: string;
};

export type InventoryImportDefaults = {
  defaultLocation: string;
  defaultSupplier: string;
  defaultMinStock: number;
};

export type InventoryParseResult = {
  rows: ParsedInventoryRow[];
  errors: Array<{ rowNo: number; message: string }>;
  warnings: string[];
};

function canonicalKeyToField(key: string): InventoryField | null {
  const k = key.trim();
  const lower = k.toLowerCase();
  for (const field of INVENTORY_FIELDS) {
    if (INVENTORY_JSON_KEYS[field].some((alias) => alias.toLowerCase() === lower)) return field;
    if (field.toLowerCase() === lower) return field;
  }
  return null;
}

function headerToField(header: string): InventoryField | null {
  const direct = canonicalKeyToField(header);
  if (direct) return direct;
  const nh = normHeader(header);
  if (!nh) return null;
  for (const field of INVENTORY_FIELDS) {
    if (INVENTORY_ALIASES[field].includes(nh)) return field;
  }
  // 带单位后缀，如 “库存单价(¥)”
  for (const field of INVENTORY_FIELDS) {
    for (const alias of INVENTORY_ALIASES[field]) {
      if (alias.length >= 3 && (nh.startsWith(alias) || (nh.length >= 3 && alias.startsWith(nh)))) return field;
    }
  }
  return null;
}

export function autoMapInventoryHeaders(headers: string[]): Array<InventoryField | null> {
  const used = new Set<InventoryField>();
  return headers.map((h) => {
    const f = headerToField(h);
    if (f && !used.has(f)) {
      used.add(f);
      return f;
    }
    return null;
  });
}

function uniqueHeaders(raw: string[]): string[] {
  const seen = new Map<string, number>();
  return raw.map((h, idx) => {
    const base = cleanLine(h) || `列 ${idx + 1}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} (${n})`;
  });
}

/** 从上传文件（CSV/XLSX/JSON 及多表库存备份及其衍生格式）读取原始库存表。 */
export async function readInventoryFile(buffer: ArrayBuffer, fileName: string): Promise<RawInventoryTable> {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.json')) {
    return readInventoryJson(buffer);
  }
  if (lower.endsWith('.xlsx') || lower.endsWith('.xlsm')) {
    const sheets = await readXlsxSheets(buffer);
    const backup = parseInventoryBackupWorkbook(sheets);
    if (backup) return backup;
    return rawTableFromMatrix(sheets[0].matrix);
  }
  const matrix = await readTableFromBuffer(buffer, fileName);
  const backup = parseInventoryBackupMatrix(matrix);
  if (backup) return backup;
  return rawTableFromMatrix(matrix);
}

export function rawTableFromMatrix(matrix: Matrix): RawInventoryTable {
  if (!matrix.length) throw new Error('表格为空');
  const header = detectHeaderRow(matrix, INVENTORY_ALIASES, { minScore: 2, scanRows: 20 });
  const headerIndex = header ? header.rowIndex : 0;
  const headers = uniqueHeaders(matrix[headerIndex] ?? []);
  // 去掉尾部完全空白的列
  let width = headers.length;
  while (width > 0 && headers[width - 1].startsWith('列 ') && matrix.slice(headerIndex + 1).every((r) => !r[width - 1])) width--;
  const usedHeaders = headers.slice(0, Math.max(1, width));
  const rows = matrix
    .slice(headerIndex + 1)
    .map((r) => Array.from({ length: usedHeaders.length }, (_, i) => cleanLine(r[i] ?? '')))
    .filter((r) => r.some((c) => c !== ''));
  if (rows.length === 0) throw new Error('表格中只有表头，没有可导入的数据行');
  if (rows.length > 10000) throw new Error('数据行超过 10,000 行，请分批导入');
  return {
    headers: usedHeaders,
    rows,
    mapping: autoMapInventoryHeaders(usedHeaders),
    dataStartRow: headerIndex + 2,
    sourceKind: 'table',
    warnings: []
  };
}

function readInventoryJson(buffer: ArrayBuffer): RawInventoryTable {
  let text: string;
  try {
    text = new TextDecoder('utf-8').decode(buffer).replace(/^\uFEFF/, '');
  } catch {
    throw new Error('无法读取 JSON 文件，请确认文件为 UTF-8 编码');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('JSON 文件格式有误，无法解析');
  }
  let items: unknown[] | null = null;
  if (Array.isArray(parsed)) items = parsed;
  else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.items)) items = obj.items;
    else if (obj.data && typeof obj.data === 'object' && Array.isArray((obj.data as Record<string, unknown>).items)) {
      items = (obj.data as Record<string, unknown>).items as unknown[];
    }
  }
  if (!items) throw new Error('JSON 中未找到物料数组（支持数组、{ items: [...] } 或完整同步快照）');
  const objects = items.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x));
  if (objects.length === 0) throw new Error('JSON 中没有可导入的物料记录');
  if (objects.length > 10000) throw new Error('物料记录超过 10,000 条，请分批导入');

  const headerSet: string[] = [];
  const seen = new Set<string>();
  for (const obj of objects) {
    for (const key of Object.keys(obj)) {
      if (!seen.has(key) && key !== 'params') {
        seen.add(key);
        headerSet.push(key);
      }
    }
  }
  const rows = objects.map((obj) => headerSet.map((key) => {
    const v = obj[key];
    if (v === null || v === undefined) return '';
    if (typeof v === 'object') return '';
    return cleanLine(String(v));
  }));
  return {
    headers: headerSet,
    rows,
    mapping: headersToFieldMapping(headerSet),
    dataStartRow: 1,
    sourceKind: 'json',
    warnings: []
  };
}

function headersToFieldMapping(headers: string[]): Array<InventoryField | null> {
  const used = new Set<InventoryField>();
  return headers.map((h) => {
    const direct = canonicalKeyToField(h) ?? headerToField(h);
    if (direct && !used.has(direct)) {
      used.add(direct);
      return direct;
    }
    return null;
  });
}

/** 按当前列映射解析并校验库存数据。 */
export function applyInventoryMapping(
  table: RawInventoryTable,
  mapping: Array<InventoryField | null>,
  defaults: InventoryImportDefaults
): InventoryParseResult {
  const rows: ParsedInventoryRow[] = [];
  const errors: Array<{ rowNo: number; message: string }> = [];
  const warnings: string[] = [...table.warnings];
  const mappedFields = new Set(mapping.filter(Boolean) as InventoryField[]);
  if (!mappedFields.has('lcscCode') && !mappedFields.has('mpn')) {
    return { rows, errors: [{ rowNo: 0, message: '至少需要将一列映射为“立创编号”或“型号”' }], warnings };
  }
  const qtyDup = mapping.filter((f) => f === 'qty').length > 1;
  if (qtyDup) warnings.push('有多列被映射为“库存数量”，将使用最后一列的值');
  let qtyMissingCount = 0;

  table.rows.forEach((rawRow, index) => {
    const rowNo = table.dataStartRow + index;
    const get = (field: InventoryField): string => {
      let val = '';
      for (let c = 0; c < mapping.length; c++) {
        if (mapping[c] === field) val = cleanLine(rawRow[c] ?? '') || val;
      }
      return val;
    };
    const lcscCode = normCode(get('lcscCode'));
    const mpn = normMpn(get('mpn'));
    if (!lcscCode && !mpn) {
      errors.push({ rowNo, message: '缺少立创编号或型号' });
      return;
    }
    const rawQty = get('qty');
    let qty = 0;
    if (rawQty === '') qtyMissingCount++;
    if (rawQty !== '') {
      const parsedQty = parseQty(rawQty);
      if (parsedQty === null) {
        errors.push({ rowNo, message: `库存数量“${rawQty}”无效，应为非负整数` });
        return;
      }
      qty = parsedQty;
    }
    const parseOptionalMoney = (field: InventoryField, label: string): number | null => {
      const raw = get(field);
      if (raw === '') return 0;
      const v = parseMoney(raw);
      if (v === null) {
        errors.push({ rowNo, message: `${label}“${raw}”无效，应为非负数` });
        return null;
      }
      return v;
    };
    const unitCost = parseOptionalMoney('unitCost', '单价');
    if (unitCost === null) return;
    const minStock = parseOptionalMoney('minStock', '安全库存');
    if (minStock === null) return;
    const moqParsed = parseOptionalMoney('moq', '最小起订量');
    if (moqParsed === null) return;

    const location = normLocation(get('location'), defaults.defaultLocation);
    const category = get('category');
    const description = get('description');
    rows.push({
      rowNo,
      lcscCode,
      mpn,
      brand: get('brand'),
      pkg: get('pkg'),
      category,
      description,
      imageUrl: '',
      params: {},
      qty,
      qtyProvided: rawQty !== '',
      unitCost,
      location,
      batch: get('batch'),
      minStock: Math.round(minStock) || 0,
      supplier: get('supplier') || (lcscCode ? '立创商城' : ''),
      moq: Math.round(moqParsed) || 0,
      datasheetUrl: get('datasheetUrl'),
      productUrl: get('productUrl'),
      notes: get('notes')
    });
  });

  if (qtyMissingCount > 0) {
    warnings.push(
      `有 ${qtyMissingCount} 行未填写库存数量（缺少数量列或单元格为空）；解析结果标记为未提供数量（qtyProvided=false），盘点覆盖模式会标错并跳过这些行，不会按 0 清空库存`
    );
  }
  if (rows.length === 0 && errors.length === 0) errors.push({ rowNo: 0, message: '没有可导入的数据行' });
  return { rows, errors, warnings };
}

export const MISSING_STOCKTAKE_QTY_MESSAGE = '盘点覆盖模式必须填写库存数量（空单元格不会被当作 0）';

export type InventoryImportMode = 'merge' | 'stocktake' | 'metadata';

/** 盘点覆盖模式下，缺少库存数量的行必须报错并跳过，不能静默当作实盘为 0。 */
export function stocktakeQtyErrors(rows: ParsedInventoryRow[]): Array<{ rowNo: number; message: string }> {
  return rows
    .filter((row) => row.qtyProvided === false)
    .map((row) => ({
      rowNo: row.rowNo,
      message: `${MISSING_STOCKTAKE_QTY_MESSAGE}；该行将被跳过，不会把库存清 0`
    }));
}

/** 提交导入前过滤掉当前模式下不可导入的行（仅盘点覆盖模式受“缺少数量”影响）。 */
export function filterRowsForImportMode<T extends ParsedInventoryRow>(
  rows: T[],
  mode: InventoryImportMode
): T[] {
  if (mode !== 'stocktake') return rows;
  return rows.filter((row) => row.qtyProvided !== false);
}

export function parseInventoryText(text: string): RawInventoryTable {
  const cleaned = cleanText(text);
  if (!cleaned) throw new Error('粘贴内容为空');
  const matrix = parseDelimitedText(cleaned);
  const backup = parseInventoryBackupMatrix(matrix);
  return backup ?? rawTableFromMatrix(matrix);
}
