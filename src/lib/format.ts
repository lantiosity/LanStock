const nf0 = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
const nf2 = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatNumber(n: number): string {
  return nf0.format(Number.isFinite(n) ? n : 0);
}

/** 金额：¥1,234.50 */
export function formatMoney(n: number): string {
  return '¥' + nf2.format(Number.isFinite(n) ? n : 0);
}

/** 单价：最多 4 位小数，至少 2 位（适配 0.0063 元电阻） */
export function formatUnitPrice(n: number): string {
  const v = Number.isFinite(n) ? n : 0;
  const s = v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  return '¥' + s;
}

/** 紧凑金额：用于大数字指标，如 ¥12.4万 */
export function formatCompactMoney(n: number): { value: string; suffix: string } {
  const v = Number.isFinite(n) ? n : 0;
  const abs = Math.abs(v);
  if (abs >= 100_000_000) return { value: '¥' + nf2.format(v / 100_000_000), suffix: '亿' };
  if (abs >= 10_000) return { value: '¥' + (Math.round((v / 10_000) * 100) / 100).toFixed(2).replace(/\.?0+$/, ''), suffix: '万' };
  return { value: formatMoney(v), suffix: '' };
}

export function formatPercent(value: number, digits = 0): string {
  if (!Number.isFinite(value)) return '0%';
  return `${(value * 100).toFixed(digits)}%`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function localDateKey(input: string | number | Date): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function localDateTimeKey(input: string | number | Date): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  return `${localDateKey(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 2026-12-28 14:05 */
export function formatDateTime(input: string | number | Date | null | undefined): string {
  if (!input) return '—';
  return localDateTimeKey(input);
}

/** 12-28 14:05（当年不显示年份） */
export function formatShortDateTime(input: string | number | Date | null | undefined): string {
  if (!input) return '—';
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '—';
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return `${sameYear ? '' : d.getFullYear() + '-'}${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 12月28日 */
export function formatMonthDay(input: string | number | Date): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 2026年12月 */
export function formatYearMonth(input: string | number | Date): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getFullYear()}年${d.getMonth() + 1}月`;
}

export function relativeTime(input: string | number | Date, now = Date.now()): string {
  const t = new Date(input).getTime();
  if (Number.isNaN(t)) return '—';
  const diff = now - t;
  if (diff < 0) return formatShortDateTime(t);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 172_800_000) return '昨天';
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return formatShortDateTime(t).slice(0, 10);
}

export function startOfDay(input: string | number | Date = new Date()): Date {
  const d = new Date(input);
  d.setHours(0, 0, 0, 0);
  return d;
}

export function endOfDay(input: string | number | Date = new Date()): Date {
  const d = new Date(input);
  d.setHours(23, 59, 59, 999);
  return d;
}

export function addDays(input: Date, days: number): Date {
  const d = new Date(input);
  d.setDate(d.getDate() + days);
  return d;
}

export function daysAgo(days: number, from = new Date()): Date {
  return addDays(startOfDay(from), -days);
}

export function greeting(date = new Date()): string {
  const h = date.getHours();
  if (h < 6) return '夜深了';
  if (h < 12) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/** 将 Blob 转为 Base64；分块拼接避免大备份触发参数栈溢出。 */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    let piece = '';
    for (let index = 0; index < chunk.length; index += 1) piece += String.fromCharCode(chunk[index]);
    binary += piece;
  }
  return btoa(binary);
}

/**
 * 下载/导出文件：
 * - Android WebView 不处理 `<a download>`，改为经 FileExport 原生插件写入系统下载目录（旧系统拉起系统分享）；
 * - Web/桌面继续通过 Blob URL 触发浏览器下载。
 * Android 插件失败时必须拒绝 Promise，让调用方（尤其压缩前备份）停止后续操作。
 */
export async function downloadBlob(blob: Blob, filename: string): Promise<void> {
  if (import.meta.env.VITE_TARGET === 'android') {
    try {
      const base64 = await blobToBase64(blob);
      const { registerPlugin } = await import('@capacitor/core');
      const FileExport = registerPlugin<{
        saveFile(options: { fileName: string; mimeType: string; base64: string }): Promise<{ saved: boolean }>;
      }>('FileExport');
      const result = await FileExport.saveFile({
        fileName: filename,
        mimeType: blob.type || 'application/octet-stream',
        base64
      });
      if (!result?.saved) throw new Error('原生文件导出未返回成功状态');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`保存文件失败：${detail}`, { cause: error });
    }
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function timestampForFile(date = new Date()): string {
  return `${localDateKey(date).replaceAll('-', '')}-${pad2(date.getHours())}${pad2(date.getMinutes())}`;
}
