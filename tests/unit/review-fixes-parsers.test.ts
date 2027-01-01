import { describe, expect, it } from 'vitest';
import { extractLcscCode, parseMoney } from '@/lib/normalize';
import { parseOrderFreeform } from '@/lib/parsers/orders';
import { parseQrPayload } from '@/lib/parsers/qr';
import { parseBomMatrix } from '@/lib/parsers/bom';

describe('审阅问题回归：型号/金额/订单/二维码/BOM 解析边界', () => {
  it('extractLcscCode 不把常见型号内部片段误认成编号，并优先取链接末尾真实编号', () => {
    for (const mpn of ['74HC595', 'XC6206P332MR', 'RC0603FR-0710KL', 'BC847', 'AT24C256', 'TMC2208']) {
      expect(extractLcscCode(mpn), mpn).toBe('');
    }
    expect(extractLcscCode('https://www.lcsc.com/product-detail/x_XC6206P332MR_C5446.html')).toBe('C5446');
    expect(extractLcscCode('立创编号：C25804')).toBe('C25804');
  });

  it('parseMoney 保留科学计数法，不把 5e-7 截断为 5', () => {
    expect(parseMoney('5e-7')).toBeCloseTo(5e-7, 12);
    expect(parseMoney('¥1.25e-3')).toBeCloseTo(0.00125, 12);
  });

  it('自由订单文本区分货币价格与数量，并跳过发货数量为 0 的行', () => {
    const parsed = parseOrderFreeform('C8734 STM32F103C8T6 10 ¥5\nC25804 CL10B104KB8NNNC 发货数量：0');
    expect(parsed?.lines).toHaveLength(1);
    expect(parsed?.lines[0]).toMatchObject({ lcscCode: 'C8734', qty: 10, unitPrice: 5 });
    expect(parsed?.warnings.join(' ')).toContain('发货数量为 0');
  });

  it('自由订单文本支持 $ 价格，且数量与货币价格同值时不会把价格归零或产生 NaN', () => {
    const parsed = parseOrderFreeform(
      ['C8734 STM32F103C8T6 5 ¥5', 'C25804 CL10B104KB8NNNC 5 $5'].join('\n')
    );
    expect(parsed?.lines).toHaveLength(2);
    expect(parsed?.lines[0]).toMatchObject({ lcscCode: 'C8734', qty: 5, unitPrice: 5 });
    expect(parsed?.lines[1]).toMatchObject({ lcscCode: 'C25804', qty: 5, unitPrice: 5 });
    expect(parsed?.lines.every((line) => Number.isFinite(line.unitPrice))).toBe(true);
  });

  it('自由订单文本不把型号/封装中的 x 当数量，独立 x 与中文单位仍能识别', () => {
    const parsed = parseOrderFreeform(
      [
        'C1234 MAX485ESA 10 0.85',
        'C5678 HX711 10 0.85',
        'C6789 LQFP-48 7x7 10 0.5',
        'C7777 2x20P 50 0.5',
        'C25804 CL10B104KB8NNNC 100个 0603 0.0043',
        'C9999 25只 0.5',
        'C1111 LM358 x10 0.5'
      ].join('\n')
    );
    expect(parsed?.lines).toHaveLength(7);
    expect(parsed?.lines[0]).toMatchObject({ lcscCode: 'C1234', mpn: 'MAX485ESA', qty: 10, unitPrice: 0.85 });
    expect(parsed?.lines[1]).toMatchObject({ lcscCode: 'C5678', mpn: 'HX711', qty: 10, unitPrice: 0.85 });
    expect(parsed?.lines[2]).toMatchObject({ lcscCode: 'C6789', qty: 10, unitPrice: 0.5 });
    expect(parsed?.lines[3]).toMatchObject({ lcscCode: 'C7777', qty: 50, unitPrice: 0.5 });
    expect(parsed?.lines[4]).toMatchObject({
      lcscCode: 'C25804',
      mpn: 'CL10B104KB8NNNC',
      qty: 100,
      unitPrice: 0.0043
    });
    expect(parsed?.lines[5]).toMatchObject({ lcscCode: 'C9999', qty: 25, unitPrice: 0.5 });
    expect(parsed?.lines[6]).toMatchObject({ lcscCode: 'C1111', qty: 10, unitPrice: 0.5 });
  });

  it('中文单位不截取封装/型号中的数字与复合词，乘数不截取小数、连字符或下划线后的型号片段', () => {
    const parsed = parseOrderFreeform(
      [
        'C25804 0805片式电阻 200 0.005',
        'C25804 0603片容 100 0.01',
        'C25804片状电容 100 0.01',
        'C1234 74HC595片 20 0.30',
        'C8734 10 × 5.5',
        'C8734 STM32F103C8T6 10 * 8.90',
        'C1234 AT24C02-X1 50 0.50',
        'C2222 PACK_x2 30 0.20'
      ].join('\n')
    );
    expect(parsed?.lines).toHaveLength(8);
    expect(parsed?.lines[0]).toMatchObject({ lcscCode: 'C25804', qty: 200, unitPrice: 0.005 });
    expect(parsed?.lines[1]).toMatchObject({ lcscCode: 'C25804', qty: 100, unitPrice: 0.01 });
    expect(parsed?.lines[2]).toMatchObject({ lcscCode: 'C25804', qty: 100, unitPrice: 0.01 });
    expect(parsed?.lines[3]).toMatchObject({ lcscCode: 'C1234', qty: 20, unitPrice: 0.3 });
    expect(parsed?.lines[4]).toMatchObject({ lcscCode: 'C8734', qty: 10, unitPrice: 5.5 });
    expect(parsed?.lines[5]).toMatchObject({ lcscCode: 'C8734', qty: 10, unitPrice: 8.9 });
    expect(parsed?.lines[6]).toMatchObject({ lcscCode: 'C1234', qty: 50, unitPrice: 0.5 });
    expect(parsed?.lines[7]).toMatchObject({ lcscCode: 'C2222', qty: 30, unitPrice: 0.2 });
  });

  it('空格分隔的键值二维码保留全部字段', () => {
    const parsed = parseQrPayload('pc:C8734 qty:10 pm:STM32F103C8T6 pdi:P-01 on:SO123');
    expect(parsed.kind).toBe('package');
    if (parsed.kind === 'package') {
      expect(parsed).toMatchObject({ lcscCode: 'C8734', qty: 10, mpn: 'STM32F103C8T6', pdi: 'P-01', orderNo: 'SO123' });
    }
  });

  it('BOM 中仅含描述的不同物料行不再使用同一个 D: 键错误合并', () => {
    const parsed = parseBomMatrix([
      ['位号', '数量', '描述', '封装'],
      ['D1', '1', '描述A', '0603'],
      ['D2', '1', '描述B', '0603']
    ]);
    expect(parsed?.lines).toHaveLength(2);
  });
});
