import type { Matrix } from './table';
import {
  dataRowsAfter,
  detectHeaderRow,
  normalizeAliasMap,
  parseDelimitedText,
  readTableFromBuffer
} from './table';
import { cleanLine, cleanText, extractLcscCode, mpnKey, normCode, normMpn, parseQty } from '../normalize';

export type BomLine = {
  lineNo: number;
  lcscCode: string;
  mpn: string;
  value: string;
  pkg: string;
  description: string;
  designators: string;
  qty: number;
};

export type ParsedBom = {
  lines: BomLine[];
  warnings: string[];
  projectName: string;
};

const BOM_ALIASES = normalizeAliasMap({
  designator: ['位号', 'Designator', 'Designators', 'Designator(s)', 'RefDes', 'Reference', 'References', '元件位号', '器件位号', '标号', '元件标号', 'Reference Designator'],
  qty: ['数量', 'Quantity', 'Qty', '用量', '单板数量', '元件数量', '单机用量', '单板用量', '每板数量'],
  value: ['值', 'Value', 'Comment', '备注', '参数', '规格', '型号规格', '标称值', '参数值', 'Value/Comment', 'Comment/Value'],
  pkg: ['封装', 'Footprint', 'Package', '封装规格', '封装尺寸', 'Case'],
  mpn: ['制造商编号', 'Manufacturer Part', 'Manufacturer Part Number', 'Manufacturer Part #', 'MPN', '厂家型号', '型号', 'Mfr. Part #', 'Mfr Part', 'Mfr Part #', 'Part Number', '制造商料号', '厂家料号', 'Mfg Part', 'Mfg Part #'],
  lcscCode: ['供应商编号', 'Supplier Part', 'Supplier Part #', '供应商料号', '立创编号', '商品编号', '编号', 'LCSC Part', 'LCSC Part #', 'LCSC', 'JLCPCB Part #', '立创商城编号'],
  description: ['描述', 'Description', '名称', '商品名称', '元件名称', '器件描述', '品名'],
  id: ['序号', 'No', 'No.', 'Item', '项次', '行号']
});

type BomField = 'lcscCode' | 'mpn' | 'description' | 'value' | 'designator' | 'pkg';

function extractProjectName(matrix: Matrix, headerRowIndex: number): string {
  for (const row of matrix.slice(0, headerRowIndex)) {
    for (const cell of row) {
      const text = cleanLine(cell);
      if (!text) continue;
      const m = text.match(/(?:项目名称|项目|Project|板卡名称|产品名称|Board)\s*[:：]\s*(.+)$/i);
      if (m && !/^(BOM|物料|清单)/i.test(m[1].trim())) return m[1].trim().slice(0, 80);
    }
  }
  return '';
}

/** 解析 BOM 表格（立创EDA、Altium、KiCad、通用供应链 BOM 等）。 */
export function parseBomMatrix(matrix: Matrix): ParsedBom | null {
  const header = detectHeaderRow(matrix, BOM_ALIASES, { minScore: 3, scanRows: 30 });
  if (!header) return null;
  const projectName = extractProjectName(matrix, header.rowIndex);
  const rows = dataRowsAfter(matrix, header.rowIndex);
  const warnings: string[] = [];
  const rawLines: BomLine[] = [];

  rows.forEach((row, idx) => {
    const rowNo = header.rowIndex + 2 + idx;
    const joined = row.join(' ').trim();
    if (!joined) return;
    if (/^(合计|总计|小计|Subtotal|Total)\b/i.test(joined)) return;
    const cell = (field: BomField) => {
      const col = header.columns[field];
      return col === undefined ? '' : cleanLine(row[col] ?? '');
    };
    const designators = cell('designator');
    let lcscCode = normCode(cell('lcscCode'));
    if (!lcscCode) lcscCode = extractLcscCode(cell('lcscCode'));
    const mpnCell = normMpn(cell('mpn'));
    const value = cell('value');
    const pkg = cell('pkg');
    const description = cell('description');
    if (!designators && !lcscCode && !mpnCell && !value && !description) return;

    let qty = parseQty(row[header.columns.qty ?? -1] ?? '');
    if ((qty === null || qty === 0) && designators) {
      const inferred = designators.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean).length;
      if (qty === 0 && inferred === 0) qty = 0;
      else if (qty === null && inferred > 0) qty = inferred;
    }
    if (qty === null || qty <= 0) {
      if (qty === 0) warnings.push(`第 ${rowNo} 行：数量为 0，已跳过`);
      else warnings.push(`第 ${rowNo} 行：数量无效，已跳过`);
      return;
    }
    if (!lcscCode && !mpnCell && !value && !description) {
      warnings.push(`第 ${rowNo} 行：缺少可识别的物料信息，已跳过`);
      return;
    }
    rawLines.push({
      lineNo: rowNo,
      lcscCode,
      mpn: mpnCell,
      value,
      pkg,
      description,
      designators,
      qty
    });
  });

  if (rawLines.length === 0) return null;

  // 合并相同物料：优先按立创编号，其次按型号/值 + 封装
  const groups = new Map<string, BomLine>();
  for (const line of rawLines) {
    const key = line.lcscCode
      ? `C:${line.lcscCode}`
      : line.mpn || line.value
        ? `M:${mpnKey(line.mpn || line.value)}|${line.pkg.toUpperCase()}`
        : `D:${line.description}|${line.pkg}|${line.designators}`;
    const existing = groups.get(key);
    if (existing) {
      existing.qty += line.qty;
      existing.designators = [existing.designators, line.designators].filter(Boolean).join(', ');
      if (!existing.lcscCode && line.lcscCode) existing.lcscCode = line.lcscCode;
      if (!existing.mpn && line.mpn) existing.mpn = line.mpn;
      if (!existing.pkg && line.pkg) existing.pkg = line.pkg;
      if (!existing.description && line.description) existing.description = line.description;
      if (!existing.value && line.value) existing.value = line.value;
    } else {
      groups.set(key, { ...line });
    }
  }

  return { lines: Array.from(groups.values()), warnings, projectName };
}

export function parseBomText(text: string): ParsedBom | null {
  const cleaned = cleanText(text);
  if (!cleaned) return null;
  return parseBomMatrix(parseDelimitedText(cleaned));
}

export async function parseBomFile(buffer: ArrayBuffer, fileName: string): Promise<ParsedBom> {
  const matrix = await readTableFromBuffer(buffer, fileName);
  const parsed = parseBomMatrix(matrix);
  if (!parsed) throw new Error('没有识别到 BOM 表头。请确认包含“位号 / 数量 / 封装 / 制造商编号 / 供应商编号”等列');
  return parsed;
}
