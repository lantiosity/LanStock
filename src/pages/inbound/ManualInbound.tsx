import { useMemo, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowRight, CheckCircle2, Info, Loader2, PackagePlus, Search, ShieldCheck, Sparkles } from 'lucide-react';
import { repo } from '@/db/repository';
import { useApp } from '@/context/AppContext';
import { useToast } from '@/context/ToastContext';
import { PageHeader, InlineAlert } from '@/components/ui/Misc';
import { Button } from '@/components/ui/Button';
import { Field, Input, Select, Textarea } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Badge';
import { ItemGlyph } from '@/components/ui/ItemGlyph';
import { StockStatusBadge } from '@/components/ui/StockStatusBadge';
import { ITEM_CATEGORIES } from '@/lib/constants';
import { lcscCategoryOf, lookupLcsc } from '@/lib/lcsc';
import { applyLcscMetadata, lookupLcscEnrichmentProduct } from '@/lib/lcsc-enrichment';
import { applyStockCost } from '@/lib/cost';
import { formatMoney, formatNumber, formatUnitPrice } from '@/lib/format';
import { findExistingItem, itemStockState } from '@/lib/inventory';
import { inferCategory, normCode, parseMoney, parseQty } from '@/lib/normalize';
import type { LcscProduct } from '@shared/contracts';
import type { InboundInput, Item } from '@/types';

type FormState = {
  lcscCode: string;
  mpn: string;
  brand: string;
  pkg: string;
  category: string;
  description: string;
  qty: string;
  unitCost: string;
  location: string;
  batch: string;
  minStock: string;
  moq: string;
  supplier: string;
  datasheetUrl: string;
  productUrl: string;
  notes: string;
};

export default function ManualInbound() {
  const { settings, items, refresh } = useApp();
  const toast = useToast();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const presetMpn = (searchParams.get('mpn') ?? '').slice(0, 100);
  const presetCode = (searchParams.get('code') ?? '').toUpperCase().slice(0, 30);
  const [form, setForm] = useState<FormState>({
    lcscCode: presetCode,
    mpn: presetMpn,
    brand: '',
    pkg: '',
    category: '',
    description: '',
    qty: '1',
    unitCost: '0',
    location: settings.defaultLocation,
    batch: '',
    minStock: String(settings.defaultMinStock),
    moq: '',
    supplier: settings.defaultSupplier,
    datasheetUrl: '',
    productUrl: '',
    notes: ''
  });
  const [params, setParams] = useState<Record<string, string>>({});
  const [lookupCode, setLookupCode] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [lookupProduct, setLookupProduct] = useState<LcscProduct | null>(null);
  const [categoryEdited, setCategoryEdited] = useState(false);

  const set = (key: keyof FormState, value: string) => {
    setForm((f) => ({ ...f, [key]: value }));
    if (errors[key]) setErrors((e) => ({ ...e, [key]: '' }));
  };

  const inferredCategory = useMemo(
    () => inferCategory({ description: form.description, mpn: form.mpn, pkg: form.pkg }),
    [form.description, form.mpn, form.pkg]
  );
  const effectiveCategory = form.category || inferredCategory;
  const lookupMatches = Boolean(lookupProduct && normCode(lookupProduct.lcscCode) === normCode(form.lcscCode));
  const previewParams = lookupMatches ? params : {};
  const previewImageUrl = lookupMatches ? lookupProduct?.imageUrl || '' : '';
  const qtyNumber = parseQty(form.qty);
  const costNumber = parseMoney(form.unitCost);
  const existing = useMemo(() => {
    if (!form.mpn.trim() && !form.lcscCode.trim()) return undefined;
    return findExistingItem(items, {
      lcscCode: form.lcscCode,
      mpn: form.mpn,
      location: form.location,
      batch: form.batch
    });
  }, [items, form.lcscCode, form.mpn, form.location, form.batch]);

  const previewStock = existing && qtyNumber !== null && costNumber !== null
    ? applyStockCost(existing.stock, existing.unitCost, qtyNumber, costNumber)
    : null;
  const itemForPreview: Pick<Item, 'stock' | 'minStock'> = {
    stock: previewStock?.stock ?? (qtyNumber ?? 0),
    minStock: Number(form.minStock) || 0
  };
  const previewState = itemStockState(itemForPreview);

  const handleLookup = async () => {
    const code = normCode(lookupCode || form.lcscCode);
    if (!code) {
      toast.warning('请输入立创编号', '例如 C8734，格式为 C 开头加数字。');
      return;
    }
    setLookingUp(true);
    try {
      const product = await lookupLcsc(code);
      if (!product) {
        toast.info('未找到该立创编号', `没有查询到 ${code} 的商品信息，请确认编号是否正确。`);
        return;
      }
      setForm((f) => ({
        ...f,
        lcscCode: product.lcscCode,
        mpn: product.mpn || f.mpn,
        brand: product.brand || f.brand,
        pkg: product.pkg || f.pkg,
        category: categoryEdited && f.category ? f.category : lcscCategoryOf(product),
        description: product.description || f.description,
        unitCost: f.unitCost === '0' || f.unitCost === '' ? String(product.price ?? 0) : f.unitCost,
        moq: f.moq || (product.moq ? String(product.moq) : ''),
        supplier: '立创商城',
        datasheetUrl: product.datasheetUrl || f.datasheetUrl,
        productUrl: product.productUrl || f.productUrl
      }));
      setParams(product.params || {});
      setLookupProduct(product);
      setErrors((e) => ({ ...e, mpn: '', lcscCode: '' }));
      toast.success('已从立创商城带出资料', `${product.mpn} · ${product.brand || '未知品牌'} · 参考单价 ${formatUnitPrice(product.price)}`);
    } catch (err) {
      toast.error('立创查询失败', err instanceof Error ? err.message : '请检查网络后重试，或继续手动填写。');
    } finally {
      setLookingUp(false);
    }
  };

  const validate = (): boolean => {
    const next: Record<string, string> = {};
    if (!form.mpn.trim() && !normCode(form.lcscCode)) next.mpn = '型号与立创编号至少填写一项';
    if (qtyNumber === null || qtyNumber <= 0) next.qty = '入库数量必须为正整数';
    if (costNumber === null) next.unitCost = '请输入非负单价（未知可填 0）';
    if (!form.location.trim()) next.location = '请填写库位';
    const minStockNumber = Number(form.minStock || 0);
    if (!Number.isFinite(minStockNumber) || minStockNumber < 0 || !Number.isInteger(minStockNumber)) next.minStock = '安全库存必须为非负整数';
    const moqNumber = form.moq.trim() === '' ? 0 : Number(form.moq);
    if (!Number.isFinite(moqNumber) || moqNumber < 0 || !Number.isInteger(moqNumber)) next.moq = '最小起订量必须为非负整数';
    for (const key of ['datasheetUrl', 'productUrl'] as const) {
      const v = form[key].trim();
      if (v && !/^https?:\/\//i.test(v)) next[key] = '链接需以 http:// 或 https:// 开头';
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!validate() || qtyNumber === null || costNumber === null) return;
    setSubmitting(true);
    try {
      const code = normCode(form.lcscCode);
      const mpn = form.mpn.trim() || code;
      let matchedProduct = lookupMatches ? lookupProduct : null;
      if (code && !matchedProduct) {
        try {
          // 未点击“带出资料”时，保存前自动查询一次；失败不阻断手动入库。
          const product = await lookupLcscEnrichmentProduct({ lcscCode: code });
          if (product) {
            matchedProduct = product;
            setLookupProduct(product);
            setParams(product.params || {});
          }
        } catch {
          // 立创不可用时仍按手动填写内容入库
        }
      }
      let input: InboundInput = {
        lcscCode: code,
        mpn,
        brand: form.brand,
        pkg: form.pkg,
        category: effectiveCategory,
        description: form.description,
        params: matchedProduct
          ? { ...(matchedProduct.params || {}), ...(lookupMatches ? params : {}) }
          : {},
        datasheetUrl: form.datasheetUrl,
        productUrl: form.productUrl,
        imageUrl: matchedProduct?.imageUrl || '',
        supplier: form.supplier || (code ? '立创商城' : ''),
        location: form.location,
        batch: form.batch,
        qty: qtyNumber,
        unitCost: costNumber,
        minStock: Number(form.minStock || 0),
        moq: form.moq.trim() === '' ? 0 : Number(form.moq),
        notes: form.notes
      };
      if (matchedProduct) {
        input = applyLcscMetadata(input, matchedProduct);
        if (categoryEdited && form.category.trim()) input.category = form.category.trim();
      }
      const res = await repo.inbound(
        [input],
        {
          method: 'manual',
          actor: settings.actorName,
          title: `手动入库 · ${mpn}`,
          ref: form.batch.trim() || undefined,
          note: form.notes.trim() || undefined
        }
      );
      if (res.results.length === 0) {
        toast.error('未能入库', res.skipped[0]?.message ?? '请检查填写内容');
        return;
      }
      const result = res.results[0];
      await refresh();
      toast.success(
        `${result.created ? '已创建物料并' : '已合并入库'} ${formatNumber(qtyNumber)} 件`,
        `${mpn} · 当前库存 ${formatNumber(result.stockAfter)} 件 · 库位 ${form.location}`
      );
      navigate(`/inventory?item=${encodeURIComponent(result.item.id)}`);
    } catch (err) {
      toast.error('入库失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="inbound-form-page">
      <PageHeader
        backTo="/inbound"
        backLabel="返回入库工作台"
        eyebrow="MANUAL INBOUND"
        title="手动录入物料"
        description="没有订单文件或包装码时，直接填写信息即可入库。填写立创编号后，提交时会自动补全立创主图、规格参数与缺失的物料资料，也可先点击「带出资料」预览。"
      />

      <div className="form-layout">
        <form className="card form-card" onSubmit={handleSubmit} noValidate>
          <div className="form-card-head">
            <div>
              <h2>物料信息</h2>
              <p>带 <span className="required-star">*</span> 的为必填项。相同物料、库位与批次会自动合并。</p>
            </div>
            <Badge tone="green"><ShieldCheck size={13} /> 本地写入</Badge>
          </div>

          <div className="lcsc-assist">
            <div className="lcsc-assist-icon"><Sparkles size={18} /></div>
            <div className="lcsc-assist-main">
              <strong>从立创商城带出资料</strong>
              <span>输入立创编号，自动补全立创主图、型号、品牌、封装、参考单价与规格参数</span>
            </div>
            <div className="lcsc-assist-controls">
              <Input
                value={lookupCode}
                onChange={(e) => setLookupCode(e.target.value.toUpperCase())}
                placeholder="C8734"
                aria-label="立创编号"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleLookup();
                  }
                }}
              />
              <Button
                variant="secondary"
                size="md"
                icon={lookingUp ? <Loader2 size={15} className="spin" /> : <Search size={15} />}
                onClick={() => void handleLookup()}
                disabled={lookingUp}
              >
                {lookingUp ? '查询中…' : '带出资料'}
              </Button>
            </div>
          </div>
          {lookupProduct && (
            <div className="lookup-result">
              <span className="lookup-result-icon"><CheckCircle2 size={15} /></span>
              <span>
                已带出 <strong>{lookupProduct.mpn}</strong> 的立创资料（{lookupProduct.stock > 0 ? `立创库存 ${formatNumber(lookupProduct.stock)}` : '立创当前无货'}，{Object.keys(lookupProduct.params || {}).length} 项参数）。
              </span>
            </div>
          )}

          <div className="form-section-title">基础标识</div>
          <div className="form-grid two">
            <Field label="型号（MPN）" required error={errors.mpn} htmlFor="manual-mpn" hint="没有型号时可填写立创编号作为型号">
              <Input
                id="manual-mpn"
                value={form.mpn}
                onChange={(e) => set('mpn', e.target.value)}
                placeholder="例如 STM32F103C8T6"
                autoComplete="off"
              />
            </Field>
            <Field label="立创编号" htmlFor="manual-code" hint="C 开头，可留空">
              <Input
                id="manual-code"
                value={form.lcscCode}
                onChange={(e) => set('lcscCode', e.target.value.toUpperCase())}
                placeholder="例如 C8734"
                autoComplete="off"
              />
            </Field>
            <Field label="品牌 / 厂商" htmlFor="manual-brand">
              <Input id="manual-brand" value={form.brand} onChange={(e) => set('brand', e.target.value)} placeholder="例如 ST(意法半导体)" />
            </Field>
            <Field label="封装" htmlFor="manual-pkg">
              <Input id="manual-pkg" value={form.pkg} onChange={(e) => set('pkg', e.target.value)} placeholder="例如 0603 / LQFP-48" />
            </Field>
            <Field label="分类" htmlFor="manual-category" hint={form.category ? undefined : `留空将自动识别为「${inferredCategory}」`}>
              <Select
                id="manual-category"
                value={form.category}
                onChange={(e) => {
                  set('category', e.target.value);
                  setCategoryEdited(Boolean(e.target.value));
                }}
              >
                <option value="">自动推断（{inferredCategory}）</option>
                {form.category && !(ITEM_CATEGORIES as readonly string[]).includes(form.category) && (
                  <option value={form.category}>{form.category}</option>
                )}
                {ITEM_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </Select>
            </Field>
            <Field label="供应商" htmlFor="manual-supplier">
              <Input id="manual-supplier" value={form.supplier} onChange={(e) => set('supplier', e.target.value)} placeholder="例如 立创商城" />
            </Field>
            <Field label="物料描述" className="span-2" htmlFor="manual-desc">
              <Input id="manual-desc" value={form.description} onChange={(e) => set('description', e.target.value)} placeholder="例如 主流增强型 ARM Cortex-M3 MCU，64KB Flash" />
            </Field>
          </div>

          <div className="form-section-title">入库信息</div>
          <div className="form-grid two">
            <Field label="入库数量" required error={errors.qty} htmlFor="manual-qty">
              <Input
                id="manual-qty"
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                value={form.qty}
                onChange={(e) => set('qty', e.target.value)}
              />
            </Field>
            <Field label="采购单价" error={errors.unitCost} htmlFor="manual-cost" hint="人民币含税单价；未知可填 0，用于库存估值">
              <div className="affix-input">
                <span className="affix prefix">¥</span>
                <input
                  id="manual-cost"
                  className="input"
                  inputMode="decimal"
                  value={form.unitCost}
                  onChange={(e) => set('unitCost', e.target.value)}
                  placeholder="0.00"
                />
              </div>
            </Field>
            <Field label="库位" required error={errors.location} htmlFor="manual-loc" hint="例如 A-01、B-02 或“抽屉 3”">
              <Input id="manual-loc" value={form.location} onChange={(e) => set('location', e.target.value)} placeholder="默认库位" />
            </Field>
            <Field label="批次 / 订单号" htmlFor="manual-batch" hint="同一批次会合并到同一个库存条目">
              <Input id="manual-batch" value={form.batch} onChange={(e) => set('batch', e.target.value)} placeholder="可留空，例如 SO20261228001" />
            </Field>
            <Field label="安全库存" error={errors.minStock} htmlFor="manual-min" hint="低于或等于此数量时进入补货提醒；0 表示不提醒">
              <Input
                id="manual-min"
                type="number"
                min={0}
                step={1}
                inputMode="numeric"
                value={form.minStock}
                onChange={(e) => set('minStock', e.target.value)}
              />
            </Field>
            <Field label="最小起订量（MOQ）" error={errors.moq} htmlFor="manual-moq" hint="可选，用于采购参考">
              <Input
                id="manual-moq"
                type="number"
                min={0}
                step={1}
                inputMode="numeric"
                value={form.moq}
                onChange={(e) => set('moq', e.target.value)}
                placeholder="0"
              />
            </Field>
          </div>

          <div className="form-section-title">资料与备注</div>
          <div className="form-grid two">
            <Field label="数据手册链接" error={errors.datasheetUrl} htmlFor="manual-ds">
              <Input id="manual-ds" value={form.datasheetUrl} onChange={(e) => set('datasheetUrl', e.target.value)} placeholder="https://…（可选）" />
            </Field>
            <Field label="商品页链接" error={errors.productUrl} htmlFor="manual-pu">
              <Input id="manual-pu" value={form.productUrl} onChange={(e) => set('productUrl', e.target.value)} placeholder="https://…（可选）" />
            </Field>
            <Field label="备注" className="span-2" htmlFor="manual-notes">
              <Textarea
                id="manual-notes"
                rows={3}
                value={form.notes}
                onChange={(e) => set('notes', e.target.value)}
                placeholder="例如：散料来自拆机板；仅用于样机，不用于量产。"
              />
            </Field>
          </div>

          <div className="form-actions">
            <Button variant="secondary" onClick={() => navigate('/inbound')} disabled={submitting}>
              取消
            </Button>
            <Button type="submit" icon={<PackagePlus size={17} />} loading={submitting}>
              {existing ? '确认合并入库' : '确认入库'}
            </Button>
          </div>
        </form>

        <aside className="form-aside">
          <div className="card preview-card">
            <div className="preview-card-head">
              <span className="eyebrow">实时预览</span>
              {previewStock ? (
                <Badge tone={existing ? 'green' : 'blue'}>{existing ? '合并到已有条目' : '新建库存条目'}</Badge>
              ) : (
                <Badge tone="neutral">等待填写</Badge>
              )}
            </div>
            <div className="preview-item">
              <ItemGlyph category={effectiveCategory} imageUrl={previewImageUrl} size="lg" />
              <div>
                <strong>{form.mpn.trim() || '未填写型号'}</strong>
                <span>{normCode(form.lcscCode) || '无立创编号'} · {form.brand.trim() || '未填品牌'} · {form.pkg.trim() || '未填封装'}</span>
              </div>
            </div>
            <div className="preview-stock-row">
              <div>
                <span>入库后库存</span>
                <strong className={previewState === 'out' ? 'is-out' : previewState === 'low' ? 'is-low' : ''}>
                  {formatNumber(previewStock?.stock ?? qtyNumber ?? 0)}
                  <small> 件</small>
                </strong>
              </div>
              <StockStatusBadge item={itemForPreview} />
            </div>
            {existing && previewStock && (
              <div className="preview-merge-note">
                <Info size={15} />
                <span>将合并到 <strong>{existing.location}{existing.batch ? ` / ${existing.batch}` : ''}</strong> 的现有条目：库存 {formatNumber(existing.stock)} → {formatNumber(previewStock.stock)} 件，移动均价 {formatUnitPrice(existing.unitCost)} → {formatUnitPrice(previewStock.unitCost)}。</span>
              </div>
            )}
            <div className="preview-details">
              <div><span>入库数量</span><strong>{qtyNumber !== null && qtyNumber > 0 ? `${formatNumber(qtyNumber)} 件` : '—'}</strong></div>
              <div><span>采购单价</span><strong>{costNumber !== null ? formatUnitPrice(costNumber) : '—'}</strong></div>
              <div><span>本次入库金额</span><strong>{qtyNumber !== null && costNumber !== null ? formatMoney(qtyNumber * costNumber) : '—'}</strong></div>
              <div><span>库位 / 批次</span><strong>{form.location.trim() || '—'}{form.batch.trim() ? ` / ${form.batch.trim()}` : ''}</strong></div>
              <div><span>分类</span><strong>{effectiveCategory}</strong></div>
              <div><span>带出参数</span><strong>{Object.keys(previewParams).length > 0 ? `${Object.keys(previewParams).length} 项` : '无'}</strong></div>
            </div>
          </div>

          <div className="card tip-card">
            <div className="tip-card-head"><Sparkles size={17} /><strong>填写小提示</strong></div>
            <ul>
              <li><strong>型号与立创编号</strong>至少填一项；只有编号时会自动用编号作为型号，可随时修改。</li>
              <li>采购单价用于移动加权平均成本与库存估值，不确定时可先填 0，之后在盘点 / 编辑中维护。</li>
              <li>需要把同一物料放在不同位置时，修改<strong>库位</strong>或<strong>批次</strong>即可建立另一个独立条目。</li>
              <li>安全库存用于补货提醒；填 0 表示不参与低库存告警。</li>
            </ul>
            <div className="tip-card-foot">
              <ArrowRight size={15} />
              <span>确认后可在库存详情中打印二维码标签、继续出库或盘点。</span>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
