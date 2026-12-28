import { Link } from 'react-router-dom';
import { Bell, Cloud, Loader2, Plus, Search } from 'lucide-react';
import { cn } from '@/lib/cn';
import { itemStockState } from '@/lib/inventory';
import { useApp } from '@/context/AppContext';
import { useSync } from '@/context/SyncContext';
import { BrandMark } from './Logo';

export function Topbar({ onOpenSearch }: { onOpenSearch: () => void }) {
  const { items, syncConfig } = useApp();
  const { syncing } = useSync();
  const alerts = items.filter((i) => !i.deletedAt && itemStockState(i) !== 'ok').length;
  const connected = Boolean(syncConfig?.token && syncConfig?.repo);

  let syncLabel = '仅本机';
  let syncTone = 'idle';
  if (syncing) {
    syncLabel = '同步中';
    syncTone = 'syncing';
  } else if (connected) {
    if (syncConfig!.lastStatus === 'error') {
      syncLabel = '同步异常';
      syncTone = 'error';
    } else if (syncConfig!.lastSyncAt) {
      syncLabel = '已同步';
      syncTone = 'success';
    } else {
      syncLabel = '待同步';
      syncTone = 'idle';
    }
  }

  return (
    <header className="topbar">
      <Link to="/" className="topbar-mobile-brand" aria-label="LanStock 首页">
        <BrandMark size={30} />
        <strong>LanStock</strong>
      </Link>

      <button type="button" className="topbar-search" onClick={onOpenSearch} aria-label="全局搜索（Ctrl+K）">
        <Search size={17} />
        <span className="topbar-search-text">搜索物料、编号、库位或功能…</span>
        <kbd>Ctrl K</kbd>
      </button>

      <div className="topbar-actions">
        <button type="button" className="topbar-icon-btn mobile-only-flex" onClick={onOpenSearch} aria-label="搜索">
          <Search size={19} />
        </button>
        <Link
          to={alerts > 0 ? '/inventory?status=restock' : '/inventory'}
          className="topbar-icon-btn"
          aria-label={alerts > 0 ? `${alerts} 个物料需要补货` : '库存提醒'}
          title={alerts > 0 ? `${alerts} 个物料需要补货` : '库存充足'}
        >
          <Bell size={19} />
          {alerts > 0 && <span className="topbar-count">{alerts > 99 ? '99+' : alerts}</span>}
        </Link>
        <Link to="/sync" className={cn('sync-pill', `tone-${syncTone}`)} title="多端同步">
          {syncing ? <Loader2 size={15} className="spin" /> : <Cloud size={15} />}
          <span>{syncLabel}</span>
        </Link>
        <Link to="/inbound" className="btn btn-primary btn-sm topbar-cta">
          <Plus size={16} />
          <span className="btn-label">快速入库</span>
        </Link>
      </div>
    </header>
  );
}
