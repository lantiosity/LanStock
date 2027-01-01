import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, CheckCircle2, Gauge, History, Info, TriangleAlert } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { useToast } from '@/context/ToastContext';
import { repo } from '@/db/repository';
import { syncDataContentSignature } from '@/lib/sync/engine';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Field, Select } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import {
  backupFileName,
  buildLocalBackupPayload,
  downloadJsonFile
} from '@/lib/exporters';
import {
  assessDataCapacity,
  type DataCapacityMetricKey,
  type DataCapacityTransport,
  type DataScaleLevel
} from '@/lib/capacity';
import { cn } from '@/lib/cn';
import { formatDateTime, formatNumber } from '@/lib/format';
import styles from './DataCapacityCard.module.css';

const LEVEL_META: Record<DataScaleLevel, { label: string; tone: BadgeTone; toneClass: string }> = {
  ok: { label: '建议范围内', tone: 'green', toneClass: 'tone-ok' },
  near: { label: '接近建议上限', tone: 'amber', toneClass: 'tone-warn' },
  over: { label: '超出建议规模', tone: 'amber', toneClass: 'tone-warn' },
  'near-limit': { label: '接近同步上限', tone: 'red', toneClass: 'tone-danger' },
  'over-limit': { label: '超过同步上限', tone: 'red', toneClass: 'tone-danger' }
};

const TRANSPORT_LABEL: Record<DataCapacityTransport, string> = {
  local: '尚未连接同步；若启用加密 Git 同步',
  'git-encrypted': 'Git 加密同步',
  'git-plain': 'Git 明文同步',
  team: '团队服务器存储'
};

const METRIC_ROWS: Array<{ key: DataCapacityMetricKey; label: string }> = [
  { key: 'items', label: '物料条目' },
  { key: 'movements', label: '流水' },
  { key: 'operations', label: '单据' },
  { key: 'upload', label: '同步上传请求' }
];

const RETENTION_OPTIONS = [
  { value: '30', label: '保留最近 30 天' },
  { value: '90', label: '保留最近 90 天' },
  { value: '180', label: '保留最近 180 天' },
  { value: '365', label: '保留最近 1 年' },
  { value: '0', label: '结转全部现有流水' }
] as const;

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mib = bytes / (1024 * 1024);
    return `${mib.toFixed(mib >= 10 ? 1 : 2)} MiB`;
  }
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function limitText(key: DataCapacityMetricKey, limit: number): string {
  if (key === 'upload') return `建议 ≤ ${formatBytes(limit)}`;
  return `建议 ≤ ${formatNumber(limit)}`;
}

function valueText(key: DataCapacityMetricKey, value: number): string {
  return key === 'upload' ? formatBytes(value) : formatNumber(value);
}

function levelMessage(level: DataScaleLevel, rawBytes: number, uploadBytes: number, hardLimit: number): string {
  if (level === 'over-limit') {
    return `当前估算上传请求约 ${formatBytes(uploadBytes)}，已达到或超过 ${formatBytes(hardLimit)} 的单次 JSON 请求体硬上限，同步或保存可能会被拒绝。请立即导出完整备份，并评估拆分工作区或新建同步仓库。`;
  }
  if (level === 'near-limit') {
    return `当前估算上传请求约 ${formatBytes(uploadBytes)}，已接近 ${formatBytes(hardLimit)} 的单次 JSON 请求体硬上限。请尽快导出完整备份，并避免历史流水继续快速增长。`;
  }
  if (level === 'over') {
    return `数据量或上传体积已超出建议规模（未加密快照约 ${formatBytes(rawBytes)}，上传估算约 ${formatBytes(uploadBytes)}）。当前仍可继续使用，但全量刷新、加载与同步耗时会上升；建议先导出完整备份，并按容量建议控制规模。`;
  }
  if (level === 'near') {
    return `数据量或上传体积正在接近建议规模（未加密快照约 ${formatBytes(rawBytes)}，上传估算约 ${formatBytes(uploadBytes)}）。建议关注增长趋势并定期导出完整备份。`;
  }
  return '';
}

/**
 * 设置 → 演示数据与本机数据中的容量诊断与历史流水压缩入口：
 * 以当前工作区数据估算未加密快照大小与当前同步方式下的上传请求大小，
 * 并在接近经验建议规模或 25 MiB 请求体硬上限时给出提示。
 */
export function DataCapacityCard() {
  const {
    items,
    movements,
    operations,
    devices,
    itemAliases,
    syncConfig,
    serverStorage,
    settings,
    historyCompaction,
    refresh
  } = useApp();
  const toast = useToast();
  const [compactionOpen, setCompactionOpen] = useState(false);
  const [retentionDays, setRetentionDays] = useState('30');
  const [compacting, setCompacting] = useState(false);
  const [compactionError, setCompactionError] = useState('');
  const report = useMemo(
    () =>
      assessDataCapacity({
        items,
        movements,
        operations,
        devices,
        itemAliases,
        syncConfig,
        serverStorage
      }),
    [items, movements, operations, devices, itemAliases, syncConfig, serverStorage]
  );
  const meta = LEVEL_META[report.level];
  const message = levelMessage(report.level, report.rawSnapshotBytes, report.uploadBytes, report.uploadLimitBytes);
  const hasDemo = items.some((item) => item.isDemo) || movements.some((item) => item.isDemo) || operations.some((item) => item.isDemo);
  const teamMode = Boolean(serverStorage?.enabled);
  const retentionMs = Number(retentionDays) * 24 * 60 * 60 * 1000;
  const cutoffPreview = new Date(Date.now() - retentionMs).toISOString();

  const handleCompact = async () => {
    setCompacting(true);
    setCompactionError('');
    try {
      // 固定备份对应的结转时间与数据基线：先短暂加锁取得一致快照，导出成功后仅在
      // 本机业务内容仍与该快照完全一致时执行压缩；期间有同步/写入则取消并提示重试，绝不压平未入备份的流水。
      const cutoffAt = new Date(Date.now() - retentionMs).toISOString();
      const snapshot = await repo.runExclusive(() => repo.loadSyncData());
      const expectedSnapshotSignature = syncDataContentSignature(snapshot);
      await downloadJsonFile(buildLocalBackupPayload(snapshot, settings.workspaceName), backupFileName());
      const result = await repo.compactHistory({
        cutoffAt,
        actor: settings.actorName,
        expectedSnapshotSignature
      });
      await refresh();
      setCompactionOpen(false);
      toast.success(
        '历史流水已结转',
        `已压缩 ${result.compactedMovements} 条流水为 ${result.openingMovements} 条期初余额，移除 ${result.removedOperations} 张旧单据；压缩前完整备份已导出。`
      );
    } catch (err) {
      setCompactionError(err instanceof Error ? err.message : '历史流水压缩失败，请稍后重试');
    } finally {
      setCompacting(false);
    }
  };

  return (
    <>
      <section className={cn('card', styles.card, styles[meta.toneClass])} aria-labelledby="data-capacity-title">
        <div className={styles.head}>
          <div>
            <span className={styles.eyebrow}><Gauge size={14} /> CAPACITY CHECK</span>
            <h3 id="data-capacity-title">数据规模评估</h3>
            <p>查看当前数据量、同步快照大小与上传余量，在长期积累流水前留出边界余量。</p>
          </div>
          <Badge tone={meta.tone} dot>{meta.label}</Badge>
        </div>

        <div className={styles.metrics}>
          {METRIC_ROWS.map(({ key, label }) => {
            const metric = report.metrics[key];
            const percent = Math.min(100, Math.round(metric.ratio * 100));
            return (
              <div key={key} className={cn(styles.metric, metric.exceeded && styles.exceeded)}>
                <div className={styles.metricHead}>
                  <span>{label}</span>
                  <strong>{valueText(key, metric.value)}</strong>
                </div>
                <div className={styles.bar} aria-hidden="true">
                  <span className={styles.barFill} style={{ width: `${percent}%` }} />
                </div>
                <span className={styles.metricLimit}>
                  {limitText(key, metric.limit)} · 已用 {Math.round(metric.ratio * 100)}%
                </span>
              </div>
            );
          })}
        </div>

        <div className={styles.summary}>
          <Info size={14} />
          <span>
            未加密同步快照约 <strong>{formatBytes(report.rawSnapshotBytes)}</strong>；{TRANSPORT_LABEL[report.transport]}上传请求估算约{' '}
            <strong>{formatBytes(report.uploadBytes)}</strong>（硬上限 {formatBytes(report.uploadLimitBytes)}，已用{' '}
            {Math.round(report.uploadHardRatio * 100)}%）。
          </span>
        </div>

        {message && (
          <div className={styles.notice} role="status">
            <TriangleAlert size={15} />
            <span>{message}</span>
          </div>
        )}

        <ul className={styles.notes}>
          <li>
            <CheckCircle2 size={14} />
            <span>
              经验建议规模：物料条目 ≤ {formatNumber(report.recommendations.items)}、流水 ≤{' '}
              {formatNumber(report.recommendations.movements)}、单据 ≤ {formatNumber(report.recommendations.operations)}，
              且同步上传请求估算 ≤ {formatBytes(report.recommendations.uploadBytes)}。这些是容量预警阈值，不是代码硬限制；超出后仍可继续使用，但每次写入的全量加载、签名与同步耗时会增加。
            </span>
          </li>
          <li>
            <TriangleAlert size={14} />
            <span>
              单次同步/保存经过的 JSON 请求体上限为 {formatBytes(report.uploadLimitBytes)}；Git 加密信封与 Base64 封装会额外放大体积。可在下方手动将历史流水压缩为期初结转；压缩不会自动执行，也不会删除已导出的完整备份。
            </span>
          </li>
          <li>
            <Gauge size={14} />
            <span>
              GitHub / GitLab 主图按批次一次提交多张（每批最多 20 张，并受请求体预算限制），Gitee 仍逐张提交且至少间隔约 1.5 秒。未加密快照大小不包含本机主图缓存与同步令牌/口令。
            </span>
          </li>
        </ul>

        <div className={styles.foot}>
          <div className={styles.compactionStatus}>
            {teamMode
              ? '团队服务器模式下禁用本机历史流水压缩；请先在「团队服务器」页退出后再操作。'
              : historyCompaction
              ? `上次期初结转：${formatDateTime(historyCompaction.cutoffAt)} 之前的流水，压缩于 ${formatDateTime(historyCompaction.compactedAt)}。`
              : hasDemo
                ? '检测到演示数据，请先清除演示数据后再压缩历史流水。'
                : '尚未执行历史流水期初结转。'}
          </div>
          <div className={styles.actions}>
            <Button
              variant="secondary"
              size="sm"
              icon={<History size={15} />}
              disabled={teamMode || hasDemo || movements.length === 0 || compacting}
              onClick={() => {
                setCompactionError('');
                setCompactionOpen(true);
              }}
            >
              压缩历史流水…
            </Button>
            <Link to="/data" className={styles.link}>
              前往数据中心 <ArrowRight size={14} />
            </Link>
          </div>
        </div>
      </section>

      <Modal
        open={compactionOpen}
        onOpenChange={(open) => {
          if (!compacting) setCompactionOpen(open);
        }}
        size="md"
        eyebrow="历史流水 · 期初结转"
        title="压缩历史流水"
        description="将较早的流水合并为每个物料的期初余额，减少活动流水、单据与同步快照体积。操作前会先下载当前完整备份。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setCompactionOpen(false)} disabled={compacting}>
              取消
            </Button>
            <Button loading={compacting} icon={<History size={16} />} onClick={() => void handleCompact()}>
              导出完整备份并压缩
            </Button>
          </>
        }
      >
        <div className={styles.modalBody}>
          <Field label="结转范围" htmlFor="compaction-retention">
            <Select
              id="compaction-retention"
              value={retentionDays}
              onChange={(event) => setRetentionDays(event.target.value)}
              disabled={compacting}
            >
              {RETENTION_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </Select>
          </Field>
          <div className={styles.cutoffPreview}>
            将结转 <strong>{formatDateTime(cutoffPreview)}</strong> 之前的流水；此后的流水与期初余额继续按原规则保留和同步。
          </div>
          {compactionError && (
            <div className={cn(styles.notice, styles.modalError)} role="alert">
              <TriangleAlert size={15} />
              <span>{compactionError}</span>
            </div>
          )}
          <ul className={styles.modalNotes}>
            <li>
              <CheckCircle2 size={14} />
              <span>压缩前的完整明细会先导出为备份文件；压缩后活动账本仅保留期初结转与未结转流水，旧单据从活动账本移除。</span>
            </li>
            <li>
              <TriangleAlert size={14} />
              <span>涉及跨结转时间点的撤销/冲正、同一单据跨时间点或存在演示数据时会被拒绝，不会修改任何数据。跨设备同步前请先让所有设备完成同步并升级到支持期初结转的版本；两台设备独立压缩会导致合并被拒绝。</span>
            </li>
            <li>
              <Info size={14} />
              <span>压缩不会自动执行，也不会修改同步口令；如需恢复完整历史，请使用刚导出的完整备份（恢复会替换当前活动数据）。</span>
            </li>
          </ul>
        </div>
      </Modal>
    </>
  );
}
