import QRCode from 'qrcode';
import type { Item } from '@/types';
import { makeItemLabelPayload } from '@/lib/parsers/qr';
import { escapeHtml } from '@/lib/utils';
import { formatDateTime } from '@/lib/format';

/**
 * 生成并打开可打印的物料标签页（A4，2 列）。每个标签包含二维码、型号、编号、库位与批次。
 * 不依赖网络图片；QR 以 data URL 内嵌，打印对话框可直接另存为 PDF。
 */
export async function printItemLabels(items: Item[]): Promise<number> {
  if (items.length === 0) throw new Error('请先选择要打印标签的物料');
  const printable = window.open('', '_blank', 'width=980,height=1000');
  if (!printable) throw new Error('打印窗口被拦截，请允许 LanStock 打开弹出窗口后重试');
  printable.document.write(
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>LanStock 物料标签</title><style>body{font-family:"Microsoft YaHei",sans-serif;padding:24px;color:#555}</style></head><body><p>正在生成物料标签，请稍候…</p></body></html>'
  );
  printable.document.close();

  try {
    const labels = await Promise.all(
      items.map(async (item) => {
        const payload = makeItemLabelPayload(item.id);
        const qr = await QRCode.toDataURL(payload, {
          errorCorrectionLevel: 'M',
          margin: 1,
          width: 320,
          color: { dark: '#102F28', light: '#FFFFFF' }
        });
        return `
          <article class="label">
            <div class="label-top">
              <div class="brand"><span class="brand-box"><svg width="20" height="20" viewBox="0 0 48 48"><rect x="1" y="1" width="46" height="46" rx="14" fill="#E7A23C"/><rect x="11.5" y="11.5" width="7.5" height="25" rx="3.75" fill="#143A31"/><rect x="11.5" y="29" width="23" height="7.5" rx="3.75" fill="#143A31"/><rect x="23.5" y="11.5" width="14" height="5.2" rx="2.6" fill="#143A31"/><rect x="23.5" y="20.4" width="9" height="5.2" rx="2.6" fill="#143A31" opacity=".56"/></svg></span><b>LanStock</b><span>物料标签</span></div>
              <span class="tag">${escapeHtml(item.category || '其他')}</span>
            </div>
            <div class="label-main">
              <img class="qr" src="${qr}" alt="物料二维码" />
              <div class="info">
                <div class="mpn">${escapeHtml(item.mpn)}</div>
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
      })
    );

    printable.document.open();
    printable.document.write(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>LanStock 物料标签 · ${items.length} 张</title>
<style>
  @page { size: A4; margin: 8mm; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #fff; color: #17231F; font-family: "Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .sheet { padding: 8mm; }
  .print-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 5mm; color: #5B6863; font-size: 11px; }
  .print-head strong { color: #153E35; font-size: 14px; letter-spacing: .02em; }
  .label-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4mm; }
  .label { height: 40mm; border: 1.2px solid #153E35; border-radius: 3mm; padding: 3mm 3.2mm 2mm; display: flex; flex-direction: column; justify-content: space-between; break-inside: avoid; page-break-inside: avoid; overflow: hidden; background: #fff; }
  .label-top { display: flex; align-items: center; justify-content: space-between; gap: 4px; }
  .brand { display: flex; align-items: center; gap: 4px; font-size: 8.5px; color: #66736D; }
  .brand b { color: #153E35; font-size: 11px; font-weight: 800; letter-spacing: .01em; }
  .brand-box { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 5px; background: #153E35; }
  .brand-box svg { width: 17px; height: 17px; }
  .tag { font-size: 8px; padding: 2px 7px; border-radius: 99px; background: #F3EFE5; color: #5D665F; white-space: nowrap; }
  .label-main { display: flex; align-items: center; gap: 3.5mm; flex: 1; min-height: 0; padding: 2mm 0 1.5mm; }
  .qr { width: 27mm; height: 27mm; border-radius: 1.5mm; flex-shrink: 0; image-rendering: pixelated; }
  .info { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 1.1mm; }
  .mpn { font-size: 15px; font-weight: 800; letter-spacing: -.01em; line-height: 1.15; word-break: break-all; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .meta { display: flex; align-items: center; flex-wrap: wrap; gap: 1.2mm 2mm; font-size: 9px; color: #53615B; }
  .code { font-family: "JetBrains Mono", Consolas, monospace; font-weight: 700; background: #153E35; color: #fff; border-radius: 3px; padding: 1px 5px; font-size: 8.5px; letter-spacing: .01em; }
  .chips { display: flex; flex-wrap: wrap; gap: 1mm; margin-top: .6mm; }
  .chip { font-size: 8px; padding: 2px 6px; border-radius: 99px; background: #F1F5F2; color: #42534D; white-space: nowrap; }
  .chip.dark { background: #FBEFD9; color: #7B5211; font-weight: 700; }
  .label-foot { display: flex; justify-content: space-between; align-items: center; border-top: 1px dashed #D6D0C2; padding-top: 1.2mm; font-size: 7.5px; color: #8A938E; letter-spacing: .02em; }
  @media print { .sheet { padding: 0; } .print-head { display: none; } }
</style>
</head>
<body>
  <div class="sheet">
    <div class="print-head"><strong>LanStock · 物料标签</strong><span>共 ${items.length} 张 · 建议 A4 纸、实际大小 100% 打印 · ${new Date().toLocaleString('zh-CN')}</span></div>
    <div class="label-grid">${labels.join('')}</div>
  </div>
  <script>
    window.addEventListener('load', function () {
      setTimeout(function () { window.focus(); window.print(); }, 350);
    });
    window.addEventListener('afterprint', function () { setTimeout(function () { try { window.close(); } catch (e) {} }, 250); });
  </script>
</body>
</html>`);
    printable.document.close();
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
