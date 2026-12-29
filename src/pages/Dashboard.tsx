import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowDownToLine,
  ArrowRight,
  ArrowUpFromLine,
  Boxes,
  CalendarDays,
  ChevronRight,
  CloudCog,
  DatabaseBackup,
  History,
  PackageSearch,
  RefreshCw,
  RotateCcw,
  ScanLine,
  Server,
  ShieldCheck,
  Sparkles,
  Undo2,
  Wallet
} from 'lucide-react';
import { repo } from '@/db/repository';
import { seedDemoData } from '@/db/demo';
import { useApp } from '@/context/AppContext';
import { useConfirm } from '@/context/ConfirmContext';
import { useToast } from '@/context/ToastContext';
import { cn } from '@/lib/cn';
import {
  formatCompactMoney,
  formatMoney,
  formatNumber,
  formatShortDateTime,
  formatUnitPrice,
  greeting,
  relativeTime
} from '@/lib/format';
import { itemStockState } from '@/lib/inventory';
import { METHOD_LABELS } from '@/lib/constants';
import {
  activeItemsOf,
  buildOperationViews,
  categoryColor,
  categoryStats,
  dailyFlow,
  inventoryTotals,
  restockItemsOf,
  todayFlow,
  type DailyFlow,
  type OperationView
} from '@/lib/selectors';
import { Badge } from '@/components/ui/Badge';
import { Button, buttonClass } from '@/components/ui/Button';
import { InlineAlert, SectionHeading } from '@/components/ui/Misc';
import { ItemGlyph } from '@/components/ui/ItemGlyph';
import { StockStatusBadge } from '@/components/ui/StockStatusBadge';

function longDate(date = new Date()): string {
  return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' }).format(date);
}

function operationIcon(op: OperationView) {
  if (op.operation.kind === 'reversal') return <Undo2 size={16} />;
  if (op.operation.kind === 'inbound') return <ArrowDownToLine size={16} />;
  if (op.operation.kind === 'outbound') return <ArrowUpFromLine size={16} />;
  return <RefreshCw size={16} />;
}

function operationTone(op: OperationView): string {
  if (op.operation.kind === 'reversal') return 'purple';
  if (op.operation.kind === 'inbound') return 'green';
  if (op.operation.kind === 'outbound') return 'amber';
  return 'blue';
}

function operationQtyText(op: OperationView): string {
  if (op.operation.kind === 'inbound') return `+${formatNumber(op.totalIn)}`;
  if (op.operation.kind === 'outbound') return `-${formatNumber(op.totalOut)}`;
  if (op.operation.kind === 'reversal') {
    const net = op.netDelta;
    return `${net >= 0 ? '+' : '−'}${formatNumber(Math.abs(net))}`;
  }
  return `${op.netDelta >= 0 ? '+' : '−'}${formatNumber(Math.abs(op.netDelta))}`;
}

function FlowChart({ data }: { data: DailyFlow[] }) {
  const W = 760;
  const H = 246;
  const left = 46;
  const right = 14;
  const top = 18;
  const bottom = 34;
  const innerW = W - left - right;
  const innerH = H - top - bottom;
  const rawMax = Math.max(4, ...data.map((d) => Math.max(d.inQty, d.outQty)));
  const magnitude = Math.pow(10, Math.max(0, Math.floor(Math.log10(rawMax)) - 1));
  const niceMax = Math.ceil(rawMax / (magnitude * 5)) * magnitude * 5;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => Math.round(niceMax * t));
  const groupW = innerW / Math.max(1, data.length);
  const barW = Math.max(4, Math.min(13, groupW * 0.26));
  const y = (value: number) => top + innerH - (value / niceMax) * innerH;

  return (
    <div className="flow-chart-wrap">
      <svg
        className="flow-chart"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label="近 14 天每日入库与出库数量柱状图"
      >
        {ticks.map((tick) => (
          <g key={tick}>
            <line x1={left} x2={W - right} y1={y(tick)} y2={y(tick)} className="chart-grid" />
            <text x={left - 10} y={y(tick) + 4} textAnchor="end" className="chart-axis-label">
              {tick >= 1000 ? `${(tick / 1000).toFixed(tick % 1000 === 0 ? 0 : 1)}k` : tick}
            </text>
          </g>
        ))}
        {data.map((d, i) => {
          const cx = left + groupW * i + groupW / 2;
          const showLabel = i % 2 === 0 || i === data.length - 1;
          return (
            <g key={d.key}>
              <rect
                x={left + groupW * i + 2}
                y={top}
                width={Math.max(0, groupW - 4)}
                height={innerH}
                rx={8}
                className="chart-hover-band"
              />
              {d.inQty > 0 && (
                <rect
                  x={cx - barW - 1.5}
                  y={y(d.inQty)}
                  width={barW}
                  height={Math.max(2, top + innerH - y(d.inQty))}
                  rx={Math.min(4, barW / 2)}
                  className="chart-bar chart-bar-in"
                >
                  <title>{`${d.fullLabel} 入库 ${formatNumber(d.inQty)} 件`}</title>
                </rect>
              )}
              {d.outQty > 0 && (
                <rect
                  x={cx + 1.5}
                  y={y(d.outQty)}
                  width={barW}
                  height={Math.max(2, top + innerH - y(d.outQty))}
                  rx={Math.min(4, barW / 2)}
                  className="chart-bar chart-bar-out"
                >
                  <title>{`${d.fullLabel} 出库 ${formatNumber(d.outQty)} 件`}</title>
                </rect>
              )}
              {d.inQty === 0 && d.outQty === 0 && (
                <circle cx={cx} cy={top + innerH} r={1.7} className="chart-zero-dot" />
              )}
              {showLabel && (
                <text x={cx} y={H - 11} textAnchor="middle" className="chart-axis-label">
                  {d.label}
                </text>
              )}
            </g>
          );
        })}
        <line x1={left} x2={W - right} y1={top + innerH} y2={top + innerH} className="chart-baseline" />
      </svg>
    </div>
  );
}

function EmptyDashboard({ onSeed, seeding, serverMode }: { onSeed: () => void; seeding: boolean; serverMode: boolean }) {
  const navigate = useNavigate();
  return (
    <div className="dashboard empty-dashboard">
      <section className="empty-hero">
        <div className="empty-hero-copy">
          <div className="eyebrow light"><span className="eyebrow-dot" /> LanStock</div>
          <h1>把每一颗元件，<br />放在看得见的地方。</h1>
          <p>
            {serverMode
              ? '当前团队服务器上还没有库存数据。开始入库后，团队成员共享同一套库存；本地数据被清除后也可以从服务器重新载入。'
              : '从立创订单、包装二维码到 BOM 配料，一套为电子工程师打造的本地优先库存工作台。数据保存在当前设备，通过 Git 私有仓库在 Windows、Linux、Android 与 Web 之间端到端加密同步。'}
          </p>
          <div className="empty-hero-actions">
            {serverMode ? (
              <Link to="/storage" className={buttonClass('accent', 'lg')}>
                <Server size={17} />
                <span className="btn-label">查看团队服务器</span>
              </Link>
            ) : (
              <Button variant="accent" size="lg" icon={<Sparkles size={17} />} loading={seeding} onClick={onSeed}>
                载入演示数据，先逛一圈
              </Button>
            )}
            <Button variant="hero-ghost" size="lg" icon={<ArrowDownToLine size={17} />} onClick={() => navigate('/inbound/manual')}>
              {serverMode ? '录入第一个团队物料' : '录入第一个物料'}
            </Button>
          </div>
          <div className="empty-hero-points">
            <span><ShieldCheck size={15} /> {serverMode ? '团队服务器存储' : '本地优先存储'}</span>
            <span><CloudCog size={15} /> {serverMode ? '本地清除后可恢复' : '多端加密同步'}</span>
            <span><DatabaseBackup size={15} /> CSV / Excel / JSON</span>
          </div>
        </div>
        <div className="empty-hero-art" aria-hidden="true">
          <div className="art-orbit orbit-1" />
          <div className="art-orbit orbit-2" />
          <div className="art-stack stack-back"><ItemGlyph category="电容" size="lg" /></div>
          <div className="art-stack stack-mid"><ItemGlyph category="连接器" size="lg" /></div>
          <div className="art-stack stack-front">
            <ItemGlyph category="集成电路" size="xl" />
            <div>
              <strong>STM32F103C8T6</strong>
              <span>LQFP-48 · 12 件 · A-01</span>
            </div>
          </div>
          <div className="art-tag tag-in"><ArrowDownToLine size={14} /> 扫码入库 +20</div>
          <div className="art-tag tag-out"><ArrowUpFromLine size={14} /> BOM 出库 −16</div>
          <div className="art-badge"><Sparkles size={15} /> 今日库存已同步</div>
        </div>
      </section>

      <section className="empty-steps">
        <div className="empty-step">
          <span className="step-num">01</span>
          <h3>把库存建起来</h3>
          <p>导入立创订单 CSV / Excel，或直接搜索立创商城、扫描包装二维码入库。</p>
          <Link to="/inbound" className="text-link">查看四种入库方式 <ArrowRight size={14} /></Link>
        </div>
        <div className="empty-step">
          <span className="step-num">02</span>
          <h3>把料领出去</h3>
          <p>BOM 配料自动匹配多批次库存与缺料，支持手动、扫码、批量出库与撤销。</p>
          <Link to="/outbound" className="text-link">查看出库工作流 <ArrowRight size={14} /></Link>
        </div>
        <div className="empty-step">
          <span className="step-num">03</span>
          <h3>{serverMode ? '让团队共享库存' : '让每台设备同步'}</h3>
          <p>
            {serverMode
              ? '库存集中保存在团队服务器上，成员连接同一台服务器即可共享；清除本机数据不会影响服务器上的库存。'
              : '登录 GitHub / Gitee / GitLab，在专用私有仓库中合并流水与物料信息。'}
          </p>
          <Link to={serverMode ? '/storage' : '/sync'} className="text-link">
            {serverMode ? '管理团队服务器' : '配置多端同步'} <ArrowRight size={14} />
          </Link>
        </div>
      </section>
    </div>
  );
}

export default function Dashboard() {
  const { items, movements, operations, settings, serverStorage, refresh } = useApp();
  const toast = useToast();
  const confirm = useConfirm();
  const [seeding, setSeeding] = useState(false);

  const active = useMemo(() => activeItemsOf(items), [items]);
  const totals = useMemo(() => inventoryTotals(items), [items]);
  const flow = useMemo(() => todayFlow(movements), [movements]);
  const daily = useMemo(() => dailyFlow(movements, 14), [movements]);
  const restock = useMemo(() => restockItemsOf(items), [items]);
  const cats = useMemo(() => categoryStats(items), [items]);
  const opViews = useMemo(() => buildOperationViews(operations, movements), [operations, movements]);
  const demoCount = items.filter((i) => i.isDemo).length;
  const hasData = active.length > 0 || items.length > 0;
  const serverMode = Boolean(serverStorage?.enabled);

  const handleSeed = async () => {
    if (serverMode) {
      toast.warning('团队服务器模式下不可载入演示数据', '请先在「设置」中清除演示数据或退出团队服务器模式。');
      return;
    }
    setSeeding(true);
    try {
      const res = await seedDemoData(repo);
      await refresh();
      toast.success('演示数据已就绪', `已生成 ${res.items} 个库存条目、${res.operations} 张示例单据，可随时一键清除。`);
    } catch (err) {
      toast.error('载入演示数据失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setSeeding(false);
    }
  };

  const handleClearDemo = async () => {
    if (serverMode) {
      toast.warning('团队服务器模式下不可在本机清除演示数据', '请先退出团队服务器模式后再清除。');
      return;
    }
    const ok = await confirm({
      title: '清除全部演示数据？',
      description: '将删除所有带演示标记的库存条目、流水和单据，你自己录入的真实数据不会受影响。已同步到云端时，下次同步会被其他设备再次合并回来。',
      confirmText: '清除演示数据',
      tone: 'danger'
    });
    if (!ok) return;
    try {
      const res = await repo.clearDemoData();
      await refresh();
      toast.success('演示数据已清除', `已移除 ${res.items} 个条目、${res.movements} 条流水。`);
    } catch (err) {
      toast.error('清除失败', err instanceof Error ? err.message : '请稍后重试');
    }
  };

  if (!hasData) {
    return <EmptyDashboard onSeed={handleSeed} seeding={seeding} serverMode={serverMode} />;
  }

  const restockCount = totals.restockCount;
  const health = active.length === 0 ? 0 : Math.max(12, Math.round(100 - (restockCount / Math.max(1, active.length)) * 100));
  const healthTone = health >= 85 ? 'good' : health >= 65 ? 'fair' : 'low';
  const heroLine =
    restockCount === 0
      ? '所有物料都在安全库存之上，今天可以安心推进项目。'
      : `有 ${restockCount} 项物料需要留意，其中 ${totals.outCount} 项已缺货。建议在下一轮采购前一并补齐。`;
  const compactValue = formatCompactMoney(totals.totalValue);
  const topCats = cats.filter((c) => c.value > 0).slice(0, 5);
  const otherValue = cats.slice(5).reduce((s, c) => s + c.value, 0);
  const segments = [
    ...topCats.map((c) => ({ label: c.category, value: c.value, share: c.share, color: categoryColor(c.category) })),
    ...(otherValue > 0
      ? [{ label: '其他分类', value: otherValue, share: totals.totalValue > 0 ? otherValue / totals.totalValue : 0, color: '#B9B4A8' }]
      : [])
  ];
  const dailyIn = daily.reduce((s, d) => s + d.inQty, 0);
  const dailyOut = daily.reduce((s, d) => s + d.outQty, 0);
  const totalStockQty = totals.totalUnits;

  return (
    <div className="dashboard">
      {demoCount > 0 && !serverMode && (
        <InlineAlert
          tone="warning"
          className="demo-banner"
          icon={<Sparkles size={18} />}
          title="当前载入的是演示数据"
          actions={
            <Button variant="secondary" size="sm" onClick={handleClearDemo}>
              清除演示数据
            </Button>
          }
        >
          这些订单、物料与流水仅用于体验产品功能，不代表真实库存。你可以一键清除后开始录入自己的数据。
        </InlineAlert>
      )}

      <section className="dash-top">
        <div className="hero-panel">
          <div className="hero-grid" aria-hidden="true" />
          <div className="hero-glow" aria-hidden="true" />
          <div className="hero-content">
            <div className="hero-eyebrow">
              <CalendarDays size={14} />
              <span>{longDate()}</span>
              <i />
              <span>{settings.workspaceName}</span>
            </div>
            <h1>{greeting()}，{settings.actorName}</h1>
            <p>{heroLine}</p>
            <div className="hero-actions">
              <Link to="/inbound" className="btn btn-accent btn-md">
                <ArrowDownToLine size={16} />
                <span className="btn-label">快速入库</span>
              </Link>
              <Link to="/outbound/bom" className="btn btn-hero-ghost btn-md">
                <ArrowUpFromLine size={16} />
                <span className="btn-label">BOM 配料出库</span>
              </Link>
              <Link to="/inbound/scan" className="btn btn-hero-ghost btn-md hero-scan-link">
                <ScanLine size={16} />
                <span className="btn-label">扫码入库</span>
              </Link>
            </div>
            <div className="hero-mini-stats">
              <div>
                <span>今日入库</span>
                <strong>+{formatNumber(flow.inQty)}</strong>
                <small>{flow.inOps} 笔单据</small>
              </div>
              <div>
                <span>今日出库</span>
                <strong>−{formatNumber(flow.outQty)}</strong>
                <small>{flow.outOps} 笔单据</small>
              </div>
              <div>
                <span>待补货</span>
                <strong>{restockCount}</strong>
                <small>{totals.outCount} 项已缺货</small>
              </div>
            </div>
          </div>
          <div className={`hero-health health-${healthTone}`} aria-label={`库存健康度 ${health}%`}>
            <div className="health-ring" style={{ ['--health' as string]: `${health * 3.6}deg` }}>
              <div className="health-inner">
                <strong>{health}<small>%</small></strong>
                <span>库存健康度</span>
              </div>
            </div>
            <div className="health-caption">
              <ShieldCheck size={14} />
              {restockCount === 0 ? '全部在安全线以上' : `${restockCount} 项待补货`}
            </div>
          </div>
        </div>

        <div className="valuation-panel card">
          <div className="valuation-head">
            <div>
              <div className="eyebrow">库存估值</div>
              <div className="valuation-amount">
                <span className="currency">¥</span>
                <strong>{compactValue.suffix ? compactValue.value.replace('¥', '') : compactValue.value.replace('¥', '')}</strong>
                {compactValue.suffix && <span className="unit">{compactValue.suffix}</span>}
              </div>
              <div className="valuation-sub">按移动加权平均成本计算 · {formatMoney(totals.totalValue)}</div>
            </div>
            <span className="valuation-icon"><Wallet size={20} /></span>
          </div>
          <div className="valuation-bar" role="img" aria-label="库存估值按分类构成">
            {segments.length === 0 ? (
              <span className="valuation-bar-empty" />
            ) : (
              segments.map((seg) => (
                <span
                  key={seg.label}
                  style={{ width: `${Math.max(2, seg.share * 100)}%`, background: seg.color }}
                  title={`${seg.label}：${formatMoney(seg.value)}（${(seg.share * 100).toFixed(1)}%）`}
                />
              ))
            )}
          </div>
          <div className="valuation-legend">
            {topCats.slice(0, 4).map((c) => (
              <div key={c.category} className="legend-row">
                <span className="legend-dot" style={{ background: categoryColor(c.category) }} />
                <span className="legend-name">{c.category}</span>
                <span className="legend-share">{(c.share * 100).toFixed(0)}%</span>
                <span className="legend-value">{formatMoney(c.value)}</span>
              </div>
            ))}
            {segments.length === 0 && <div className="legend-empty">暂无成本数据，录入物料时填写单价即可看到估值构成。</div>}
          </div>
          <Link to="/inventory" className="valuation-link">
            查看库存明细 <ChevronRight size={15} />
          </Link>
        </div>
      </section>

      <section className="stat-grid">
        <Link to="/inventory" className="stat-card card">
          <span className="stat-icon tone-green"><Boxes size={20} /></span>
          <div className="stat-body">
            <span className="stat-label">物料种类</span>
            <strong className="stat-value">{formatNumber(totals.skuCount)}<small> 种</small></strong>
            <span className="stat-sub">{cats.length} 个分类 · {totals.archivedCount} 个已归档</span>
          </div>
        </Link>
        <Link to="/inventory" className="stat-card card">
          <span className="stat-icon tone-blue"><PackageSearch size={20} /></span>
          <div className="stat-body">
            <span className="stat-label">库存总量</span>
            <strong className="stat-value">{formatNumber(totalStockQty)}<small> 件</small></strong>
            <span className="stat-sub">平均每 SKU {totals.skuCount ? formatNumber(Math.round(totalStockQty / totals.skuCount)) : 0} 件</span>
          </div>
        </Link>
        <Link to="/history" className="stat-card card">
          <span className="stat-icon tone-teal"><ArrowDownToLine size={20} /></span>
          <div className="stat-body">
            <span className="stat-label">今日入库</span>
            <strong className="stat-value">+{formatNumber(flow.inQty)}<small> 件</small></strong>
            <span className="stat-sub">{flow.inOps} 笔入库单据</span>
          </div>
        </Link>
        <Link to="/inventory?status=restock" className={cn('stat-card card', restockCount > 0 && 'has-warning')}>
          <span className={cn('stat-icon', restockCount > 0 ? 'tone-amber' : 'tone-green')}>
            {restockCount > 0 ? <History size={20} /> : <ShieldCheck size={20} />}
          </span>
          <div className="stat-body">
            <span className="stat-label">今日出库 · 待补货</span>
            <strong className="stat-value">{formatNumber(flow.outQty)}<small> 件</small></strong>
            <span className="stat-sub">{flow.outOps} 笔出库单据 · {restockCount} 项待补货</span>
          </div>
        </Link>
      </section>

      <section className="dash-grid">
        <div className="card flow-card">
          <SectionHeading
            title="近 14 天出入库节奏"
            description={`累计入库 ${formatNumber(dailyIn)} 件 · 累计出库 ${formatNumber(dailyOut)} 件`}
            actions={
              <div className="chart-legend">
                <span><i className="legend-swatch in" />入库</span>
                <span><i className="legend-swatch out" />出库</span>
              </div>
            }
          />
          <FlowChart data={daily} />
          <div className="flow-foot">
            <div><span>14 天净变化</span><strong className={dailyIn - dailyOut >= 0 ? 'positive' : 'negative'}>{dailyIn - dailyOut >= 0 ? '+' : '−'}{formatNumber(Math.abs(dailyIn - dailyOut))} 件</strong></div>
            <div><span>单日入库峰值</span><strong>{formatNumber(Math.max(0, ...daily.map((d) => d.inQty)))} 件</strong></div>
            <div><span>单日出库峰值</span><strong>{formatNumber(Math.max(0, ...daily.map((d) => d.outQty)))} 件</strong></div>
          </div>
        </div>

        <div className="card restock-card">
          <SectionHeading
            title="需补货清单"
            description={restockCount > 0 ? `${restockCount} 项物料低于安全库存` : '库存水位健康'}
            actions={restockCount > 0 ? <Badge tone="amber">{restockCount}</Badge> : <Badge tone="green">全部正常</Badge>}
          />
          {restock.length === 0 ? (
            <div className="restock-empty">
              <span className="restock-empty-icon"><ShieldCheck size={26} /></span>
              <strong>没有需要补货的物料</strong>
              <p>所有在库物料都高于各自的安全库存阈值。</p>
            </div>
          ) : (
            <div className="restock-list">
              {restock.slice(0, 4).map((item) => {
                const state = itemStockState(item);
                const pct = item.minStock > 0 ? Math.min(100, Math.round((item.stock / item.minStock) * 100)) : 0;
                return (
                  <Link key={item.id} to={`/inventory?item=${encodeURIComponent(item.id)}`} className="restock-row">
                    <ItemGlyph category={item.category} imageUrl={item.imageUrl} iconMode={item.iconMode} size="sm" />
                    <div className="restock-info">
                      <div className="restock-name">
                        <strong>{item.mpn}</strong>
                        <StockStatusBadge item={item} short />
                      </div>
                      <div className="restock-sub">{item.lcscCode || '无编号'} · {item.location}{item.batch ? ` / ${item.batch}` : ''}</div>
                      <div className="restock-meter">
                        <span style={{ width: `${Math.max(3, pct)}%` }} className={state === 'out' ? 'is-out' : ''} />
                      </div>
                    </div>
                    <div className="restock-nums">
                      <strong>{formatNumber(item.stock)}<small> / {formatNumber(item.minStock)}</small></strong>
                      <span>当前 / 安全</span>
                    </div>
                  </Link>
                );
              })}
            </div>
          )}
          <Link to="/inventory?status=restock" className="card-link">
            查看完整补货清单 <ArrowRight size={15} />
          </Link>
        </div>
      </section>

      <section className="dash-grid dash-grid-2">
        <div className="card category-card">
          <SectionHeading
            title="库存分类构成"
            description="按库存估值占比排序"
            actions={<Link to="/inventory" className="text-link">库存明细 <ArrowRight size={14} /></Link>}
          />
          {cats.length === 0 ? (
            <div className="mini-empty">暂无库存分类数据</div>
          ) : (
            <div className="category-list">
              {cats.slice(0, 6).map((c) => (
                <div key={c.category} className="category-row">
                  <ItemGlyph category={c.category} size="sm" />
                  <div className="category-main">
                    <div className="category-top">
                      <strong>{c.category}</strong>
                      <span>{c.skuCount} 种 · {formatNumber(c.units)} 件</span>
                    </div>
                    <div className="category-bar">
                      <span style={{ width: `${Math.max(2, c.share * 100)}%`, background: categoryColor(c.category) }} />
                    </div>
                  </div>
                  <div className="category-value">
                    <strong>{formatMoney(c.value)}</strong>
                    <span>{(c.share * 100).toFixed(1)}%</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="card recent-card">
          <SectionHeading
            title="最近动态"
            description="最新的入库、出库与盘点记录"
            actions={<Link to="/history" className="text-link">全部流水 <ArrowRight size={14} /></Link>}
          />
          {opViews.length === 0 ? (
            <div className="mini-empty">还没有库存流水，完成一次入库后会显示在这里。</div>
          ) : (
            <div className="recent-list">
              {opViews.slice(0, 5).map((op) => (
                <Link key={op.operation.id} to={`/history?focus=${encodeURIComponent(op.operation.id)}`} className="recent-row">
                  <span className={cn('recent-icon', `tone-${operationTone(op)}`)}>{operationIcon(op)}</span>
                  <div className="recent-info">
                    <strong>
                      {op.operation.title}
                      {op.reversed && <Badge tone="neutral" className="recent-reversed">已冲正</Badge>}
                    </strong>
                    <span>
                      {METHOD_LABELS[op.operation.method] ?? op.operation.method} · {op.operation.actor} · {relativeTime(op.operation.createdAt)}
                    </span>
                  </div>
                  <div className="recent-right">
                    <strong className={cn(op.operation.kind === 'inbound' ? 'positive' : op.operation.kind === 'outbound' ? 'negative' : '')}>
                      {operationQtyText(op)}
                    </strong>
                    <span>{formatShortDateTime(op.operation.createdAt)}</span>
                  </div>
                </Link>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
