import { describe, expect, it } from 'vitest';
import { resolveRouteDirection, routeDepth } from '@/lib/route-transition';

describe('页面切换方向判定', () => {
  it('普通链接或 navigate 进入同级/更深页面视为前进，返回父级页面视为后退', () => {
    expect(
      resolveRouteDirection({
        navigationType: 'PUSH',
        previousPathname: '/inventory',
        nextPathname: '/data',
        previousHistoryIndex: 4,
        nextHistoryIndex: 5
      })
    ).toBe('forward');
    expect(
      resolveRouteDirection({
        navigationType: 'PUSH',
        previousPathname: '/settings/appearance',
        nextPathname: '/settings',
        previousHistoryIndex: 4,
        nextHistoryIndex: 5
      })
    ).toBe('back');
  });

  it('浏览器后退/前进按历史序号判定方向', () => {
    expect(
      resolveRouteDirection({
        navigationType: 'POP',
        previousPathname: '/inventory',
        nextPathname: '/',
        previousHistoryIndex: 3,
        nextHistoryIndex: 2
      })
    ).toBe('back');
    expect(
      resolveRouteDirection({
        navigationType: 'POP',
        previousPathname: '/',
        nextPathname: '/inventory',
        previousHistoryIndex: 2,
        nextHistoryIndex: 4
      })
    ).toBe('forward');
  });

  it('缺少历史序号时 POP 按路径层级兜底', () => {
    expect(
      resolveRouteDirection({
        navigationType: 'POP',
        previousPathname: '/settings/appearance',
        nextPathname: '/settings',
        previousHistoryIndex: null,
        nextHistoryIndex: null
      })
    ).toBe('back');
    expect(
      resolveRouteDirection({
        navigationType: 'POP',
        previousPathname: '/',
        nextPathname: '/inventory',
        previousHistoryIndex: null,
        nextHistoryIndex: null
      })
    ).toBe('forward');
  });

  it('替换导航仅在路径层级变浅时返回后退，其余按前进处理', () => {
    expect(
      resolveRouteDirection({
        navigationType: 'REPLACE',
        previousPathname: '/outbound/quick',
        nextPathname: '/outbound',
        previousHistoryIndex: 1,
        nextHistoryIndex: 1
      })
    ).toBe('back');
    expect(
      resolveRouteDirection({
        navigationType: 'REPLACE',
        previousPathname: '/settings',
        nextPathname: '/settings/appearance',
        previousHistoryIndex: 1,
        nextHistoryIndex: 1
      })
    ).toBe('forward');
    expect(
      resolveRouteDirection({
        navigationType: 'REPLACE',
        previousPathname: '/history',
        nextPathname: '/history',
        previousHistoryIndex: 1,
        nextHistoryIndex: 1
      })
    ).toBe('forward');
  });

  it('路径层级忽略查询串并过滤空段', () => {
    expect(routeDepth('/')).toBe(0);
    expect(routeDepth('/inventory?status=restock')).toBe(1);
    expect(routeDepth('/settings/appearance')).toBe(2);
  });
});
