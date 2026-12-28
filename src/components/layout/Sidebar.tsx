import { NavLink, Link } from 'react-router-dom';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ChevronRight,
  CloudCog,
  DatabaseBackup,
  LayoutDashboard,
  Loader2,
  PackageSearch,
  ScrollText,
  Settings2,
  Smartphone
} from 'lucide-react';
import { cn } from '@/lib/cn';
import { relativeTime } from '@/lib/format';
import { useApp } from '@/context/AppContext';
import { useSync } from '@/context/SyncContext';
import { APP_VERSION } from '@shared/version';
import { BrandMark } from './Logo';

const MAIN_NAV = [
  { to: '/', label: '工作台', icon: LayoutDashboard, end: true },
  { to: '/inventory', label: '库存', icon: PackageSearch },
  { to: '/inbound', label: '入库', icon: ArrowDownToLine },
  { to: '/outbound', label: '出库', icon: ArrowUpFromLine },
  { to: '/history', label: '流水', icon: ScrollText },
  { to: '/data', label: '数据中心', icon: DatabaseBackup }
];

const SYSTEM_NAV = [
  { to: '/sync', label: '多端同步', icon: CloudCog },
  { to: '/settings', label: '设置', icon: Settings2 }
];

export function Sidebar() {
  const { settings, syncConfig, items } = useApp();
  const { syncing } = useSync();
  const connected = Boolean(syncConfig?.token && syncConfig?.repo);
  const activeCount = items.filter((i) => !i.deletedAt).length;

  let syncTitle = '开启多端同步';
  let syncSub = 'Git 私有仓库 · 端到端加密';
  let syncTone = 'idle';
  if (connected) {
    if (syncing) {
      syncTitle = '正在同步…';
      syncSub = '与云端安全合并中';
      syncTone = 'syncing';
    } else if (syncConfig!.lastStatus === 'error') {
      syncTitle = '同步异常';
      syncSub = '点击查看错误并重试';
      syncTone = 'error';
    } else if (syncConfig!.lastSyncAt) {
      syncTitle = '云端已同步';
      syncSub = `${relativeTime(syncConfig!.lastSyncAt)} · ${syncConfig!.provider}`;
      syncTone = 'success';
    } else {
      syncTitle = '仓库已绑定';
      syncSub = '等待首次同步';
      syncTone = 'idle';
    }
  }

  return (
    <aside className="sidebar">
      <Link to="/" className="sidebar-brand" aria-label="LanStock 首页">
        <BrandMark size={40} />
        <div className="brand-text">
          <strong>LanStock</strong>
          <span>元件库存</span>
        </div>
      </Link>

      <div className="sidebar-workspace">
        <div className="workspace-glyph">{settings.workspaceName.slice(0, 1)}</div>
        <div className="workspace-meta">
          <span>当前工作区</span>
          <strong title={settings.workspaceName}>{settings.workspaceName}</strong>
        </div>
        <span className="workspace-count">{activeCount}</span>
      </div>

      <nav className="sidebar-nav" aria-label="主导航">
        <div className="nav-section-label">工作流</div>
        {MAIN_NAV.map((item) => {
          const Icon = item.icon;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) => cn('nav-item', isActive && 'is-active')}
              title={item.label}
            >
              <Icon size={19} strokeWidth={1.8} />
              <span>{item.label}</span>
            </NavLink>
          );
        })}
        <div className="nav-section-label">云端与系统</div>
        {SYSTEM_NAV.map((item) => {
          const Icon = item.icon;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) => cn('nav-item', isActive && 'is-active')}
              title={item.label}
            >
              <Icon size={19} strokeWidth={1.8} />
              <span>{item.label}</span>
            </NavLink>
          );
        })}
      </nav>

      <div className="sidebar-foot">
        <Link to="/sync" className={cn('sidebar-sync-card', `tone-${syncTone}`)} title={syncTitle}>
          <span className="sync-card-icon">
            {syncing ? <Loader2 size={18} className="spin" /> : <CloudCog size={18} />}
          </span>
          <span className="sync-card-text">
            <strong>{syncTitle}</strong>
            <small>{syncSub}</small>
          </span>
          <ChevronRight size={16} className="sync-card-arrow" />
        </Link>
        <div className="sidebar-device">
          <Smartphone size={14} />
          <span title={settings.deviceName}>{settings.deviceName}</span>
          <span className="device-ver">v{APP_VERSION}</span>
        </div>
      </div>
    </aside>
  );
}
