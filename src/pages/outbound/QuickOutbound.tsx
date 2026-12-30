import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpFromLine,
  Boxes,
  ClipboardList,
  Info,
  PackageCheck,
  ShieldCheck
} from 'lucide-react';
import { repo } from '@/db/repository';
import { useApp } from '@/context/AppContext';
import { useToast } from '@/context/ToastContext';
import { PageHeader } from '@/components/ui/Misc';
import { Button, buttonClass } from '@/components/ui/Button';
import { Field, Input, Textarea } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Badge';
import { ItemGlyph } from '@/components/ui/ItemGlyph';
import { StockStatusBadge } from '@/components/ui/StockStatusBadge';
import { InventoryItemPicker } from '@/components/inventory/ItemPicker';
import { METHOD_LABELS } from '@/lib/constants';
import { applyStockCost } from '@/lib/cost';
import { formatMoney, formatNumber, formatUnitPrice, relativeTime } from '@/lib/format';
import { itemStockState } from '@/lib/inventory';
import { findItemByIdentity } from '@/lib/sync/aliases';
import { parseQty } from '@/lib/normalize';
import { buildOperationViews } from '@/lib/selectors';

export default function QuickOutbound() {
  const { items, movements, operations, settings, itemAliases, refresh } = useApp();
  const toast = useToast();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const itemParam = searchParams.get('item');
  const qtyParam = searchParams.get('qty');
  const [selectedId, setSelectedId] = useState<string>(itemParam ?? '');
  const [qtyInput, setQtyInput] = useState(qtyParam ?? '1');
  const [project, setProject] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [touchedQty, setTouchedQty] = useState(Boolean(qtyParam));

  useEffect(() => {
    if (itemParam) {
      setSelectedId(itemParam);
      if (qtyParam) {
        setQtyInput(qtyParam);
        setTouchedQty(true);
      }
    }
  }, [itemParam, qtyParam]);

  const activeItems = useMemo(() => items.filter((i) => !i.deletedAt), [items]);
  const selectedItem = useMemo(
    () => (selectedId ? findItemByIdentity(activeItems, selectedId, itemAliases) ?? null : null),
    [activeItems, selectedId, itemAliases]
  );
  const qty = parseQty(qtyInput);
  const qtyError = !qtyInput.trim()
    ? '请输入出库数量'
    : qty === null || qty <= 0
      ? '出库数量必须为正整数'
      : selectedItem && qty > selectedItem.stock
        ? `超出可用库存（当前 ${formatNumber(selectedItem.stock)} 件）`
        : '';

  const afterStock = selectedItem && qty && qty > 0 && qty <= selectedItem.stock ? selectedItem.stock - qty : selectedItem?.stock ?? 0;
  const afterPreview = selectedItem && qty && qty > 0 && qty <= selectedItem.stock
    ? applyStockCost(selectedItem.stock, selectedItem.unitCost, -qty, selectedItem.unitCost)
    : null;
  const outboundValue = selectedItem && qty && qty > 0 && qty <= selectedItem.stock ? qty * selectedItem.unitCost : 0;
  const afterState = selectedItem ? itemStockState({ stock: afterStock, minStock: selectedItem.minStock }) : 'ok';
  const recentOutbound = useMemo(
    () => buildOperationViews(operations, movements).filter((v) => v.operation.kind === 'outbound').slice(0, 4),
    [operations, movements]
  );

  const pickItem = (id: string) => {
    setSelectedId(id);
    setQtyInput('1');
    setTouchedQty(false);
    const next = new URLSearchParams(searchParams);
    next.set('item', id);
    next.delete('qty');
    setSearchParams(next, { replace: true });
  };

  const setPercent = (percent: number) => {
    if (!selectedItem) return;
    const value = percent >= 100 ? selectedItem.stock : Math.max(1, Math.floor((selectedItem.stock * percent) / 100));
    setQtyInput(String(Math.min(selectedItem.stock, value)));
    setTouchedQty(true);
  };

  const canSubmit = Boolean(selectedItem) && !qtyError && !submitting;

  const handleSubmit = async () => {
    if (!selectedItem) {
      toast.warning('请先选择要出库的物料');
      return;
    }
    if (qtyError) {
      toast.warning('数量有误', qtyError);
      return;
    }
    if (!qty || qty <= 0) return;
    setSubmitting(true);
    try {
      const projectText = project.trim();
      const noteText = note.trim();
      const res = await repo.outbound(
        [
          {
            id: 'quick-outbound',
            preferredItemId: selectedItem.id,
            qty,
            label: selectedItem.mpn,
            note: noteText || projectText || selectedItem.mpn
          }
        ],
        {
          method: 'quick',
          actor: settings.actorName,
          project: projectText,
          note: noteText,
          title: projectText ? `手动出库 · ${projectText}` : `手动出库 · ${selectedItem.mpn}`,
          allowPartial: false,
          isDemo: Boolean(selectedItem.isDemo)
        }
      );
      await refresh();
      toast.success(
        `已出库 ${formatNumber(qty)} 件`,
        `${selectedItem.mpn} · ${selectedItem.location}${selectedItem.batch ? ' / ' + selectedItem.batch : ''} · 剩余 ${formatNumber(afterStock)} 件`
      );
      navigate(`/history?focus=${encodeURIComponent(res.operation.id)}`);
    } catch (err) {
      toast.error('出库失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="quick-outbound-page">
      <PageHeader
        backTo="/outbound"
        backLabel="返回出库工作台"
        eyebrow="QUICK OUTBOUND"
        title="手动出库"
        description="搜索并选择要出库的库存条目，填写数量、项目与用途。系统会按该批次的移动加权均价记录出库成本。"
        actions={
          <Link to="/outbound/scan" className={buttonClass('secondary', 'md')}>
            <Boxes size={16} />
            <span className="btn-label">改用扫码出库</span>
          </Link>
        }
      />

      <div className="form-layout">
        <div className="card form-card outbound-form-card">
          <div className="form-card-head">
            <div>
              <h2>出库信息</h2>
              <p>同一物料的不同库位与批次是独立条目，可在选择器中按库位或批次挑选。</p>
            </div>
            <Badge tone="green"><ShieldCheck size={13} /> 库存校验</Badge>
          </div>

          <div className="outbound-step">
            <div className="outbound-step-head">
              <span className="inline-step">1</span>
              <div>
                <strong>选择要出库的物料</strong>
                <small>只会列出有库存且在库的条目；可按名称、编号或库位搜索。</small>
              </div>
            </div>
            <InventoryItemPicker
              items={activeItems}
              value={selectedItem?.id ?? null}
              onChange={pickItem}
              placeholder="搜索并选择库存物料…"
              size="md"
              block
              modalTitle="选择要出库的库存物料"
            />
            {selectedItem && (
              <div className="outbound-selected-item">
                <ItemGlyph category={selectedItem.category} imageUrl={selectedItem.imageUrl} iconMode={selectedItem.iconMode} size="lg" />
                <div className="outbound-selected-main">
                  <strong>{selectedItem.mpn}</strong>
                  <span>{selectedItem.lcscCode || '无编号'} · {selectedItem.brand || '未知品牌'} · {selectedItem.pkg || '未填封装'}</span>
                  <div className="outbound-selected-chips">
                    <span className="location-chip">{selectedItem.location}</span>
                    {selectedItem.batch && <span className="mono batch-chip">{selectedItem.batch}</span>}
                    <StockStatusBadge item={selectedItem} />
                  </div>
                </div>
                <div className="outbound-selected-stock">
                  <strong>{formatNumber(selectedItem.stock)}<small> 件</small></strong>
                  <span>可用库存</span>
                </div>
              </div>
            )}
          </div>

          <div className="outbound-step">
            <div className="outbound-step-head">
              <span className="inline-step">2</span>
              <div>
                <strong>填写出库数量</strong>
                <small>{selectedItem ? `当前可用 ${formatNumber(selectedItem.stock)} 件；不允许超出库存出库。` : '请先在上方选择物料。'}</small>
              </div>
            </div>
            <div className="qty-control-row">
              <div className={`qty-input-wrap ${qtyError && touchedQty ? 'has-error' : ''}`}>
                <input
                  type="number"
                  min={1}
                  max={selectedItem?.stock ?? undefined}
                  step={1}
                  inputMode="numeric"
                  value={qtyInput}
                  onChange={(e) => {
                    setQtyInput(e.target.value);
                    setTouchedQty(true);
                  }}
                  disabled={!selectedItem}
                  aria-label="出库数量"
                  aria-invalid={Boolean(qtyError && touchedQty)}
                />
                <span>件</span>
              </div>
              <div className="qty-quick-buttons">
                {[25, 50, 100].map((pct) => (
                  <Button
                    key={pct}
                    variant="secondary"
                    size="sm"
                    disabled={!selectedItem || selectedItem.stock <= 0}
                    onClick={() => setPercent(pct)}
                  >
                    {pct === 100 ? '全部出库' : `${pct}%`}
                  </Button>
                ))}
              </div>
            </div>
            {qtyError && touchedQty && (
              <div className="field-error qty-error"><AlertTriangle size={14} /> {qtyError}</div>
            )}
          </div>

          <div className="outbound-step">
            <div className="outbound-step-head">
              <span className="inline-step">3</span>
              <div>
                <strong>记录用途</strong>
                <small>填写项目或工单名称，便于日后按项目追溯与复盘成本（可选）。</small>
              </div>
            </div>
            <div className="form-grid two">
              <Field label="项目 / 工单" htmlFor="quick-project">
                <Input id="quick-project" value={project} onChange={(e) => setProject(e.target.value)} placeholder="例如 环境采集节点 V3 · 样机 2 套" />
              </Field>
              <Field label="操作人" hint="可在设置中修改">
                <Input value={settings.actorName} readOnly tabIndex={-1} className="input-readonly" />
              </Field>
              <Field label="用途 / 备注" className="span-2" htmlFor="quick-note">
                <Textarea id="quick-note" rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="例如：研发样机调试领用，U1 主控更换。" />
              </Field>
            </div>
          </div>

          <div className="form-actions">
            <Button variant="secondary" onClick={() => navigate('/outbound')} disabled={submitting}>
              取消
            </Button>
            <Button icon={<ArrowUpFromLine size={17} />} loading={submitting} disabled={!canSubmit} onClick={() => void handleSubmit()}>
              {selectedItem && qty && qty > 0 && !qtyError ? `确认出库 ${formatNumber(qty)} 件` : '确认出库'}
            </Button>
          </div>
        </div>

        <aside className="form-aside">
          <div className="card preview-card outbound-preview-card">
            <div className="preview-card-head">
              <span className="eyebrow">出库预览</span>
              {selectedItem && !qtyError ? <Badge tone="green">信息完整</Badge> : <Badge tone="neutral">等待填写</Badge>}
            </div>
            {selectedItem ? (
              <>
                <div className="preview-item">
                  <ItemGlyph category={selectedItem.category} imageUrl={selectedItem.imageUrl} iconMode={selectedItem.iconMode} size="lg" />
                  <div>
                    <strong>{selectedItem.mpn}</strong>
                    <span>{selectedItem.lcscCode || '无编号'} · {selectedItem.location}{selectedItem.batch ? ` / ${selectedItem.batch}` : ''}</span>
                  </div>
                </div>
                <div className="outbound-big-flow">
                  <div>
                    <span>出库前</span>
                    <strong>{formatNumber(selectedItem.stock)}</strong>
                    <small>件</small>
                  </div>
                  <span className="flow-arrow"><ArrowRight size={20} /></span>
                  <div>
                    <span>出库后</span>
                    <strong className={afterState === 'out' ? 'is-out' : afterState === 'low' ? 'is-low' : ''}>{formatNumber(afterStock)}</strong>
                    <small>件</small>
                  </div>
                </div>
                <div className="preview-details">
                  <div><span>本次出库数量</span><strong>{qty && qty > 0 && !qtyError ? `${formatNumber(qty)} 件` : '—'}</strong></div>
                  <div><span>移动加权均价</span><strong>{formatUnitPrice(selectedItem.unitCost)}</strong></div>
                  <div><span>出库成本</span><strong>{formatMoney(outboundValue)}</strong></div>
                  <div><span>出库后状态</span><strong>{afterPreview ? (afterState === 'out' ? '库存清零' : afterState === 'low' ? '低于安全库存' : '库存正常') : '—'}</strong></div>
                  <div><span>安全库存</span><strong>{selectedItem.minStock > 0 ? `${formatNumber(selectedItem.minStock)} 件` : '未设置'}</strong></div>
                  <div><span>库位 / 批次</span><strong>{selectedItem.location}{selectedItem.batch ? ` / ${selectedItem.batch}` : ''}</strong></div>
                </div>
                {afterState === 'low' && afterPreview && (
                  <div className="preview-merge-note warning">
                    <Info size={15} />
                    <span>本次出库后库存将低于安全库存（{formatNumber(selectedItem.minStock)} 件），请留意后续补货。</span>
                  </div>
                )}
                {afterState === 'out' && afterPreview && (
                  <div className="preview-merge-note">
                    <Info size={15} />
                    <span>本次出库将清空该条目的全部库存；库存为 0 后可在库存页选择归档。</span>
                  </div>
                )}
              </>
            ) : (
              <div className="outbound-preview-empty">
                <span><PackageCheck size={28} /></span>
                <strong>选择物料后查看预览</strong>
                <p>这里会实时展示出库前后的库存变化、出库成本，以及是否会低于安全库存。</p>
              </div>
            )}
          </div>

          <div className="card tip-card">
            <div className="tip-card-head"><ClipboardList size={17} /><strong>最近出库</strong></div>
            {recentOutbound.length === 0 ? (
              <div className="mini-empty">还没有出库记录。</div>
            ) : (
              <div className="side-activity-list">
                {recentOutbound.map((view) => (
                  <Link key={view.operation.id} to={`/history?focus=${encodeURIComponent(view.operation.id)}`} className="side-activity-row">
                    <span className="side-activity-dot" />
                    <div>
                      <strong>{view.operation.title}</strong>
                      <small>{METHOD_LABELS[view.operation.method]} · {formatNumber(view.totalOut)} 件 · {view.operation.actor} · {relativeTime(view.operation.createdAt)}</small>
                    </div>
                  </Link>
                ))}
              </div>
            )}
            <div className="tip-card-foot">
              <ArrowRight size={15} />
              <span>出库完成后会跳转到对应流水，方便立即核对或撤销。</span>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
