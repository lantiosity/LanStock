import styles from './sync-center.module.css';
import { useState, type MouseEvent as ReactMouseEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  Copy,
  ExternalLink,
  Loader2,
  Lock,
  RefreshCw,
  Settings2,
  Trash2
} from 'lucide-react';
import type { SyncConfig } from '@/types';
import { repo } from '@/db/repository';
import { GIT_PROVIDERS } from '@/lib/sync/client';
import { withSyncTargetBindingLock } from '@/lib/sync/engine';
import { persistAutoSyncToggle } from '@/lib/sync/auto-sync';
import { openExternalPage } from '@/lib/external-browser';
import { useApp } from '@/context/AppContext';
import { useSync } from '@/context/SyncContext';
import { useConfirm } from '@/context/ConfirmContext';
import { useToast } from '@/context/ToastContext';
import { PageHeader, InlineAlert, Switch } from '@/components/ui/Misc';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { cn } from '@/lib/cn';
import { formatDateTime, relativeTime } from '@/lib/format';
import { SyncDevicesCard, SyncInfoGrid, SyncLogsCard, SyncStatsRow } from './ConnectedPanels';
import { ProviderMark } from './ProviderMark';
import { SetupWizard } from './SetupWizard';
import { SyncSecurityModal } from './SyncSecurityModal';

/** 已连接状态页：仓库状态、自动同步开关、断开绑定与状态/日志/安全面板。 */
export function ConnectedSync() {
  const { syncConfig, syncLogs, devices, items, movements, operations, settings, refresh } = useApp();
  const { syncing, syncNow } = useSync();
  const toast = useToast();
  const confirm = useConfirm();
  const config = syncConfig as SyncConfig;
  const providerInfo = GIT_PROVIDERS.find((p) => p.id === config.provider)!;

  const [autoBusy, setAutoBusy] = useState(false);
  const [secOpen, setSecOpen] = useState(false);

  const isConnected = Boolean(config.token && config.repo);
  const activeItemCount = items.filter((i) => !i.deletedAt).length;

  const handleOpenExternalLink = (event: ReactMouseEvent<HTMLAnchorElement>, url: string) => {
    event.preventDefault();
    void openExternalPage(url).catch(() => {
      toast.error('无法打开系统浏览器', '请复制链接后在浏览器中手动打开');
    });
  };

  let statusTitle = '等待首次同步';
  let statusTone: 'success' | 'error' | 'syncing' | 'idle' = 'idle';
  if (syncing) {
    statusTitle = '正在与云端同步…';
    statusTone = 'syncing';
  } else if (config.lastStatus === 'error') {
    statusTitle = '上次同步失败';
    statusTone = 'error';
  } else if (config.lastStatus === 'success' && config.lastSyncAt) {
    statusTitle = '所有设备数据已同步';
    statusTone = 'success';
  }

  const errorHint = config.lastError
    ? /口令|解密|加密/.test(config.lastError)
      ? '请检查“安全设置”中的同步口令是否与其它设备一致，然后重试。'
      : /令牌|认证|权限|AUTH|FORBIDDEN|401|403/i.test(config.lastError)
        ? '当前授权可能已失效或权限不足，请断开同步后重新连接并更新访问令牌；如使用直接登录授权，请重新授权。'
        : '请检查当前设备的网络连接、仓库是否可访问，然后重试。'
    : '';

  const handleSync = async () => {
    await syncNow();
  };

  const handleCopyRepo = async () => {
    try {
      await navigator.clipboard.writeText(config.repoUrl);
      toast.success('仓库地址已复制', config.repoUrl);
    } catch {
      toast.error('复制失败', '无法访问剪贴板，请检查系统或应用权限。');
    }
  };

  const handleToggleAuto = async (checked: boolean) => {
    setAutoBusy(true);
    try {
      await persistAutoSyncToggle(repo, config, checked);
      await refresh();
      toast.info(checked ? '已开启自动同步' : '已暂停自动同步', checked ? '之后每次数据变更后会延迟几秒自动同步，启动应用时也会自动拉取。' : '仍可随时点击“立即同步”手动同步。');
      if (checked) {
        const outcome = await syncNow(undefined, { quiet: true });
        if (outcome.ok) toast.success('自动同步已生效', outcome.summary ?? '已完成一次同步');
        else toast.error('自动同步尚未成功', outcome.error ?? '请检查网络或安全设置');
      }
    } catch (err) {
      toast.error('保存设置失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setAutoBusy(false);
    }
  };

  const handleDisconnect = async () => {
    const ok = await confirm({
      title: '断开多端同步？',
      description: '断开后，当前设备将删除本地保存的访问令牌、同步口令和同步记录，不再自动同步。本机库存数据与云端仓库中的同步文件都会保留；如需重连，需要重新验证令牌或重新授权，并输入同步口令。',
      confirmText: '确认断开同步',
      tone: 'danger'
    });
    if (!ok) return;
    try {
      // 与同步任务的配置/日志提交共用短互斥锁：要么先清空再取消旧任务，要么旧任务先提交完再清空，
      // 不会出现旧任务在断开后把配置/日志写回、或启动中的新同步读到半清理状态。
      await withSyncTargetBindingLock(async () => {
        await repo.saveSyncConfig(null);
        await repo.clearSyncLogs();
      });
      await refresh();
      toast.success('已断开多端同步', '本机数据已保留，可随时重新连接同一个仓库。');
    } catch (err) {
      toast.error('断开失败', err instanceof Error ? err.message : '请稍后重试');
    }
  };

  const openSecurity = () => setSecOpen(true);

  if (!isConnected) return <SetupWizard />;

  return (
    <div className={styles['sync-connected']}>
      <PageHeader
        eyebrow="MULTI-DEVICE SYNC"
        title="多端同步"
        description="本机与 Git 私有仓库保持双向同步：拉取其它设备的变更、合并流水并推送本机修改。"
        actions={
          <Button icon={<RefreshCw size={16} className={syncing ? 'spin' : ''} />} loading={syncing} onClick={() => void handleSync()}>
            {syncing ? '正在同步…' : '立即同步'}
          </Button>
        }
      />

      {config.lastStatus === 'error' && config.lastError && !syncing && (
        <InlineAlert
          tone="danger"
          icon={<AlertTriangle size={19} />}
          title="上次同步失败"
          actions={
            <>
              <Button variant="secondary" size="sm" icon={<Settings2 size={14} />} onClick={openSecurity}>
                安全设置
              </Button>
              <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={() => void handleSync()}>
                重试同步
              </Button>
            </>
          }
        >
          {config.lastError} {errorHint}
        </InlineAlert>
      )}

        <div className={cn('card', styles['connected-hero'], 'connected-hero', `status-${statusTone}`)}>
        <div className={styles['connected-identity']}>
          <ProviderMark provider={config.provider} size="lg" />
            <div className={cn(styles['connected-repo'], 'connected-repo')}>
            <div className={styles['connected-repo-badges']}>
              <Badge tone="green" dot>已连接</Badge>
              <Badge tone="outline">{providerInfo.name}</Badge>
              <Badge tone={config.encryption ? 'green' : 'amber'}>
                {config.encryption ? <><Lock size={12} /> 端到端加密</> : <><AlertTriangle size={12} /> 明文模式</>}
              </Badge>
            </div>
            <h2>{config.owner} / {config.repo}</h2>
            <div className={styles['connected-repo-sub']}>
              <span>分支 <code>{config.branch || 'main'}</code></span>
              <span>账号 <strong>@{config.accountLogin}</strong></span>
              <a
                href={config.repoUrl}
                target="_blank"
                rel="noreferrer noopener"
                onClick={(event) => handleOpenExternalLink(event, config.repoUrl)}
              >
                在 {providerInfo.host} 打开 <ExternalLink size={13} />
              </a>
              <button type="button" className={styles['copy-inline']} onClick={() => void handleCopyRepo()}>
                <Copy size={13} /> 复制地址
              </button>
            </div>
          </div>
        </div>

        <div className={styles['connected-status']}>
          <div className={styles['sync-status-orb']}>
            {syncing ? <Loader2 size={26} className="spin" /> : statusTone === 'error' ? <AlertTriangle size={26} /> : statusTone === 'success' ? <CheckCircle2 size={26} /> : <Cloud size={26} />}
          </div>
            <div className={cn(styles['sync-status-copy'], 'sync-status-copy')}>
            <strong>{statusTitle}</strong>
            <span>{config.lastSyncAt ? `最近同步：${relativeTime(config.lastSyncAt)} · ${formatDateTime(config.lastSyncAt)}` : '尚未完成首次同步'}</span>
            <p>{config.lastMessage || (syncing ? '正在读取云端并合并双方数据…' : '点击“立即同步”开始第一次同步。')}</p>
          </div>
        </div>

          <div className={cn(styles['connected-controls'], 'connected-controls')}>
          <div className={styles['auto-sync-toggle']}>
            <div>
              <strong>自动同步</strong>
              <small>{config.autoSync ? '数据变化后自动合并（约 8 秒延迟）' : '已暂停，仅在手动点击时同步'}</small>
            </div>
            <Switch checked={config.autoSync} onCheckedChange={(v) => void handleToggleAuto(v)} disabled={autoBusy || syncing} label="自动同步" />
          </div>
          <div className={styles['connected-control-buttons']}>
            <Button variant="secondary" icon={<Settings2 size={15} />} onClick={openSecurity} disabled={syncing}>
              安全设置
            </Button>
            <Button variant="danger-soft" icon={<Trash2 size={15} />} onClick={() => void handleDisconnect()} disabled={syncing}>
              断开同步
            </Button>
          </div>
        </div>
      </div>

      <SyncStatsRow
        activeItemCount={activeItemCount}
        movementCount={movements.length}
        operationCount={operations.length}
        deviceCount={devices.length}
      />

      <div className={styles['sync-grid']}>
        <SyncDevicesCard devices={devices} settings={settings} owner={config.owner} repo={config.repo} />
        <SyncLogsCard logs={syncLogs} />
      </div>

      <SyncInfoGrid />

      <SyncSecurityModal open={secOpen} onOpenChange={setSecOpen} config={config} />
    </div>
  );
}
