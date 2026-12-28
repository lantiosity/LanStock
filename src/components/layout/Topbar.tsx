import { Link } from 'react-router-dom';
import { Bell, Cloud, Loader2, Plus, Search, Server } from 'lucide-react';
import { cn } from '@/lib/cn';
import { itemStockState } from '@/lib/inventory';
import { useApp } from '@/context/AppContext';
import { useSync } from '@/context/SyncContext';
import { useServerStorage } from '@/context/ServerStorageContext';
import { BrandMark } from './Logo';

export function Topbar({ onOpenSearch }: { onOpenSearch: () => void }) {
  const { items, syncConfig, serverStorage } = useApp();
  const { syncing: gitSyncing } = useSync();
  const { syncing: serverSyncing } = useServerStorage();
  const alerts = items.filter((i) => !i.deletedAt && itemStockState(i) !== 'ok').length;
  const connected = Boolean(syncConfig?.token && syncConfig?.repo);
  const serverMode = Boolean(serverStorage?.enabled);

  let pillTo = '/sync';
  let pillTitle = '多端同步';
  let syncLabel = '仅本机';
  let syncTone = 'idle';
  let pillSyncing = gitSyncing;
  if (serverMode && serverStorage) {
    pillTo = '/storage';
    pillTitle = '团队服务器';
    pillSyncing = serverSyncing;
    if (serverSyncing) {
      syncLabel = '保存中';
      syncTone = 'syncing';
    } else if (serverStorage.lastStatus === 'error') {
      syncLabel = '服务器异常';
      syncTone = 'error';
    } else if (serverStorage.lastSyncAt) {
      syncLabel = '团队服务器';
      syncTone = 'success';
    } else {
      syncLabel = '待同步';
      syncTone = 'idle';
    }
  } else if (gitSyncing) {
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
        <Link to={pillTo} className={cn('sync-pill', `tone-${syncTone}`)} title={pillTitle}>
          {pillSyncing ? <Loader2 size={15} className="spin" /> : serverMode ? <Server size={15} /> : <Cloud size={15} />}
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
