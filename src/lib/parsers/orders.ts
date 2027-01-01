import type { Matrix } from './table';
import {
  dataRowsAfter,
  decodeTextBuffer,
  detectHeaderRow,
  normalizeAliasMap,
  parseDelimitedText,
  readTableFromBuffer
} from './table';
import {
  cleanLine,
  cleanText,
  normCode,
  normHeader,
  normMpn,
  parseMoney,
  parseQty
} from '../normalize';

export type OrderLine = {
  lineNo: number;
  lcscCode: string;
  mpn: string;
  brand: string;
  pkg: string;
  description: string;
  qty: number;
  qtyOrdered: number | null;
  qtyShipped: number | null;
  unitPrice: number;
};

export type ParsedOrder = {
  orderNo: string;
  orderDate: string;
  lines: OrderLine[];
  warnings: string[];
  sourceKind: 'table' | 'text';
};

const ORDER_ALIASES = normalizeAliasMap({
  lcscCode: [
    '商品编号', '商品编码', '立创编号', '立创商城编号', '供应商编号', '供应商料号', '编号', '料号',
    'Supplier Part', 'LCSC Part', 'LCSC Part #', 'LCSC Part Number', 'LCSC', 'LCSC编号', 'JLCPCB Part #',
    'Component Code', '商品编号(C)', '立创商品编号'
  ],
  mpn: [
    '厂家型号', '制造商型号', '生产厂家型号', '商品型号', '型号', 'MPN', 'Manufacturer Part',
    'Manufacturer Part Number', 'Mfr Part', 'Mfr. Part #', 'Part Number', 'Model', '厂家料号'
  ],
  brand: ['品牌', '商品品牌', '制造商', '厂家', 'Brand', 'Manufacturer', '厂商'],
  pkg: ['封装', '封装规格', '封装尺寸', 'Package', 'Footprint', 'Case'],
  description: ['商品名称', '商品描述', '名称', '品名', '描述', 'Description', 'Product Name', 'Name'],
  qtyShipped: ['发货数量', '已发数量', '实际发货数量', '发货数', 'Shipped Quantity', 'Shipped Qty', '已发货数量'],
  qtyOrdered: [
    '订购数量(修改后)', '订购数量（修改后）', '订购数量', '购买数量', '采购数量', '订单数量', '数量',
    '下单数量', '商品数量', 'Quantity', 'Qty', 'Order Quantity', '订购数量(最新)'
  ],
  unitPrice: ['商品单价', '含税单价', '采购单价', '单价(含税)', '单价（含税）', '单价', '价格', 'Unit Price', 'Price'],
  totalPrice: ['商品金额', '金额', '小计', '总价', '商品总价', '合计金额', 'Total Price', 'Amount', 'Subtotal'],
  orderNo: ['订单编号', '订单号', '订单号码', 'Order No', 'Order Number', 'Order ID', 'OrderNo'],
  orderDate: ['下单时间', '下单日期', '订单日期', '创建时间', '订单创建时间', 'Order Date', 'Created At']
});

const SUMMARY_WORDS = /^(合计|总计|小计|运费|优惠|实付|应付|订单合计|商品合计|Subtotal|Total)\b/i;

export function extractOrderNoFromText(text: string): string {
  const m = String(text ?? '').match(/\b((?:SO|PO|DD|LS|LCSC|JLC)[-_]?[A-Z0-9]{6,})\b/i);
  return m ? m[1].toUpperCase() : '';
}

function findMeta(matrix: Matrix, headerRowIndex: number): { orderNo: string; orderDate: string } {
  let orderNo = '';
  let orderDate = '';
  const scan = matrix.slice(0, Math.max(0, headerRowIndex));
  for (const row of scan) {
    for (let c = 0; c < row.length; c++) {
      const cell = row[c];
      const text = cleanLine(cell);
      if (!text) continue;
      const nextValue = (): string => {
        for (let j = c + 1; j < row.length; j++) {
          const v = cleanLine(row[j]);
          if (v) return v;
        }
        return '';
      };
      if (!orderNo) {
        const label = text.match(/^(?:订单编号|订单号|订单号码|Order\s*(?:No\.?|Number|ID))\s*[:：#]?\s*(.*)$/i);
        if (label) {
          const inline = label[1].trim();
          const candidate = inline || nextValue();
          const token = candidate.match(/[A-Za-z0-9][A-Za-z0-9_-]{3,}/);
          if (token) orderNo = token[0].toUpperCase();
        }
      }
      if (!orderDate) {
        const label = text.match(/^(?:下单时间|下单日期|订单日期|创建时间|Order\s*Date)\s*[:：]?\s*(.*)$/i);
        if (label) {
          const inline = label[1].trim();
          const candidate = inline || nextValue();
          const m = candidate.match(/(\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)/);
          if (m) orderDate = m[1].replace(/\//g, '-');
        }
      }
    }
  }
  return { orderNo, orderDate };
}

function isSummary(joined: string): boolean {
  return SUMMARY_WORDS.test(joined.trim());
}

/** 解析订单明细表格（二维数组）。未找到表头时返回 null。 */
export function parseOrderMatrix(matrix: Matrix, opts: { fileName?: string } = {}): ParsedOrder | null {
  const header = detectHeaderRow(matrix, ORDER_ALIASES, { minScore: 3, scanRows: 40 });
  if (!header) return null;
  const meta = findMeta(matrix, header.rowIndex);
  let orderNo = meta.orderNo;
  let orderDate = meta.orderDate;
  const warnings: string[] = [];
  const lines: OrderLine[] = [];
  const rows = dataRowsAfter(matrix, header.rowIndex);

  // 若存在独立的订单编号列，从数据行中读取
  if (!orderNo && header.columns.orderNo !== undefined) {
    for (const row of rows) {
      const v = cleanLine(row[header.columns.orderNo] ?? '');
      if (v && !isSummary(row.join(' '))) {
        const m = v.match(/[A-Za-z0-9][A-Za-z0-9_-]{3,}/);
        if (m) {
          orderNo = m[0].toUpperCase();
          break;
        }
      }
    }
  }

  rows.forEach((row, idx) => {
    const rowNo = header.rowIndex + 2 + idx;
    const joined = row.join(' ').trim();
    if (!joined) return;
    if (isSummary(joined) || /^(合计|总计|小计|Total)\b/i.test(joined)) return;
    if (/^(订单编号|订单号|下单时间|收货人|配送|发票|备注)[:：]?/.test(joined) && row.filter((c) => c !== '').length <= 2) {
      return;
    }
    const cell = (col: number | undefined) => (col === undefined ? '' : cleanLine(row[col] ?? ''));
    const lcscCode = normCode(cell(header.columns.lcscCode));
    const mpn = cleanLine(cell(header.columns.mpn));
    const brand = cleanLine(cell(header.columns.brand));
    const pkg = cleanLine(cell(header.columns.pkg));
    const description = cleanLine(cell(header.columns.description));
    if (!lcscCode && !mpn && !description) return;

    const shippedRaw = header.columns.qtyShipped !== undefined ? cell(header.columns.qtyShipped) : '';
    const orderedRaw = header.columns.qtyOrdered !== undefined ? cell(header.columns.qtyOrdered) : '';
    const qtyShipped = shippedRaw !== '' ? parseQty(shippedRaw) : null;
    const qtyOrdered = orderedRaw !== '' ? parseQty(orderedRaw) : null;
    let qty: number;
    if (shippedRaw !== '') {
      // 发货数量列有显式值时必须按它判断：0 表示尚未发货，不能回退到订购数量，否则会把未收到的货当已入库。
      if (qtyShipped === null) {
        warnings.push(`第 ${rowNo} 行：发货数量“${shippedRaw}”无效，应为非负整数，已跳过`);
        return;
      }
      if (qtyShipped === 0) {
        warnings.push(`第 ${rowNo} 行：发货数量为 0（尚未发货），不会按订购数量入库，已跳过`);
        return;
      }
      qty = qtyShipped;
    } else if (orderedRaw !== '') {
      // 仅当发货数量列缺失或单元格为空时，才按订购数量作为入库数量。
      if (qtyOrdered === null || qtyOrdered <= 0) {
        warnings.push(`第 ${rowNo} 行：数量为空、为 0 或不是正整数，已跳过`);
        return;
      }
      qty = qtyOrdered;
    } else {
      warnings.push(`第 ${rowNo} 行：数量为空或不是正整数，已跳过`);
      return;
    }

    let unitPrice = parseMoney(cell(header.columns.unitPrice));
    const totalPrice = parseMoney(cell(header.columns.totalPrice));
    if (unitPrice === null) {
      unitPrice = totalPrice !== null && qty > 0 ? Math.round((totalPrice / qty + Number.EPSILON) * 1e6) / 1e6 : 0;
    }
    if (!lcscCode && !mpn) {
      warnings.push(`第 ${rowNo} 行：缺少立创编号与型号，已跳过`);
      return;
    }
    if (description && /^(运费|优惠|折扣|包装费|服务费)/.test(description)) return;

    lines.push({
      lineNo: rowNo,
      lcscCode,
      mpn,
      brand,
      pkg,
      description,
      qty,
      qtyOrdered,
      qtyShipped,
      unitPrice
    });
  });

  // 已识别到订单表头时始终返回结果（即使没有可入库明细），避免调用方回落到自由文本解析，
  // 把“发货数量为 0”等被跳过的表格行误读成订购数量。
  if (lines.length === 0 && warnings.length === 0) warnings.push('表格中没有可入库的订单明细行');

  if (!orderNo && opts.fileName) orderNo = extractOrderNoFromText(opts.fileName);
  if (!orderNo) {
    // 有些表把订单号放在 “订单信息” 等单元格里
    for (const row of rows) {
      for (const c of row) {
        const found = extractOrderNoFromText(c);
        if (found) {
          orderNo = found;
          break;
        }
      }
      if (orderNo) break;
    }
  }
  return { orderNo, orderDate, lines, warnings, sourceKind: 'table' };
}

/** 解析表头可识别的订单表格（二维数组）。 */
export function hasOrderHeader(matrix: Matrix): boolean {
  return detectHeaderRow(matrix, ORDER_ALIASES, { minScore: 3, scanRows: 40 }) !== null;
}

const TABLE_SKIP = /^(订单编号|订单信息|订单号|下单时间|下单日期|收货信息|收货人|配送方式|支付方式|发票信息|备注|商品编号|商品名称|序号|合计|总计|小计|Total|Subtotal)/i;

/** 智能解析复制/粘贴的订单文本：优先按表格，否则按每行提取。 */
export function parseOrderText(text: string, opts: { fileName?: string } = {}): ParsedOrder | null {
  const clean = cleanText(text);
  if (!clean) return null;
  const matrix = parseDelimitedText(clean);
  if (hasOrderHeader(matrix)) {
    return parseOrderMatrix(matrix, opts);
  }
  return parseOrderFreeform(clean);
}

/** 无表头的逐行文本解析（兼容 "C8734 STM32F103C8T6 10 5.55"）。 */
export function parseOrderFreeform(text: string): ParsedOrder | null {
  const lines: OrderLine[] = [];
  const warnings: string[] = [];
  const rawLines = cleanText(text).split(/\n+/);
  let orderNo = extractOrderNoFromText(text);
  let orderDate = '';
  const dateMatch = text.match(/(\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)/);
  if (dateMatch) orderDate = dateMatch[1].replace(/\//g, '-');

  rawLines.forEach((rawLine, idx) => {
    const line = cleanLine(rawLine);
    if (!line) return;
    const lineCodes = Array.from(line.matchAll(/(?<![A-Za-z0-9])C\d{3,}(?![A-Za-z0-9])/gi)).map((m) =>
      m[0].toUpperCase()
    );
    if (TABLE_SKIP.test(line) && lineCodes.length === 0) return;
    if (lineCodes.length === 0) {
      // 允许不含 C 编号但看起来像 “型号 数量 单价” 的行只有在提供了表头时才安全，这里跳过
      if (line.split(/\s+/).length >= 2) warnings.push(`第 ${idx + 1} 行：未找到立创编号，已跳过`);
      return;
    }
    const lcscCode = lineCodes[lineCodes.length - 1];
    let rest = line.replace(/[，,;；\t]+/g, ' ').replace(/\s+/g, ' ').trim();

    const readQtyPatterns = [
      /(?:数量|购买数量|订购数量|发货数量|qty|quantity)\s*[:：=]?\s*(\d+)/i,
      // “x10 / ×10 / *10”必须作为独立整数乘数出现：不能截取型号中的字母/数字，
      // 也不能把连字符/下划线后的型号片段（如 -X1）或小数（如 × 5.5）当成数量。
      /(?<![A-Za-z0-9_.-])[x×*]\s*(\d+)(?!(?:[.,]\d)|[A-Za-z0-9])/i,
      // 中文单位须是独立量词：数字前不能紧跟字母/数字/小数点（避免截取 C25804、0805 中的数字），
      // 量词后不能紧跟字母/数字/汉字（避免把 0805片式电阻、0603片容、74HC595片 当数量）。
      /(?<![A-Za-z0-9.])(\d+)\s*(?:(?:个|只|片|颗|套|件|卷|盘|支|枚|台|块|根|组)(?:装)?(?![A-Za-z0-9\u4e00-\u9fff])|pcs(?![A-Za-z0-9]))/i
    ];
    let qty: number | null = null;
    let qtyRaw = '';
    // 显式“发货数量: 0”表示未发货，不能回退到订购数量或其它 token 猜测数量。
    const shipped = rest.match(/(?:发货数量|已发数量|shipped\s*(?:qty|quantity)?)\s*[:：=]?\s*(\d+)/i);
    if (shipped) {
      qty = parseQty(shipped[1]);
      qtyRaw = shipped[0];
      if (qty !== null && qty <= 0) {
        warnings.push(`第 ${idx + 1} 行：发货数量为 0（尚未发货），已跳过`);
        return;
      }
    }
    if (qty === null || qty === 0) {
      qty = null;
      for (const p of readQtyPatterns) {
        const m = rest.match(p);
        if (m) {
          qty = parseQty(m[1]);
          qtyRaw = m[0];
          if (qty !== null && qty > 0) break;
          qty = null;
        }
      }
    }

    let unitPrice = 0;
    const pricePattern = /(?:单价|价格|price)\s*[:：=]?\s*[¥￥$]?\s*(\d+(?:\.\d+)?)/i;
    const priceExplicit = rest.match(pricePattern);
    if (priceExplicit) unitPrice = parseMoney(priceExplicit[1]) ?? 0;

    if (qty === null) {
      // 去掉 C 编号与显式价格片段后，将剩余 token 中的纯整数作为数量；
      // 带货币符号的整数（如 ¥5）是价格，不能当成数量。
      const fallbackRest = priceExplicit ? rest.replace(priceExplicit[0], ' ') : rest;
      const tokens = fallbackRest.split(/\s+/).filter(Boolean);
      const ints = tokens
        .map((tok, i) => ({ tok, i, val: parseQty(tok.replace(/[¥￥$]/g, '')) }))
        .filter(
          (x) =>
            !/[¥￥$]/.test(x.tok) &&
            x.val !== null &&
            x.val > 0 &&
            !/^\d{4}[-/]\d{1,2}/.test(x.tok)
        );
      if (ints.length === 0) {
        warnings.push(`第 ${idx + 1} 行：未能识别数量，已跳过`);
        return;
      }
      const pick = ints[ints.length - 1];
      qty = pick.val as number;
      qtyRaw = pick.tok;
      // 若最后一个整数前还有整数而它是小数的整数部分，不会出现在 tokens 中；一般取最后一个是安全的
    }

    // 型号：优先显式标签，然后取包含字母的 token（排除 C 编号、纯单位、日期）
    let mpn = '';
    const mpnExplicit = rest.match(/(?:型号|厂家型号|制造商型号|MPN|model)\s*[:：=]?\s*([A-Za-z0-9][A-Za-z0-9._+\-/()]{1,})/i);
    if (mpnExplicit) mpn = normMpn(mpnExplicit[1]);
    if (!mpn) {
      const tokens = rest
        .split(/\s+/)
        .map((t) => t.replace(/^[,;，；:：]+|[,;，；:：]+$/g, ''))
        .filter(Boolean);
      const candidates = tokens.filter(
        (t) =>
          !/^C\d{3,}$/i.test(t) &&
          /[A-Za-z]/.test(t) &&
          /\d/.test(t) &&
          !/^(qty|pcs|quantity|price|mpn|model)$/i.test(t) &&
          !/^\d+(?:\.\d+)?[a-zA-Z%]*$/.test(t) &&
          t.length >= 3
      );
      // 优先包含连字符或长度较长、像型号的 token
      candidates.sort((a, b) => Number(/[-]/.test(b)) - Number(/[-]/.test(a)) || b.length - a.length);
      mpn = normMpn(candidates[0] ?? '');
    }

    if (!unitPrice) {
      // 取最后一个带小数点的金额 token（排除被识别为数量的 token）
      const rawTokens = rest.split(/\s+/);
      for (let i = rawTokens.length - 1; i >= 0; i--) {
        const rawTok = rawTokens[i] ?? '';
        const currencyMatch = /^[¥￥$]\s*(\d+(?:\.\d{1,4})?)$/.exec(rawTok);
        const tok = rawTok.replace(/[¥￥$,，;；]/g, '');
        // 带货币符号的 token 明确是价格；即使数值与数量相同（如 `5 ¥5`）也不能当成数量跳过。
        if (!currencyMatch && tok === qtyRaw.replace(/[¥￥$,，]/g, '')) continue;
        if ((currencyMatch || /^\d+\.\d{1,4}$/.test(tok)) && !/^C\d+$/i.test(tok)) {
          const price = Number(currencyMatch ? currencyMatch[1] : tok);
          if (Number.isFinite(price) && price >= 0) {
            unitPrice = price;
            break;
          }
        }
      }
    }

    const brandMatch = rest.match(/(?:品牌|厂商|厂家|brand)\s*[:：=]?\s*([^\s,，;；]+)/i);
    const descMatch = rest.match(/(?:名称|描述|商品名称|description)\s*[:：=]?\s*([^;；]+?)(?=\s+(?:数量|单价|型号|品牌|qty|price)\b|$)/i);

    lines.push({
      lineNo: idx + 1,
      lcscCode,
      mpn,
      brand: brandMatch?.[1] ?? '',
      pkg: '',
      description: descMatch?.[1]?.trim() ?? '',
      qty: qty as number,
      qtyOrdered: qty,
      qtyShipped: null,
      unitPrice
    });
  });

  if (lines.length === 0) return null;
  if (!orderNo) orderNo = extractOrderNoFromText(text);
  return { orderNo, orderDate, lines, warnings, sourceKind: 'text' };
}

/** 解析上传的订单文件（.xlsx/.xlsm/.csv/.tsv/.txt）。 */
export async function parseOrderFile(buffer: ArrayBuffer, fileName: string): Promise<ParsedOrder> {
  const matrix = await readTableFromBuffer(buffer, fileName);
  const parsed = parseOrderMatrix(matrix, { fileName });
  if (parsed) return parsed;
  const lower = fileName.toLowerCase();
  const bytes = new Uint8Array(buffer);
  const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  if (lower.endsWith('.xlsx') || lower.endsWith('.xlsm') || isZip) {
    throw new Error('没有识别到订单明细。请确认 Excel 中包含“商品编号 / 厂家型号 / 数量 / 单价”等表头列');
  }
  const text = decodeTextBuffer(buffer);
  const free = parseOrderText(text, { fileName });
  if (free) return free;
  throw new Error('没有识别到订单明细。请确认文件包含“商品编号 / 厂家型号 / 数量 / 单价”等列，或尝试粘贴明细文本');
}

export function orderHeaderFingerprint(matrix: Matrix): string {
  return normHeader(matrix.slice(0, 5).flat().join('|'));
}
