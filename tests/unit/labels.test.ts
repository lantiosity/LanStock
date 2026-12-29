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
    // 生产 CSP 为 script-src 'self'：预览文档不得包含内联脚本或内联事件属性。
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toContain('window.print');
    expect(html).toContain('id="label-print-btn"');
    expect(html).toContain('@media print');
  });

  it('关闭自动打印时保留预览工具栏与手动打印按钮，仍不包含内联脚本', () => {
    const html = buildItemLabelsHtml([makeItem()], [QR], { now: NOW, autoPrint: false });
    expect(html).toContain('class="print-toolbar"');
    expect(html).toContain('id="label-print-btn"');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toContain('window.print');
  });

  it('Android 原生打印文档使用 native-print 版式且不包含窗口脚本', () => {
    const html = buildItemLabelsHtml([makeItem()], [QR], { now: NOW, forNative: true, autoPrint: false });
    expect(html).toContain('<body class="native-print">');
    expect(html).not.toContain('class="print-toolbar"');
    expect(html).not.toContain('window.print');
    expect(html).not.toContain('<script>');
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).toContain('body.native-print .sheet');
    expect(html).toContain('单片机(MCU/MPU/SOC)');
    expect(html).toContain(QR);
  });

  it('拒绝空列表或二维码数量不匹配', () => {
    expect(() => buildItemLabelsHtml([], [])).toThrow(/请先选择要打印标签的物料/);
    expect(() => buildItemLabelsHtml([makeItem()], [])).toThrow(/二维码数据与标签数量不一致/);
  });
});

function createPreviewWindow(options: { readyState?: DocumentReadyState; closed?: boolean } = {}) {
  const readyState: DocumentReadyState = options.readyState ?? 'complete';
  const state = { closed: options.closed ?? false };
  const loadListeners = new Set<() => void>();
  const buttonListeners: Array<() => void> = [];
  const button = {
    addEventListener: vi.fn((type: string, handler: () => void) => {
      if (type === 'click') buttonListeners.push(handler);
    })
  };
  const doc = {
    readyState,
    open: vi.fn(),
    write: vi.fn(),
    close: vi.fn(),
    getElementById: vi.fn((id: string) => (id === 'label-print-btn' ? button : null))
  };
  const focus = vi.fn();
  const print = vi.fn();
  const close = vi.fn(() => {
    state.closed = true;
  });
  const fakeWindow = {
    get closed() {
      return state.closed;
    },
    document: doc,
    focus,
    print,
    close,
    addEventListener: vi.fn((type: string, handler: () => void) => {
      if (type === 'load') loadListeners.add(handler);
    })
  };
  return {
    window: fakeWindow as unknown as Window,
    doc,
    print,
    focus,
    close,
    addEventListener: fakeWindow.addEventListener,
    getElementById: doc.getElementById,
    loadListenerCount: () => loadListeners.size,
    clickPrintButton: () => {
      for (const handler of buttonListeners) handler();
    },
    dispatchLoad: () => {
      for (const handler of [...loadListeners]) handler();
    },
    setClosed: (closed: boolean) => {
      state.closed = closed;
    }
  };
}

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
    expect(captured!.html).not.toMatch(/<script/i);
    expect(captured!.html).toContain('贴片电阻');
  });

  it('Web 目标：先同步打开预览窗口写入加载页，再写入完整标签文档，并在 opener 侧绑定打印按钮', async () => {
    const preview = createPreviewWindow({ readyState: 'loading' });
    const writes: string[] = [];
    preview.doc.write.mockImplementation((html: string) => {
      writes.push(html);
    });
    const openWindow = vi.fn(() => preview.window);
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
    expect(preview.doc.write.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(preview.doc.close).toHaveBeenCalled();
    expect(writes[0]).toContain('正在生成物料标签');
    const finalHtml = writes[writes.length - 1];
    expect(finalHtml).toContain('class="label-grid"');
    expect(finalHtml).toContain('单片机(MCU/MPU/SOC)');
    expect(finalHtml).not.toContain("addEventListener('load'");
    expect(finalHtml).not.toMatch(/<script/i);
    expect(finalHtml).not.toMatch(/\son[a-z]+\s*=/i);
    expect(preview.getElementById).toHaveBeenCalledWith('label-print-btn');
    expect(preview.close).not.toHaveBeenCalled();

    // 关闭自动打印时：加载完成不会自动打印，但点击按钮由 opener 绑定的监听器触发打印。
    preview.dispatchLoad();
    expect(preview.print).not.toHaveBeenCalled();
    preview.clickPrintButton();
    expect(preview.focus).toHaveBeenCalledTimes(1);
    expect(preview.print).toHaveBeenCalledTimes(1);
  });

  it('Web 目标：autoPrint 在文档加载后自动 focus + print，加载前不触发；已 complete 时延后到下一个任务', async () => {
    const loading = createPreviewWindow({ readyState: 'loading' });
    await printItemLabels([makeItem()], {
      target: 'web',
      now: NOW,
      renderQr: async () => QR,
      openWindow: () => loading.window,
      autoPrint: true
    });
    expect(loading.loadListenerCount()).toBe(1);
    expect(loading.print).not.toHaveBeenCalled();
    loading.dispatchLoad();
    await vi.waitFor(() => expect(loading.print).toHaveBeenCalledTimes(1));
    expect(loading.focus).toHaveBeenCalledTimes(1);

    // 手动点击预览窗口中的“打印 / 另存为 PDF”也会触发打印。
    loading.clickPrintButton();
    expect(loading.print).toHaveBeenCalledTimes(2);
    expect(loading.focus).toHaveBeenCalledTimes(2);

    const complete = createPreviewWindow({ readyState: 'complete' });
    await printItemLabels([makeItem()], {
      target: 'web',
      now: NOW,
      renderQr: async () => QR,
      openWindow: () => complete.window,
      autoPrint: true
    });
    await vi.waitFor(() => expect(complete.print).toHaveBeenCalledTimes(1));
    expect(complete.focus).toHaveBeenCalledTimes(1);
    expect(complete.loadListenerCount()).toBe(0);
    expect(String(complete.doc.write.mock.calls.at(-1)?.[0] ?? '')).not.toMatch(/<script/i);
  });

  it('Web 目标：预览窗口已关闭时抛出明确错误并清理窗口', async () => {
    const preview = createPreviewWindow({ closed: true });
    const renderQr = vi.fn(async () => QR);
    await expect(
      printItemLabels([makeItem()], {
        target: 'web',
        now: NOW,
        renderQr,
        openWindow: () => preview.window
      })
    ).rejects.toThrow(/打印窗口已关闭/);
    expect(renderQr).toHaveBeenCalledTimes(1);
    expect(preview.close).toHaveBeenCalledTimes(1);
    expect(preview.doc.write).toHaveBeenCalledTimes(1);
    expect(preview.print).not.toHaveBeenCalled();
  });

  it('Web 目标：打印调用抛出异常时不向调用方泄漏，也不阻断后续手动打印', async () => {
    const preview = createPreviewWindow({ readyState: 'complete' });
    preview.print.mockImplementation(() => {
      throw new Error('print blocked');
    });
    await expect(
      printItemLabels([makeItem()], {
        target: 'web',
        now: NOW,
        renderQr: async () => QR,
        openWindow: () => preview.window,
        autoPrint: true
      })
    ).resolves.toBe(1);
    await vi.waitFor(() => expect(preview.print).toHaveBeenCalledTimes(1));
    expect(() => preview.clickPrintButton()).not.toThrow();
    expect(preview.print).toHaveBeenCalledTimes(2);
    expect(preview.close).not.toHaveBeenCalled();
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
