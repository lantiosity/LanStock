import styles from './sync-center.module.css';
import { useMemo } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  History,
  Info,
  Lock,
  Monitor,
  ShieldCheck,
  Smartphone
} from 'lucide-react';
import type { AppSettings, DeviceInfo, SyncLogEntry } from '@/types';
import { SectionHeading } from '@/components/ui/Misc';
import { Badge } from '@/components/ui/Badge';
import { cn } from '@/lib/cn';
import { formatDateTime, formatNumber, relativeTime } from '@/lib/format';

/** 已连接状态总览：统计摘要。 */
export function SyncStatsRow({
  activeItemCount,
  movementCount,
  operationCount,
  deviceCount
}: {
  activeItemCount: number;
  movementCount: number;
  operationCount: number;
  deviceCount: number;
}) {
  return (
    <div className={styles['sync-stat-row']}>
      <div className={cn('card', styles['sync-stat'])}><span>本机在库物料</span><strong>{formatNumber(activeItemCount)}<small> 条</small></strong></div>
      <div className={cn('card', styles['sync-stat'])}><span>本机流水</span><strong>{formatNumber(movementCount)}<small> 条</small></strong></div>
      <div className={cn('card', styles['sync-stat'])}><span>本机单据</span><strong>{formatNumber(operationCount)}<small> 张</small></strong></div>
      <div className={cn('card', styles['sync-stat'])}><span>已发现同步设备</span><strong>{formatNumber(deviceCount)}<small> 台</small></strong></div>
    </div>
  );
}

/** 已连接状态总览：同步设备面板（本机置顶，其余按最近心跳排序）。 */
export function SyncDevicesCard({
  devices,
  settings,
  owner,
  repo
}: {
  devices: DeviceInfo[];
  settings: AppSettings;
  owner: string;
  repo: string;
}) {
  const sortedDevices = useMemo(
    () =>
      devices.slice().sort((a, b) => {
        if (a.id === settings.deviceId) return -1;
        if (b.id === settings.deviceId) return 1;
        return b.lastSeenAt.localeCompare(a.lastSeenAt);
      }),
    [devices, settings.deviceId]
  );

  return (
    <div className={cn('card', styles['sync-devices-card'])}>
      <SectionHeading
        title="同步设备"
        description="每台设备在同步时更新自己的心跳时间。设备名称可在“设置”中修改。"
        actions={<Badge tone="neutral">{devices.length} 台</Badge>}
      />
      <div className={styles['device-list']}>
        {sortedDevices.map((device) => {
          const isCurrent = device.id === settings.deviceId;
          const mobile = /手机|iPhone|Android|iPad|Mobile/i.test(device.name);
          return (
            <div key={device.id} className={cn(styles['device-row'], 'device-row', isCurrent && 'is-current')}>
              <span className={styles['device-icon']}>{mobile ? <Smartphone size={19} /> : <Monitor size={19} />}</span>
              <div className={styles['device-main']}>
                <strong>
                  {isCurrent ? settings.deviceName : device.name}
                  {isCurrent && <Badge tone="green">本机</Badge>}
                </strong>
                <span>设备标识 · {device.id.slice(0, 8)}…</span>
              </div>
              <div className={styles['device-seen']} title={formatDateTime(device.lastSeenAt)}>
                <Clock size={14} />
                <span>{isCurrent ? '当前在线' : relativeTime(device.lastSeenAt)}</span>
              </div>
            </div>
          );
        })}
        {sortedDevices.length <= 1 && (
          <div className={styles['device-empty-hint']}>
            <Smartphone size={17} />
            <span>还没有其他设备加入。在手机、平板或另一台电脑上打开 LanStock（或安装 Windows / Linux / Android 独立软件），绑定同一仓库并输入相同口令，完成一次同步后就会出现在这里。</span>
          </div>
        )}
      </div>
      <div className={styles['device-add-hint']}>
        <Info size={15} />
        <div>
          <strong>如何添加一台新设备？</strong>
          <span>在新设备打开 LanStock（或安装 Windows / Linux / Android 独立软件）→ 多端同步 → 使用同一 Git 账号授权登录或验证访问令牌 → 选择“绑定已有仓库”并填写 <code>{owner}/{repo}</code> → 输入相同同步口令 → 首次同步拉取全部数据。</span>
        </div>
      </div>
    </div>
  );
}

/** 已连接状态总览：最近同步记录面板。 */
export function SyncLogsCard({ logs }: { logs: SyncLogEntry[] }) {
  return (
    <div className={cn('card', styles['sync-logs-card'])}>
      <SectionHeading
        title="同步记录"
        description="最近 30 次同步结果（仅保存在本机）"
        actions={<Badge tone="neutral"><History size={12} /> {logs.length} 条</Badge>}
      />
      {logs.length === 0 ? (
        <div className="mini-empty">还没有同步记录。点击“立即同步”或等待自动同步后，这里会记录每次同步的结果。</div>
      ) : (
        <div className={styles['sync-log-list']}>
          {logs.map((log) => (
                <div key={log.id} className={cn(styles['sync-log-row'], 'sync-log-row', `is-${log.status}`)}>
              <span className={styles['sync-log-icon']}>
                {log.status === 'success' ? <CheckCircle2 size={17} /> : <AlertTriangle size={17} />}
              </span>
              <div className={styles['sync-log-main']}>
                <div>
                  <strong>{log.direction}</strong>
                  {log.stats && (
                    <>
                      {log.stats.itemsAdded > 0 && <Badge tone="green">+{log.stats.itemsAdded} 物料</Badge>}
                      {log.stats.itemsUpdated > 0 && <Badge tone="blue">{log.stats.itemsUpdated} 更新</Badge>}
                      {log.stats.movementsAdded > 0 && <Badge tone="outline">{log.stats.movementsAdded} 流水</Badge>}
                      {log.stats.operationsAdded > 0 && <Badge tone="outline">{log.stats.operationsAdded} 单据</Badge>}
                    </>
                  )}
                </div>
                <p>{log.message}</p>
                <span>{formatDateTime(log.at)} · {relativeTime(log.at)}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 已连接状态总览：同步机制与安全说明。 */
export function SyncInfoGrid() {
  return (
    <div className={styles['sync-info-grid']}>
      <div className={cn('card', styles['sync-info-tile'], 'sync-info-tile')}>
        <span className={styles['sync-info-icon']}><ShieldCheck size={20} /></span>
        <h3>流水并集，不丢操作</h3>
        <p>每笔入库、出库、盘点与撤销都是追加式记录。多台设备即使同时离线操作，再次同步时也会把流水合并，再由流水重新计算库存与成本。</p>
      </div>
      <div className={cn('card', styles['sync-info-tile'], 'sync-info-tile')}>
        <span className={cn(styles['sync-info-icon'], 'amber')}><AlertTriangle size={20} /></span>
        <h3>并发超卖会自动校正</h3>
        <p>如果多台设备离线把同一批库存出超，合并后系统会追加一张“同步冲突校正”调整单补足差额并保留说明，库存不会变成负数。</p>
      </div>
      <div className={cn('card', styles['sync-info-tile'], 'sync-info-tile')}>
        <span className={cn(styles['sync-info-icon'], 'blue')}><Lock size={20} /></span>
        <h3>仓库里只有密文</h3>
        <p>启用端到端加密时，仓库中只有 <code>{'lanstock-sync.json'}</code>，内容为 AES-256-GCM 密文；令牌与同步口令都不会进入仓库。</p>
      </div>
    </div>
  );
}
