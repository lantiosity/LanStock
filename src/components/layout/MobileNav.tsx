import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  CloudCog,
  DatabaseBackup,
  Info,
  LayoutDashboard,
  MoreHorizontal,
  PackageSearch,
  ScrollText,
  Server,
  Settings2,
  X
} from 'lucide-react';
import { cn } from '@/lib/cn';

const MORE_LINKS = [
  { to: '/history', label: '出入库流水', desc: '审计、筛选与撤销冲正', icon: ScrollText },
  { to: '/data', label: '数据中心', desc: 'CSV / Excel / JSON 与备份', icon: DatabaseBackup },
  { to: '/sync', label: '多端同步', desc: 'Git 私有仓库端到端加密', icon: CloudCog },
  { to: '/storage', label: '团队服务器', desc: '集中保存库存，成员共享', icon: Server },
  { to: '/settings', label: '设置', desc: '外观主题、工作区与默认值', icon: Settings2 },
  { to: '/about', label: '关于 LanStock', desc: '版本、技术栈与应用信息', icon: Info }
];

/** 与 `.mobile-more-sheet.is-closing` 的退出动画时长匹配，并留少量缓冲后卸载弹层。 */
const MORE_SHEET_EXIT_MS = 280;

export function MobileNav() {
  const [moreOpen, setMoreOpen] = useState(false);
  const [sheetMounted, setSheetMounted] = useState(false);
  const closeTimerRef = useRef<number | null>(null);
  const sheetPresentRef = useRef(false);
  const location = useLocation();

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const openMore = useCallback(() => {
    clearCloseTimer();
    sheetPresentRef.current = true;
    setSheetMounted(true);
    setMoreOpen(true);
  }, [clearCloseTimer]);

  const closeMore = useCallback(() => {
    if (!sheetPresentRef.current) return;
    setMoreOpen(false);
    if (closeTimerRef.current !== null) return;
    const reduceMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) {
      sheetPresentRef.current = false;
      setSheetMounted(false);
      return;
    }
    // 保留 Radix 焦点管理与遮罩语义，同时让退出动画播完后再卸载。
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      sheetPresentRef.current = false;
      setSheetMounted(false);
    }, MORE_SHEET_EXIT_MS);
  }, []);

  useEffect(() => {
    closeMore();
  }, [location.pathname, location.search, closeMore]);

  useEffect(
    () => () => {
      clearCloseTimer();
    },
    [clearCloseTimer]
  );

  const moreActive = MORE_LINKS.some((l) => location.pathname.startsWith(l.to));

  return (
    <>
      <nav className="mobile-nav" aria-label="移动端导航">
        <NavLink to="/" end className={({ isActive }) => cn('mobile-nav-item', isActive && 'is-active')}>
          <LayoutDashboard size={20} />
          <span>工作台</span>
        </NavLink>
        <NavLink to="/inventory" className={({ isActive }) => cn('mobile-nav-item', isActive && 'is-active')}>
          <PackageSearch size={20} />
          <span>库存</span>
        </NavLink>
        <NavLink to="/inbound" className={({ isActive }) => cn('mobile-nav-item mobile-nav-center', isActive && 'is-active')}>
          <span className="mobile-fab"><ArrowDownToLine size={21} /></span>
          <span>入库</span>
        </NavLink>
        <NavLink to="/outbound" className={({ isActive }) => cn('mobile-nav-item', isActive && 'is-active')}>
          <ArrowUpFromLine size={20} />
          <span>出库</span>
        </NavLink>
        <button type="button" className={cn('mobile-nav-item', moreActive && 'is-active')} onClick={openMore}>
          <MoreHorizontal size={20} />
          <span>更多</span>
        </button>
      </nav>

      <Dialog.Root open={moreOpen} onOpenChange={(open) => (open ? openMore() : closeMore())}>
        {sheetMounted ? (
          <Dialog.Portal forceMount>
            <Dialog.Overlay
              forceMount
              className={cn('modal-overlay', !moreOpen && 'is-closing')}
            />
            <Dialog.Content
              forceMount
              className={cn('mobile-more-sheet', !moreOpen && 'is-closing')}
              aria-describedby={undefined}
            >
              <div className="sheet-handle" />
              <div className="sheet-head">
                <Dialog.Title>更多功能</Dialog.Title>
                <Dialog.Close asChild>
                  <button type="button" className="icon-btn" aria-label="关闭">
                    <X size={18} />
                  </button>
                </Dialog.Close>
              </div>
              <div className="sheet-grid">
                {MORE_LINKS.map((link) => {
                  const Icon = link.icon;
                  return (
                    <Link key={link.to} to={link.to} className="sheet-link" onClick={closeMore}>
                      <span className="sheet-link-icon"><Icon size={20} /></span>
                      <span>
                        <strong>{link.label}</strong>
                        <small>{link.desc}</small>
                      </span>
                    </Link>
                  );
                })}
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        ) : null}
      </Dialog.Root>
    </>
  );
}
