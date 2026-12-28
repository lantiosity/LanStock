/**
 * 统一打开应用外部页面。
 *
 * - Android 独立版：使用 @capacitor/browser 在系统浏览器中打开，避免外部页面落在应用 WebView 内；
 * - Web / 桌面：使用 window.open 新标签页（桌面 Electron 由主进程 setWindowOpenHandler 交给系统浏览器）。
 */
export interface CapacitorBrowserLike {
  open(options: { url: string }): Promise<void>;
}

export interface OpenExternalPageOptions {
  /** 仅测试注入；缺省读取 VITE_TARGET。 */
  target?: string;
  /** 仅测试注入；缺省在 Web / 桌面调用 window.open。 */
  openWindow?: (url: string) => void;
  /** 仅测试注入；缺省动态加载 @capacitor/browser。 */
  loadBrowser?: () => Promise<CapacitorBrowserLike>;
}

function normalizeHttpUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, typeof window !== 'undefined' ? window.location.href : undefined);
  } catch {
    throw new Error('外部链接格式不正确');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('仅支持打开 HTTP(S) 外部链接');
  }
  return parsed.href;
}

export async function openExternalPage(rawUrl: string, options: OpenExternalPageOptions = {}): Promise<void> {
  const url = normalizeHttpUrl(rawUrl);
  const target = options.target ?? import.meta.env.VITE_TARGET ?? 'web';
  if (target === 'android') {
    const browser =
      options.loadBrowser !== undefined
        ? await options.loadBrowser()
        : await import('@capacitor/browser').then(({ Browser }) => Browser);
    await browser.open({ url });
    return;
  }
  if (options.openWindow) {
    options.openWindow(url);
    return;
  }
  if (typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
