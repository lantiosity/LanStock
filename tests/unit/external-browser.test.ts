import { describe, expect, it, vi } from 'vitest';
import { openExternalPage } from '../../src/lib/external-browser';

const INSTALL_URL = 'https://github.com/apps/lanstock-sync/installations/new';

const capacitorBrowserMock = vi.hoisted(() => ({
  open: vi.fn().mockResolvedValue(undefined),
  then: vi.fn(() => {
    throw new Error('"Browser.then()" is not implemented on android');
  })
}));

vi.mock('@capacitor/browser', () => ({ Browser: capacitorBrowserMock }));

describe('外部链接打开：Android 使用系统浏览器', () => {
  it('默认加载 Capacitor Browser 时不会把插件代理当作 Promise 展开，可直接拉起浏览器', async () => {
    capacitorBrowserMock.open.mockClear();
    capacitorBrowserMock.then.mockClear();

    await openExternalPage(INSTALL_URL, { target: 'android' });

    expect(capacitorBrowserMock.then).not.toHaveBeenCalled();
    expect(capacitorBrowserMock.open).toHaveBeenCalledWith({ url: INSTALL_URL });
  });

  it('target=android 时调用 Capacitor Browser.open，不调用 window.open', async () => {
    const open = vi.fn().mockResolvedValue(undefined);
    const openWindow = vi.fn();
    const loadBrowser = vi.fn().mockResolvedValue({ open });
    await openExternalPage(INSTALL_URL, { target: 'android', loadBrowser, openWindow });
    expect(loadBrowser).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith({ url: INSTALL_URL });
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('capacitor-browser 加载或打开失败时向上抛出，由界面提示手动复制链接', async () => {
    await expect(
      openExternalPage(INSTALL_URL, {
        target: 'android',
        loadBrowser: async () => {
          throw new Error('browser unavailable');
        }
      })
    ).rejects.toThrow('browser unavailable');

    await expect(
      openExternalPage(INSTALL_URL, {
        target: 'android',
        loadBrowser: async () => ({
          open: async () => {
            throw new Error('cannot open custom tab');
          }
        })
      })
    ).rejects.toThrow('cannot open custom tab');
  });
});

describe('外部链接打开：Web / 桌面新标签页', () => {
  it('非 Android 目标调用 openWindow，不加载 Capacitor Browser', async () => {
    const openWindow = vi.fn();
    const loadBrowser = vi.fn();
    await openExternalPage(INSTALL_URL, { target: 'web', openWindow, loadBrowser });
    await openExternalPage(INSTALL_URL, { target: 'electron', openWindow, loadBrowser });
    expect(openWindow).toHaveBeenNthCalledWith(1, INSTALL_URL);
    expect(openWindow).toHaveBeenNthCalledWith(2, INSTALL_URL);
    expect(loadBrowser).not.toHaveBeenCalled();
  });

  it('拒绝 javascript: 等非 HTTP(S) 协议，避免在应用上下文中执行外部脚本', async () => {
    const openWindow = vi.fn();
    const loadBrowser = vi.fn();
    for (const url of ['javascript:alert(1)', 'data:text/html,<h1>x</h1>', 'file:///etc/passwd', 'not a url']) {
      await expect(openExternalPage(url, { target: 'web', openWindow, loadBrowser }), url).rejects.toThrow();
    }
    await expect(
      openExternalPage('javascript:alert(1)', { target: 'android', openWindow, loadBrowser })
    ).rejects.toThrow(/HTTP\(S\)/);
    expect(openWindow).not.toHaveBeenCalled();
    expect(loadBrowser).not.toHaveBeenCalled();
  });

  it('规范化 HTTP(S) 地址并保留路径与查询参数', async () => {
    const openWindow = vi.fn();
    await openExternalPage('https://example.com/path?a=1&b=2#frag', { target: 'web', openWindow });
    expect(openWindow).toHaveBeenCalledWith('https://example.com/path?a=1&b=2#frag');
  });
});
