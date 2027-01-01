import { useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ClipboardPaste,
  FileDown,
  FileSpreadsheet,
  Info,
  Loader2,
  RotateCcw,
  Sparkles,
  UploadCloud
} from 'lucide-react';
import { repo } from '@/db/repository';
import { useApp } from '@/context/AppContext';
import { useToast } from '@/context/ToastContext';
import { PageHeader, InlineAlert } from '@/components/ui/Misc';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Field, Input, Textarea } from '@/components/ui/Field';
import { FileDrop } from '@/components/ui/FileDrop';
import { ItemGlyph } from '@/components/ui/ItemGlyph';
import { parseOrderFile, parseOrderText, type ParsedOrder } from '@/lib/parsers/orders';
import { applyLcscMetadata, lookupLcscMetadata } from '@/lib/lcsc-enrichment';
import { downloadTemplateCsv } from '@/lib/exporters';
import { formatMoney, formatNumber } from '@/lib/format';
import { getReversedOperationIds } from '@/lib/inventory';
import { mpnKey, normCode, parseMoney, parseQty } from '@/lib/normalize';
import { shortHash } from '@/lib/utils';
import type { LcscProduct } from '@shared/contracts';

type DraftLine = {
  key: string;
  lineNo: number;
  lcscCode: string;
  mpn: string;
  brand: string;
  pkg: string;
  description: string;
  category: string;
  params: Record<string, string>;
  imageUrl: string;
  datasheetUrl: string;
  productUrl: string;
  qtyInput: string;
  priceInput: string;
  duplicate: boolean;
  include: boolean;
  enriched: boolean;
};

type PreviewMeta = {
  sourceLabel: string;
  fingerprint: string;
  orderKey: string;
  orderNo: string;
  orderDate: string;
  sourceKind: 'table' | 'text';
  warnings: string[];
};

const SAMPLE_ORDER = [
  '订单编号,SO20261228999',
  '下单时间,2026-12-28 10:00:00',
  '商品编号,厂家型号,商品名称,品牌,封装,订购数量(修改后),发货数量,商品单价',
  'C8734,STM32F103C8T6,主流增强型 ARM Cortex-M3 MCU 64KB Flash,ST(意法半导体),LQFP-48,10,10,8.90',
  'C25804,0603WAF1002T5E,厚膜电阻 10kΩ ±1% 100mW,UNI-ROYAL(厚声),0603,200,200,0.0043',
  'C7593,NE555DR,精密定时器 4.5V~16V,TI(德州仪器),SOIC-8,20,20,0.38'
].join('\n');

const MAX_ORDER_LINES = 500;

function lineIssue(line: DraftLine): string {
  const qty = parseQty(line.qtyInput);
  if (qty === null || qty <= 0) return '数量无效';
  const price = parseMoney(line.priceInput);
  if (price === null) return '单价无效';
  if (!normCode(line.lcscCode) && !line.mpn.trim()) return '缺少型号或编号';
  return '';
}

function enrichDraftLine(line: DraftLine, product: LcscProduct): DraftLine {
  const meta = applyLcscMetadata(
    {
      lcscCode: line.lcscCode,
      mpn: line.mpn,
      brand: line.brand,
      pkg: line.pkg,
      category: line.category,
      description: line.description,
      params: line.params,
      datasheetUrl: line.datasheetUrl,
      productUrl: line.productUrl,
      imageUrl: line.imageUrl
    },
    product
  );
  return {
    ...line,
    mpn: meta.mpn || '',
    brand: meta.brand || '',
    pkg: meta.pkg || '',
    category: meta.category || '',
    description: meta.description || '',
    params: meta.params || {},
    datasheetUrl: meta.datasheetUrl || '',
    productUrl: meta.productUrl || '',
    imageUrl: meta.imageUrl || '',
    enriched: true
  };
}

export default function OrderImport() {
  const { items, movements, operations, settings, refresh } = useApp();
  const toast = useToast();
  const navigate = useNavigate();
  const [mode, setMode] = useState<'file' | 'paste'>('file');
  const [pasteText, setPasteText] = useState('');
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState('');
  const [meta, setMeta] = useState<PreviewMeta | null>(null);
  const [draft, setDraft] = useState<DraftLine[]>([]);
  const [defaultLocation, setDefaultLocation] = useState(settings.defaultLocation);
  const [batch, setBatch] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [enriching, setEnriching] = useState<{ done: number; total: number } | null>(null);
  /** 同步锁：同一时刻只允许一个补全/入库/重置操作，避免同一事件循环内并发点击绕过状态判断。 */
  const operationLockRef = useRef(false);

  const locations = useMemo(
    () => Array.from(new Set([settings.defaultLocation, ...items.filter((i) => !i.deletedAt).map((i) => i.location)].filter(Boolean))),
    [items, settings.defaultLocation]
  );

  const buildPreview = (parsed: ParsedOrder, sourceLabel: string, fingerprint: string) => {
    if (parsed.lines.length > MAX_ORDER_LINES) {
      throw new Error(`单次最多导入 ${MAX_ORDER_LINES} 行订单明细，当前解析到 ${parsed.lines.length} 行，请拆分为多个订单文件后再试`);
    }
    const orderKey = parsed.orderNo || `FILE-${fingerprint}`;
    const reversed = getReversedOperationIds(operations);
    const activeSourceKeys = new Set<string>();
    for (const m of movements) {
      if (m.type === 'in' && m.sourceKey && !reversed.has(m.operationId)) activeSourceKeys.add(m.sourceKey);
    }
    const orderAlready = Boolean(
      parsed.orderNo && operations.some((o) => o.method === 'order' && o.ref === parsed.orderNo && !reversed.has(o.id))
    );
    const lines: DraftLine[] = parsed.lines.map((line) => {
      const part = normCode(line.lcscCode) || mpnKey(line.mpn) || `row${line.lineNo}`;
      const key = `order:${orderKey}:${line.lineNo}:${part}`;
      const duplicate = orderAlready || activeSourceKeys.has(key);
      return {
        key,
        lineNo: line.lineNo,
        lcscCode: line.lcscCode,
        mpn: line.mpn,
        brand: line.brand,
        pkg: line.pkg,
        description: line.description,
        category: '',
        params: {},
        imageUrl: '',
        datasheetUrl: '',
        productUrl: '',
        qtyInput: String(line.qty),
        priceInput: String(line.unitPrice),
        duplicate,
        include: !duplicate,
        enriched: false
      };
    });
    setMeta({
      sourceLabel,
      fingerprint,
      orderKey,
      orderNo: parsed.orderNo,
      orderDate: parsed.orderDate,
      sourceKind: parsed.sourceKind,
      warnings: parsed.warnings
    });
    setDraft(lines);
    setDefaultLocation(settings.defaultLocation);
    setBatch(parsed.orderNo || '');
    setParseError('');
  };

  const resetPreview = () => {
    if (operationLockRef.current) return;
    setMeta(null);
    setDraft([]);
    setParseError('');
  };

  const handleFile = async (file: File) => {
    setParsing(true);
    setParseError('');
    try {
      const buffer = await file.arrayBuffer();
      const fingerprint = shortHash(buffer);
      const parsed = await parseOrderFile(buffer, file.name);
      buildPreview(parsed, file.name, fingerprint);
      toast.success('订单解析完成', `识别到 ${parsed.lines.length} 行商品明细${parsed.orderNo ? `，订单号 ${parsed.orderNo}` : ''}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : '无法解析订单文件';
      setParseError(message);
      toast.error('订单解析失败', message);
    } finally {
      setParsing(false);
    }
  };

  const handlePasteParse = () => {
    setParsing(true);
    setParseError('');
    try {
      const text = pasteText.trim();
      if (!text) {
        setParseError('请先粘贴订单明细文本');
        return;
      }
      const parsed = parseOrderText(text, { fileName: '粘贴的订单明细' });
      if (!parsed) throw new Error('没有识别到订单明细。请确认包含“商品编号 / 厂家型号 / 数量 / 单价”等信息');
      const fingerprint = shortHash(text);
      buildPreview(parsed, '粘贴的订单明细', fingerprint);
      toast.success('订单解析完成', `识别到 ${parsed.lines.length} 行商品明细${parsed.orderNo ? `，订单号 ${parsed.orderNo}` : ''}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : '无法解析粘贴内容';
      setParseError(message);
      toast.error('解析失败', message);
    } finally {
      setParsing(false);
    }
  };

  const loadSample = () => {
    setMode('paste');
    setPasteText(SAMPLE_ORDER);
    setParseError('');
    setTimeout(() => {
      document.getElementById('order-paste')?.focus();
      toast.info('已填入示例订单', '点击“解析订单明细”查看预览，可用来快速体验整个入库流程。');
    }, 50);
  };

  const updateDraft = (key: string, patch: Partial<DraftLine>) => {
    setDraft((rows) => rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  };

  const selectedRows = draft.filter((d) => d.include && !d.duplicate);
  const duplicateCount = draft.filter((d) => d.duplicate).length;
  const invalidCount = selectedRows.filter((d) => lineIssue(d)).length;
  const totalQty = selectedRows.reduce((sum, d) => sum + (parseQty(d.qtyInput) ?? 0), 0);
  const totalAmount = selectedRows.reduce((sum, d) => sum + (parseQty(d.qtyInput) ?? 0) * (parseMoney(d.priceInput) ?? 0), 0);
  const missingInfoRows = draft.filter(
    (d) =>
      d.include &&
      !d.duplicate &&
      Boolean(normCode(d.lcscCode)) &&
      (!d.enriched ||
        !d.mpn ||
        !d.brand ||
        !d.pkg ||
        !d.description ||
        !d.category)
  );

  const handleEnrich = async () => {
    const targets = missingInfoRows;
    if (targets.length === 0) {
      toast.info('当前订单信息完整', '所选含立创编号的行已有主图、参数与基础资料。');
      return;
    }
    if (operationLockRef.current) return;
    operationLockRef.current = true;
    const uniqueCount = new Set(targets.map((line) => normCode(line.lcscCode))).size;
    setEnriching({ done: 0, total: uniqueCount });
    try {
      const batch = await lookupLcscMetadata(
        targets.map((line) => ({ lcscCode: line.lcscCode, productUrl: line.productUrl })),
        { onProgress: (done, total) => setEnriching({ done, total }) }
      );
      const productsByKey = new Map<string, LcscProduct>();
      for (let i = 0; i < targets.length; i += 1) {
        const product = batch.products[i];
        if (!product) continue;
        productsByKey.set(targets[i].key, product);
      }
      if (productsByKey.size > 0) {
        // 在更新函数中基于“当前最新行”合并资料，保留补全期间用户已修改的数量、单价与勾选状态。
        setDraft((rows) =>
          rows.map((row) => {
            const product = productsByKey.get(row.key);
            if (!product) return row;
            const next = enrichDraftLine(row, product);
            if ((parseMoney(row.priceInput) ?? 0) === 0 && product.price > 0) {
              next.priceInput = String(product.price);
            }
            return next;
          })
        );
        const missing = targets.length - productsByKey.size;
        toast.success(
          '已从立创商城补全资料',
          `成功补全 ${productsByKey.size} 行的主图、参数与基础资料${missing > 0 ? `；${missing} 行未查到或查询失败，不影响继续入库` : ''}。`
        );
      } else {
        toast.warning('没有补全任何行', '可能是网络不可用、编号不存在或服务暂时不可达，不影响直接导入。');
      }
    } finally {
      operationLockRef.current = false;
      setEnriching(null);
    }
  };

  const handleConfirm = async () => {
    if (!meta) return;
    if (operationLockRef.current) {
      toast.info('正在处理中', '请等待当前补全或入库操作完成。');
      return;
    }
    if (selectedRows.length === 0) {
      toast.warning('没有可入库的行', '请至少勾选一行未重复的订单明细。');
      return;
    }
    if (invalidCount > 0) {
      toast.error('还有无效行', '请修正标红的数量、单价或物料信息，或取消勾选这些行。');
      return;
    }
    const location = defaultLocation.trim() || settings.defaultLocation;
    if (!location) {
      toast.warning('请填写默认库位');
      return;
    }
    operationLockRef.current = true;
    setSubmitting(true);
    try {
      // 正常订单入库同样自动补全：对缺主图或参数的立创编号行查询商品详情。
      const pendingLines = selectedRows.filter(
        (line) => Boolean(normCode(line.lcscCode)) && (!line.imageUrl || Object.keys(line.params).length === 0)
      );
      const productsByKey = new Map<string, LcscProduct>();
      if (pendingLines.length > 0) {
        const uniqueCount = new Set(pendingLines.map((line) => normCode(line.lcscCode))).size;
        setEnriching({ done: 0, total: uniqueCount });
        const fetched = await lookupLcscMetadata(
          pendingLines.map((line) => ({ lcscCode: line.lcscCode, productUrl: line.productUrl })),
          { onProgress: (done, total) => setEnriching({ done, total }) }
        );
        pendingLines.forEach((line, index) => {
          const product = fetched.products[index];
          if (product) productsByKey.set(line.key, product);
        });
        if (productsByKey.size > 0) {
          setDraft((rows) =>
            rows.map((row) => {
              const product = productsByKey.get(row.key);
              return product ? enrichDraftLine(row, product) : row;
            })
          );
        }
      }
      const finalLines = selectedRows.map((line) => {
        const product = productsByKey.get(line.key);
        return product ? enrichDraftLine(line, product) : line;
      });
      const inputs = finalLines.map((line) => ({
        lcscCode: normCode(line.lcscCode),
        mpn: line.mpn.trim() || normCode(line.lcscCode),
        brand: line.brand,
        pkg: line.pkg,
        category: line.category,
        description: line.description,
        params: line.params || {},
        datasheetUrl: line.datasheetUrl || '',
        productUrl: line.productUrl || '',
        imageUrl: line.imageUrl || '',
        supplier: line.lcscCode ? '立创商城' : '',
        location,
        batch: batch.trim(),
        qty: parseQty(line.qtyInput) ?? 0,
        unitCost: parseMoney(line.priceInput) ?? 0,
        minStock: settings.defaultMinStock,
        sourceKey: line.key
      }));
      const title = meta.orderNo ? `订单入库 · ${meta.orderNo}` : `订单入库 · ${meta.sourceLabel}`;
      const res = await repo.inbound(inputs, {
        method: 'order',
        actor: settings.actorName,
        title,
        ref: meta.orderNo || meta.orderKey,
        note: `导入 ${inputs.length} 行，共 ${formatNumber(totalQty)} 件${meta.orderDate ? `，下单时间 ${meta.orderDate}` : ''}`,
        sourceFile: meta.sourceLabel
      });
      if (!res.operation) {
        toast.warning('没有新的入库', res.skipped[0]?.message ?? '所有行可能已被其他设备入库，请刷新后重试。');
        await refresh();
        return;
      }
      await refresh();
      const skippedText = res.skipped.length > 0 ? `，另有 ${res.skipped.length} 行因重复或无效被跳过` : '';
      toast.success('订单入库完成', `已入库 ${res.results.length} 行、共 ${formatNumber(res.results.reduce((s, r) => s + (r.stockAfter - r.stockBefore), 0))} 件${skippedText}`);
      navigate(`/history?focus=${encodeURIComponent(res.operation.id)}`);
    } catch (err) {
      toast.error('入库失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      operationLockRef.current = false;
      setSubmitting(false);
      setEnriching(null);
    }
  };

  return (
    <div className="order-import-page">
      <PageHeader
        backTo="/inbound"
        backLabel="返回入库工作台"
        eyebrow="ORDER IMPORT"
        title="导入订单入库"
        description="上传立创商城 / 嘉立创订单明细，或粘贴订单文本。系统会自动识别表头与订单号、对已入库的订单行去重，并在确认入库时自动补全立创主图、规格参数与缺失资料。"
        actions={
          meta ? (
            <Button variant="secondary" icon={<RotateCcw size={15} />} onClick={resetPreview} disabled={submitting || enriching !== null}>
              重新导入
            </Button>
          ) : (
            <Button variant="secondary" icon={<FileDown size={15} />} onClick={() => { void downloadTemplateCsv('order').catch((err) => toast.error('模板下载失败', err instanceof Error ? err.message : '请稍后重试')); }}>
              下载订单模板
            </Button>
          )
        }
      />

      {!meta ? (
        <div className="intake-layout">
          <div className="card intake-card">
            <div className="segmented-tabs" role="tablist" aria-label="订单来源">
              <button type="button" role="tab" aria-selected={mode === 'file'} className={mode === 'file' ? 'is-active' : ''} onClick={() => setMode('file')}>
                <UploadCloud size={16} /> 上传订单文件
              </button>
              <button type="button" role="tab" aria-selected={mode === 'paste'} className={mode === 'paste' ? 'is-active' : ''} onClick={() => setMode('paste')}>
                <ClipboardPaste size={16} /> 粘贴订单明细
              </button>
            </div>

            {mode === 'file' ? (
              <div className="intake-body">
                <FileDrop
                  accept=".csv,.xlsx,.xlsm,.tsv,.txt"
                  onFile={(file) => void handleFile(file)}
                  title={parsing ? '正在解析订单…' : '点击选择订单文件，或将文件拖到这里'}
                  hint="支持 .xlsx / .xlsm / .csv / .tsv / .txt · 单次最多 500 行 · 兼容中文 Excel 导出的 GBK 编码 CSV"
                  icon={parsing ? <Loader2 size={24} className="spin" /> : <FileSpreadsheet size={24} />}
                />
                <div className="intake-or"><span>或者</span></div>
                <div className="intake-simple-actions">
                  <Button variant="secondary" icon={<ClipboardPaste size={15} />} onClick={() => setMode('paste')}>
                    改为粘贴订单明细
                  </Button>
                  <Button variant="ghost" icon={<Sparkles size={15} />} onClick={loadSample}>
                    载入示例订单
                  </Button>
                </div>
              </div>
            ) : (
              <div className="intake-body">
                <Field
                  label="粘贴订单明细"
                  hint="支持从 Excel / WPS 复制带表头的表格，或按行粘贴“C8734 STM32F103C8T6 10 8.90”。"
                  htmlFor="order-paste"
                >
                  <Textarea
                    id="order-paste"
                    rows={12}
                    value={pasteText}
                    onChange={(e) => setPasteText(e.target.value)}
                    placeholder={'订单编号,SO202612280001\n商品编号,厂家型号,商品名称,品牌,封装,订购数量(修改后),发货数量,商品单价\nC8734,STM32F103C8T6,主流增强型MCU,ST(意法半导体),LQFP-48,10,10,8.90\nC25804,0603WAF1002T5E,厚膜电阻 10kΩ,UNI-ROYAL(厚声),0603,200,200,0.0043'}
                    className="paste-area"
                  />
                </Field>
                <div className="intake-paste-actions">
                  <Button variant="ghost" icon={<Sparkles size={15} />} onClick={loadSample} disabled={parsing}>
                    载入示例订单
                  </Button>
                  <span className="flex-spacer" />
                  <Button icon={parsing ? <Loader2 size={16} className="spin" /> : <ArrowRight size={16} />} onClick={handlePasteParse} disabled={parsing || !pasteText.trim()}>
                    {parsing ? '解析中…' : '解析订单明细'}
                  </Button>
                </div>
              </div>
            )}

            {parseError && (
              <InlineAlert tone="danger" title="解析失败" icon={<AlertTriangle size={18} />} className="intake-error">
                {parseError}
              </InlineAlert>
            )}
          </div>

          <aside className="intake-aside">
            <div className="card info-card">
              <div className="info-card-icon"><CheckCircle2 size={20} /></div>
              <h3>支持哪些订单？</h3>
              <ul className="check-list">
                <li><CheckCircle2 size={15} /><span>立创商城订单详情导出的 CSV / Excel</span></li>
                <li><CheckCircle2 size={15} /><span>嘉立创 SMT / 元件订单明细（含“商品编号、厂家型号、发货数量”）</span></li>
                <li><CheckCircle2 size={15} /><span>从订单页复制、带表头的 Tab 分隔文本</span></li>
                <li><CheckCircle2 size={15} /><span>按行整理的文本：“编号 型号 数量 单价”</span></li>
              </ul>
            </div>
            <div className="card info-card info-soft">
              <div className="info-card-icon amber"><Info size={20} /></div>
              <h3>入库前请留意</h3>
              <ul className="check-list">
                <li><Info size={15} /><span>同一订单中“发货数量”优先于“订购数量”，你可以在预览中逐行修改。</span></li>
                <li><Info size={15} /><span>有订单号的订单会被记录；重复导入同一订单时会自动标记并跳过。</span></li>
                <li><Info size={15} /><span>含立创编号的行在确认入库时会自动补全主图、参数、类目及缺失的基础资料；也可提前点击“从立创补全资料”预览。</span></li>
              </ul>
            </div>
            <div className="card info-card info-green">
              <div className="info-card-icon green"><FileDown size={20} /></div>
              <h3>没有现成文件？</h3>
              <p>下载标准订单模板，用 Excel 或 WPS 填入订单明细后再上传。模板包含订单号、商品编号、厂家型号、数量与单价列。</p>
              <button type="button" className="text-link" onClick={() => { void downloadTemplateCsv('order').catch((err) => toast.error('模板下载失败', err instanceof Error ? err.message : '请稍后重试')); }}>
                下载订单模板 <ArrowRight size={14} />
              </button>
            </div>
          </aside>
        </div>
      ) : (
        <div className="order-preview">
          <div className="card preview-toolbar">
            <div className="preview-meta-main">
              <span className="preview-file-icon"><FileSpreadsheet size={20} /></span>
              <div>
                <div className="preview-file-name">{meta.sourceLabel}</div>
                <div className="preview-file-sub">
                  {meta.orderNo ? <>订单号 <strong className="mono">{meta.orderNo}</strong></> : '未识别到订单号，将按文件指纹防止重复导入'}
                  {meta.orderDate && <span> · 下单时间 {meta.orderDate}</span>}
                  <span> · 解析到 {draft.length} 行</span>
                </div>
              </div>
            </div>
            <div className="preview-toolbar-actions">
              {missingInfoRows.length > 0 && (
              <Button variant="secondary" size="sm" icon={<Sparkles size={15} />} onClick={() => void handleEnrich()} disabled={enriching !== null || submitting}>
                  {enriching ? `补全中 ${enriching.done}/${enriching.total}` : `从立创补全资料 (${missingInfoRows.length})`}
                </Button>
              )}
              <Button variant="ghost" size="sm" icon={<RotateCcw size={15} />} onClick={resetPreview} disabled={submitting || enriching !== null}>
                重新选择
              </Button>
            </div>
          </div>

          {meta.warnings.length > 0 && (
            <InlineAlert tone="warning" icon={<AlertTriangle size={18} />} title={`解析时有 ${meta.warnings.length} 条提示`}>
              {meta.warnings.slice(0, 4).join('；')}{meta.warnings.length > 4 ? ' …' : ''}
            </InlineAlert>
          )}
          {duplicateCount > 0 && (
            <InlineAlert tone="info" icon={<Info size={18} />} title={`检测到 ${duplicateCount} 行可能已经入库`}>
              重复行已自动取消勾选，不会再次增加库存。如果之前入错了，请先在“流水”中撤销原入库单，再重新导入这张订单。
            </InlineAlert>
          )}

          <div className="card settings-inline-card">
            <div className="settings-inline-head">
              <span className="inline-step">1</span>
              <div>
                <strong>确认入库位置</strong>
                <small>本次选中的所有行都会进入相同的库位与批次，方便按订单 / 货架管理。</small>
              </div>
            </div>
            <div className="settings-inline-fields">
              <Field label="默认库位" htmlFor="order-location">
                <Input
                  id="order-location"
                  list="order-location-list"
                  value={defaultLocation}
                  onChange={(e) => setDefaultLocation(e.target.value)}
                  disabled={submitting || enriching !== null}
                  placeholder="例如 A-01"
                />
                <datalist id="order-location-list">
                  {locations.map((loc) => <option key={loc} value={loc} />)}
                </datalist>
              </Field>
              <Field label="批次 / 订单号" hint="默认使用解析到的订单号，可修改或留空" htmlFor="order-batch">
                <Input id="order-batch" value={batch} onChange={(e) => setBatch(e.target.value)} placeholder="例如 SO20261228001" disabled={submitting || enriching !== null} />
              </Field>
            </div>
          </div>

          <div className="card order-table-card">
            <div className="order-table-head">
              <div>
                <span className="inline-step">2</span>
                <div>
                  <strong>核对明细与数量</strong>
                  <small>可修改每行的数量与单价；取消勾选可跳过某一行。</small>
                </div>
              </div>
              <div className="order-table-legend">
                <Badge tone="green">可入库 {draft.filter((d) => !d.duplicate).length}</Badge>
                {duplicateCount > 0 && <Badge tone="neutral">已入库 {duplicateCount}</Badge>}
              </div>
            </div>
            <div className="order-table-wrap">
              <table className="order-table">
                <thead>
                  <tr>
                    <th className="col-check">入库</th>
                    <th>行号</th>
                    <th>物料信息</th>
                    <th>立创编号</th>
                    <th>品牌 / 封装</th>
                    <th className="col-qty">数量</th>
                    <th className="col-price">单价（¥）</th>
                    <th className="num">小计</th>
                  </tr>
                </thead>
                <tbody>
                  {draft.map((line) => {
                    const issue = line.include && !line.duplicate ? lineIssue(line) : '';
                    const qty = parseQty(line.qtyInput) ?? 0;
                    const price = parseMoney(line.priceInput) ?? 0;
                    return (
                      <tr key={line.key} className={line.duplicate ? 'is-duplicate' : !line.include ? 'is-skipped' : issue ? 'is-invalid' : ''}>
                        <td className="col-check">
                          <input
                            type="checkbox"
                            aria-label={`入库第 ${line.lineNo} 行`}
                            checked={line.include}
                            disabled={line.duplicate || submitting || enriching !== null}
                            onChange={(e) => updateDraft(line.key, { include: e.target.checked })}
                          />
                        </td>
                        <td>
                          <div className="order-line-no">
                            <span>{line.lineNo}</span>
                            {line.duplicate ? <Badge tone="neutral">已入库</Badge> : issue ? <Badge tone="red">{issue}</Badge> : line.enriched ? <Badge tone="blue">已补全</Badge> : line.include ? <Badge tone="green">待入库</Badge> : <Badge tone="outline">已跳过</Badge>}
                          </div>
                        </td>
                        <td className="col-material">
                          <div className="order-material">
                            <ItemGlyph category={line.category} imageUrl={line.imageUrl} size="sm" />
                            <div className="order-material-text">
                              <strong>{line.mpn || normCode(line.lcscCode) || '未知型号'}</strong>
                              <small>{line.description || '暂无物料描述'}</small>
                            </div>
                          </div>
                        </td>
                        <td>
                          {line.lcscCode ? <span className="code-tag small">{line.lcscCode}</span> : <span className="muted">—</span>}
                        </td>
                        <td>
                          <span className="order-brand">{line.brand || '—'}</span>
                          <small className="mono order-pkg">{line.pkg || '—'}</small>
                        </td>
                        <td className="col-qty">
                          <input
                            className={`cell-input ${line.include && !line.duplicate && (parseQty(line.qtyInput) ?? 0) <= 0 ? 'is-invalid' : ''}`}
                            type="number"
                            min={1}
                            step={1}
                            inputMode="numeric"
                            aria-label={`第 ${line.lineNo} 行数量`}
                            value={line.qtyInput}
                            disabled={line.duplicate || !line.include || submitting || enriching !== null}
                            onChange={(e) => updateDraft(line.key, { qtyInput: e.target.value })}
                          />
                        </td>
                        <td className="col-price">
                          <div className="cell-price">
                            <span>¥</span>
                            <input
                              className={`cell-input ${line.include && !line.duplicate && parseMoney(line.priceInput) === null ? 'is-invalid' : ''}`}
                              type="number"
                              min={0}
                              step="0.0001"
                              inputMode="decimal"
                              aria-label={`第 ${line.lineNo} 行单价`}
                              value={line.priceInput}
                              disabled={line.duplicate || !line.include || submitting || enriching !== null}
                              onChange={(e) => updateDraft(line.key, { priceInput: e.target.value })}
                            />
                          </div>
                        </td>
                        <td className="num order-subtotal">{line.duplicate || !line.include ? '—' : formatMoney(qty * price)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="order-confirm-bar">
              <div className="order-summary">
                <div>
                  <span>已选行数</span>
                  <strong>{selectedRows.length}<small> / {draft.length} 行</small></strong>
                </div>
                <div>
                  <span>总数量</span>
                  <strong>{formatNumber(totalQty)}<small> 件</small></strong>
                </div>
                <div>
                  <span>预计金额</span>
                  <strong>{formatMoney(totalAmount)}</strong>
                </div>
                <div className="summary-location">
                  <span>入库到</span>
                  <strong>{defaultLocation.trim() || '未填库位'}{batch.trim() ? ` / ${batch.trim()}` : ''}</strong>
                </div>
              </div>
              <div className="order-confirm-actions">
                {invalidCount > 0 && (
                  <span className="confirm-warning"><AlertTriangle size={14} /> 有 {invalidCount} 行信息无效，请先修正或取消勾选</span>
                )}
                <Button variant="secondary" onClick={resetPreview} disabled={submitting || enriching !== null}>
                  取消
                </Button>
                <Button
                  icon={<CheckCircle2 size={17} />}
                  loading={submitting}
                  onClick={() => void handleConfirm()}
                  disabled={selectedRows.length === 0 || invalidCount > 0 || submitting || enriching !== null}
                >
                  {submitting
                    ? enriching
                      ? `正在补全资料 ${enriching.done}/${enriching.total}`
                      : '正在入库…'
                    : selectedRows.length === 0
                      ? '没有可入库的行'
                      : `确认入库 ${selectedRows.length} 项`}
                </Button>
              </div>
            </div>
          </div>

          <div className="order-foot-note">
            <Info size={15} />
            <span>确认后会生成一张订单入库单：同一物料、库位与批次会自动合并并计算移动加权均价；如需更正，可在流水中撤销。</span>
          </div>
        </div>
      )}
    </div>
  );
}
