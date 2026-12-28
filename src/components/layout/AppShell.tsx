import { Suspense, useEffect, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router-dom';
import { AlertTriangle } from 'lucide-react';
import { InlineAlert, Spinner } from '@/components/ui/Misc';
import { Button, buttonClass } from '@/components/ui/Button';
import { useApp } from '@/context/AppContext';
import { useServerStorage } from '@/context/ServerStorageContext';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { CommandPalette } from './CommandPalette';
import { MobileNav } from './MobileNav';

export function AppShell() {
  const { serverStorage } = useApp();
  const { syncing, syncNow } = useServerStorage();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const location = useLocation();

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
            <div key={location.pathname} className="page-transition">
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
