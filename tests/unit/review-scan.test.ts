import { describe, expect, it } from 'vitest';
import type { Item } from '@/types';
import { extractPlainMpn, extractScanHint, parseQrPayload } from '@/lib/parsers/qr';
import { findStockCandidates } from '@/lib/inventory';

function makeItem(over: Partial<Item> = {}): Item {
  return {
    id: 'item-scan-1',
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
    batch: '',
    stock: 12,
    minStock: 2,
    unitCost: 9.12,
    moq: 1,
    notes: '',
    createdAt: '2026-01-01T08:00:00.000Z',
    updatedAt: '2026-01-01T08:00:00.000Z',
    deletedAt: null,
    lww: '1',
    ...over
  };
}

const ITEMS: Item[] = [
  makeItem(),
  makeItem({ id: 'item-scan-2', location: 'B-02', stock: 4, createdAt: '2026-01-02T08:00:00.000Z' }),
  makeItem({
    id: 'item-scan-3',
    lcscCode: 'C25804',
    mpn: 'CL10B104KB8NNNC',
    category: '电容',
    stock: 100,
    createdAt: '2026-01-03T08:00:00.000Z'
  })
];

describe('扫码出库纯型号兜底（L-4）', () => {
  it('纯型号文本经 extractScanHint 得到 MPN，并可按型号匹配到有库存的条目', () => {
    const raw = 'STM32F103C8T6';
    // 纯型号不属于任何二维码格式，仍由 unknown 分支交给出库兜底逻辑。
    expect(parseQrPayload(raw).kind).toBe('unknown');
    const hints = extractScanHint(raw);
    expect(hints).toEqual({ lcscCode: '', mpn: 'STM32F103C8T6', qty: null, pdi: '' });

    const candidates = findStockCandidates(ITEMS, { lcscCode: hints.lcscCode, mpn: hints.mpn });
    expect(candidates.map((item) => item.id)).toEqual(['item-scan-1', 'item-scan-2']);
  });

  it('大小写、首尾空白与带连字符/小数点/斜杠的型号按规范化 MPN 匹配', () => {
    expect(extractScanHint('  stm32f103c8t6  ').mpn).toBe('STM32F103C8T6');
    expect(extractPlainMpn('rc0603fr-0710kl')).toBe('RC0603FR-0710KL');
    expect(extractPlainMpn('AMS1117-3.3')).toBe('AMS1117-3.3');
    expect(extractPlainMpn('MCP1700-3302E/TO')).toBe('MCP1700-3302E/TO');
    const hints = extractScanHint('cl10b104kb8nnnc');
    expect(findStockCandidates(ITEMS, { mpn: hints.mpn }).map((item) => item.id)).toEqual(['item-scan-3']);
  });

  it('LCSC 编号与包装码保持原行为：编号优先于型号，包装码仍携带数量与 pdi', () => {
    const code = extractScanHint(' c8734 ');
    expect(code).toEqual({ lcscCode: 'C8734', mpn: '', qty: null, pdi: '' });
    expect(parseQrPayload(' c8734 ').kind).toBe('product-code');
    expect(findStockCandidates(ITEMS, { lcscCode: code.lcscCode }).map((item) => item.id)).toEqual([
      'item-scan-1',
      'item-scan-2'
    ]);

    const pkg = '{on:SO1,pc:C8734,pm:STM32F103C8T6,qty:10,pdi:X1}';
    expect(parseQrPayload(pkg).kind).toBe('package');
    expect(extractScanHint(pkg)).toEqual({ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 10, pdi: 'X1' });

    // 含空白且夹带 C 编号的文本：仍只按立创编号兜底，不把整段文本当型号。
    expect(extractScanHint('label C12345 here')).toEqual({ lcscCode: 'C12345', mpn: '', qty: null, pdi: '' });
  });

  it('URL、包装码文本、含空白长文本、纯字母/纯数字与超长 token 不会被误判为型号', () => {
    const notMpn = [
      'https://www.lcsc.com/product-detail/C8734.html',
      'https://example.com/STM32F103C8T6',
      'www.example.com',
      'example.com',
      'example.com/STM32F103C8T6',
      'www.lcsc.com/product/STM32F103C8T6',
      'STM32F103C8T6.example.com',
      'localhost/STM32F103C8T6',
      '{pc:C25804,pm:STM32F103C8T6,qty:0}',
      'pc=C25804,qty=abc',
      '{"mpn":"STM32F103C8T6"}',
      'hello world, no part here',
      'STM32F103 C8T6',
      'STM32F103C8T6 备注',
      'STM32F103C8T6\nSTM32F103C8T6',
      'onlyletters',
      '123456',
      'A1',
      '=1+1',
      'STM32F103C8T6'.padEnd(65, 'X')
    ];
    for (const raw of notMpn) {
      expect(extractScanHint(raw).mpn, raw).toBe('');
      expect(extractPlainMpn(raw), raw).toBe('');
    }
  });
});
