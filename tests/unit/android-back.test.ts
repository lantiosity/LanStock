import { describe, expect, it } from 'vitest';
import { dismissTopLayerOnBack, getAndroidBackTarget } from '../../src/lib/android-back';

describe('Android 硬件返回的页面层级映射', () => {
  it('入库、出库子页面返回各自工作台，工作台与其他顶层页面返回首页', () => {
    const routes: Array<[string, string | null]> = [
      ['/', null],
      ['/inbound', '/'],
      ['/inbound/order', '/inbound'],
      ['/inbound/scan', '/inbound'],
      ['/inbound/lcsc', '/inbound'],
      ['/inbound/manual', '/inbound'],
      ['/inbound/order/extra', '/inbound'],
      ['/outbound', '/'],
      ['/outbound/quick', '/outbound'],
      ['/outbound/scan', '/outbound'],
      ['/outbound/bom', '/outbound'],
      ['/outbound/bulk', '/outbound'],
      ['/inventory', '/'],
      ['/history', '/'],
      ['/data', '/'],
      ['/sync', '/'],
      ['/storage', '/'],
      ['/settings', '/'],
      ['/settings/appearance', '/settings'],
      ['/settings/workspace', '/settings'],
      ['/settings/data', '/settings'],
      ['/settings/update', '/settings'],
      ['/unknown/path', '/']
    ];
    for (const [pathname, expected] of routes) {
      expect(getAndroidBackTarget(pathname), pathname).toBe(expected);
    }
  });

  it('处理尾斜杠并忽略查询参数由路由层单独提供的情况', () => {
    expect(getAndroidBackTarget('/')).toBeNull();
    expect(getAndroidBackTarget('///')).toBeNull();
    expect(getAndroidBackTarget('/inbound/')).toBe('/');
    expect(getAndroidBackTarget('/inbound/manual/')).toBe('/inbound');
    expect(getAndroidBackTarget('/outbound/quick/')).toBe('/outbound');
    expect(getAndroidBackTarget('/inventory/')).toBe('/');
  });

  it('没有打开的覆盖层时不消费返回事件', () => {
    const fakeDoc = {
      querySelector: () => null,
      dispatchEvent: () => {
        throw new Error('should not dispatch when no layer');
      }
    } as unknown as Document;
    expect(dismissTopLayerOnBack(fakeDoc)).toBe(false);
  });
});
