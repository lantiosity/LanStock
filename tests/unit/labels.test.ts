import { describe, expect, it, vi } from 'vitest';
import type { Item } from '@/types';
import {
  LABEL_LAYOUT,
  buildItemLabelsHtml,
  printItemLabels,
  type NativeLabelPrintPayload
} from '@/lib/labels';

function makeItem(over: Partial<Item> = {}): Item {
  return {
    id: 'item-label-1',
    lcscCode: 'C8734',
    mpn: 'STM32F103C8T6',
    brand: 'ST(意法半导体)',
    pkg: 'LQFP-48',
    category: '单片机(MCU/MPU/SOC)',
    description: 'MCU',
    params: {},
    datasheetUrl: '',
    productUrl: '',
    imageUrl: '',
    supplier: '立创商城',
    location: 'A-01',
    batch: 'SO&1',
    stock: 10,
    minStock: 2,
    unitCost: 9.12,
    moq: 1,
    notes: '',
    createdAt: '2026-12-28T08:00:00.000Z',
    updatedAt: '2026-12-29T06:15:00.000Z',
    deletedAt: null,
    lww: '1',
    ...over
  };
}

const QR = 'data:image/png;base64,FAKEQR';
const NOW = new Date('2026-12-29T07:30:00+08:00');

describe('物料标签打印文档', () => {
  it('生成 A4 双列标签，展示立创类目、转义内容与二维码', () => {
    const items = [
      makeItem(),
      makeItem({
        id: 'item-label-2',
        lcscCode: 'C25804',
        mpn: 'A&B<1>',
        brand: 'UNI-ROYAL(厚声)',
        category: '贴片电阻',
        batch: '',
        location: 'B-02'
      })
    ];
    const html = buildItemLabelsHtml(items, [QR, 'data:image/png;base64,QR2'], {
      now: NOW,
      autoPrint: true
    });

    expect(LABEL_LAYOUT).toEqual({
      paper: 'A4',
      columns: 2,
      labelWidthMm: 95,
      labelHeightMm: 40,
      marginMm: 8
    });
    expect(html).toContain('@page { size: A4 portrait; margin: 8mm; }');
    expect(html).toContain('grid-template-columns: repeat(2, minmax(0, 1fr));');
    expect(html).toContain('height: 40mm;');
    expect(html).toContain('class="print-toolbar"');
    expect(html).toContain('打印 / 另存为 PDF');
    expect(html).toContain('95 × 40 mm');
    expect(html).toContain('class="tag" title="单片机(MCU/MPU/SOC)">单片机(MCU/MPU/SOC)</span>');
    expect(html).toContain('class="tag" title="贴片电阻">贴片电阻</span>');
    expect(html).toContain('A&amp;B&lt;1&gt;');
    expect(html).toContain('库位 A-01');
    expect(html).toContain('批次 SO&amp;1');
    expect(html).toContain(QR);
    expect(html).toContain('data-label-item="item-label-2"');
    expect((html.match(/class="label"/g) ?? []).length).toBe(2);
    expect(html).toContain("addEventListener('load'");
    expect(html).toContain('window.print()');
    expect(html).toContain('@media print');
  });

  it('关闭自动打印时保留预览工具栏与手动打印按钮，但不在加载后自动弹出打印对话框', () => {
    const html = buildItemLabelsHtml([makeItem()], [QR], { now: NOW, autoPrint: false });
    expect(html).toContain('class="print-toolbar"');
    expect(html).toContain('label-print-btn');
    expect(html).toContain('window.print()');
    expect(html).not.toContain("addEventListener('load'");
  });

  it('Android 原生打印文档使用 native-print 版式且不包含窗口脚本', () => {
    const html = buildItemLabelsHtml([makeItem()], [QR], { now: NOW, forNative: true, autoPrint: false });
    expect(html).toContain('<body class="native-print">');
    expect(html).not.toContain('class="print-toolbar"');
    expect(html).not.toContain('window.print');
    expect(html).not.toContain('<script>');
    expect(html).toContain('body.native-print .sheet');
    expect(html).toContain('单片机(MCU/MPU/SOC)');
    expect(html).toContain(QR);
  });

  it('拒绝空列表或二维码数量不匹配', () => {
    expect(() => buildItemLabelsHtml([], [])).toThrow(/请先选择要打印标签的物料/);
    expect(() => buildItemLabelsHtml([makeItem()], [])).toThrow(/二维码数据与标签数量不一致/);
  });
});

describe('printItemLabels 跨端打印入口', () => {
  it('Android 目标：渲染二维码并调用原生打印插件，不打开弹窗', async () => {
    const payloads: string[] = [];
    const renderQr = vi.fn(async (payload: string) => {
      payloads.push(payload);
      return QR;
    });
    let captured: NativeLabelPrintPayload | null = null;
    const printNative = vi.fn(async (payload: NativeLabelPrintPayload) => {
      captured = payload;
    });
    const openWindow = vi.fn();

    const count = await printItemLabels([makeItem(), makeItem({ id: 'item-label-2', category: '贴片电阻' })], {
      target: 'android',
      now: NOW,
      renderQr,
      printNative,
      openWindow
    });

    expect(count).toBe(2);
    expect(openWindow).not.toHaveBeenCalled();
    expect(payloads).toEqual(['lanstock://item/item-label-1', 'lanstock://item/item-label-2']);
    expect(printNative).toHaveBeenCalledTimes(1);
    expect(captured).not.toBeNull();
    expect(captured!.jobName).toContain('2 张');
    expect(captured!.html).toContain('<body class="native-print">');
    expect(captured!.html).not.toContain('window.print');
    expect(captured!.html).toContain('贴片电阻');
  });

  it('Web 目标：先同步打开预览窗口写入加载页，再写入完整标签文档', async () => {
    const writes: string[] = [];
    const fakeDocument = {
      open: vi.fn(),
      write: vi.fn((html: string) => writes.push(html)),
      close: vi.fn()
    };
    const fakeWindow = { document: fakeDocument, close: vi.fn() };
    const openWindow = vi.fn(() => fakeWindow as unknown as Window);
    const renderQr = vi.fn(async () => QR);

    const count = await printItemLabels([makeItem()], {
      target: 'web',
      now: NOW,
      renderQr,
      openWindow,
      autoPrint: false
    });

    expect(count).toBe(1);
    expect(openWindow).toHaveBeenCalledTimes(1);
    expect(fakeDocument.write.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(writes[0]).toContain('正在生成物料标签');
    const finalHtml = writes[writes.length - 1];
    expect(finalHtml).toContain('class="label-grid"');
    expect(finalHtml).toContain('单片机(MCU/MPU/SOC)');
    expect(finalHtml).not.toContain("addEventListener('load'");
    expect(fakeWindow.close).not.toHaveBeenCalled();
  });

  it('Web 目标：打印窗口被拦截时给出明确错误', async () => {
    const renderQr = vi.fn(async () => QR);
    await expect(
      printItemLabels([makeItem()], {
        target: 'web',
        renderQr,
        openWindow: () => null
      })
    ).rejects.toThrow(/打印窗口被拦截/);
    expect(renderQr).not.toHaveBeenCalled();
  });
});
