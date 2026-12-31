import { Suspense, useEffect, useRef, useState } from 'react';
import { Link, Outlet, useLocation, useNavigationType } from 'react-router-dom';
import { AlertTriangle } from 'lucide-react';
import { InlineAlert, Spinner } from '@/components/ui/Misc';
import { Button, buttonClass } from '@/components/ui/Button';
import { useApp } from '@/context/AppContext';
import { useServerStorage } from '@/context/ServerStorageContext';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { CommandPalette } from './CommandPalette';
import { MobileNav } from './MobileNav';
import {
  readHistoryIndex,
  resolveRouteDirection,
  type RouteNavigationType,
  type RouteTransitionDirection
} from '@/lib/route-transition';

export function AppShell() {
  const { serverStorage } = useApp();
  const { syncing, syncNow } = useServerStorage();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const location = useLocation();
  const navigationType = useNavigationType();
  const historyIndex = readHistoryIndex();
  const routeTransitionRef = useRef<{
    key: string;
    pathname: string;
    historyIndex: number | null;
    direction: RouteTransitionDirection;
  }>({
    key: location.key,
    pathname: location.pathname,
    historyIndex,
    direction: 'forward'
  });
  if (routeTransitionRef.current.pathname !== location.pathname) {
    const direction = resolveRouteDirection({
      navigationType: navigationType as RouteNavigationType,
      previousPathname: routeTransitionRef.current.pathname,
      nextPathname: location.pathname,
      previousHistoryIndex: routeTransitionRef.current.historyIndex,
      nextHistoryIndex: historyIndex
    });
    routeTransitionRef.current = {
      key: location.key,
      pathname: location.pathname,
      historyIndex,
      direction
    };
  } else if (
    routeTransitionRef.current.key !== location.key ||
    routeTransitionRef.current.historyIndex !== historyIndex
  ) {
    // 同一 pathname 下仅筛选/抽屉等查询参数变化：保留进入方向与动画类名，
    // 只同步历史位置信息供后续真正页面切换判定方向，避免整页入场动画重播。
    routeTransitionRef.current = {
      ...routeTransitionRef.current,
      key: location.key,
      historyIndex
    };
  }
  const transitionDirection = routeTransitionRef.current.direction;

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, [location.pathname]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div className="app-shell">
      <div className="app-status-bar-scrim" aria-hidden="true" />
      <Sidebar />
      <div className="app-main">
        <Topbar onOpenSearch={() => setPaletteOpen(true)} />
        <main className="page-container">
          {serverStorage?.enabled && serverStorage.lastStatus === 'error' ? (
            <InlineAlert
              tone="danger"
              icon={<AlertTriangle size={18} />}
              title="团队服务器同步失败"
              className="storage-error-banner"
              actions={
                <div className="storage-error-actions">
                  <Button variant="secondary" size="sm" loading={syncing} onClick={() => void syncNow({ quiet: true })}>
                    重试
                  </Button>
                  <Link to="/storage" className={buttonClass('ghost', 'sm')}>
                    查看团队服务器
                  </Link>
                </div>
              }
            >
              {serverStorage.lastError || '无法连接团队服务器，当前显示本机缓存；请检查网络或服务器状态。'}
            </InlineAlert>
          ) : null}
          <Suspense
            fallback={
              <div className="page-loading">
                <Spinner size={22} />
                <span>正在打开页面…</span>
              </div>
            }
          >
            <div
              key={location.pathname}
              className={`page-transition is-route-${transitionDirection}`}
              data-transition-direction={transitionDirection}
            >
              <Outlet />
            </div>
          </Suspense>
        </main>
      </div>
      <MobileNav />
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
    </div>
  );
}
