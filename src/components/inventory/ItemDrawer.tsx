import { useEffect, useMemo, useState, type MouseEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Archive,
  ArchiveRestore,
  ArrowUpFromLine,
  ClipboardList,
  ExternalLink,
  FileText,
  History,
  Info,
  Printer,
  Save,
  SlidersHorizontal
} from 'lucide-react';
import type { Item } from '@/types';
import { repo } from '@/db/repository';
import { useApp } from '@/context/AppContext';
import { useConfirm } from '@/context/ConfirmContext';
import { useToast } from '@/context/ToastContext';
import { Drawer, Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Field, Input, Textarea } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Badge';
import { InlineAlert } from '@/components/ui/Misc';
import { ItemGlyph } from '@/components/ui/ItemGlyph';
import { StockStatusBadge } from '@/components/ui/StockStatusBadge';
import { ITEM_CATEGORIES, METHOD_LABELS } from '@/lib/constants';
import { cn } from '@/lib/cn';
import {
  formatDateTime,
  formatMoney,
  formatNumber,
  formatUnitPrice
} from '@/lib/format';
import { getReversedOperationIds, itemStockState } from '@/lib/inventory';
import { printItemLabels } from '@/lib/labels';
import { openExternalPage } from '@/lib/external-browser';

type DrawerTab = 'overview' | 'history' | 'edit';

type EditForm = {
  mpn: string;
  lcscCode: string;
  brand: string;
  pkg: string;
  category: string;
  description: string;
  location: string;
  batch: string;
  minStock: string;
  moq: string;
  supplier: string;
  datasheetUrl: string;
  productUrl: string;
  notes: string;
  paramsText: string;
};

function buildEditForm(item: Item): EditForm {
  return {
    mpn: item.mpn,
    lcscCode: item.lcscCode,
    brand: item.brand,
    pkg: item.pkg,
    category: item.category,
    description: item.description,
    location: item.location,
    batch: item.batch,
    minStock: String(item.minStock),
    moq: String(item.moq),
    supplier: item.supplier,
    datasheetUrl: item.datasheetUrl,
    productUrl: item.productUrl,
    notes: item.notes,
    paramsText: Object.entries(item.params)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n')
  };
}

function parseParamsText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const idx = line.search(/[:：]/);
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (key && value) out[key] = value;
  }
  return out;
}

export function ItemDrawer({ itemId, onClose }: { itemId: string | null; onClose: () => void }) {
  const { items, movements, operations, settings, refresh } = useApp();
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const item = itemId ? items.find((i) => i.id === itemId) ?? null : null;
  const [tab, setTab] = useState<DrawerTab>('overview');
  const [form, setForm] = useState<EditForm | null>(null);
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [adjustValue, setAdjustValue] = useState('');
  const [adjustNote, setAdjustNote] = useState('');
  const [adjustError, setAdjustError] = useState('');
  const [adjustBusy, setAdjustBusy] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [iconSaving, setIconSaving] = useState(false);

  useEffect(() => {
    setTab('overview');
    setFormError('');
    setAdjustOpen(false);
  }, [itemId]);

  useEffect(() => {
    if (item && tab === 'edit') setForm(buildEditForm(item));
    // 只在切换到编辑页或切换物料时初始化表单，避免后台刷新覆盖输入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, item?.id]);

  const itemMovements = useMemo(
    () => (item ? movements.filter((m) => m.itemId === item.id) : []),
    [movements, item]
  );
  const operationMap = useMemo(() => new Map(operations.map((o) => [o.id, o])), [operations]);
  const reversedOps = useMemo(() => getReversedOperationIds(operations), [operations]);

  if (!item) {
    return <Drawer open={false} onOpenChange={() => onClose()} title="物料详情">{null}</Drawer>;
  }

  const archived = Boolean(item.deletedAt);
  const state = itemStockState(item);
  const stockValue = item.stock * item.unitCost;
  const paramEntries = Object.entries(item.params ?? {});
  const setField = <K extends keyof EditForm>(key: K, value: EditForm[K]) => {
    setForm((f) => (f ? { ...f, [key]: value } : f));
  };

  const openAdjust = () => {
    setAdjustValue(String(item.stock));
    setAdjustNote('');
    setAdjustError('');
    setAdjustOpen(true);
  };

  const handleSave = async () => {
    if (!form) return;
    setFormError('');
    if (!form.mpn.trim() && !form.lcscCode.trim()) {
      setFormError('型号与立创编号至少填写一项');
      return;
    }
    const minStock = Number(form.minStock);
    const moq = Number(form.moq);
    if (!Number.isFinite(minStock) || minStock < 0 || !Number.isInteger(minStock)) {
      setFormError('安全库存必须为非负整数');
      return;
    }
    if (!Number.isFinite(moq) || moq < 0 || !Number.isInteger(moq)) {
      setFormError('最小起订量必须为非负整数');
      return;
    }
    setSaving(true);
    try {
      await repo.updateItem(item.id, {
        mpn: form.mpn,
        lcscCode: form.lcscCode,
        brand: form.brand,
        pkg: form.pkg,
        category: form.category,
        description: form.description,
        location: form.location,
        batch: form.batch,
        minStock,
        moq,
        supplier: form.supplier,
        datasheetUrl: form.datasheetUrl,
        productUrl: form.productUrl,
        notes: form.notes,
        params: parseParamsText(form.paramsText)
      });
      await refresh();
      toast.success('物料信息已保存', '修改会在下一次同步时合并到其他设备。');
      setTab('overview');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '保存失败，请稍后重试');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleIcon = async () => {
    if (!item.imageUrl || iconSaving) return;
    const next = item.iconMode === 'builtin' ? 'auto' : 'builtin';
    setIconSaving(true);
    try {
      await repo.updateItem(item.id, { iconMode: next });
      await refresh();
      toast.success(
        next === 'builtin' ? '已切换为内置类目图标' : '已切换为立创主图',
        next === 'builtin'
          ? '该偏好会随物料信息同步到其他设备，可随时切换回来。'
          : '有立创主图时优先显示主图；无主图时自动使用内置类目图标。'
      );
    } catch (err) {
      toast.error('图标切换失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setIconSaving(false);
    }
  };

  const handleAdjust = async () => {
    setAdjustError('');
    const value = Number(adjustValue);
    if (!adjustValue.trim() || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      setAdjustError('实盘数量必须为非负整数');
      return;
    }
    if (value === item.stock) {
      setAdjustError('实盘数量与当前库存一致，无需调整');
      return;
    }
    setAdjustBusy(true);
    try {
      const res = await repo.adjustStock(item.id, value, {
        actor: settings.actorName,
        isDemo: Boolean(item.isDemo),
        note: adjustNote.trim() || `盘点调整：${item.stock} → ${value}`
      });
      await refresh();
      setAdjustOpen(false);
      toast.success('盘点调整已记录', `${res.delta > 0 ? '盘盈' : '盘亏'} ${Math.abs(res.delta)} 件，已写入库存流水。`);
    } catch (err) {
      setAdjustError(err instanceof Error ? err.message : '盘点调整失败');
    } finally {
      setAdjustBusy(false);
    }
  };

  const handleArchive = async () => {
    if (item.stock !== 0) {
      toast.warning('暂时不能归档', '请先将库存出库或盘点调整为 0，再归档此物料。');
      return;
    }
    const ok = await confirm({
      title: `归档 ${item.mpn}？`,
      description: `归档后该条目不再出现在库存与出库候选中，历史流水仍会保留，可随时在“已归档”中恢复。`,
      confirmText: '确认归档',
      tone: 'danger'
    });
    if (!ok) return;
    try {
      await repo.archiveItem(item.id);
      await refresh();
      toast.success('物料已归档', '可在库存筛选“已归档”中查看或恢复。');
      onClose();
    } catch (err) {
      toast.error('归档失败', err instanceof Error ? err.message : '请稍后重试');
    }
  };

  const handleRestore = async () => {
    try {
      await repo.restoreItem(item.id);
      await refresh();
      toast.success('物料已恢复', '现在可以继续入库、出库或编辑。');
    } catch (err) {
      toast.error('恢复失败', err instanceof Error ? err.message : '请稍后重试');
    }
  };

  const handlePrint = async () => {
    setPrinting(true);
    try {
      await printItemLabels([item]);
      toast.success('已生成 1 张物料标签', '请在系统打印对话框中选择打印机，或另存为 PDF。');
    } catch (err) {
      toast.error('无法打印标签', err instanceof Error ? err.message : '请允许 LanStock 打开弹出窗口后重试');
    } finally {
      setPrinting(false);
    }
  };

  const handleOpenExternalLink = (event: MouseEvent<HTMLAnchorElement>, url: string) => {
    event.preventDefault();
    void openExternalPage(url).catch(() => {
      toast.error('无法打开系统浏览器', '请复制链接后在浏览器中手动打开');
    });
  };

  const goOutbound = () => {
    onClose();
    navigate(`/outbound/quick?item=${encodeURIComponent(item.id)}`);
  };

  const footer = tab === 'edit' ? undefined : archived ? (
    <>
      <Button variant="secondary" icon={<Printer size={16} />} loading={printing} onClick={handlePrint}>
        打印标签
      </Button>
      <Button variant="primary" icon={<ArchiveRestore size={16} />} onClick={handleRestore}>
        恢复物料
      </Button>
    </>
  ) : (
    <>
      <Button variant="secondary" icon={<ClipboardList size={16} />} onClick={openAdjust}>
        盘点调整
      </Button>
      <Button variant="secondary" icon={<Printer size={16} />} loading={printing} onClick={handlePrint}>
        打印标签
      </Button>
      <Button variant="primary" icon={<ArrowUpFromLine size={16} />} onClick={goOutbound}>
        立即出库
      </Button>
    </>
  );

  const adjustDiff = Number(adjustValue) - item.stock;

  return (
    <>
      <Drawer
        open={Boolean(itemId && item)}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        eyebrow="物料详情"
        title={item.mpn}
        footer={footer}
      >
        <div className="item-drawer-hero">
          <div className="item-drawer-icon">
            <ItemGlyph category={item.category} imageUrl={item.imageUrl} iconMode={item.iconMode} size="xl" />
            {item.imageUrl && !archived && (
              <button
                type="button"
                className="icon-mode-toggle"
                onClick={() => void handleToggleIcon()}
                disabled={iconSaving}
                aria-label={item.iconMode === 'builtin' ? '切换为立创商城主图' : '切换为内置类目图标'}
                title={item.iconMode === 'builtin' ? '切换为立创商城主图' : '切换为内置类目图标'}
              >
                {item.iconMode === 'builtin' ? '用立创主图' : '用类目图标'}
              </button>
            )}
          </div>
          <div className="item-drawer-title">
            <div className="drawer-code-row">
              {item.lcscCode ? <span className="code-tag">{item.lcscCode}</span> : <span className="code-tag muted">无编号</span>}
              <Badge tone="outline">{item.category || '其他'}</Badge>
              <StockStatusBadge item={item} />
              {archived && <Badge tone="neutral">已归档</Badge>}
            </div>
            <div className="item-drawer-sub">
              {item.brand || '未填品牌'} · {item.pkg || '未填封装'} · {item.supplier || '未填供应商'}
            </div>
          </div>
          <div className="item-drawer-stock">
            <strong className={cn(state === 'out' && 'is-out', state === 'low' && 'is-low')}>{formatNumber(item.stock)}</strong>
            <span>当前库存</span>
          </div>
        </div>

        <div className="drawer-tabs" role="tablist" aria-label="物料信息标签页">
          <button type="button" role="tab" aria-selected={tab === 'overview'} className={cn('drawer-tab', tab === 'overview' && 'is-active')} onClick={() => setTab('overview')}>
            <Info size={15} /> 概览
          </button>
          <button type="button" role="tab" aria-selected={tab === 'history'} className={cn('drawer-tab', tab === 'history' && 'is-active')} onClick={() => setTab('history')}>
            <History size={15} /> 流水 <span>{itemMovements.length}</span>
          </button>
          {!archived && (
            <button type="button" role="tab" aria-selected={tab === 'edit'} className={cn('drawer-tab', tab === 'edit' && 'is-active')} onClick={() => setTab('edit')}>
              <SlidersHorizontal size={15} /> 编辑信息
            </button>
          )}
        </div>

        {tab === 'overview' && (
          <div className="drawer-section-stack">
            {archived && (
              <InlineAlert tone="neutral" icon={<Archive size={17} />} title="此物料已归档">
                归档于 {formatDateTime(item.deletedAt)}。归档条目不会出现在入库/出库候选中，历史流水仍可查看。点击底部“恢复物料”可重新启用。
              </InlineAlert>
            )}
            <div className="item-metrics">
              <div>
                <span>安全库存</span>
                <strong>{item.minStock > 0 ? `${formatNumber(item.minStock)} 件` : '未设置'}</strong>
              </div>
              <div>
                <span>移动加权均价</span>
                <strong>{formatUnitPrice(item.unitCost)}</strong>
              </div>
              <div>
                <span>库存估值</span>
                <strong>{formatMoney(stockValue)}</strong>
              </div>
              <div>
                <span>最小起订量</span>
                <strong>{item.moq > 0 ? `${formatNumber(item.moq)} 件` : '未设置'}</strong>
              </div>
              <div>
                <span>库位</span>
                <strong className="mono">{item.location}</strong>
              </div>
              <div>
                <span>批次 / 订单</span>
                <strong className="mono">{item.batch || '—'}</strong>
              </div>
            </div>

            {item.description && (
              <section className="drawer-block">
                <h4>物料描述</h4>
                <p className="drawer-paragraph">{item.description}</p>
              </section>
            )}

            {paramEntries.length > 0 && (
              <section className="drawer-block">
                <h4>关键参数 <span>{paramEntries.length} 项</span></h4>
                <div className="param-grid">
                  {paramEntries.map(([key, value]) => (
                    <div key={key} className="param-row">
                      <span>{key}</span>
                      <strong>{value}</strong>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {(item.datasheetUrl || item.productUrl) && (
              <section className="drawer-block">
                <h4>外部资料</h4>
                <div className="drawer-links">
                  {item.datasheetUrl && (
                    <a
                      href={item.datasheetUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="drawer-link"
                      onClick={(event) => handleOpenExternalLink(event, item.datasheetUrl)}
                    >
                      <FileText size={16} />
                      <span><strong>数据手册</strong><small>在立创 / 原厂文档中查看</small></span>
                      <ExternalLink size={14} />
                    </a>
                  )}
                  {item.productUrl && (
                    <a
                      href={item.productUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="drawer-link"
                      onClick={(event) => handleOpenExternalLink(event, item.productUrl)}
                    >
                      <ExternalLink size={16} />
                      <span><strong>立创商城商品页</strong><small>查看实时价格、库存与规格</small></span>
                      <ExternalLink size={14} />
                    </a>
                  )}
                </div>
              </section>
            )}

            {item.notes && (
              <section className="drawer-block">
                <h4>备注</h4>
                <p className="drawer-paragraph pre-line">{item.notes}</p>
              </section>
            )}

            <section className="drawer-block">
              <h4>记录信息</h4>
              <div className="meta-list">
                <div><span>创建时间</span><strong>{formatDateTime(item.createdAt)}</strong></div>
                <div><span>信息更新</span><strong>{formatDateTime(item.updatedAt)}</strong></div>
                <div><span>库存流水</span><strong>{itemMovements.length} 条</strong></div>
                <div><span>条目 ID</span><strong className="mono small">{item.id}</strong></div>
              </div>
            </section>

            {!archived && (
              <div className="drawer-archive-row">
                <div>
                  <strong>归档物料</strong>
                  <span>{item.stock === 0 ? '库存为 0，可安全归档。' : '库存清零后才能归档，历史流水会保留。'}</span>
                </div>
                <Button variant="danger-soft" size="sm" icon={<Archive size={15} />} disabled={item.stock !== 0} onClick={handleArchive}>
                  归档
                </Button>
              </div>
            )}
          </div>
        )}

        {tab === 'history' && (
          <div className="drawer-section-stack">
            {itemMovements.length === 0 ? (
              <div className="mini-empty">这个条目还没有库存流水。仅更新物料信息不会产生流水。</div>
            ) : (
              <div className="movement-list">
                {itemMovements.map((m) => {
                  const op = operationMap.get(m.operationId);
                  const originalReversed = Boolean(op && reversedOps.has(op.id));
                  const tone = m.isReversal ? 'purple' : m.type === 'in' ? 'green' : m.type === 'out' ? 'amber' : 'blue';
                  const label = m.isReversal ? '冲正' : m.type === 'in' ? '入库' : m.type === 'out' ? '出库' : '调整';
                  return (
                    <div key={m.id} className="movement-row">
                      <Badge tone={tone} className="movement-badge">{label}</Badge>
                      <div className="movement-main">
                        <strong>
                          {op?.title ?? '库存变动'}
                          {originalReversed && <Badge tone="neutral" className="movement-flag">原单已冲正</Badge>}
                        </strong>
                        <span>{formatDateTime(m.createdAt)} · {m.actor}{op ? ` · ${METHOD_LABELS[op.method] ?? op.method}` : ''}</span>
                        {m.note && <small>{m.note}</small>}
                      </div>
                      <div className="movement-num">
                        <strong className={m.delta > 0 ? 'positive' : m.delta < 0 ? 'negative' : 'muted'}>{m.delta > 0 ? '+' : ''}{formatNumber(m.delta)}</strong>
                        <span>{formatUnitPrice(m.unitCost)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {tab === 'edit' && form && (
          <div className="drawer-section-stack">
            {formError && (
              <InlineAlert tone="danger" title="无法保存">
                {formError}
              </InlineAlert>
            )}
            <div className="form-grid two">
              <Field label="型号（MPN）" required htmlFor="edit-mpn">
                <Input id="edit-mpn" value={form.mpn} onChange={(e) => setField('mpn', e.target.value)} placeholder="例如 STM32F103C8T6" />
              </Field>
              <Field label="立创编号" hint="C 开头，例如 C8734；可留空" htmlFor="edit-code">
                <Input id="edit-code" value={form.lcscCode} onChange={(e) => setField('lcscCode', e.target.value)} placeholder="C8734" />
              </Field>
              <Field label="品牌" htmlFor="edit-brand">
                <Input id="edit-brand" value={form.brand} onChange={(e) => setField('brand', e.target.value)} />
              </Field>
              <Field label="封装" htmlFor="edit-pkg">
                <Input id="edit-pkg" value={form.pkg} onChange={(e) => setField('pkg', e.target.value)} placeholder="例如 0603 / LQFP-48" />
              </Field>
              <Field label="分类" htmlFor="edit-cat">
                <Input
                  id="edit-cat"
                  list="item-category-options"
                  value={form.category}
                  maxLength={60}
                  placeholder="例如 贴片电阻 / 单片机(MCU/MPU/SOC)"
                  onChange={(e) => setField('category', e.target.value)}
                />
                <datalist id="item-category-options">
                  {ITEM_CATEGORIES.map((c) => <option key={c} value={c} />)}
                </datalist>
              </Field>
              <Field label="供应商" htmlFor="edit-supplier">
                <Input id="edit-supplier" value={form.supplier} onChange={(e) => setField('supplier', e.target.value)} />
              </Field>
              <Field label="库位" required htmlFor="edit-loc">
                <Input id="edit-loc" value={form.location} onChange={(e) => setField('location', e.target.value)} placeholder="例如 A-01" />
              </Field>
              <Field label="批次 / 订单号" htmlFor="edit-batch">
                <Input id="edit-batch" value={form.batch} onChange={(e) => setField('batch', e.target.value)} />
              </Field>
              <Field label="安全库存" hint="库存低于或等于此值时提醒补货" htmlFor="edit-min">
                <Input id="edit-min" type="number" min={0} step={1} value={form.minStock} onChange={(e) => setField('minStock', e.target.value)} />
              </Field>
              <Field label="最小起订量 (MOQ)" htmlFor="edit-moq">
                <Input id="edit-moq" type="number" min={0} step={1} value={form.moq} onChange={(e) => setField('moq', e.target.value)} />
              </Field>
              <Field label="数据手册链接" className="span-2" htmlFor="edit-ds">
                <Input id="edit-ds" value={form.datasheetUrl} onChange={(e) => setField('datasheetUrl', e.target.value)} placeholder="https://…" />
              </Field>
              <Field label="商品页链接" className="span-2" htmlFor="edit-pu">
                <Input id="edit-pu" value={form.productUrl} onChange={(e) => setField('productUrl', e.target.value)} placeholder="https://…" />
              </Field>
              <Field label="物料描述" className="span-2" htmlFor="edit-desc">
                <Input id="edit-desc" value={form.description} onChange={(e) => setField('description', e.target.value)} />
              </Field>
              <Field label="参数（每行一项，格式“名称: 值”）" className="span-2" hint="最多 60 项；空的或没有冒号的行会被忽略" htmlFor="edit-params">
                <Textarea id="edit-params" rows={4} value={form.paramsText} onChange={(e) => setField('paramsText', e.target.value)} placeholder={'CPU内核: ARM Cortex-M3\n程序存储容量: 64KB'} />
              </Field>
              <Field label="备注" className="span-2" htmlFor="edit-notes">
                <Textarea id="edit-notes" rows={3} value={form.notes} onChange={(e) => setField('notes', e.target.value)} />
              </Field>
            </div>
            <div className="drawer-edit-actions">
              <Button variant="secondary" onClick={() => setTab('overview')} disabled={saving}>
                取消
              </Button>
              <Button icon={<Save size={16} />} loading={saving} onClick={handleSave}>
                保存修改
              </Button>
            </div>
          </div>
        )}
      </Drawer>

      <Modal
        open={adjustOpen}
        onOpenChange={setAdjustOpen}
        size="sm"
        eyebrow="库存盘点"
        title={`盘点 · ${item.mpn}`}
        description="输入实盘数量，系统会把差额写入库存流水，可随时撤销。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setAdjustOpen(false)} disabled={adjustBusy}>
              取消
            </Button>
            <Button loading={adjustBusy} onClick={handleAdjust}>
              确认调整
            </Button>
          </>
        }
      >
        <div className="adjust-form">
          <div className="adjust-current">
            <span>账面库存</span>
            <strong>{formatNumber(item.stock)} <small>件</small></strong>
            <span className="adjust-cost">当前均价 {formatUnitPrice(item.unitCost)}</span>
          </div>
          <Field label="实盘数量" required htmlFor="adjust-value" error={adjustError || undefined}>
            <Input
              id="adjust-value"
              type="number"
              min={0}
              step={1}
              value={adjustValue}
              onChange={(e) => {
                setAdjustValue(e.target.value);
                setAdjustError('');
              }}
              autoFocus
            />
          </Field>
          {adjustValue.trim() !== '' && Number.isFinite(Number(adjustValue)) && Number(adjustDiff) !== 0 && (
            <div className={cn('adjust-preview', adjustDiff > 0 ? 'is-up' : 'is-down')}>
              {adjustDiff > 0 ? '盘盈' : '盘亏'} <strong>{formatNumber(Math.abs(adjustDiff))}</strong> 件
              <span>· 将生成一条 {adjustDiff > 0 ? '增加' : '减少'}库存的调整流水</span>
            </div>
          )}
          <Field label="盘点说明" hint="可选，会记录在流水备注中" htmlFor="adjust-note">
            <Input id="adjust-note" value={adjustNote} onChange={(e) => setAdjustNote(e.target.value)} placeholder="例如：月末盘点发现散料损耗" />
          </Field>
        </div>
      </Modal>
    </>
  );
}
