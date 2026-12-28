import { describe, expect, it } from 'vitest';
import { isMobileOAuthClient, shouldAutoOpenOAuthPage } from '../../src/lib/oauth-browser';

const WINDOWS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/141.0 Safari/537.36';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/141.0 Mobile Safari/537.36';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';

describe('OAuth 授权页自动打开策略', () => {
  it('桌面端与桌面浏览器保持自动打开授权页面', () => {
    expect(isMobileOAuthClient(undefined, WINDOWS_UA)).toBe(false);
    expect(shouldAutoOpenOAuthPage('desktop', WINDOWS_UA)).toBe(true);
    expect(shouldAutoOpenOAuthPage('web', '')).toBe(true);
  });

  it('Android / iOS 应用构建与移动端浏览器不自动打开，由用户先查看并复制设备码', () => {
    expect(isMobileOAuthClient('android', WINDOWS_UA)).toBe(true);
    expect(isMobileOAuthClient('ios', '')).toBe(true);
    expect(isMobileOAuthClient(undefined, ANDROID_UA)).toBe(true);
    expect(isMobileOAuthClient('web', IPHONE_UA)).toBe(true);
    expect(isMobileOAuthClient(undefined, 'Mozilla/5.0 (iPad; CPU OS 19_0 like Mac OS X) Mobile/15E148')).toBe(true);
    expect(shouldAutoOpenOAuthPage('android', WINDOWS_UA)).toBe(false);
    expect(shouldAutoOpenOAuthPage(undefined, ANDROID_UA)).toBe(false);
    expect(shouldAutoOpenOAuthPage(undefined, IPHONE_UA)).toBe(false);
  });
});
