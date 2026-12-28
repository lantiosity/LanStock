import Papa from 'papaparse';
import { cleanLine, normHeader } from '../normalize';

export type Matrix = string[][];
export type WorkbookSheet = { name: string; matrix: Matrix };

export const MAX_TABLE_ROWS = 10000;

/** 检测缓冲区文本编码：UTF-8 / UTF-16 BOM，失败时回退 GB18030（兼容中文 Excel 导出的 CSV）。 */
export function decodeTextBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  const body = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(body);
    } catch {
      return new TextDecoder('utf-8').decode(body);
    }
  }
}

export function detectDelimiter(text: string): string {
  const sample = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 8).join('\n');
  const counts: Record<string, number> = { '\t': 0, ',': 0, ';': 0 };
  for (const ch of sample) if (ch in counts) counts[ch]++;
  if (counts['\t'] > 0 && counts['\t'] >= counts[','] && counts['\t'] >= counts[';']) return '\t';
  if (counts[';'] > counts[',']) return ';';
  return ',';
}

export function parseDelimitedText(text: string, delimiter?: string): Matrix {
  const clean = text.replace(/^\uFEFF/, '');
  const result = Papa.parse<string[]>(clean, {
    delimiter: delimiter ?? detectDelimiter(clean),
    skipEmptyLines: 'greedy',
    quoteChar: '"',
    escapeChar: '"'
  });
  const rows: Matrix = [];
  for (const raw of result.data) {
    if (!Array.isArray(raw)) continue;
    const row = raw.map((cell) => cleanLine(cell ?? ''));
    if (row.some((c) => c !== '')) rows.push(row);
  }
  return limitRows(rows);
}

function limitRows(rows: Matrix): Matrix {
  if (rows.length > MAX_TABLE_ROWS + 50) {
    throw new Error(`表格行数超过 ${MAX_TABLE_ROWS.toLocaleString()} 行，请拆分后分批导入`);
  }
  return rows;
}

function excelDateToText(d: Date): string {
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const hasTime = d.getHours() || d.getMinutes() || d.getSeconds();
  return hasTime
    ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function excelValueToText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return excelDateToText(value);
  if (typeof value === 'object') {
    const v = value as Record<string, unknown>;
    if (Array.isArray(v.richText)) return (v.richText as Array<{ text?: string }>).map((t) => t.text ?? '').join('').trim();
    if ('text' in v) {
      const t = v.text;
      if (t && typeof t === 'object' && 'richText' in (t as object)) return excelValueToText(t);
      return cleanLine(t);
    }
    if ('result' in v) return excelValueToText(v.result);
    if ('error' in v) return '';
    return '';
  }
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return cleanLine(value);
}

export function normalizeMatrix(rows: unknown[][]): Matrix {
  const cleaned: Matrix = [];
  let width = 0;
  for (const row of rows) {
    const cells = (row ?? []).map((c) => excelValueToText(c));
    while (cells.length && cells[cells.length - 1] === '') cells.pop();
    if (cells.length === 0) continue;
    width = Math.max(width, cells.length);
    cleaned.push(cells);
  }
  return limitRows(cleaned.map((r) => [...r, ...Array(width - r.length).fill('')]));
}

/** 读取上传的表格文件为二维字符串矩阵（.xlsx/.xlsm/.csv/.tsv/.txt）。 */
export async function readTableFromBuffer(buffer: ArrayBuffer, fileName: string): Promise<Matrix> {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.xlsx') || lower.endsWith('.xlsm')) {
    return readXlsx(buffer);
  }
  if (lower.endsWith('.xls')) {
    throw new Error('暂不支持旧版 .xls 文件，请在 Excel / WPS 中另存为 .xlsx 或 CSV 后再导入');
  }
  const text = decodeTextBuffer(buffer);
  return parseDelimitedText(text);
}

/** 读取 Excel 工作簿中的所有非空工作表（保留工作表名及清洗后的二维文本矩阵）。 */
export async function readXlsxSheets(buffer: ArrayBuffer): Promise<WorkbookSheet[]> {
  const mod = await import('exceljs');
  const ExcelJS = ((mod as unknown as { default?: typeof import('exceljs') }).default ?? mod) as typeof import('exceljs');
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    throw new Error('无法读取该 Excel 文件，请确认文件未损坏且为 .xlsx 格式');
  }
  const sheets: WorkbookSheet[] = [];
  for (const sheet of workbook.worksheets) {
    const rows: unknown[][] = [];
    sheet.eachRow({ includeEmpty: false }, (row) => {
      const values = Array.isArray(row.values) ? row.values : [];
      // ExcelJS row.values 是 1 起始的稀疏数组
      const arr: unknown[] = [];
      for (let i = 1; i < values.length; i++) arr.push(values[i]);
      rows.push(arr);
    });
    const matrix = normalizeMatrix(rows);
    if (matrix.length > 0) sheets.push({ name: sheet.name, matrix });
  }
  if (sheets.length === 0) throw new Error('Excel 文件中没有可读取的数据');
  return sheets;
}

async function readXlsx(buffer: ArrayBuffer): Promise<Matrix> {
  const sheets = await readXlsxSheets(buffer);
  return sheets[0].matrix;
}

export type AliasMap = Record<string, string[]>;

/** 将别名映射归一化，必须与 normHeader 的归一化规则一致。 */
export function normalizeAliasMap(aliasMap: Record<string, readonly string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [field, aliases] of Object.entries(aliasMap)) {
    out[field] = Array.from(new Set(aliases.map(normHeader).filter(Boolean)));
  }
  return out;
}

export function aliasMatches(header: string, alias: string): boolean {
  const h = normHeader(header);
  const a = normHeader(alias);
  if (!h || !a) return false;
  if (h === a) return true;
  // 允许 “单价(元)” 之类带单位后缀的列名；别名至少 3 字符以避免误匹配
  return a.length >= 3 && (h.startsWith(a) || (h.length >= 3 && a.startsWith(h)));
}

export type DetectedHeader = {
  rowIndex: number;
  columns: Record<string, number>;
  score: number;
  headers: string[];
};

/** 在前若干行中寻找与字段别名匹配度最高的表头行。 */
export function detectHeaderRow(matrix: Matrix, aliasMap: Record<string, string[]>, opts: { minScore?: number; scanRows?: number } = {}): DetectedHeader | null {
  const minScore = opts.minScore ?? 2;
  const scanRows = Math.min(opts.scanRows ?? 30, matrix.length);
  let best: DetectedHeader | null = null;
  for (let r = 0; r < scanRows; r++) {
    const row = matrix[r];
    if (!row) continue;
    const columns: Record<string, number> = {};
    const used = new Set<number>();
    // 先精确匹配，再允许前缀/后缀包含式匹配
    for (const pass of [0, 1]) {
      for (const [field, aliases] of Object.entries(aliasMap)) {
        if (field in columns) continue;
        for (let c = 0; c < row.length; c++) {
          if (used.has(c)) continue;
          const h = row[c];
          if (!h) continue;
          const matched = aliases.some((a) => (pass === 0 ? normHeader(h) === a : aliasMatches(h, a)));
          if (matched) {
            columns[field] = c;
            used.add(c);
            break;
          }
        }
      }
    }
    const score = Object.keys(columns).length;
    if (score >= minScore && (!best || score > best.score)) {
      best = { rowIndex: r, columns, score, headers: row };
    }
  }
  return best;
}

export function cellAt(row: string[] | undefined, col: number | undefined): string {
  if (!row || col === undefined || col < 0) return '';
  return row[col] ?? '';
}

export function dataRowsAfter(matrix: Matrix, headerRowIndex: number): string[][] {
  return matrix.slice(headerRowIndex + 1).filter((row) => row.some((c) => c.trim() !== ''));
}

export function looksLikeSummaryRow(row: string[]): boolean {
  const joined = row.join(' ').trim();
  if (!joined) return true;
  if (/^(合计|总计|小计|运费|优惠|实付|应付|订单合计|商品合计|Subtotal|Total)[:：]?/i.test(joined)) return true;
  if (/^[¥￥$]?\s*[\d,]+\.\d{2}$/.test(joined)) return true;
  return false;
}
