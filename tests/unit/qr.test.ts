import { describe, expect, it } from 'vitest';
import { extractScanHint, parseQrPayload } from '@/lib/parsers/qr';

describe('立创包装二维码解析', () => {
  it('解析真实立创小包标签格式（非标准 JSON 键值对）', () => {
    const raw = '{on:SO202612280001,pc:C8734,pm:STM32F103C8T6,qty:10,mc:123,cc:456,pdi:987654321,hp:01}';
    const r = parseQrPayload(raw);
    expect(r.kind).toBe('package');
    if (r.kind !== 'package') return;
    expect(r.lcscCode).toBe('C8734');
    expect(r.mpn).toBe('STM32F103C8T6');
    expect(r.qty).toBe(10);
    expect(r.pdi).toBe('987654321');
    expect(r.orderNo).toBe('SO202612280001');
    expect(r.extra.cc).toBe('456');
  });

  it('支持带空格的标签与标准 JSON', () => {
    const r1 = parseQrPayload('{ on: SO12345678, pc: c25804, pm: CL10B104KB8NNNC, qty: 100, pdi: P-01 }');
    expect(r1.kind).toBe('package');
    if (r1.kind === 'package') {
      expect(r1.lcscCode).toBe('C25804');
      expect(r1.qty).toBe(100);
      expect(r1.pdi).toBe('P-01');
    }
    const r2 = parseQrPayload(JSON.stringify({ lcsc: 'C25804', mpn: 'CL10B104KB8NNNC', quantity: '50', scan_id: 'S-9' }));
    expect(r2.kind).toBe('package');
    if (r2.kind === 'package') {
      expect(r2.qty).toBe(50);
      expect(r2.pdi).toBe('S-9');
    }
  });

  it('解析 LanStock 标签、立创链接与纯 C 编号', () => {
    expect(parseQrPayload('lanstock://item/item_1234-abcd')).toEqual({
      kind: 'item-label',
      raw: 'lanstock://item/item_1234-abcd',
      itemId: 'item_1234-abcd'
    });
    expect(parseQrPayload('LANSTOCK:ITEM:item_xyz').kind).toBe('item-label');

    const url = parseQrPayload('https://www.lcsc.com/product-detail/C8734.html?spm=abc');
    expect(url.kind).toBe('product-url');
    if (url.kind === 'product-url') expect(url.lcscCode).toBe('C8734');

    const sz = parseQrPayload('https://item.szlcsc.com/9243.html');
    expect(sz.kind).toBe('product-url');
    if (sz.kind === 'product-url') expect(sz.lcscCode).toBe('');

    const code = parseQrPayload(' c8734 ');
    expect(code.kind).toBe('product-code');
    if (code.kind === 'product-code') expect(code.lcscCode).toBe('C8734');
  });

  it('无法识别的输入不会崩溃，并提供提示', () => {
    const r = parseQrPayload('hello world, no part here');
    expect(r.kind).toBe('unknown');
    expect(r.kind === 'unknown' && r.hint.length).toBeGreaterThan(0);
    const bad = parseQrPayload('{pc:C8734,pm:ABC,qty:0,pdi:X}');
    expect(bad.kind).toBe('unknown');
  });

  it('为出库扫码提取兜底提示', () => {
    const hint = extractScanHint('{on:SO1,pc:C8734,pm:STM32F103C8T6,qty:10,pdi:X1}');
    expect(hint).toMatchObject({ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 10, pdi: 'X1' });
    expect(extractScanHint('label C12345 here').lcscCode).toBe('C12345');
  });
});
