import QRCode from 'qrcode';
import type { Item } from '@/types';
import { makeItemLabelPayload } from '@/lib/parsers/qr';
import { escapeHtml } from '@/lib/utils';
import { formatDateTime } from '@/lib/format';
import { normalizeCategory } from '@/lib/category';

/** 当前打印模板：A4 纵向、2 列、95 × 40 mm 标签，页面四周 8 mm。 */
export const LABEL_LAYOUT = {
  paper: 'A4',
  columns: 2,
  labelWidthMm: 95,
  labelHeightMm: 40,
  marginMm: 8
} as const;

export type NativeLabelPrintPayload = {
  html: string;
  jobName: string;
};

export type LabelPrintOptions = {
  /** 仅测试注入；缺省读取 VITE_TARGET。 */
  target?: string;
  /** 仅测试注入；缺省为当前时间。 */
  now?: Date;
  /** Web 打印窗口是否自动打开打印对话框。 */
  autoPrint?: boolean;
  /** 仅测试注入；覆盖二维码渲染。 */
  renderQr?: (payload: string) => Promise<string>;
  /** 仅测试注入；覆盖 Android 原生打印调用。 */
  printNative?: (payload: NativeLabelPrintPayload) => Promise<void>;
  /** 仅测试注入；覆盖 Web / 桌面打印窗口。 */
  openWindow?: () => Window | null;
};

export type LabelDocumentOptions = {
  now?: Date;
  autoPrint?: boolean;
  forNative?: boolean;
};

async function renderQrDataUrl(payload: string): Promise<string> {
  return QRCode.toDataURL(payload, {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 320,
    color: { dark: '#102F28', light: '#FFFFFF' }
  });
}

/**
 * 生成标签打印文档。
 * - Web / 桌面：带顶部工具栏，打印时隐藏工具栏与页眉；不包含任何内联脚本或内联事件，
 *   打印按钮与自动打印均由 `printItemLabels` 在 opener 侧绑定 / 触发（兼容生产 CSP `script-src 'self'`）；
 * - Android 原生打印：使用 native-print 类直接按打印版式铺满 A4 内容区（不依赖脚本）。
 */
export function buildItemLabelsHtml(
  items: Item[],
  qrCodes: string[],
  options: LabelDocumentOptions = {}
): string {
  if (items.length === 0) throw new Error('请先选择要打印标签的物料');
  if (qrCodes.length !== items.length) throw new Error('二维码数据与标签数量不一致');
  const now = options.now ?? new Date();
  const stamp = now.toLocaleString('zh-CN', { hour12: false });
  const forNative = options.forNative ?? false;

  const labels = items.map((item, index) => {
    const category = normalizeCategory(item.category) || '其他';
    const safeCategory = escapeHtml(category);
    return `
          <article class="label" data-label-item="${escapeHtml(item.id)}">
            <div class="label-top">
              <div class="brand"><span class="brand-box"><svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><rect x="1" y="1" width="46" height="46" rx="14" fill="#E7A23C"/><rect x="11.5" y="11.5" width="7.5" height="25" rx="3.75" fill="#143A31"/><rect x="11.5" y="29" width="23" height="7.5" rx="3.75" fill="#143A31"/><rect x="23.5" y="11.5" width="14" height="5.2" rx="2.6" fill="#143A31"/><rect x="23.5" y="20.4" width="9" height="5.2" rx="2.6" fill="#143A31" opacity=".56"/></svg></span><b>LanStock</b><span>物料标签</span></div>
              <span class="tag" title="${safeCategory}">${safeCategory}</span>
            </div>
            <div class="label-main">
              <img class="qr" src="${escapeHtml(qrCodes[index])}" alt="物料二维码" />
              <div class="info">
                <div class="mpn">${escapeHtml(item.mpn || '未填型号')}</div>
                <div class="meta"><span class="code">${escapeHtml(item.lcscCode || '无立创编号')}</span><span>${escapeHtml(item.brand || '未填品牌')}</span></div>
                <div class="meta"><span>${escapeHtml(item.pkg || '未填封装')}</span></div>
                <div class="chips">
                  <span class="chip dark">库位 ${escapeHtml(item.location)}</span>
                  ${item.batch ? `<span class="chip">批次 ${escapeHtml(item.batch)}</span>` : ''}
                </div>
              </div>
            </div>
            <div class="label-foot">
              <span>扫码出库 / 查看详情</span>
              <span>${escapeHtml(formatDateTime(item.updatedAt))}</span>
            </div>
          </article>`;
  });

  const toolbar = forNative
    ? ''
    : `<div class="print-toolbar">
    <div><strong>LanStock · 物料标签预览</strong><span>共 ${items.length} 张 · ${LABEL_LAYOUT.paper} 纸 · ${LABEL_LAYOUT.columns} 列 · ${LABEL_LAYOUT.labelWidthMm} × ${LABEL_LAYOUT.labelHeightMm} mm · 打印时请选择“实际大小 / 100%”</span></div>
    <button type="button" id="label-print-btn">打印 / 另存为 PDF</button>
  </div>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LanStock 物料标签 · ${items.length} 张</title>
<style>
  @page { size: A4 portrait; margin: ${LABEL_LAYOUT.marginMm}mm; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #eef1ee; color: #17231F; font-family: "Noto Sans SC", "Microsoft YaHei", "PingFang SC", "Helvetica Neue", Arial, sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .print-toolbar { position: sticky; top: 0; z-index: 5; display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 22px; background: #153E35; color: #fff; box-shadow: 0 8px 24px -14px rgba(0, 0, 0, .55); }
  .print-toolbar strong { display: block; font-size: 14px; font-weight: 800; letter-spacing: .01em; }
  .print-toolbar span { display: block; margin-top: 2px; color: rgba(255, 255, 255, .7); font-size: 11px; line-height: 1.5; }
  .print-toolbar button { flex-shrink: 0; height: 34px; padding: 0 15px; border: 1px solid rgba(255, 255, 255, .22); border-radius: 9px; background: #E7A23C; color: #2A1E09; font: inherit; font-size: 12px; font-weight: 750; cursor: pointer; }
  .print-toolbar button:hover { background: #F1B455; }
  .sheet { width: 210mm; max-width: calc(100% - 20px); margin: 18px auto 30px; padding: ${LABEL_LAYOUT.marginMm}mm; background: #fff; box-shadow: 0 14px 40px -24px rgba(15, 40, 33, .45); }
  .print-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-bottom: 4mm; color: #5B6863; font-size: 10.5px; }
  .print-head strong { color: #153E35; font-size: 13px; letter-spacing: .02em; }
  .label-grid { display: grid; grid-template-columns: repeat(${LABEL_LAYOUT.columns}, minmax(0, 1fr)); gap: 4mm; align-items: start; }
  .label { height: ${LABEL_LAYOUT.labelHeightMm}mm; padding: 2.4mm 3mm 1.6mm; border: 0.4mm solid #153E35; border-radius: 2.8mm; background: #fff; display: flex; flex-direction: column; justify-content: space-between; break-inside: avoid; page-break-inside: avoid; overflow: hidden; }
  .label-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 2mm; min-height: 18px; }
  .brand { display: flex; align-items: center; flex-shrink: 0; gap: 1.4mm; color: #66736D; font-size: 8px; line-height: 1.2; }
  .brand b { color: #153E35; font-size: 10.5px; font-weight: 800; letter-spacing: .01em; }
  .brand-box { display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; width: 5mm; height: 5mm; border-radius: 1.3mm; background: #153E35; }
  .brand-box svg { width: 4.2mm; height: 4.2mm; }
  .tag { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; flex: 0 1 auto; max-width: 61%; padding: .5mm 1.6mm; border-radius: 99px; background: #E7F1EC; color: #14503F; font-size: 7.4px; font-weight: 650; line-height: 1.35; text-align: right; overflow: hidden; overflow-wrap: anywhere; }
  .label-main { display: flex; align-items: center; gap: 3mm; flex: 1; min-height: 0; padding: 1mm 0 .7mm; }
  .qr { width: 24mm; height: 24mm; flex-shrink: 0; border-radius: 1.3mm; image-rendering: pixelated; }
  .info { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: .8mm; }
  .mpn { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; color: #17231F; font-size: 14px; font-weight: 800; letter-spacing: -.01em; line-height: 1.16; overflow-wrap: anywhere; }
  .meta { display: flex; align-items: center; flex-wrap: wrap; gap: .8mm 1.6mm; color: #53615B; font-size: 8.4px; line-height: 1.35; }
  .code { padding: .3mm 1.4mm; border-radius: 1mm; background: #153E35; color: #fff; font-family: "JetBrains Mono", Consolas, monospace; font-size: 8px; font-weight: 700; letter-spacing: .01em; white-space: nowrap; }
  .chips { display: flex; flex-wrap: wrap; gap: .8mm; margin-top: .3mm; }
  .chip { padding: .3mm 1.5mm; border-radius: 99px; background: #F1F5F2; color: #42534D; font-size: 7.5px; line-height: 1.4; white-space: nowrap; }
  .chip.dark { background: #FBEFD9; color: #7B5211; font-weight: 700; }
  .label-foot { display: flex; justify-content: space-between; align-items: center; gap: 2mm; margin-top: .8mm; padding-top: .9mm; border-top: 1px dashed #D6D0C2; color: #8A938E; font-size: 7px; line-height: 1.35; letter-spacing: .02em; }
  .label-foot span:first-child { white-space: nowrap; }
  .label-foot span:last-child { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  body.native-print { background: #fff; }
  body.native-print .print-toolbar,
  body.native-print .print-head { display: none !important; }
  body.native-print .sheet { width: auto; max-width: none; margin: 0; padding: 0; background: #fff; box-shadow: none; }
  @media print {
    html, body { background: #fff; }
    .print-toolbar { display: none !important; }
    .sheet { width: auto; max-width: none; margin: 0; padding: 0; background: #fff; box-shadow: none; }
    .print-head { display: none !important; }
  }
  @media screen and (max-width: 720px) {
    .print-toolbar { align-items: flex-start; flex-direction: column; padding: 12px 14px; gap: 8px; }
    .print-toolbar button { width: 100%; }
    .sheet { max-width: calc(100% - 12px); padding: 4mm; }
    .label-grid { grid-template-columns: 1fr; }
  }
</style>
</head>
<body class="${forNative ? 'native-print' : 'print-preview'}">
  ${toolbar}
  <div class="sheet">
    <div class="print-head"><strong>LanStock · 物料标签</strong><span>共 ${items.length} 张 · ${stamp}</span></div>
    <div class="label-grid">${labels.join('')}</div>
  </div>
</body>
</html>`;
}

/** 由 opener 触发预览窗口打印；弹窗被关闭或环境不允许打印时静默忽略。 */
function requestPreviewPrint(printable: Window): void {
  try {
    if (printable.closed) return;
    printable.focus();
    printable.print();
  } catch {
    // 预览窗口已关闭或打印调用被拒绝：不影响标签生成结果，用户可重新打印。
  }
}

/**
 * 在 opener 侧为标签预览窗口绑定打印交互。
 *
 * 不再向预览文档写入内联 `<script>`：`about:blank` 弹窗会继承 opener 的 CSP（`script-src 'self'`），
 * 内联脚本在生产 Web / Electron 中会被拦截。opener 与弹窗同源，可直接通过引用绑定按钮点击事件：
 * - 手动点击预览工具栏的“打印 / 另存为 PDF”；
 * - `autoPrint` 时在文档加载完成后（已 complete 则延后到下一个任务）自动调用 `focus()` + `print()`。
 */
function bindLabelPreviewWindow(printable: Window, autoPrint: boolean): void {
  let doc: Document | null;
  try {
    doc = printable.document ?? null;
  } catch {
    doc = null;
  }
  try {
    doc?.getElementById('label-print-btn')?.addEventListener('click', () => requestPreviewPrint(printable));
  } catch {
    // 无法访问预览文档时仅失去按钮绑定，不影响文档已写入的标签内容。
  }
  if (!autoPrint) return;

  const schedulePrint = () => {
    setTimeout(() => requestPreviewPrint(printable), 0);
  };
  try {
    if (doc?.readyState === 'complete') {
      schedulePrint();
      return;
    }
    if (typeof printable.addEventListener === 'function') {
      printable.addEventListener('load', schedulePrint, { once: true });
    } else {
      schedulePrint();
    }
  } catch {
    // 无法监听加载事件时放弃自动打印，用户仍可点击预览工具栏中的打印按钮。
  }
}

async function defaultNativePrint(payload: NativeLabelPrintPayload): Promise<void> {
  const { registerPlugin } = await import('@capacitor/core');
  const LabelPrinter = registerPlugin<{ printHtml(options: NativeLabelPrintPayload): Promise<void> }>('LabelPrinter');
  await LabelPrinter.printHtml(payload);
}

/**
 * 打印物料标签。
 * - Android：生成完整标签 HTML，通过原生 LabelPrinter 插件交给系统打印服务（不依赖 window.open）；
 * - Web / 桌面：同步打开预览窗口，再写入标签文档并自动唤起打印（桌面 Electron 允许 about:blank 本地窗口）。
 */
export async function printItemLabels(items: Item[], options: LabelPrintOptions = {}): Promise<number> {
  if (items.length === 0) throw new Error('请先选择要打印标签的物料');
  const target = options.target ?? import.meta.env.VITE_TARGET ?? 'web';
  const now = options.now ?? new Date();
  const renderQr = options.renderQr ?? renderQrDataUrl;

  if (target === 'android') {
    const qrCodes = await Promise.all(items.map((item) => renderQr(makeItemLabelPayload(item.id))));
    const html = buildItemLabelsHtml(items, qrCodes, { now, forNative: true, autoPrint: false });
    const payload: NativeLabelPrintPayload = { html, jobName: `LanStock 物料标签 · ${items.length} 张` };
    const printNative = options.printNative ?? defaultNativePrint;
    await printNative(payload);
    return items.length;
  }

  const printable = (options.openWindow ?? (() => window.open('', '_blank', 'width=980,height=1000')))();
  if (!printable) throw new Error('打印窗口被拦截，请允许 LanStock 打开弹出窗口后重试');
  printable.document.write(
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>LanStock 物料标签</title><style>body{font-family:"Microsoft YaHei",sans-serif;padding:24px;color:#555}</style></head><body><p>正在生成物料标签，请稍候…</p></body></html>'
  );
  printable.document.close();

  try {
    const qrCodes = await Promise.all(items.map((item) => renderQr(makeItemLabelPayload(item.id))));
    if (printable.closed) throw new Error('打印窗口已关闭，请重新打印');
    const html = buildItemLabelsHtml(items, qrCodes, { now, autoPrint: options.autoPrint ?? true });
    printable.document.open();
    printable.document.write(html);
    printable.document.close();
    bindLabelPreviewWindow(printable, options.autoPrint ?? true);
    return items.length;
  } catch (err) {
    try {
      printable.close();
    } catch {
      // ignore
    }
    throw err;
  }
}
