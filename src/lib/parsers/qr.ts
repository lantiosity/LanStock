import type { QrParsed } from '@/types';
import { stripControlChars } from '@shared/control-chars';
import { extractLcscCode, normCode, normMpn, parseQty } from '../normalize';

/**
 * 解析二维码内容。支持：
 * 1. 立创小包标签：`{on:SO...,pc:C8734,pm:STM32F103C8T6,qty:10,mc:..,pdi:123,hp:..}`（键值对，非标准 JSON）
 * 2. 标准 JSON 对象；`pc=C8734,qty=10,pdi=xx` 键值文本
 * 3. LanStock 物料标签：`lanstock://item/<id>` 或 `LANSTOCK:ITEM:<id>`
 * 4. 立创商品链接、纯 C 编号
 */
export function parseQrPayload(input: string): QrParsed {
  const raw = stripControlChars(String(input ?? ''), { preserve: '\t\n\r' }).trim();
  if (!raw) return { kind: 'unknown', raw, hint: '二维码内容为空' };

  // 1) LanStock 物料标签
  const labelMatch = raw.match(/^lanstock:\/\/item\/([A-Za-z0-9_-]+)\/?$/i);
  if (labelMatch) return { kind: 'item-label', raw, itemId: labelMatch[1] };
  const labelAlt = raw.match(/^LANSTOCK:ITEM:([A-Za-z0-9_-]+)$/i);
  if (labelAlt) return { kind: 'item-label', raw, itemId: labelAlt[1] };

  // 2) URL
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      const host = url.hostname.toLowerCase();
      const isLcsc = /(^|\.)(lcsc\.com|szlcsc\.com)$/.test(host);
      // 应用内链接：/outbound/scan?item=<id>
      const itemParam = url.searchParams.get('item');
      if (itemParam && /^[A-Za-z0-9_-]+$/.test(itemParam) && /\/outbound\/scan/.test(url.pathname)) {
        return { kind: 'item-label', raw, itemId: itemParam };
      }
      const queryCode = extractLcscCode(url.searchParams.get('productCode') || url.searchParams.get('pc') || '');
      const urlCode = queryCode || extractLcscCode(decodeURIComponent(url.pathname));
      if (isLcsc) {
        return { kind: 'product-url', raw, lcscCode: urlCode };
      }
      // 非立创 URL 里若带完整结构化参数，按包装码处理
      const qtyRaw = url.searchParams.get('qty') || url.searchParams.get('quantity');
      const mpn = normMpn(url.searchParams.get('pm') || url.searchParams.get('mpn') || '');
      if ((urlCode || mpn) && qtyRaw) {
        const parsed = parseStructuredFields({
          pc: urlCode,
          pm: mpn,
          qty: qtyRaw,
          pdi: url.searchParams.get('pdi') || url.searchParams.get('scan_id') || '',
          on: url.searchParams.get('on') || url.searchParams.get('orderNo') || ''
        });
        if (parsed) return { ...parsed, raw };
      }
      return { kind: 'unknown', raw, hint: '暂不支持该链接，请使用立创包装码、LanStock 标签或直接搜索物料' };
    } catch {
      // 继续按文本解析
    }
  }

  // 3) 纯立创编号
  if (/^C\d{3,}$/i.test(raw)) {
    return { kind: 'product-code', raw, lcscCode: normCode(raw) };
  }

  // 4) 对象 / 键值对
  let fields: Record<string, string> | null = null;
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        fields = {};
        for (const [k, v] of Object.entries(obj)) {
          fields[k] = typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v);
        }
      }
    } catch {
      // 非标准 JSON，按立创 `{key:value,...}` 解析
      fields = parseBraceFields(raw);
    }
  } else if (/(?:^|[,;\s])(?:pc|pm|pdi|qty|on)\s*[:=]/i.test(raw)) {
    fields = parseKeyValues(raw);
  }

  if (fields) {
    const parsed = parseStructuredFields(fields);
    if (parsed) return { ...parsed, raw };
    const hasQtyField = Object.keys(fields).some((k) => /^(qty|quantity|num|count|pcs)$/i.test(k));
    if (hasQtyField) {
      return { kind: 'unknown', raw, hint: '已识别到立创包装信息，但数量无效或缺少立创编号/型号' };
    }
    const code = extractLcscCode(fields.pc || fields.productCode || fields.lcsc || fields.code || '');
    if (code) return { kind: 'product-code', raw, lcscCode: code };
    return { kind: 'unknown', raw, hint: '已识别到结构化内容，但缺少立创编号、型号或有效数量' };
  }

  // 5) 文本中仅包含一个立创编号：仍可用来查询
  const loose = extractLcscCode(raw);
  if (loose) {
    return { kind: 'product-code', raw, lcscCode: loose };
  }
  return { kind: 'unknown', raw, hint: '无法识别的二维码内容，可尝试手动搜索物料' };
}

function parseBraceFields(raw: string): Record<string, string> | null {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return null;
  const fields = parseLooseFields(inner);
  return Object.keys(fields).length ? fields : null;
}

function parseKeyValues(raw: string): Record<string, string> {
  return parseLooseFields(raw);
}

/**
 * 解析 `key:value` / `key=value` 文本：值可以含空格，字段之间可用逗号、分号或空白分隔。
 * 通过定位下一个 key 的起点切分，避免旧实现把 `pc:C8734 qty:10` 的 qty 吞进 pc 值导致丢字段。
 */
function parseLooseFields(text: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const keyRe = /(?:^|[\s,;]+)([A-Za-z_][\w.-]*)\s*[:=]\s*/g;
  const matches = Array.from(text.matchAll(keyRe));
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index ?? text.length : text.length;
    let value = text.slice(start, end).trim();
    value = value.replace(/[\s,;]+$/, '').trim().replace(/^["']|["']$/g, '');
    if (value !== '') fields[m[1]] = value;
  }
  return fields;
}

function ciGet(fields: Record<string, string>, keys: string[]): string {
  const lowerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(fields)) lowerMap.set(k.toLowerCase(), v);
  for (const key of keys) {
    const v = lowerMap.get(key.toLowerCase());
    if (v !== undefined && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}

function parseStructuredFields(fields: Record<string, string>): Extract<QrParsed, { kind: 'package' }> | null {
  const code = normCode(
    ciGet(fields, ['pc', 'productCode', 'product_code', 'lcsc', 'lcscCode', 'lcsc_code', 'code', 'part'])
  );
  const mpn = normMpn(
    ciGet(fields, ['pm', 'mpn', 'productModel', 'product_model', 'model', 'partNumber', 'part_number'])
  );
  const qtyRaw = ciGet(fields, ['qty', 'quantity', 'num', 'count', 'pcs']);
  const qty = parseQty(qtyRaw);
  if (!code && !mpn) return null;
  if (qty === null || qty <= 0) return null;

  const pdi = ciGet(fields, ['pdi', 'scan_id', 'scanId', 'packageId', 'package_id', 'uid']);
  const orderNo = ciGet(fields, ['on', 'orderNo', 'order_no', 'order', 'orderId', 'order_id', 'so']);

  const known = new Set(
    [
      'pc', 'productCode', 'product_code', 'lcsc', 'lcscCode', 'lcsc_code', 'code', 'part',
      'pm', 'mpn', 'productModel', 'product_model', 'model', 'partNumber', 'part_number',
      'qty', 'quantity', 'num', 'count', 'pcs',
      'pdi', 'scan_id', 'scanId', 'packageId', 'package_id', 'uid',
      'on', 'orderNo', 'order_no', 'order', 'orderId', 'order_id', 'so'
    ].map((k) => k.toLowerCase())
  );
  const extra: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!known.has(k.toLowerCase()) && v !== '') extra[k] = v;
  }
  return { kind: 'package', raw: '', lcscCode: code, mpn, qty, pdi: pdi.trim(), orderNo: orderNo.trim(), extra };
}

/**
 * 从纯文本中识别独立型号（如 `STM32F103C8T6`），用于扫码出库时按 MPN 兜底匹配库存。
 *
 * 只接受单个、不含空白的“字母 + 数字”型号 token；URL、包装码 / 键值文本、JSON 等结构化内容
 * 以及含空白的句子一律返回空字符串，避免把任意文本误当型号。
 */
export function extractPlainMpn(raw: string): string {
  const text = String(raw ?? '').trim();
  if (text.length < 3 || text.length > 64) return '';
  if (/\s/.test(text)) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^www\./i.test(text)) return '';
  // 不含协议头的域名 / 路径（如 example.com/STM32F103C8T6）同样不是型号。
  if (/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?:\/.*)?$/.test(text)) return '';
  if (text.includes('.') && text.includes('/')) return '';
  if (/^localhost[:/]/i.test(text)) return '';
  if (/[{}\u005B\u005D:;,=?"'<>\\|]/.test(text)) return '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._+\-#/()]*$/.test(text)) return '';
  if (!/[A-Za-z]/.test(text) || !/\d/.test(text)) return '';
  return normMpn(text);
}

/** 用于出库扫码时的兜底：尽量从原始内容中提取立创编号或型号。 */
export function extractScanHint(raw: string): { lcscCode: string; mpn: string; qty: number | null; pdi: string } {
  const parsed = parseQrPayload(raw);
  if (parsed.kind === 'package') return { lcscCode: parsed.lcscCode, mpn: parsed.mpn, qty: parsed.qty, pdi: parsed.pdi };
  if (parsed.kind === 'product-code' || parsed.kind === 'product-url') {
    return { lcscCode: parsed.lcscCode, mpn: '', qty: null, pdi: '' };
  }
  if (parsed.kind === 'item-label') return { lcscCode: '', mpn: '', qty: null, pdi: '' };
  const lcscCode = extractLcscCode(raw);
  return { lcscCode, mpn: lcscCode ? '' : extractPlainMpn(raw), qty: null, pdi: '' };
}

export function makeItemLabelPayload(itemId: string): string {
  return `lanstock://item/${itemId}`;
}
