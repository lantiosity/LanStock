/**
 * 多表库存备份与衍生格式解析。
 *
 * 已知格式（如 lcsc_inventory_backup_*.xlsx）由多个工作表组成：
 * - components：物料主数据（partNumber / name / brand / packageName / category / specJson / description / sourceUrl）
 * - inventory_items：物料在各库位的库存记录（componentId / locationId / quantity）
 * - storage_locations：库位目录（id / code / displayName / remark）
 * - meta：版本等元数据（可忽略）
 *
 * 本模块把这些关联表展开为库存导入向导使用的标准清单，并兼容：
 * - 工作表顺序、名称变体或中英文列名；
 * - 缺少部分可选工作表（缺少库存明细或数量单元格为空时按“未填写库存数量”标记物料，只建档不改库存；缺少库位表时使用默认库位）；
 * - 一个物料对应多条库存记录（不同库位 / 批次）；
 * - 已展平的单表衍生格式（保留 partNumber / packageName / specJson / sourceUrl 等特征列）。
 */
import type { Matrix, WorkbookSheet } from './table';
import { cleanLine, normHeader } from '../normalize';
import type { InventoryField, RawInventoryTable } from './inventory-import';

type AliasMap = Record<string, string[]>;
type Extracted = Record<string, string>;

function normalizeAliasLists(raw: AliasMap): AliasMap {
  const out: AliasMap = {};
  for (const [field, aliases] of Object.entries(raw)) {
    out[field] = Array.from(new Set(aliases.map(normHeader).filter(Boolean)));
  }
  return out;
}

const COMPONENT_ALIASES = normalizeAliasLists({
  id: ['id', 'componentId', 'component_id', '物料id', '元件id', '器件id', '组件id', '组件编号', '元件编号', '器件编号'],
  lcscCode: [
    'partNumber', 'part_number', 'partnumber', 'lcscCode', 'lcsc_code', 'lcsc', 'lcscPart',
    'lcscPartNumber', 'supplierPart', 'supplierPartNumber', 'productCode', 'code',
    '立创编号', '商品编号', '立创料号', '料号', 'C编号'
  ],
  mpn: [
    'name', 'mpn', 'model', 'manufacturerPart', 'manufacturerPartNumber', 'manufacturer_part',
    'partName', 'part_name', '型号', '厂家型号', '制造商型号', '商品型号', '名称'
  ],
  brand: ['brand', 'manufacturer', 'maker', '品牌', '厂家', '制造商', '厂商'],
  pkg: ['packageName', 'package_name', 'package', 'pkg', 'footprint', '封装', '封装规格', '封装尺寸'],
  category: ['category', 'categoryName', 'category_name', 'type', '分类', '类别', '类型', '器件分类'],
  description: ['description', 'desc', 'productName', 'product_name', '描述', '商品描述', '商品名称', '产品描述'],
  specJson: [
    'specJson', 'spec_json', 'specs', 'specifications', 'specification', 'parameters', 'params',
    'attributes', '规格参数', '参数', '规格'
  ],
  sourceUrl: [
    'sourceUrl', 'source_url', 'productUrl', 'product_url', 'itemUrl', 'item_url', 'purchaseUrl',
    'url', 'link', '商品链接', '来源链接', '购买链接'
  ],
  datasheetUrl: [
    'datasheetUrl', 'datasheet_url', 'datasheet', 'pdfUrl', 'pdf_url', '数据手册', '数据手册链接',
    '规格书', '规格书链接'
  ],
  unitCost: [
    'unitCost', 'unit_cost', 'cost', 'costPrice', 'unitPrice', 'unit_price', 'price', 'avgCost',
    'avg_cost', '库存单价', '库存单价(¥)', '单价', '成本价', '成本单价', '均价'
  ],
  minStock: [
    'minStock', 'min_stock', 'safetyStock', 'safety_stock', 'minInventory', '安全库存',
    '最低库存', '最小库存', '库存下限', '预警值'
  ],
  moq: ['moq', 'minOrder', 'min_order', 'minimumOrder', 'minPack', 'minimumPackage', '最小起订量', '起订量', '最小包装'],
  supplier: ['supplier', 'vendor', '供应商', '采购渠道'],
  batch: ['batch', 'lot', 'batchNo', 'batch_no', 'lotNo', 'lot_no', '批次', '批号', '订单号'],
  notes: ['notes', 'note', 'remark', 'remarks', 'comment', 'comments', '备注', '说明']
});

const INVENTORY_OPTIONAL_ALIASES: AliasMap = {
  unitCost: COMPONENT_ALIASES.unitCost,
  minStock: COMPONENT_ALIASES.minStock,
  moq: COMPONENT_ALIASES.moq,
  supplier: COMPONENT_ALIASES.supplier,
  batch: COMPONENT_ALIASES.batch,
  notes: COMPONENT_ALIASES.notes,
  datasheetUrl: COMPONENT_ALIASES.datasheetUrl,
  specJson: COMPONENT_ALIASES.specJson,
  sourceUrl: COMPONENT_ALIASES.sourceUrl
};

const INVENTORY_ALIASES = normalizeAliasLists({
  id: ['id', 'inventoryItemId', 'inventoryId', 'recordId', '库存记录id', '记录id'],
  componentId: ['componentId', 'component_id', 'component', 'itemId', 'partId', 'materialId', '物料id', '元件id', '部件id', '组件id', '组件编号', '元件编号', '器件id'],
  locationId: ['locationId', 'location_id', 'storageLocationId', 'storageId', '库位id', '库位编号', '位置id', '位置编号'],
  quantity: ['quantity', 'qty', 'stock', 'stockQty', 'stock_qty', 'count', '库存数量', '数量', '库存', '当前库存', '实际库存'],
  location: ['location', 'locationName', 'location_name', 'locationCode', 'storageLocation', 'storage_location', '库位', '仓位', '位置', '货位'],
  ...INVENTORY_OPTIONAL_ALIASES
});

const LOCATION_ALIASES = normalizeAliasLists({
  id: ['id', 'locationId', 'storageLocationId', '库位id', '库位编号'],
  code: ['code', 'locationCode', 'location_code', '编码', '库位编码'],
  displayName: [
    'displayName', 'display_name', 'displayname', 'locationName', 'location_name', 'storageName', 'storage_name',
    'name', 'label', '名称', '显示名称', '库位名称', '位置名称', '库位'
  ],
  remark: ['remark', 'remarks', 'notes', '备注', '说明']
});

const FLAT_ALIASES = normalizeAliasLists({
  ...COMPONENT_ALIASES,
  quantity: INVENTORY_ALIASES.quantity,
  location: INVENTORY_ALIASES.location,
  locationId: INVENTORY_ALIASES.locationId,
  componentId: INVENTORY_ALIASES.componentId,
  ...INVENTORY_OPTIONAL_ALIASES
});

const COMPONENT_SHEET_NAMES = new Set([
  'components', 'component', 'parts', 'partlist', 'materials', 'material',
  '元件', '元件表', '物料', '物料表', '元器件', '器件'
]);
const INVENTORY_SHEET_NAMES = new Set([
  'inventoryitems', 'inventoryitem', 'inventory', 'stock', 'stocks', 'stockitems', 'stockrecords',
  '库存', '库存记录', '库存明细', '库存项', '库存表'
]);
const LOCATION_SHEET_NAMES = new Set([
  'storagelocations', 'storagelocation', 'locations', 'location', '库位', '库位表', '库位列表', '库位记录'
]);
const SCHEMA_MARKERS = new Set([
  'partnumber', 'specjson', 'packagename', 'sourceurl', 'componentid', 'locationid',
  'imagepreview', 'displayname', '规格参数'
]);
const CANONICAL_COLUMNS: Array<[InventoryField, string]> = [
  ['lcscCode', '立创编号'],
  ['mpn', '型号'],
  ['brand', '品牌'],
  ['pkg', '封装'],
  ['category', '分类'],
  ['description', '描述'],
  ['qty', '库存数量'],
  ['unitCost', '库存单价（¥）'],
  ['location', '库位'],
  ['batch', '批次'],
  ['minStock', '安全库存'],
  ['supplier', '供应商'],
  ['moq', '最小起订量'],
  ['datasheetUrl', '数据手册链接'],
  ['productUrl', '商品链接'],
  ['notes', '备注']
];
const CANONICAL_HEADERS = CANONICAL_COLUMNS.map(([, header]) => header);
const CANONICAL_MAPPING = CANONICAL_COLUMNS.map(([field]) => field);
const CANONICAL_NORMALIZED_HEADERS = CANONICAL_HEADERS.map((header) => normHeader(header));
const CANONICAL_NORMALIZED_HEADER_SET = new Set(CANONICAL_NORMALIZED_HEADERS);

type SheetAnalysis = {
  sheet: WorkbookSheet;
  headerRowIndex: number;
  headers: string[];
  fields: Map<string, number>;
  data: string[][];
};

type LocationLookup = {
  labels: Map<string, string>;
  found: boolean;
};

function buildFieldMap(headers: string[], aliases: AliasMap): Map<string, number> {
  const normalizedHeaders = headers.map((h) => normHeader(h));
  const entries = Object.entries(aliases);
  const fields = new Map<string, number>();
  const usedColumns = new Set<number>();

  for (let col = 0; col < normalizedHeaders.length; col++) {
    const header = normalizedHeaders[col];
    if (!header) continue;
    for (const [field, list] of entries) {
      if (fields.has(field)) continue;
      if (list.includes(header)) {
        fields.set(field, col);
        usedColumns.add(col);
        break;
      }
    }
  }
  for (let col = 0; col < normalizedHeaders.length; col++) {
    if (usedColumns.has(col)) continue;
    const header = normalizedHeaders[col];
    if (!header) continue;
    for (const [field, list] of entries) {
      if (fields.has(field)) continue;
      if (
        header.length >= 3 &&
        list.some((alias) => alias.length >= 3 && (header.startsWith(alias) || alias.startsWith(header)))
      ) {
        fields.set(field, col);
        usedColumns.add(col);
        break;
      }
    }
  }
  return fields;
}

function analyzeSheet(sheet: WorkbookSheet, aliases: AliasMap): SheetAnalysis | null {
  let best: SheetAnalysis | null = null;
  const scanRows = Math.min(20, sheet.matrix.length);
  for (let r = 0; r < scanRows; r++) {
    const headers = sheet.matrix[r] ?? [];
    const fields = buildFieldMap(headers, aliases);
    if (fields.size > (best?.fields.size ?? 0)) {
      best = {
        sheet,
        headerRowIndex: r,
        headers,
        fields,
        data: sheet.matrix.slice(r + 1).filter((row) => row.some((cell) => cell.trim() !== ''))
      };
    }
  }
  return best && best.fields.size > 0 ? best : null;
}

function valueOf(row: string[], fields: Map<string, number>, field: string): string {
  const index = fields.get(field);
  if (index === undefined) return '';
  return cleanLine(row[index] ?? '');
}

function extract(row: string[], fields: Map<string, number>): Extracted {
  const out: Extracted = {};
  for (const field of fields.keys()) out[field] = valueOf(row, fields, field);
  return out;
}

function idKey(raw: string | undefined): string {
  const value = cleanLine(raw ?? '');
  const match = value.match(/^(\d+)\.0+$/);
  return match ? match[1] : value;
}

function stringifySpecValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return cleanLine(value);
  }
  try {
    return cleanLine(JSON.stringify(value));
  } catch {
    return '';
  }
}

/** 把来源应用的规格 JSON 转为可读的“键: 值；…”文本，非法 JSON 则按原文保留。 */
export function formatBackupSpecs(raw: string): string {
  const text = cleanLine(raw);
  if (!text) return '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return text;
  }
  if (Array.isArray(parsed)) {
    const values = parsed.map(stringifySpecValue).filter(Boolean);
    return values.length ? values.join('；') : '';
  }
  if (parsed && typeof parsed === 'object') {
    const pairs = Object.entries(parsed as Record<string, unknown>)
      .map(([key, value]) => [cleanLine(key), stringifySpecValue(value)] as const)
      .filter(([key, value]) => key !== '' && value !== '');
    return pairs.length ? pairs.map(([key, value]) => `${key}: ${value}`).join('；') : '';
  }
  return stringifySpecValue(parsed) || text;
}

function combineNotes(...values: Array<string | undefined>): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const text = cleanLine(value ?? '');
    if (!text || seen.has(text)) continue;
    seen.add(text);
    parts.push(text);
  }
  return cleanLine(parts.join('；')).slice(0, 2000);
}

function makeRow(values: Partial<Record<InventoryField, string>>): Record<InventoryField, string> {
  const row = {} as Record<InventoryField, string>;
  for (const [field] of CANONICAL_COLUMNS) row[field] = cleanLine(values[field] ?? '');
  return row;
}

function rawTableFromRows(rows: Array<Record<InventoryField, string>>, warnings: string[]): RawInventoryTable {
  if (rows.length === 0) throw new Error('库存备份中没有可导入的库存记录');
  if (rows.length > 10000) throw new Error('库存记录超过 10,000 行，请分批导入');
  const hasCost = rows.some((row) => cleanLine(row.unitCost) !== '');
  const allWarnings = hasCost
    ? warnings
    : [
        ...warnings,
        '该来源未包含库存单价，库存单价将按 0 处理；如已有库存并选择“合并累加库存”，会按 0 成本参与加权均价，请确认导入方式。'
      ];
  return {
    headers: CANONICAL_HEADERS.slice(),
    rows: rows.map((row) => CANONICAL_COLUMNS.map(([field]) => row[field])),
    mapping: CANONICAL_MAPPING.slice(),
    dataStartRow: 2,
    sourceKind: 'backup',
    warnings: allWarnings
  };
}

function buildInventoryRow(
  component: Extracted,
  inventory: Extracted | null,
  locationLabel: string
): Record<InventoryField, string> {
  const inv = inventory ?? {};
  const specs = formatBackupSpecs(component.specJson || inv.specJson || '');
  const notes = combineNotes(
    component.notes,
    specs ? `规格参数：${specs}` : '',
    inv.notes
  );
  // 数量缺失时保留为空字符串，由 applyInventoryMapping 标记为 qtyProvided=false：
  // 盘点覆盖模式会标错并跳过，合并/仅更新信息模式也不会改动已有库存；显式 0 才按 0 处理。
  const qty = inv.quantity !== undefined ? cleanLine(inv.quantity) : '';
  return makeRow({
    lcscCode: component.lcscCode,
    mpn: component.mpn,
    brand: component.brand,
    pkg: component.pkg,
    category: component.category,
    description: component.description,
    qty,
    unitCost: inv.unitCost || component.unitCost || '',
    location: locationLabel || inv.location || '',
    batch: inv.batch || component.batch || '',
    minStock: inv.minStock || component.minStock || '',
    supplier: inv.supplier || component.supplier || '',
    moq: inv.moq || component.moq || '',
    datasheetUrl: component.datasheetUrl || inv.datasheetUrl || '',
    productUrl: component.sourceUrl || inv.sourceUrl || '',
    notes
  });
}

function pickBest(
  analyses: Array<SheetAnalysis | null>,
  predicate: (analysis: SheetAnalysis) => boolean
): SheetAnalysis | null {
  let best: SheetAnalysis | null = null;
  for (const analysis of analyses) {
    if (!analysis || !predicate(analysis)) continue;
    if (!best || analysis.fields.size > best.fields.size) best = analysis;
  }
  return best;
}

function findLocationAnalysis(sheets: WorkbookSheet[]): SheetAnalysis | null {
  const analyses = sheets.map((sheet) => analyzeSheet(sheet, LOCATION_ALIASES));
  let best: SheetAnalysis | null = null;
  let bestScore = -1;
  for (const analysis of analyses) {
    if (!analysis) continue;
    const nameHint = LOCATION_SHEET_NAMES.has(normHeader(analysis.sheet.name));
    const fields = analysis.fields;
    const looksLikeLocation =
      nameHint || fields.has('displayName') || (fields.has('code') && fields.has('id'));
    if (!looksLikeLocation) continue;
    const score = analysis.fields.size + (nameHint ? 2 : 0);
    if (score > bestScore) {
      best = analysis;
      bestScore = score;
    }
  }
  return best;
}

function buildLocationLookup(analysis: SheetAnalysis | null): LocationLookup {
  const labels = new Map<string, string>();
  if (!analysis) return { labels, found: false };
  for (const row of analysis.data) {
    const id = idKey(valueOf(row, analysis.fields, 'id'));
    const code = valueOf(row, analysis.fields, 'code');
    const label =
      valueOf(row, analysis.fields, 'displayName') ||
      valueOf(row, analysis.fields, 'code') ||
      valueOf(row, analysis.fields, 'remark');
    if (!label) continue;
    if (id) labels.set(id, label);
    if (code) labels.set(idKey(code), label);
  }
  return { labels, found: labels.size > 0 };
}

function parseRelational(
  componentAnalysis: SheetAnalysis,
  inventoryAnalysis: SheetAnalysis | null,
  locationAnalysis: SheetAnalysis | null
): RawInventoryTable {
  const warnings: string[] = [];
  const location = buildLocationLookup(locationAnalysis);
  const components = new Map<string, Extracted>();
  let duplicateComponents = 0;
  let missingComponentIds = 0;

  for (const row of componentAnalysis.data) {
    const fields = extract(row, componentAnalysis.fields);
    const id = idKey(fields.id);
    if (!id) {
      missingComponentIds++;
      continue;
    }
    if (components.has(id)) {
      duplicateComponents++;
      continue;
    }
    components.set(id, fields);
  }
  if (missingComponentIds > 0) warnings.push(`有 ${missingComponentIds} 条物料记录缺少 ID，已跳过。`);
  if (duplicateComponents > 0) warnings.push(`有 ${duplicateComponents} 条重复 ID 的物料记录，仅保留首条。`);

  const inventoryByComponent = new Map<string, Array<{ values: Extracted; location: string }>>();
  let unmatchedInventory = 0;
  let missingComponentRefs = 0;
  let unresolvedLocations = 0;

  if (inventoryAnalysis) {
    if (!inventoryAnalysis.fields.has('quantity')) {
      warnings.push(
        '库存明细工作表缺少数量列，相关行将标记为未填写库存数量（盘点覆盖模式会标错并跳过，不会按 0 清空库存；合并/仅更新信息模式不会改动已有库存）。'
      );
    }
    for (const row of inventoryAnalysis.data) {
      const values = extract(row, inventoryAnalysis.fields);
      const componentKey = idKey(values.componentId);
      if (!componentKey) {
        missingComponentRefs++;
        continue;
      }
      if (!components.has(componentKey)) {
        unmatchedInventory++;
        continue;
      }
      let locationLabel = cleanLine(values.location ?? '');
      if (!locationLabel && cleanLine(values.locationId ?? '')) {
        locationLabel = location.labels.get(idKey(values.locationId)) ?? '';
        if (!locationLabel) unresolvedLocations++;
      }
      const list = inventoryByComponent.get(componentKey) ?? [];
      list.push({ values, location: locationLabel });
      inventoryByComponent.set(componentKey, list);
    }
  } else {
    warnings.push(
      '未找到库存明细工作表，物料将按“未填写库存数量”导入（合并模式仅建档、不改库存；盘点覆盖模式会标错并跳过）。'
    );
  }

  if (missingComponentRefs > 0) warnings.push(`有 ${missingComponentRefs} 条库存记录缺少物料 ID，已跳过。`);
  if (unmatchedInventory > 0) warnings.push(`有 ${unmatchedInventory} 条库存记录引用了不存在的物料，已跳过。`);
  if (unresolvedLocations > 0) {
    warnings.push(`有 ${unresolvedLocations} 条库存记录引用了不存在的库位，将使用导入时的默认库位。`);
  }

  if (components.size === 0) throw new Error('库存备份的物料表中没有可导入的物料记录');

  const rows: Array<Record<InventoryField, string>> = [];
  let componentsWithoutInventory = 0;
  for (const [id, component] of components) {
    const entries = inventoryByComponent.get(id) ?? [];
    if (entries.length === 0) {
      componentsWithoutInventory++;
      rows.push(buildInventoryRow(component, null, ''));
      continue;
    }
    for (const entry of entries) {
      rows.push(buildInventoryRow(component, entry.values, entry.location));
    }
  }
  if (componentsWithoutInventory > 0) {
    warnings.push(
      `有 ${componentsWithoutInventory} 个物料没有库存记录，已按“未填写库存数量”标记（合并模式仅建档、不改库存；盘点覆盖模式会标错并跳过）。`
    );
  }
  return rawTableFromRows(rows, warnings);
}

function flatCandidate(analysis: SheetAnalysis): boolean {
  const fields = analysis.fields;
  if (!fields.has('lcscCode') && !fields.has('mpn')) return false;
  if (!fields.has('quantity') && !fields.has('location') && !fields.has('locationId')) return false;
  // 仅衍生备份特征列，或与本应用标准导出完全一致的 16 列单表，才走备份解析；
  // 普通多列表格（即使列数 >= 4）必须交给通用导入向导，保留自定义列并允许手动列映射。
  const normalizedHeaders = analysis.headers.map((header) => normHeader(header)).filter(Boolean);
  const isStandardExport =
    CANONICAL_NORMALIZED_HEADERS.every((header) => normalizedHeaders.includes(header)) &&
    normalizedHeaders.every((header) => CANONICAL_NORMALIZED_HEADER_SET.has(header) || header === 'id');
  return normalizedHeaders.some((header) => SCHEMA_MARKERS.has(header)) || isStandardExport;
}

function parseFlat(
  analysis: SheetAnalysis,
  locationLookup: LocationLookup
): RawInventoryTable {
  if (analysis.data.length === 0) throw new Error('库存备份表格中只有表头，没有可导入的数据行');
  const warnings: string[] = [];
  if (!analysis.fields.has('quantity')) {
    warnings.push(
      '库存备份表格缺少数量列，相关行将标记为未填写库存数量（盘点覆盖模式会标错并跳过，不会按 0 清空库存；合并/仅更新信息模式不会改动已有库存）。'
    );
  }
  let unresolvedLocations = 0;
  const rows: Array<Record<InventoryField, string>> = [];

  for (const row of analysis.data) {
    const values = extract(row, analysis.fields);
    let locationLabel = cleanLine(values.location ?? '');
    if (!locationLabel && cleanLine(values.locationId ?? '')) {
      locationLabel = locationLookup.labels.get(idKey(values.locationId)) ?? '';
      if (!locationLabel) unresolvedLocations++;
    }
    rows.push(buildInventoryRow(values, values, locationLabel));
  }
  if (unresolvedLocations > 0) {
    warnings.push(`有 ${unresolvedLocations} 条库存记录引用了不存在的库位，将使用导入时的默认库位。`);
  }
  return rawTableFromRows(rows, warnings);
}

/** 解析多工作表库存备份；不匹配该格式时返回 null，由通用表格解析处理。 */
export function parseInventoryBackupWorkbook(sheets: WorkbookSheet[]): RawInventoryTable | null {
  if (sheets.length === 0) return null;

  const componentAnalyses = sheets.map((sheet) => analyzeSheet(sheet, COMPONENT_ALIASES));
  const inventoryAnalyses = sheets.map((sheet) => analyzeSheet(sheet, INVENTORY_ALIASES));

  const componentAnalysis = pickBest(componentAnalyses, (analysis) => {
    const fields = analysis.fields;
    const core = fields.has('lcscCode') || fields.has('mpn');
    const nameHint = COMPONENT_SHEET_NAMES.has(normHeader(analysis.sheet.name));
    const structured = analysis.headers.some((header) => SCHEMA_MARKERS.has(normHeader(header)));
    return core && (nameHint || structured);
  });
  const inventoryAnalysis = pickBest(inventoryAnalyses, (analysis) => {
    const fields = analysis.fields;
    return fields.has('componentId') && (fields.has('quantity') || fields.has('locationId') || fields.has('location'));
  });
  // 物料表与库存明细表不作为库位目录，避免把物料名称或库存数量误当作库位标签。
  const locationAnalysis = findLocationAnalysis(
    sheets.filter((sheet) => sheet !== componentAnalysis?.sheet && sheet !== inventoryAnalysis?.sheet)
  );

  if (componentAnalysis && inventoryAnalysis && componentAnalysis.sheet !== inventoryAnalysis.sheet) {
    return parseRelational(componentAnalysis, inventoryAnalysis, locationAnalysis);
  }

  const flatAnalyses = sheets.map((sheet) => analyzeSheet(sheet, FLAT_ALIASES));
  const flatAnalysis = pickBest(flatAnalyses, flatCandidate);
  if (flatAnalysis) {
    const lookup = buildLocationLookup(locationAnalysis);
    return parseFlat(flatAnalysis, lookup);
  }

  if (componentAnalysis) {
    const component = componentAnalysis;
    const sameSheetInventory = inventoryAnalyses.find((analysis) => analysis?.sheet === component.sheet);
    const looksLikeFlatInventory = Boolean(
      sameSheetInventory &&
        (sameSheetInventory.fields.has('quantity') ||
          sameSheetInventory.fields.has('location') ||
          sameSheetInventory.fields.has('locationId'))
    );
    if (looksLikeFlatInventory) return null;
    const malformedInventorySheet = sheets.find((sheet) => {
      if (sheet === component.sheet) return false;
      if (!INVENTORY_SHEET_NAMES.has(normHeader(sheet.name))) return false;
      const analysis = analyzeSheet(sheet, INVENTORY_ALIASES);
      return !analysis || !analysis.fields.has('componentId');
    });
    if (malformedInventorySheet) {
      throw new Error(`工作表“${malformedInventorySheet.name}”缺少可识别的物料关联或数量列，无法读取库存备份`);
    }
    return parseRelational(component, null, locationAnalysis);
  }

  if (inventoryAnalysis) {
    throw new Error('库存备份缺少可识别的 components（物料）工作表，无法关联库存记录');
  }

  return null;
}

/** 解析已展平的单表衍生格式（CSV / 单工作表）。不匹配时返回 null。 */
export function parseInventoryBackupMatrix(matrix: Matrix): RawInventoryTable | null {
  if (matrix.length === 0) return null;
  const sheet: WorkbookSheet = { name: '', matrix };
  const analysis = analyzeSheet(sheet, FLAT_ALIASES);
  if (!analysis || !flatCandidate(analysis)) return null;
  return parseFlat(analysis, { labels: new Map(), found: false });
}
