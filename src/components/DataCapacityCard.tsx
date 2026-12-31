import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, CheckCircle2, Gauge, Info, TriangleAlert } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import {
  assessDataCapacity,
  type DataCapacityMetricKey,
  type DataCapacityTransport,
  type DataScaleLevel
} from '@/lib/capacity';
import { cn } from '@/lib/cn';
import { formatNumber } from '@/lib/format';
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
 * 设置 → 演示数据与本机数据中的容量诊断：
 * 以当前工作区数据估算未加密快照大小与当前同步方式下的上传请求大小，
 * 并在接近经验建议规模或 25 MiB 请求体硬上限时给出提示。
 */
export function DataCapacityCard() {
  const { items, movements, operations, devices, itemAliases, syncConfig, serverStorage } = useApp();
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

  return (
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
          {report.level === 'ok' ? <CheckCircle2 size={15} /> : <TriangleAlert size={15} />}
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
            单次同步/保存经过的 JSON 请求体上限为 {formatBytes(report.uploadLimitBytes)}；Git 加密信封与 Base64 封装会额外放大体积。当前版本不支持历史流水的期初结转或快照压缩，请以完整备份保存长期历史。
          </span>
        </li>
        <li>
          <Gauge size={14} />
          <span>
            Git 主图以每张独立文件提交，且至少间隔约 1.5 秒；大批量导入后的首次主图同步会明显慢于文本同步。未加密快照大小不包含本机主图缓存与同步令牌/口令。
          </span>
        </li>
      </ul>

      <div className={styles.foot}>
        <span>估算仅用于当前设备的容量规划；完整备份与长期历史请前往数据中心。</span>
        <Link to="/data" className={styles.link}>
          前往数据中心 <ArrowRight size={14} />
        </Link>
      </div>
    </section>
  );
}
