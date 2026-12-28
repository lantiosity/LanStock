import type { Matrix } from './table';
import { dataRowsAfter, detectHeaderRow, normalizeAliasMap, parseDelimitedText, readTableFromBuffer } from './table';
import { cleanLine, cleanText, extractLcscCode, normCode, normMpn, parseQty } from '../normalize';

export type BulkOutboundLine = {
  lineNo: number;
  lcscCode: string;
  mpn: string;
  qty: number;
  note: string;
};

export type ParsedBulkOutbound = {
  lines: BulkOutboundLine[];
  warnings: string[];
};

const BULK_ALIASES = normalizeAliasMap({
  lcscCode: ['立创编号', '商品编号', 'LCSC编号', 'LCSC Part', 'Supplier Part', '编号', '料号', 'C编号'],
  mpn: ['型号', '厂家型号', '制造商型号', 'MPN', 'Model', 'Manufacturer Part'],
  qty: ['出库数量', '数量', '领用数量', '用量', 'Qty', 'Quantity'],
  note: ['备注', '用途', '说明', 'Note', 'Remark', '项目', '位号']
});

export function parseBulkOutboundMatrix(matrix: Matrix): ParsedBulkOutbound | null {
  const header = detectHeaderRow(matrix, BULK_ALIASES, { minScore: 2, scanRows: 20 });
  if (!header || header.columns.qty === undefined) return null;
  if (header.columns.lcscCode === undefined && header.columns.mpn === undefined) return null;
  const rows = dataRowsAfter(matrix, header.rowIndex);
  const lines: BulkOutboundLine[] = [];
  const warnings: string[] = [];
  rows.forEach((row, idx) => {
    const rowNo = header.rowIndex + 2 + idx;
    const cell = (field: keyof typeof header.columns) => {
      const col = header.columns[field];
      return col === undefined ? '' : cleanLine(row[col] ?? '');
    };
    const joined = row.join(' ').trim();
    if (!joined || /^(合计|总计|小计|Subtotal|Total)\b/i.test(joined)) return;
    const lcscCode = normCode(cell('lcscCode')) || extractLcscCode(cell('lcscCode'));
    const mpn = normMpn(cell('mpn'));
    const qty = parseQty(cell('qty'));
    if (!lcscCode && !mpn) {
      warnings.push(`第 ${rowNo} 行：缺少立创编号和型号，已跳过`);
      return;
    }
    if (qty === null || qty <= 0) {
      warnings.push(`第 ${rowNo} 行：出库数量无效，已跳过`);
      return;
    }
    lines.push({ lineNo: rowNo, lcscCode, mpn, qty, note: cleanLine(cell('note')) });
  });
  if (lines.length === 0) return null;
  return { lines, warnings };
}

export function parseBulkOutboundText(text: string): ParsedBulkOutbound | null {
  const cleaned = cleanText(text);
  if (!cleaned) return null;
  return parseBulkOutboundMatrix(parseDelimitedText(cleaned));
}

export async function parseBulkOutboundFile(buffer: ArrayBuffer, fileName: string): Promise<ParsedBulkOutbound> {
  const matrix = await readTableFromBuffer(buffer, fileName);
  const parsed = parseBulkOutboundMatrix(matrix);
  if (!parsed) throw new Error('没有识别到批量出库表头。请至少包含“立创编号/型号”和“出库数量”');
  return parsed;
}
