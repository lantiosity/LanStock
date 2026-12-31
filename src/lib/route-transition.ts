export type RouteTransitionDirection = 'forward' | 'back';

export type RouteNavigationType = 'POP' | 'PUSH' | 'REPLACE';

/**
 * 读取浏览器历史记录序号（React Router 在 history.state 中维护 idx）。
 * 用于区分 POP 是浏览器后退还是前进；不可用时返回 null 并由路径层级兜底。
 */
export function readHistoryIndex(): number | null {
  if (typeof window === 'undefined') return null;
  try {
    const state = window.history.state as { idx?: unknown } | null;
    const idx = state && typeof state.idx === 'number' && Number.isFinite(state.idx) ? state.idx : null;
    return typeof idx === 'number' ? idx : null;
  } catch {
    return null;
  }
}

export function routeDepth(pathname: string): number {
  return pathname.split('?')[0].split('/').filter(Boolean).length;
}

/**
 * 计算页面切换方向：
 * - PUSH（点击链接 / navigate）在同级或进入更深页面时视为前进，点击返回父级页面时视为后退；
 * - POP 优先比较历史序号（后退序号更小 → back），序号未知时按路径层级判断；
 * - REPLACE 仅在路径层级变浅时视为后退，其余按前进处理。
 */
export function resolveRouteDirection(input: {
  navigationType: RouteNavigationType;
  previousPathname: string;
  nextPathname: string;
  previousHistoryIndex: number | null;
  nextHistoryIndex: number | null;
}): RouteTransitionDirection {
  const {
    navigationType,
    previousPathname,
    nextPathname,
    previousHistoryIndex,
    nextHistoryIndex
  } = input;
  if (navigationType === 'POP') {
    if (
      previousHistoryIndex !== null &&
      nextHistoryIndex !== null &&
      previousHistoryIndex !== nextHistoryIndex
    ) {
      return nextHistoryIndex < previousHistoryIndex ? 'back' : 'forward';
    }
    return routeDepth(nextPathname) < routeDepth(previousPathname) ? 'back' : 'forward';
  }
  if (navigationType === 'PUSH' || navigationType === 'REPLACE') {
    return nextPathname !== previousPathname && routeDepth(nextPathname) < routeDepth(previousPathname)
      ? 'back'
      : 'forward';
  }
  return 'forward';
}
