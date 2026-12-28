import { useEffect, useState } from 'react';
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

export function MobileNav() {
  const [moreOpen, setMoreOpen] = useState(false);
  const location = useLocation();

  useEffect(() => {
    setMoreOpen(false);
  }, [location.pathname, location.search]);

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
        <button type="button" className={cn('mobile-nav-item', moreActive && 'is-active')} onClick={() => setMoreOpen(true)}>
          <MoreHorizontal size={20} />
          <span>更多</span>
        </button>
      </nav>

      <Dialog.Root open={moreOpen} onOpenChange={setMoreOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="modal-overlay" />
          <Dialog.Content className="mobile-more-sheet" aria-describedby={undefined}>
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
                  <Link key={link.to} to={link.to} className="sheet-link" onClick={() => setMoreOpen(false)}>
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
      </Dialog.Root>
    </>
  );
}
