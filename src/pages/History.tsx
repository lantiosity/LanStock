import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  FileSpreadsheet,
  FileText,
  Info,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Undo2,
  X
} from 'lucide-react';
import { repo } from '@/db/repository';
import { useApp } from '@/context/AppContext';
import { useConfirm } from '@/context/ConfirmContext';
import { useToast } from '@/context/ToastContext';
import { PageHeader, EmptyState } from '@/components/ui/Misc';
import { Button, buttonClass } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Input, Select } from '@/components/ui/Field';
import {
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownLabel,
  DropdownTrigger
} from '@/components/ui/Dropdown';
import { METHOD_LABELS, KIND_LABELS } from '@/lib/constants';
import { cn } from '@/lib/cn';
import {
  addDays,
  formatDateTime,
  formatMoney,
  formatNumber,
  formatShortDateTime,
  formatUnitPrice,
  localDateKey,
  startOfDay
} from '@/lib/format';
import { buildOperationViews, type OperationView } from '@/lib/selectors';
import { buildActivityExportRows, exportActivity } from '@/lib/exporters';
import { shortCode } from '@/lib/utils';
import type { OperationKind } from '@/types';

type KindFilter = 'all' | OperationKind;
type RangeFilter = 'all' | 'today' | '7d' | '30d';

const KIND_META: Record<OperationKind, { label: string; tone: 'green' | 'amber' | 'blue' | 'purple'; icon: typeof ArrowDownToLine }> = {
  inbound: { label: '入库单', tone: 'green', icon: ArrowDownToLine },
  outbound: { label: '出库单', tone: 'amber', icon: ArrowUpFromLine },
  adjust: { label: '调整单', tone: 'blue', icon: RefreshCw },
  reversal: { label: '冲正单', tone: 'purple', icon: Undo2 }
};

const KIND_TABS: Array<{ id: KindFilter; label: string }> = [
  { id: 'all', label: '全部单据' },
  { id: 'inbound', label: '入库' },
  { id: 'outbound', label: '出库' },
  { id: 'adjust', label: '盘点 / 调整' },
  { id: 'reversal', label: '撤销冲正' }
];

const RANGE_LABELS: Record<RangeFilter, string> = {
  all: '全部时间',
  today: '今天',
  '7d': '近 7 天',
  '30d': '近 30 天'
};

function dateGroupLabel(dateKey: string): string {
  const today = startOfDay();
  const todayKey = localDateKey(today);
  const yesterdayKey = localDateKey(addDays(today, -1));
  const [y, m, d] = dateKey.split('-').map(Number);
  const date = new Date(y, (m || 1) - 1, d || 1);
  const weekday = new Intl.DateTimeFormat('zh-CN', { weekday: 'long' }).format(date);
  const base = `${m}月${d}日`;
  if (dateKey === todayKey) return `今天 · ${base} ${weekday}`;
  if (dateKey === yesterdayKey) return `昨天 · ${base} ${weekday}`;
  if (y !== today.getFullYear()) return `${y}年${base} ${weekday}`;
  return `${base} ${weekday}`;
}

function viewQtyText(view: OperationView): string {
  if (view.operation.kind === 'inbound') return `+${formatNumber(view.totalIn)}`;
  if (view.operation.kind === 'outbound') return `−${formatNumber(view.totalOut)}`;
  if (view.operation.kind === 'adjust') {
    return `${view.netDelta >= 0 ? '+' : '−'}${formatNumber(Math.abs(view.netDelta))}`;
  }
  return `${view.netDelta >= 0 ? '+' : '−'}${formatNumber(Math.abs(view.netDelta))}`;
}

function viewQtyTone(view: OperationView): string {
  if (view.operation.kind === 'outbound') return 'negative';
  if (view.operation.kind === 'inbound') return 'positive';
  return view.netDelta >= 0 ? 'positive' : 'negative';
}

export default function History() {
  const { items, movements, operations, settings, refresh } = useApp();
  const toast = useToast();
  const confirm = useConfirm();
  const [searchParams, setSearchParams] = useSearchParams();
  const focusId = searchParams.get('focus');
  const kindParam = (searchParams.get('kind') ?? 'all') as KindFilter;
  const kind: KindFilter = ['all', 'inbound', 'outbound', 'adjust', 'reversal'].includes(kindParam) ? kindParam : 'all';
  const rangeParam = (searchParams.get('range') ?? 'all') as RangeFilter;
  const range: RangeFilter = ['all', 'today', '7d', '30d'].includes(rangeParam) ? rangeParam : 'all';
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [visibleCount, setVisibleCount] = useState(30);
  const [undoing, setUndoing] = useState<string | null>(null);
  const [exporting, setExporting] = useState<'csv' | 'xlsx' | null>(null);

  const allViews = useMemo(() => buildOperationViews(operations, movements), [operations, movements]);
  const itemMap = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);

  const searchFiltered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const now = startOfDay();
    let cutoff: number | null = null;
    if (range === 'today') cutoff = now.getTime();
    else if (range === '7d') cutoff = addDays(now, -6).getTime();
    else if (range === '30d') cutoff = addDays(now, -29).getTime();
    return allViews.filter((view) => {
      if (cutoff !== null && new Date(view.operation.createdAt).getTime() < cutoff) return false;
      if (!q) return true;
      const op = view.operation;
      const hay = [
        op.title, op.ref, op.project, op.actor, op.note, op.sourceFile ?? '', METHOD_LABELS[op.method] ?? op.method,
        KIND_LABELS[op.kind] ?? op.kind,
        ...view.movements.flatMap((m) => [m.itemLabel, m.itemMeta?.mpn ?? '', m.itemMeta?.lcscCode ?? '', m.itemMeta?.pkg ?? '', m.itemMeta?.location ?? '', m.itemMeta?.batch ?? '', m.note])
      ]
        .join(' ')
        .toLowerCase();
      return q.split(/\s+/).every((word) => hay.includes(word));
    });
  }, [allViews, query, range]);

  const tabCounts = useMemo(() => {
    const counts: Record<KindFilter, number> = { all: searchFiltered.length, inbound: 0, outbound: 0, adjust: 0, reversal: 0 };
    for (const v of searchFiltered) counts[v.operation.kind]++;
    return counts;
  }, [searchFiltered]);

  const filtered = useMemo(
    () => (kind === 'all' ? searchFiltered : searchFiltered.filter((v) => v.operation.kind === kind)),
    [searchFiltered, kind]
  );

  const totals = useMemo(() => {
    let inQty = 0;
    let outQty = 0;
    let net = 0;
    for (const view of filtered) {
      for (const m of view.movements) {
        net += m.delta;
        if (m.isReversal) continue;
        if (m.type === 'in') inQty += m.delta;
        else if (m.type === 'out') outQty += -m.delta;
      }
    }
    return { inQty, outQty, net };
  }, [filtered]);

  // 聚焦的单据（刚完成入库/出库/撤销后）自动展开并滚动到可视区域
  useEffect(() => {
    if (!focusId) return;
    const index = filtered.findIndex((v) => v.operation.id === focusId);
    if (index >= 0) setVisibleCount((n) => Math.max(n, index + 1));
    setExpanded((prev) => {
      if (prev.has(focusId)) return prev;
      const next = new Set(prev);
      next.add(focusId);
      return next;
    });
    const timer = window.setTimeout(() => {
      document.getElementById(`op-${focusId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [focusId, filtered]);

  useEffect(() => {
    if (!focusId && filtered.length > 0 && expanded.size === 0) {
      // 没有聚焦单据时，默认展开最新一笔，便于快速浏览明细
      setExpanded(new Set([filtered[0].operation.id]));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered.length, focusId]);

  useEffect(() => {
    setVisibleCount(30);
  }, [query, kind, range]);

  const visibleViews = filtered.slice(0, visibleCount);
  const groups = useMemo(() => {
    const map = new Map<string, OperationView[]>();
    for (const view of visibleViews) {
      const key = localDateKey(view.operation.createdAt);
      const list = map.get(key);
      if (list) list.push(view);
      else map.set(key, [view]);
    }
    return Array.from(map.entries()).map(([date, views]) => ({ date, views }));
  }, [visibleViews]);

  const hasAnyFilter = kind !== 'all' || range !== 'all' || query.trim() !== '';

  const setParam = (key: string, value: string, defaultValue = 'all', keepFocus = false) => {
    const next = new URLSearchParams(searchParams);
    if (!value || value === defaultValue) next.delete(key);
    else next.set(key, value);
    if (!keepFocus) next.delete('focus');
    setSearchParams(next, { replace: true });
  };

  const resetFilters = () => {
    setQuery('');
    setSearchParams({}, { replace: true });
  };

  const toggleExpanded = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleExport = async (format: 'csv' | 'xlsx') => {
    if (filtered.length === 0) {
      toast.info('当前筛选没有流水可导出');
      return;
    }
    setExporting(format);
    try {
      const allowedMovementIds = new Set(filtered.flatMap((v) => v.movements.map((m) => m.id)));
      const selectedMovements = movements.filter((m) => allowedMovementIds.has(m.id));
      const rows = buildActivityExportRows(operations, selectedMovements, items);
      await exportActivity(format, rows);
      toast.success(`已导出 ${rows.length} 条流水`, `范围：${tabCounts[kind]} 张单据，格式：${format === 'xlsx' ? 'Excel 工作簿' : 'CSV（UTF-8）'}`);
    } catch (err) {
      toast.error('导出失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setExporting(null);
    }
  };

  const handleUndo = async (view: OperationView) => {
    const op = view.operation;
    if (op.id.startsWith('opening-op-') || op.id.startsWith('syncfix-op-')) {
      toast.error('无法撤销', '系统结转或同步冲突校正单据不能撤销；如需调整库存，请使用盘点功能。');
      return;
    }
    const kindLabel = KIND_META[op.kind].label;
    const isCostOnly = view.movements.length > 0 && view.movements.every((m) => m.delta === 0);
    const description =
      isCostOnly
        ? '撤销成本调整单只会恢复调整前的移动均价，不会改变库存数量；如果之后又发生过出入库或调价，将按冲正流水重新计算成本。'
        : op.kind === 'inbound'
        ? '撤销入库单会从当前库存中扣回本单入库的数量。如果这些库存已经被出库或调整消耗，撤销可能因库存不足而失败。撤销后对应的扫码 pdi 会被释放。'
        : op.kind === 'outbound'
          ? '撤销出库单会把本单扣减的数量按原批次加回库存，并按原出库成本重新计算移动加权均价。'
          : '撤销调整单会把库存恢复为调整前的数量。若原调整是盘盈且已被消耗，可能因库存不足而无法撤销。';
    const ok = await confirm({
      title: isCostOnly ? '撤销这张成本调整单？' : `撤销这张${kindLabel}？`,
      description: (
        <span>
          <strong>{op.title}</strong>
          <br />
          {description}
          <br />
          <span className="confirm-sub">系统不会修改或删除原单据，而是追加一张相反的冲正单；原单与冲正单都会保留在流水中。</span>
        </span>
      ),
      confirmText: '确认撤销并生成冲正单',
      tone: 'danger'
    });
    if (!ok) return;
    setUndoing(op.id);
    try {
      const res = await repo.undoOperation(op.id, {
        actor: settings.actorName,
        note: `在流水中撤销原单 ${shortCode(op.id)}：${op.title}`
      });
      await refresh();
      const undoneCostOnly = res.reverseMovements.every((m) => m.delta === 0);
      toast.success(
        '已撤销并生成冲正单',
        undoneCostOnly
          ? `${op.title} · 移动均价已恢复为调整前数值，冲正单 ${shortCode(res.operation.id)} 已写入流水。`
          : `${op.title} · 库存已按原批次回退，冲正单 ${shortCode(res.operation.id)} 已写入流水。`
      );
      const next = new URLSearchParams(searchParams);
      if (kind !== 'all' && kind !== 'reversal') next.delete('kind');
      next.set('focus', res.operation.id);
      setSearchParams(next, { replace: true });
    } catch (err) {
      toast.error('无法撤销', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setUndoing(null);
    }
  };

  return (
    <div className="history-page">
      <PageHeader
        eyebrow="LEDGER"
        title="出入库流水"
        description="每一笔库存变动都有迹可循：按单据查看明细，按范围筛选导出；如操作有误，可追加冲正单恢复库存，原始记录不会被删除。"
        actions={
          <Dropdown>
            <DropdownTrigger>
              <button type="button" className="btn btn-secondary btn-md" disabled={filtered.length === 0 || exporting !== null}>
                <Download size={16} />
                <span className="btn-label">{exporting ? '正在导出…' : '导出当前流水'}</span>
              </button>
            </DropdownTrigger>
            <DropdownContent>
              <DropdownLabel>导出 {filtered.length} 张单据的明细</DropdownLabel>
              <DropdownItem icon={<FileSpreadsheet size={15} />} onSelect={() => void handleExport('xlsx')}>Excel 工作簿（.xlsx）</DropdownItem>
              <DropdownItem icon={<FileText size={15} />} onSelect={() => void handleExport('csv')}>CSV 表格（UTF-8）</DropdownItem>
            </DropdownContent>
          </Dropdown>
        }
      />

      <div className="history-summary">
        <div><span>筛选单据</span><strong>{filtered.length}<small> 张</small></strong></div>
        <div><span>入库数量</span><strong className="positive">+{formatNumber(totals.inQty)}</strong></div>
        <div><span>出库数量</span><strong className="negative">−{formatNumber(totals.outQty)}</strong></div>
        <div><span>流水净变动</span><strong className={totals.net >= 0 ? 'positive' : 'negative'}>{totals.net >= 0 ? '+' : '−'}{formatNumber(Math.abs(totals.net))}<small> 件</small></strong></div>
      </div>

      <div className="history-toolbar card">
        <div className="status-tabs" role="tablist" aria-label="单据类型筛选">
          {KIND_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={kind === tab.id}
              className={cn('status-tab', kind === tab.id && 'is-active')}
              onClick={() => setParam('kind', tab.id)}
            >
              {tab.label}
              <span>{tabCounts[tab.id]}</span>
            </button>
          ))}
        </div>
        <div className="history-filters">
          <div className="filter-search">
            <Search size={16} />
            <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索单据、项目、物料、型号、操作人…" aria-label="搜索流水" />
            {query && (
              <button type="button" className="filter-clear" onClick={() => setQuery('')} aria-label="清空搜索">
                <X size={14} />
              </button>
            )}
          </div>
          <Select aria-label="时间范围" value={range} onChange={(e) => setParam('range', e.target.value)}>
            {Object.entries(RANGE_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </Select>
          {hasAnyFilter && (
            <Button variant="ghost" size="sm" icon={<RotateCcw size={14} />} onClick={resetFilters}>重置</Button>
          )}
        </div>
      </div>

      {allViews.length === 0 ? (
        <div className="card history-empty-card">
          <EmptyState
            icon={<FileText size={30} />}
            title="还没有库存流水"
            description="入库、出库或盘点调整完成后，系统会在这里生成可追溯的单据与流水，支持筛选、导出与撤销冲正。"
            actions={
              <>
                <Link to="/inbound" className={buttonClass('primary', 'md')}>
                  <ArrowDownToLine size={16} /> <span className="btn-label">去入库</span>
                </Link>
                <Link to="/outbound" className={buttonClass('secondary', 'md')}>
                  <ArrowUpFromLine size={16} /> <span className="btn-label">去出库</span>
                </Link>
              </>
            }
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="card history-empty-card">
          <EmptyState
            compact
            icon={<Search size={26} />}
            title="没有符合条件的单据"
            description="可以调整单据类型、时间范围或搜索关键词；撤销原单后，冲正单会显示在“撤销冲正”分类中。"
            actions={<Button variant="secondary" icon={<RotateCcw size={15} />} onClick={resetFilters}>清除全部筛选</Button>}
          />
        </div>
      ) : (
        <div className="history-list">
          {groups.map((group) => (
            <section key={group.date} className="history-group">
              <div className="history-date-head">
                <span className="history-date-label">{dateGroupLabel(group.date)}</span>
                <span className="history-date-count">{group.views.length} 张单据</span>
              </div>
              <div className="history-cards">
                {group.views.map((view) => {
                  const op = view.operation;
                  const meta = KIND_META[op.kind];
                  const Icon = meta.icon;
                  const isOpen = expanded.has(op.id);
                  const isFocus = focusId === op.id;
                  const systemProtected = op.id.startsWith('opening-op-') || op.id.startsWith('syncfix-op-');
                  const canUndo = op.kind !== 'reversal' && !view.reversed && !systemProtected;
                  const previewLabels = view.movements.slice(0, 3);
                  return (
                    <article key={op.id} id={`op-${op.id}`} className={cn('history-card card', isOpen && 'is-open', isFocus && 'is-focused', view.reversed && 'is-reversed')}>
                      <button type="button" className="history-card-head" onClick={() => toggleExpanded(op.id)} aria-expanded={isOpen}>
                        <span className={cn('history-kind-icon', `tone-${meta.tone}`)}><Icon size={19} /></span>
                        <div className="history-card-title">
                          <div className="history-card-title-row">
                            <h3>{op.title}</h3>
                            <Badge tone={meta.tone}>{view.reversed ? '已冲正' : meta.label}</Badge>
                            <Badge tone="outline">{METHOD_LABELS[op.method] ?? op.method}</Badge>
                            {op.kind === 'reversal' && op.reversesOperationId && (
                              <Badge tone="purple">原单 {shortCode(op.reversesOperationId)}</Badge>
                            )}
                            {isFocus && <Badge tone="blue">刚刚更新</Badge>}
                          </div>
                          <div className="history-card-sub">
                            <span>{formatShortDateTime(op.createdAt)}</span>
                            <span>操作人 {op.actor}</span>
                            {op.project && <span>项目 {op.project}</span>}
                            {op.ref && op.ref !== op.project && <span>关联单号 {op.ref}</span>}
                            <span>{view.itemCount} 种物料 · {view.lineCount} 条明细</span>
                          </div>
                          {!isOpen && (
                            <div className="history-card-preview">
                              {previewLabels.map((m) => (
                                <span key={m.id} className="preview-pill">
                                  {m.itemLabel} <strong className={m.delta >= 0 ? 'positive' : 'negative'}>{m.delta >= 0 ? '+' : ''}{formatNumber(m.delta)}</strong>
                                </span>
                              ))}
                              {view.movements.length > 3 && <span className="preview-more">+{view.movements.length - 3} 条</span>}
                            </div>
                          )}
                        </div>
                        <div className="history-card-numbers">
                          <strong className={viewQtyTone(view)}>{viewQtyText(view)}<small> 件</small></strong>
                          <span>{formatMoney(view.amount)}</span>
                        </div>
                        <span className="history-chevron">{isOpen ? <ChevronDown size={18} /> : <ChevronRight size={18} />}</span>
                      </button>

                      {isOpen && (
                        <div className="history-card-body">
                          {view.reversed && (
                            <div className="history-reversed-note">
                              <Info size={15} />
                              <span>此单据已由冲正单 {view.reversedBy ? shortCode(view.reversedBy) : ''} 撤销，库存影响已回退；原单仅作审计保留。</span>
                              {view.reversedBy && (
                                <button
                                  type="button"
                                  className="text-link small"
                                  onClick={() => {
                                    const next = new URLSearchParams(searchParams);
                                    next.delete('kind');
                                    next.set('focus', view.reversedBy!);
                                    setSearchParams(next, { replace: true });
                                  }}
                                >
                                  查看冲正单
                                </button>
                              )}
                            </div>
                          )}
                          <div className="history-lines-wrap">
                            <table className="history-lines">
                              <thead>
                                <tr>
                                  <th>物料</th>
                                  <th>方向</th>
                                  <th className="num">数量变动</th>
                                  <th className="num">单位成本</th>
                                  <th className="num">金额</th>
                                  <th>批次信息与备注</th>
                                </tr>
                              </thead>
                              <tbody>
                                {view.movements.map((m) => {
                                  const item = itemMap.get(m.itemId);
                                  const isCostOnly = m.delta === 0;
                                  const dirLabel = isCostOnly
                                    ? '调价'
                                    : m.isReversal
                                      ? '冲正'
                                      : m.type === 'in'
                                        ? '入库'
                                        : m.type === 'out'
                                          ? '出库'
                                          : '调整';
                                  const dirTone = m.isReversal ? 'purple' : m.type === 'in' ? 'green' : m.type === 'out' ? 'amber' : 'blue';
                                  return (
                                    <tr key={m.id}>
                                      <td>
                                        <div className="history-line-item">
                                          <strong>{m.itemMeta?.mpn || item?.mpn || m.itemLabel}</strong>
                                          <small>
                                            {m.itemMeta?.lcscCode || item?.lcscCode || '无编号'}
                                            {m.itemMeta?.pkg ? ` · ${m.itemMeta.pkg}` : ''}
                                            {' · '}
                                            {m.itemMeta?.location || item?.location || '—'}
                                            {(m.itemMeta?.batch || item?.batch) ? ` / ${m.itemMeta?.batch || item?.batch}` : ''}
                                          </small>
                                        </div>
                                      </td>
                                      <td><Badge tone={dirTone}>{dirLabel}</Badge></td>
                                      <td className={cn('num history-delta', m.delta >= 0 ? 'positive' : 'negative')}>
                                        {isCostOnly ? '—' : `${m.delta >= 0 ? '+' : ''}${formatNumber(m.delta)}`}
                                      </td>
                                      <td className="num">
                                        {formatUnitPrice(m.unitCost)}
                                        {isCostOnly && typeof m.costBefore === 'number' && (
                                          <small className="muted"> 原 {formatUnitPrice(m.costBefore)}</small>
                                        )}
                                      </td>
                                      <td className="num">{isCostOnly ? '—' : formatMoney(Math.abs(m.delta) * m.unitCost)}</td>
                                      <td>
                                        <div className="history-line-note">
                                          {m.note || '—'}
                                          {m.sourceKey && <small className="mono">去重键 {m.sourceKey}</small>}
                                        </div>
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                          <div className="history-card-foot">
                            <div className="history-meta-row">
                              <span>单据编号 <code>{shortCode(op.id)}</code></span>
                              <span>记录时间 {formatDateTime(op.createdAt)}</span>
                              {op.sourceFile && <span>来源文件 {op.sourceFile}</span>}
                              {op.note && <span>备注：{op.note}</span>}
                            </div>
                            <div className="history-card-actions">
                              {canUndo && (
                                <Button
                                  variant="danger-soft"
                                  size="sm"
                                  icon={<Undo2 size={15} />}
                                  loading={undoing === op.id}
                                  onClick={() => void handleUndo(view)}
                                >
                                  撤销此单
                                </Button>
                              )}
                              {view.reversed && (
                                <span className="history-action-note"><CheckCircle2 size={15} /> 已冲正，无需重复撤销</span>
                              )}
                              {op.kind === 'reversal' && (
                                <span className="history-action-note"><ShieldAlert size={15} /> 冲正单不可再次撤销</span>
                              )}
                              {systemProtected && !view.reversed && (
                                <span className="history-action-note"><ShieldAlert size={15} /> 系统结转或同步校正单不可撤销</span>
                              )}
                            </div>
                          </div>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </section>
          ))}

          {filtered.length > visibleCount && (
            <div className="history-load-more">
              <Button variant="secondary" onClick={() => setVisibleCount((n) => n + 30)}>
                加载更多单据（还有 {filtered.length - visibleCount} 张）
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
