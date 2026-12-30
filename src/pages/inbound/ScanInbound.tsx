import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowRight,
  CheckCircle2,
  ClipboardPaste,
  Info,
  Keyboard,
  Loader2,
  PackageCheck,
  QrCode,
  RefreshCw,
  ScanLine,
  Search,
  Sparkles,
  X
} from 'lucide-react';
import type { LcscPriceTier, LcscProduct } from '@shared/contracts';
import type { QrParsed } from '@/types';
import { repo } from '@/db/repository';
import { useApp } from '@/context/AppContext';
import { useToast } from '@/context/ToastContext';
import { PageHeader, InlineAlert } from '@/components/ui/Misc';
import { Button, buttonClass } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Field, Input, Select, Textarea } from '@/components/ui/Field';
import { ItemGlyph } from '@/components/ui/ItemGlyph';
import { QrScanner } from '@/components/inbound/QrScanner';
import { ITEM_CATEGORIES } from '@/lib/constants';
import { lcscCategoryOf, lookupLcsc } from '@/lib/lcsc';
import { parseQrPayload } from '@/lib/parsers/qr';
import { getReversedOperationIds, findExistingItem, itemStockState } from '@/lib/inventory';
import { findItemByIdentity } from '@/lib/sync/aliases';
import { normCode, normMpn, parseMoney, parseQty } from '@/lib/normalize';
import { formatNumber, formatUnitPrice, relativeTime } from '@/lib/format';
import { uid } from '@/lib/utils';

type ScanSource = 'camera' | 'image' | 'gun';

type PendingScan = {
  raw: string;
  source: ScanSource;
  kind: 'package' | 'product-code' | 'unknown';
  hint: string;
  lcscCode: string;
  mpn: string;
  brand: string;
  pkg: string;
  category: string;
  description: string;
  params: Record<string, string>;
  datasheetUrl: string;
  productUrl: string;
  imageUrl: string;
  supplier: string;
  moq: number;
  qtyInput: string;
  unitCostInput: string;
  costTouched: boolean;
  location: string;
  batch: string;
  minStockInput: string;
  notes: string;
  pdi: string;
  orderNo: string;
  extra: Record<string, string>;
  sourceKey?: string;
  duplicate: string | null;
  lookupStatus: 'idle' | 'loading' | 'done' | 'error' | 'skipped';
  lookupError: string;
  productStock: number | null;
  productPrice: number;
  priceTiers: LcscPriceTier[];
  minPackageQty: number;
  minPackageUnit: string;
};

type ScanHistoryEntry = {
  id: string;
  time: string;
  lcscCode: string;
  mpn: string;
  qty: number;
  status: 'success' | 'duplicate' | 'cancelled';
  message: string;
};

const SAMPLE_PACKAGE =
  '{on:SO20261228002,pc:C7420365,pm:SS34,qty:100,mc:12,cc:34,pdi:DEMO-SCAN-0001,hp:01}';

function tierPriceFor(tiers: LcscPriceTier[], qty: number, fallback: number): number {
  if (!tiers || tiers.length === 0) return fallback;
  let price = tiers[0].price;
  for (const tier of tiers) {
    if (qty >= tier.start) price = tier.price;
  }
  return price;
}

function sourceText(source: ScanSource): string {
  return source === 'camera' ? '摄像头' : source === 'image' ? '图片识别' : '扫码枪 / 粘贴';
}

export default function ScanInbound() {
  const { items, movements, operations, settings, itemAliases, refresh } = useApp();
  const toast = useToast();
  const navigate = useNavigate();
  const [scanning, setScanning] = useState(false);
  const [gunInput, setGunInput] = useState('');
  const [pending, setPending] = useState<PendingScan | null>(null);
  const [history, setHistory] = useState<ScanHistoryEntry[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const lookupSeq = useRef(0);
  const pendingRef = useRef<HTMLDivElement>(null);

  const locations = useMemo(
    () => Array.from(new Set([settings.defaultLocation, ...items.filter((i) => !i.deletedAt).map((i) => i.location)].filter(Boolean))),
    [items, settings.defaultLocation]
  );
  const activeSourceKeys = useMemo(() => {
    const reversed = getReversedOperationIds(operations);
    const set = new Set<string>();
    for (const m of movements) {
      if (m.type === 'in' && m.sourceKey && !reversed.has(m.operationId)) set.add(m.sourceKey);
    }
    return set;
  }, [movements, operations]);

  useEffect(() => {
    if (pending?.raw) {
      const timer = setTimeout(() => pendingRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
      return () => clearTimeout(timer);
    }
  }, [pending?.raw]);

  const addHistory = (entry: Omit<ScanHistoryEntry, 'id' | 'time'>) => {
    setHistory((list) => [{ ...entry, id: uid('scan'), time: new Date().toISOString() }, ...list].slice(0, 8));
  };

  const patchPending = (patch: Partial<PendingScan>) => {
    setPending((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const runLookup = async (base: PendingScan, seq: number) => {
    if (!base.lcscCode) {
      patchPending({ lookupStatus: 'skipped', lookupError: '' });
      return;
    }
    try {
      const product: LcscProduct | null = await lookupLcsc(base.lcscCode);
      if (seq !== lookupSeq.current) return;
      if (!product) {
        setPending((prev) =>
          prev && prev.raw === base.raw
            ? { ...prev, lookupStatus: 'error', lookupError: `立创商城中没有找到 ${base.lcscCode} 的商品资料` }
            : prev
        );
        return;
      }
      const qty = parseQty(base.qtyInput) ?? 1;
      const tierPrice = tierPriceFor(product.priceTiers, qty, product.price);
      const inferred = lcscCategoryOf(product);
      setPending((prev) => {
        if (!prev || prev.raw !== base.raw) return prev;
        return {
          ...prev,
          mpn: prev.mpn || product.mpn,
          lcscCode: product.lcscCode || prev.lcscCode,
          brand: prev.brand || product.brand,
          pkg: prev.pkg || product.pkg,
          category: prev.category || inferred,
          description: prev.description || product.description,
          params: Object.keys(prev.params).length > 0 ? prev.params : product.params,
          datasheetUrl: prev.datasheetUrl || product.datasheetUrl,
          productUrl: prev.productUrl || product.productUrl,
          imageUrl: prev.imageUrl || product.imageUrl,
          supplier: prev.supplier || '立创商城',
          moq: product.moq || prev.moq,
          unitCostInput: prev.costTouched ? prev.unitCostInput : String(tierPrice),
          productStock: product.stock,
          productPrice: tierPrice,
          priceTiers: product.priceTiers,
          minPackageQty: product.minPackageQty,
          minPackageUnit: product.minPackageUnit,
          lookupStatus: 'done',
          lookupError: ''
        };
      });
    } catch (err) {
      if (seq !== lookupSeq.current) return;
      setPending((prev) =>
        prev && prev.raw === base.raw
          ? {
              ...prev,
              lookupStatus: 'error',
              lookupError: err instanceof Error ? err.message : '立创数据源暂时不可用'
            }
          : prev
      );
    }
  };

  const handleDecoded = (text: string, source: ScanSource) => {
    const raw = text.trim();
    if (!raw) return;
    if (confirming) return;
    setScanning(false);
    const parsed: QrParsed = parseQrPayload(raw);
    const seq = ++lookupSeq.current;

    if (parsed.kind === 'item-label') {
      toast.info('这是 LanStock 物料标签', '该标签用于扫码出库，已为你打开出库页。');
      const item = findItemByIdentity(items, parsed.itemId, itemAliases);
      navigate(`/outbound/quick?item=${encodeURIComponent(item?.id ?? parsed.itemId)}`);
      return;
    }

    if (parsed.kind === 'unknown') {
      setPending({
        raw,
        source,
        kind: 'unknown',
        hint: parsed.hint,
        lcscCode: '',
        mpn: '',
        brand: '',
        pkg: '',
        category: '',
        description: '',
        params: {},
        datasheetUrl: '',
        productUrl: '',
        imageUrl: '',
        supplier: '',
        moq: 0,
        qtyInput: '1',
        unitCostInput: '0',
        costTouched: true,
        location: settings.defaultLocation,
        batch: '',
        minStockInput: String(settings.defaultMinStock),
        notes: '',
        pdi: '',
        orderNo: '',
        extra: {},
        duplicate: null,
        lookupStatus: 'skipped',
        lookupError: '',
        productStock: null,
        productPrice: 0,
        priceTiers: [],
        minPackageQty: 0,
        minPackageUnit: ''
      });
      return;
    }

    if (parsed.kind === 'product-url' && !parsed.lcscCode) {
      setPending({
        raw,
        source,
        kind: 'unknown',
        hint: '这个立创商品链接中没有包含 C 编号。请在商品页找到“立创编号 / C 编号”后，粘贴编号或使用立创搜索。',
        lcscCode: '',
        mpn: '',
        brand: '',
        pkg: '',
        category: '',
        description: '',
        params: {},
        datasheetUrl: '',
        productUrl: '',
        imageUrl: '',
        supplier: '',
        moq: 0,
        qtyInput: '1',
        unitCostInput: '0',
        costTouched: true,
        location: settings.defaultLocation,
        batch: '',
        minStockInput: String(settings.defaultMinStock),
        notes: '',
        pdi: '',
        orderNo: '',
        extra: {},
        duplicate: null,
        lookupStatus: 'skipped',
        lookupError: '',
        productStock: null,
        productPrice: 0,
        priceTiers: [],
        minPackageQty: 0,
        minPackageUnit: ''
      });
      return;
    }

    let base: PendingScan;
    if (parsed.kind === 'package') {
      const code = normCode(parsed.lcscCode);
      const mpn = normMpn(parsed.mpn);
      const sourceKey = parsed.pdi ? `pdi:${parsed.pdi.trim()}` : undefined;
      const duplicate = sourceKey && activeSourceKeys.has(sourceKey)
        ? `包装码 pdi:${parsed.pdi} 已经入库，已阻止重复扫码。若上次扫错，可先在流水中撤销原入库单。`
        : null;
      base = {
        raw,
        source,
        kind: 'package',
        hint: '',
        lcscCode: code,
        mpn,
        brand: '',
        pkg: '',
        category: '',
        description: '',
        params: {},
        datasheetUrl: '',
        productUrl: '',
        imageUrl: '',
        supplier: code ? '立创商城' : '',
        moq: 0,
        qtyInput: String(parsed.qty),
        unitCostInput: '0',
        costTouched: false,
        location: settings.defaultLocation,
        batch: parsed.orderNo,
        minStockInput: String(settings.defaultMinStock),
        notes: '',
        pdi: parsed.pdi,
        orderNo: parsed.orderNo,
        extra: parsed.extra,
        sourceKey,
        duplicate,
        lookupStatus: code ? 'loading' : 'skipped',
        lookupError: '',
        productStock: null,
        productPrice: 0,
        priceTiers: [],
        minPackageQty: 0,
        minPackageUnit: ''
      };
      if (duplicate) {
        addHistory({ lcscCode: code, mpn, qty: parsed.qty, status: 'duplicate', message: '重复包装码' });
        toast.warning('这个包装已经入过库', `pdi:${parsed.pdi} 已存在，下方仍会尝试带出物料信息，但不能重复入库。`);
      }
    } else {
      // product-code / product-url（含 C 编号）
      const code = normCode(parsed.lcscCode);
      base = {
        raw,
        source,
        kind: 'product-code',
        hint: '',
        lcscCode: code,
        mpn: '',
        brand: '',
        pkg: '',
        category: '',
        description: '',
        params: {},
        datasheetUrl: '',
        productUrl: parsed.kind === 'product-url' ? raw : '',
        imageUrl: '',
        supplier: '立创商城',
        moq: 0,
        qtyInput: '1',
        unitCostInput: '0',
        costTouched: false,
        location: settings.defaultLocation,
        batch: '',
        minStockInput: String(settings.defaultMinStock),
        notes: '',
        pdi: '',
        orderNo: '',
        extra: {},
        duplicate: null,
        lookupStatus: 'loading',
        lookupError: '',
        productStock: null,
        productPrice: 0,
        priceTiers: [],
        minPackageQty: 0,
        minPackageUnit: ''
      };
    }
    setPending(base);
    setGunInput('');
    if (base.lcscCode) void runLookup(base, seq);
  };

  const handleGunSubmit = () => {
    const text = gunInput.trim();
    if (!text) {
      toast.info('请输入或扫描二维码内容');
      return;
    }
    handleDecoded(text, 'gun');
  };

  const handleRetryLookup = () => {
    if (!pending || !pending.lcscCode || pending.lookupStatus === 'loading') return;
    const seq = ++lookupSeq.current;
    const base: PendingScan = { ...pending, lookupStatus: 'loading', lookupError: '' };
    setPending(base);
    void runLookup(base, seq);
  };

  const handleCancelPending = () => {
    lookupSeq.current++;
    setPending(null);
    setScanning(false);
  };

  const handleQtyChange = (value: string) => {
    setPending((prev) => {
      if (!prev) return prev;
      let cost = prev.unitCostInput;
      if (!prev.costTouched && prev.priceTiers.length > 0) {
        const q = parseQty(value);
        if (q !== null && q > 0) {
          cost = String(tierPriceFor(prev.priceTiers, q, prev.productPrice));
        }
      }
      return { ...prev, qtyInput: value, unitCostInput: cost };
    });
  };

  const validatePending = (p: PendingScan): string => {
    if (p.kind === 'unknown') return p.hint || '无法识别的二维码';
    if (p.duplicate) return p.duplicate;
    if (p.lookupStatus === 'loading') return '正在向立创商城补全信息，请稍候';
    if (!normCode(p.lcscCode) && !p.mpn.trim()) return '缺少立创编号或型号';
    const qty = parseQty(p.qtyInput);
    if (qty === null || qty <= 0) return '入库数量必须为正整数';
    const cost = parseMoney(p.unitCostInput);
    if (cost === null) return '采购单价无效';
    if (!p.location.trim()) return '请填写库位';
    const minStock = Number(p.minStockInput || 0);
    if (!Number.isFinite(minStock) || minStock < 0 || !Number.isInteger(minStock)) return '安全库存必须为非负整数';
    return '';
  };

  const pendingValidation = pending ? validatePending(pending) : '';
  const existingItem = useMemo(() => {
    if (!pending || pending.kind === 'unknown') return undefined;
    if (!pending.mpn.trim() && !pending.lcscCode) return undefined;
    return findExistingItem(items, {
      lcscCode: pending.lcscCode,
      mpn: pending.mpn,
      location: pending.location,
      batch: pending.batch
    });
  }, [items, pending]);
  const pendingQty = pending ? parseQty(pending.qtyInput) ?? 0 : 0;
  const pendingPreviewState = pending
    ? itemStockState({ stock: existingItem ? existingItem.stock + pendingQty : pendingQty, minStock: Number(pending.minStockInput) || 0 })
    : 'ok';

  const handleConfirm = async () => {
    if (!pending) return;
    const problem = validatePending(pending);
    if (problem) {
      toast.warning('还不能入库', problem);
      return;
    }
    setConfirming(true);
    try {
      const code = normCode(pending.lcscCode);
      const mpn = pending.mpn.trim() || code;
      const qty = parseQty(pending.qtyInput) ?? 0;
      const unitCost = parseMoney(pending.unitCostInput) ?? 0;
      const minStock = Number(pending.minStockInput || 0);
      const baseTitle = pending.orderNo ? `包装扫码入库 · ${pending.orderNo}` : `包装扫码入库 · ${mpn}`;
      const res = await repo.inbound(
        [
          {
            lcscCode: code,
            mpn,
            brand: pending.brand,
            pkg: pending.pkg,
            category: pending.category,
            description: pending.description,
            params: pending.params,
            datasheetUrl: pending.datasheetUrl,
            productUrl: pending.productUrl,
            imageUrl: pending.imageUrl,
            supplier: pending.supplier,
            location: pending.location,
            batch: pending.batch,
            qty,
            unitCost,
            minStock,
            moq: pending.moq,
            notes: pending.notes,
            sourceKey: pending.sourceKey
          }
        ],
        {
          method: 'scan',
          actor: settings.actorName,
          title: baseTitle,
          ref: pending.orderNo || pending.pdi || '',
          note: `扫码来源：${sourceText(pending.source)}${pending.pdi ? `，pdi ${pending.pdi}` : ''}`,
          sourceFile: pending.source === 'image' ? '二维码图片识别' : undefined
        }
      );
      if (!res.operation) {
        const message = res.skipped[0]?.message ?? '未能入库';
        addHistory({ lcscCode: code, mpn, qty, status: 'duplicate', message });
        patchPending({ duplicate: message });
        toast.warning('没有新增库存', message);
        await refresh();
        return;
      }
      const result = res.results[0];
      await refresh();
      addHistory({
        lcscCode: code,
        mpn,
        qty,
        status: 'success',
        message: `${pending.location}${pending.batch ? ' / ' + pending.batch : ''} · 库存 ${formatNumber(result.stockAfter)}`
      });
      toast.success(
        `${result.created ? '新物料' : '已有物料'}已入库 ${formatNumber(qty)} 件`,
        `${mpn} · ${pending.location}${pending.batch ? ' / ' + pending.batch : ''} · 入库后库存 ${formatNumber(result.stockAfter)} 件`
      );
      lookupSeq.current++;
      setPending(null);
      if (pending.source === 'camera') {
        setTimeout(() => setScanning(true), 320);
      }
    } catch (err) {
      toast.error('入库失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setConfirming(false);
    }
  };

  return (
    <div className="scan-inbound-page">
      <PageHeader
        backTo="/inbound"
        backLabel="返回入库工作台"
        eyebrow="SCAN INBOUND"
        title="扫码入库"
        description="扫描立创元件包装二维码或粘贴标签内容。识别 pdi 唯一码防止重复入库；扫描成功后可自动补全型号、品牌、封装与参考价。"
      />

      <div className="scan-layout">
        <div className="scan-left">
          <div className="card scan-camera-card">
            <div className="scan-card-head">
              <div>
                <h2><SpanIcon /> 摄像头 / 图片扫码</h2>
                <p>对准立创小包标签上的二维码，识别后会自动暂停，确认入库后可继续扫描。</p>
              </div>
              <Badge tone={scanning ? 'green' : 'neutral'} dot>{scanning ? '摄像头运行中' : '等待扫码'}</Badge>
            </div>
            <QrScanner
              active={scanning}
              onActiveChange={setScanning}
              onDetected={(text, source) => handleDecoded(text, source)}
              busy={confirming}
            />
          </div>

          <div className="card scan-gun-card">
            <div className="scan-card-head">
              <div>
                <h2><Keyboard size={19} /> 扫码枪 / 粘贴内容</h2>
                <p>USB 扫码枪扫描后会自动回车提交；也可以直接粘贴二维码原始文本或立创编号。</p>
              </div>
              <button type="button" className="text-link small" onClick={() => setShowGuide((v) => !v)}>
                {showGuide ? '收起格式说明' : '查看格式说明'}
              </button>
            </div>
            {showGuide && (
              <div className="scan-format-guide">
                <code>{'{on:SO20261228002,pc:C7420365,pm:SS34,qty:100,pdi:12345678}'}</code>
                <span><strong>on</strong> 订单号 · <strong>pc</strong> 立创编号 · <strong>pm</strong> 型号 · <strong>qty</strong> 数量 · <strong>pdi</strong> 包装唯一码（用于防重复入库）</span>
                <span>也支持立创商品链接、纯 C 编号（查询并填写数量后入库）以及 LanStock 生成的物料标签（会跳转到扫码出库）。</span>
              </div>
            )}
            <div className="scan-gun-row">
              <div className="scan-gun-input">
                <ClipboardPaste size={16} />
                <Textarea
                  rows={2}
                  value={gunInput}
                  onChange={(e) => setGunInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      handleGunSubmit();
                    }
                  }}
                  placeholder="扫描枪扫一下，或粘贴 {on:…,pc:C…,pm:…,qty:…,pdi:…} / C8734"
                  aria-label="扫码枪或粘贴二维码内容"
                  spellCheck={false}
                />
              </div>
              <div className="scan-gun-actions">
                <Button icon={<ArrowDownToLine size={16} />} onClick={handleGunSubmit} disabled={!gunInput.trim() || confirming}>
                  识别内容
                </Button>
                <Button variant="secondary" icon={<Sparkles size={15} />} onClick={() => setGunInput(SAMPLE_PACKAGE)}>
                  填入示例包装码
                </Button>
              </div>
            </div>
          </div>

          {history.length > 0 && (
            <div className="card scan-history-card">
              <div className="scan-card-head">
                <div>
                  <h2><RefreshCw size={18} /> 本次扫码记录</h2>
                  <p>只保留当前页面最近 8 次操作，不在刷新后保留。</p>
                </div>
                <button type="button" className="text-link small" onClick={() => setHistory([])}>清空记录</button>
              </div>
              <div className="scan-history-list">
                {history.map((entry) => (
                  <div key={entry.id} className={`scan-history-row is-${entry.status}`}>
                    <span className="scan-history-status">
                      {entry.status === 'success' ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
                    </span>
                    <div className="scan-history-main">
                      <strong>{entry.mpn || entry.lcscCode || '未知物料'} {entry.lcscCode && <span className="code-tag small">{entry.lcscCode}</span>}</strong>
                      <span>{entry.message} · {relativeTime(entry.time)}</span>
                    </div>
                    <strong className="scan-history-qty">{entry.status === 'success' ? `+${formatNumber(entry.qty)}` : `${formatNumber(entry.qty)} 件`}</strong>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="scan-right" ref={pendingRef}>
          {pending ? (
            pending.kind === 'unknown' ? (
              <div className="card scan-pending-card">
                <div className="pending-head">
                  <div>
                    <span className="eyebrow">无法识别</span>
                    <h2>这不是受支持的入库码</h2>
                  </div>
                  <Badge tone="amber">未识别</Badge>
                </div>
                <InlineAlert tone="warning" icon={<AlertTriangle size={18} />} title="无法解析二维码内容">
                  {pending.hint}
                </InlineAlert>
                <div className="raw-code-box">
                  <span>原始内容</span>
                  <code>{pending.raw}</code>
                </div>
                <div className="pending-actions column">
                  <Button variant="secondary" icon={<X size={16} />} onClick={handleCancelPending}>关闭，重新扫码</Button>
                  <Link to={`/inbound/lcsc${extractCodeForLink(pending.raw) ? `?q=${encodeURIComponent(extractCodeForLink(pending.raw))}` : ''}`} className={buttonClass('primary', 'md')}>
                    <Search size={16} /> <span className="btn-label">到立创商城搜索</span>
                  </Link>
                  <Link to="/inbound/manual" className={buttonClass('secondary', 'md')}>
                    <ArrowRight size={16} /> <span className="btn-label">手动录入物料</span>
                  </Link>
                </div>
              </div>
            ) : (
              <div className="card scan-pending-card">
                <div className="pending-head">
                  <div>
                    <span className="eyebrow">入库预览 · {sourceText(pending.source)}</span>
                    <h2>确认包装信息</h2>
                  </div>
                  {pending.lookupStatus === 'loading' ? (
                    <Badge tone="blue"><Loader2 size={13} className="spin" /> 补全资料中</Badge>
                  ) : pending.duplicate ? (
                    <Badge tone="red">重复扫码</Badge>
                  ) : pending.lookupStatus === 'done' ? (
                    <Badge tone="green" dot>立创资料已带出</Badge>
                  ) : (
                    <Badge tone="amber" dot>使用码内信息</Badge>
                  )}
                </div>

                {pending.duplicate && (
                  <InlineAlert tone="warning" icon={<AlertTriangle size={18} />} title="该包装已入库，不能重复入库">
                    {pending.duplicate}
                  </InlineAlert>
                )}
                {pending.kind === 'package' && (
                  <div className="raw-code-box">
                    <span>二维码原始内容</span>
                    <code>{pending.raw}</code>
                  </div>
                )}
                {pending.lookupStatus === 'error' && (
                  <InlineAlert
                    tone="info"
                    icon={<Info size={18} />}
                    title="未能从立创商城补全资料"
                    actions={
                      <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={handleRetryLookup}>
                        重试补全
                      </Button>
                    }
                  >
                    {pending.lookupError}。不影响继续入库，你可以使用二维码内的型号，手动填写品牌、封装、分类与单价。
                  </InlineAlert>
                )}

                <div className="pending-product">
                  <ItemGlyph category={pending.category || '其他'} imageUrl={pending.imageUrl} size="lg" />
                  <div className="pending-product-main">
                    <strong>{pending.mpn || pending.lcscCode || '等待补全型号'}</strong>
                    <span>
                      {pending.lcscCode || '无立创编号'}
                      {pending.brand ? ` · ${pending.brand}` : ''}
                      {pending.pkg ? ` · ${pending.pkg}` : ''}
                    </span>
                    {pending.description && <p>{pending.description}</p>}
                  </div>
                  <div className="pending-product-stock">
                    <span>入库后库存</span>
                    <strong className={pendingPreviewState === 'low' ? 'is-low' : ''}>
                      {formatNumber((existingItem?.stock ?? 0) + pendingQty)}<small> 件</small>
                    </strong>
                  </div>
                </div>

                {pending.lookupStatus === 'done' && (
                  <div className="pending-stock-hint">
                    <span><strong>立创参考库存</strong> {pending.productStock === null ? '—' : formatNumber(pending.productStock)} 件</span>
                    <span><strong>立创参考价（当前数量档）</strong> {formatUnitPrice(pending.productPrice)}</span>
                    {pending.minPackageQty > 0 && <span><strong>最小包装</strong> {formatNumber(pending.minPackageQty)} {pending.minPackageUnit || '个'}</span>}
                    {Object.keys(pending.params).length > 0 && <span><strong>关键参数</strong> {Object.keys(pending.params).length} 项已带入</span>}
                  </div>
                )}

                {existingItem && !pending.duplicate && (
                  <div className="pending-merge-hint">
                    <Info size={15} />
                    <span>
                      将合并到已有条目 <strong>{existingItem.location}{existingItem.batch ? ` / ${existingItem.batch}` : ''}</strong>（当前 {formatNumber(existingItem.stock)} 件，均价 {formatUnitPrice(existingItem.unitCost)}）。
                    </span>
                  </div>
                )}

                <div className="pending-form">
                  <div className="form-section-title">核对物料信息</div>
                  <div className="form-grid two compact">
                    <Field label="型号（MPN）" htmlFor="scan-mpn" hint={pending.mpn ? undefined : '可手动补充型号'}>
                      <Input
                        id="scan-mpn"
                        value={pending.mpn}
                        onChange={(e) => patchPending({ mpn: e.target.value.toUpperCase() })}
                        disabled={pending.lookupStatus === 'loading' || Boolean(pending.duplicate)}
                      />
                    </Field>
                    <Field label="分类" htmlFor="scan-category">
                      <Select
                        id="scan-category"
                        value={pending.category}
                        onChange={(e) => patchPending({ category: e.target.value })}
                        disabled={pending.lookupStatus === 'loading' || Boolean(pending.duplicate)}
                      >
                        <option value="">自动推断</option>
                        {pending.category && !(ITEM_CATEGORIES as readonly string[]).includes(pending.category) && (
                          <option value={pending.category}>{pending.category}</option>
                        )}
                        {ITEM_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                      </Select>
                    </Field>
                    <Field label="品牌" htmlFor="scan-brand">
                      <Input
                        id="scan-brand"
                        value={pending.brand}
                        onChange={(e) => patchPending({ brand: e.target.value })}
                        disabled={pending.lookupStatus === 'loading' || Boolean(pending.duplicate)}
                        placeholder="例如 ST(意法半导体)"
                      />
                    </Field>
                    <Field label="封装" htmlFor="scan-pkg">
                      <Input
                        id="scan-pkg"
                        value={pending.pkg}
                        onChange={(e) => patchPending({ pkg: e.target.value })}
                        disabled={pending.lookupStatus === 'loading' || Boolean(pending.duplicate)}
                        placeholder="例如 LQFP-48"
                      />
                    </Field>
                  </div>

                  <div className="form-section-title">入库信息</div>
                  <div className="form-grid two compact">
                    <Field label="入库数量" htmlFor="scan-qty" hint="来自二维码 qty，可修改">
                      <Input
                        id="scan-qty"
                        type="number"
                        min={1}
                        step={1}
                        inputMode="numeric"
                        value={pending.qtyInput}
                        onChange={(e) => handleQtyChange(e.target.value)}
                        disabled={pending.lookupStatus === 'loading' || Boolean(pending.duplicate)}
                      />
                    </Field>
                    <Field
                      label="采购单价"
                      htmlFor="scan-cost"
                      hint={pending.productPrice > 0 && !pending.costTouched ? `已按当前数量匹配立创参考价 ${formatUnitPrice(pending.productPrice)}` : '可手动修改，用于加权成本'}
                    >
                      <div className="affix-input">
                        <span className="affix prefix">¥</span>
                        <input
                          id="scan-cost"
                          className="input"
                          inputMode="decimal"
                          value={pending.unitCostInput}
                          onChange={(e) => patchPending({ unitCostInput: e.target.value, costTouched: true })}
                          disabled={pending.lookupStatus === 'loading' || Boolean(pending.duplicate)}
                        />
                      </div>
                    </Field>
                    <Field label="入库库位" htmlFor="scan-loc">
                      <Input
                        id="scan-loc"
                        list="scan-location-list"
                        value={pending.location}
                        onChange={(e) => patchPending({ location: e.target.value })}
                        disabled={pending.lookupStatus === 'loading' || Boolean(pending.duplicate)}
                      />
                      <datalist id="scan-location-list">
                        {locations.map((loc) => <option key={loc} value={loc} />)}
                      </datalist>
                    </Field>
                    <Field label="批次 / 订单号" htmlFor="scan-batch">
                      <Input
                        id="scan-batch"
                        value={pending.batch}
                        onChange={(e) => patchPending({ batch: e.target.value })}
                        disabled={pending.lookupStatus === 'loading' || Boolean(pending.duplicate)}
                        placeholder="来自二维码 on，可留空"
                      />
                    </Field>
                    <Field label="安全库存" htmlFor="scan-min">
                      <Input
                        id="scan-min"
                        type="number"
                        min={0}
                        step={1}
                        inputMode="numeric"
                        value={pending.minStockInput}
                        onChange={(e) => patchPending({ minStockInput: e.target.value })}
                        disabled={pending.lookupStatus === 'loading' || Boolean(pending.duplicate)}
                      />
                    </Field>
                    <Field label="备注" htmlFor="scan-notes">
                      <Input
                        id="scan-notes"
                        value={pending.notes}
                        onChange={(e) => patchPending({ notes: e.target.value })}
                        disabled={pending.lookupStatus === 'loading' || Boolean(pending.duplicate)}
                        placeholder="可选"
                      />
                    </Field>
                  </div>
                  <div className="pending-ids">
                    {pending.pdi && <span><strong>pdi</strong><code>{pending.pdi}</code></span>}
                    {pending.orderNo && <span><strong>订单 on</strong><code>{pending.orderNo}</code></span>}
                    {Object.entries(pending.extra).slice(0, 3).map(([k, v]) => (
                      <span key={k}><strong>{k}</strong><code>{v}</code></span>
                    ))}
                  </div>
                </div>

                {!pending.duplicate && pendingValidation && pending.lookupStatus !== 'loading' && (
                  <div className="pending-validation"><AlertTriangle size={14} /> {pendingValidation}</div>
                )}

                <div className="pending-actions">
                  <Button variant="secondary" onClick={handleCancelPending} disabled={confirming}>
                    取消 / 重新扫码
                  </Button>
                  <Button
                    icon={confirming ? <Loader2 size={16} className="spin" /> : <PackageCheck size={17} />}
                    onClick={() => void handleConfirm()}
                    loading={confirming}
                    disabled={Boolean(pendingValidation) || Boolean(pending.duplicate)}
                  >
                    确认入库 {pendingQty > 0 ? `${formatNumber(pendingQty)} 件` : ''}
                  </Button>
                </div>
              </div>
            )
          ) : (
            <div className="card scan-guide-card">
              <div className="scan-guide-icon"><QrCode size={28} /></div>
              <h2>等待扫码</h2>
              <p>当二维码被识别后，这里会显示包装内的物料信息与入库表单，你可以核对数量、单价与库位后再确认。</p>
              <ol className="scan-guide-steps">
                <li><span>1</span><div><strong>识别包装码</strong><small>摄像头、图片或扫码枪均可；同一包装 pdi 只允许入库一次。</small></div></li>
                <li><span>2</span><div><strong>自动补全立创资料</strong><small>根据 pc（立创编号）带出型号、品牌、封装、分类、参考价与参数。</small></div></li>
                <li><span>3</span><div><strong>确认数量与库位</strong><small>默认使用二维码中的数量与订单号；修改后点击确认即可完成入库。</small></div></li>
              </ol>
              <div className="scan-guide-sample">
                <span>立创小包标签示例</span>
                <code>{'{on:SO…,pc:C…,pm:…,qty:100,mc:..,cc:..,pdi:…,hp:..}'}</code>
              </div>
              <div className="scan-guide-tip"><Info size={15} /> 扫描 LanStock 物料标签会自动跳转到扫码出库。</div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function SpanIcon() {
  return <ScanLine size={19} />;
}

function extractCodeForLink(raw: string): string {
  const m = raw.toUpperCase().match(/C\d{3,}/);
  return m ? m[0] : '';
}
