import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ClipboardPaste,
  FileDown,
  FileSpreadsheet,
  Info,
  Layers,
  ListChecks,
  Loader2,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  UploadCloud
} from 'lucide-react';
import { repo } from '@/db/repository';
import { useApp } from '@/context/AppContext';
import { useToast } from '@/context/ToastContext';
import { PageHeader, InlineAlert } from '@/components/ui/Misc';
import { Button } from '@/components/ui/Button';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { Field, Input, Textarea } from '@/components/ui/Field';
import { FileDrop } from '@/components/ui/FileDrop';
import { Switch } from '@/components/ui/Misc';
import { InventoryItemPicker } from '@/components/inventory/ItemPicker';
import { parseBomFile, parseBomText, type ParsedBom } from '@/lib/parsers/bom';
import { planOutboundForPool } from '@/lib/inventory';
import type { PlannedOutboundLine } from '@/types';
import { downloadTemplateCsv } from '@/lib/exporters';
import { cn } from '@/lib/cn';
import { formatMoney, formatNumber } from '@/lib/format';
import type { OutboundRequirement } from '@/types';

type BomDraftLine = {
  key: string;
  lineNo: number;
  lcscCode: string;
  mpn: string;
  value: string;
  pkg: string;
  description: string;
  designators: string;
  baseQty: number;
  preferredItemId?: string;
};

const SAMPLE_BOM = [
  '项目名称: 环境节点主板 V1.2',
  'Comment,Designator,Footprint,Quantity,Manufacturer Part,Supplier Part,Description',
  '10k,"R1-R20",0603,20,0603WAF1002T5E,C25804,贴片电阻',
  '100nF,"C1-C12",0603,12,CL10B104KB8NNNC,C1591,贴片电容',
  'STM32F103C8T6,U1,LQFP-48,1,STM32F103C8T6,C8734,主控 MCU',
  'ESP32-S3-WROOM-1-N16R8,U2,SMD,1,ESP32-S3-WROOM-1-N16R8,C2913202,Wi-Fi 模组',
  'NE555DR,U3,SOIC-8,1,NE555DR,C7593,定时器',
  'AMS1117-3.3,"U4, U5",SOT-89-3L,2,AMS1117-3.3,C20628883,LDO',
  'SS34,"D1, D2",SMA,2,SS34,C7420365,肖特基二极管',
  'TYPEC-16P,J1,SMD,1,TYPEC-16P,C53207138,Type-C 母座'
].join('\n');

const MAX_BOM_LINES = 1000;

function stripExt(name: string): string {
  return name.replace(/\.[^.]+$/, '');
}

function statusMeta(line: PlannedOutboundLine): { tone: BadgeTone; label: string } {
  if (line.status === 'full') return { tone: 'green', label: '库存充足' };
  if (line.status === 'partial') return { tone: 'amber', label: '部分可出' };
  if (line.status === 'shortage') return { tone: 'red', label: '库存不足' };
  return { tone: 'neutral', label: '未匹配' };
}

function matchLabel(line: PlannedOutboundLine): string {
  if (line.matchedBy === 'lcsc') return '立创编号匹配';
  if (line.matchedBy === 'mpn') return '型号匹配';
  if (line.matchedBy === 'manual') return '手动指定';
  return '未匹配到库存';
}

export default function BomOutbound() {
  const { items, settings, refresh } = useApp();
  const toast = useToast();
  const navigate = useNavigate();
  const [mode, setMode] = useState<'file' | 'paste'>('file');
  const [pasteText, setPasteText] = useState('');
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState('');
  const [sourceLabel, setSourceLabel] = useState('');
  const [draft, setDraft] = useState<BomDraftLine[]>([]);
  const [bomWarnings, setBomWarnings] = useState<string[]>([]);
  const [projectName, setProjectName] = useState('');
  const [multiplierInput, setMultiplierInput] = useState('1');
  const [allowPartial, setAllowPartial] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const allItems = useMemo(() => items.filter((i) => !i.deletedAt), [items]);
  const itemMap = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);

  const multiplier = Number(multiplierInput);
  const multiplierValid = multiplierInput.trim() !== '' && Number.isFinite(multiplier) && Number.isInteger(multiplier) && multiplier >= 1;
  const hasPreview = draft.length > 0;

  const requirements: OutboundRequirement[] = useMemo(() => {
    if (!hasPreview || !multiplierValid) return [];
    return draft.map((line) => ({
      id: line.key,
      lcscCode: line.lcscCode,
      mpn: line.mpn || line.value,
      qty: line.baseQty * multiplier,
      preferredItemId: line.preferredItemId,
      label: line.designators || line.value || line.mpn,
      note: [line.designators, line.pkg].filter(Boolean).join(' · ')
    }));
  }, [draft, multiplier, multiplierValid, hasPreview]);

  const poolSelection = useMemo(() => {
    if (!hasPreview || !multiplierValid) return null;
    return planOutboundForPool(items, requirements);
  }, [items, requirements, hasPreview, multiplierValid]);
  const plan = poolSelection?.plan ?? null;
  const planIsDemo = Boolean(plan && poolSelection?.isDemo);

  const loadDraft = (parsed: ParsedBom, label: string) => {
    if (parsed.lines.length > MAX_BOM_LINES) {
      throw new Error(`BOM 超过 ${MAX_BOM_LINES} 行，请拆分后分批配料`);
    }
    const lines: BomDraftLine[] = parsed.lines.map((line, idx) => ({
      key: `bom-${idx}-${line.lineNo}`,
      lineNo: line.lineNo,
      lcscCode: line.lcscCode,
      mpn: line.mpn,
      value: line.value,
      pkg: line.pkg,
      description: line.description,
      designators: line.designators,
      baseQty: line.qty
    }));
    setDraft(lines);
    setBomWarnings(parsed.warnings);
    setSourceLabel(label);
    setProjectName(parsed.projectName || (label !== '粘贴的 BOM' ? stripExt(label) : ''));
    setMultiplierInput('1');
    setAllowPartial(false);
    setParseError('');
  };

  const handleFile = async (file: File) => {
    setParsing(true);
    setParseError('');
    try {
      const buffer = await file.arrayBuffer();
      const parsed = await parseBomFile(buffer, file.name);
      loadDraft(parsed, file.name);
      toast.success('BOM 解析完成', `识别到 ${parsed.lines.length} 种物料，可继续设置生产套数并查看缺料。`);
    } catch (err) {
      const message = err instanceof Error ? err.message : '无法解析 BOM 文件';
      setParseError(message);
      toast.error('BOM 解析失败', message);
    } finally {
      setParsing(false);
    }
  };

  const handlePasteParse = () => {
    setParsing(true);
    setParseError('');
    try {
      const text = pasteText.trim();
      if (!text) throw new Error('请先粘贴 BOM 文本');
      const parsed = parseBomText(text);
      if (!parsed) throw new Error('没有识别到 BOM 表头。请确认包含“位号 / 数量 / 封装 / 制造商编号 / 供应商编号”等列');
      loadDraft(parsed, '粘贴的 BOM');
      toast.success('BOM 解析完成', `识别到 ${parsed.lines.length} 种物料，已按相同物料自动合并。`);
    } catch (err) {
      const message = err instanceof Error ? err.message : '无法解析 BOM 文本';
      setParseError(message);
      toast.error('BOM 解析失败', message);
    } finally {
      setParsing(false);
    }
  };

  const loadSample = () => {
    try {
      const parsed = parseBomText(SAMPLE_BOM);
      if (!parsed) throw new Error('示例 BOM 解析失败');
      setMode('paste');
      setPasteText(SAMPLE_BOM);
      loadDraft(parsed, '环境节点主板_V1.2_BOM.csv');
      toast.success('示例 BOM 已载入', '项目：环境节点主板 V1.2。把套数改为 5 可以看到 ESP32 缺料的效果。');
    } catch (err) {
      toast.error('无法载入示例', err instanceof Error ? err.message : '请稍后重试');
    }
  };

  const resetAll = () => {
    setDraft([]);
    setSourceLabel('');
    setBomWarnings([]);
    setProjectName('');
    setMultiplierInput('1');
    setAllowPartial(false);
    setParseError('');
  };

  const preferredItemIdFor = (lineKey: string): string | undefined => draft.find((d) => d.key === lineKey)?.preferredItemId;
  const setPreferredItem = (lineKey: string, itemId: string | undefined) => {
    setDraft((rows) => rows.map((r) => (r.key === lineKey ? { ...r, preferredItemId: itemId } : r)));
  };

  const confirmDisabled = !plan || !multiplierValid || !projectName.trim() || confirming || plan.totalFulfilled <= 0 || (plan.totalShortage > 0 && !allowPartial);
  const overLimit = requirements.some((r) => !Number.isSafeInteger(r.qty) || r.qty > 1_000_000_000);

  const handleConfirm = async () => {
    if (!plan) return;
    if (!projectName.trim()) {
      toast.warning('请填写项目名称', '项目名称会记录在出库单与每条流水上，方便追溯。');
      return;
    }
    if (!multiplierValid || multiplier < 1) {
      toast.warning('生产套数无效', '请输入大于等于 1 的整数。');
      return;
    }
    if (overLimit) {
      toast.error('需求数量过大', '某一行需求超过 10 亿件，请降低生产套数或拆分为多个工单。');
      return;
    }
    if (plan.totalFulfilled <= 0) {
      toast.warning('没有可出库的物料', '请检查库存匹配，或手动指定库存物料。');
      return;
    }
    if (plan.totalShortage > 0 && !allowPartial) {
      toast.warning('仍有缺料', '关闭“允许部分出库”时无法出库；请开启该选项或调整需求后再试。');
      return;
    }
    setConfirming(true);
    try {
      const project = projectName.trim();
      const res = await repo.outbound(requirements, {
        method: 'bom',
        actor: settings.actorName,
        project,
        title: `BOM 出库 · ${project}`,
        ref: project,
        allowPartial,
        sourceFile: sourceLabel,
        isDemo: planIsDemo,
        note: `BOM ${draft.length} 行，计划 ${multiplier} 套，需求 ${plan.totalRequested} 件，出库 ${plan.totalFulfilled} 件，缺口 ${plan.totalShortage} 件`
      });
      await refresh();
      toast.success(
        'BOM 配料出库完成',
        `已出库 ${plan.lines.filter((l) => l.fulfilled > 0).length} 种物料、共 ${formatNumber(plan.totalFulfilled)} 件${plan.totalShortage > 0 ? `；仍有 ${formatNumber(plan.totalShortage)} 件缺口` : ''}`
      );
      navigate(`/history?focus=${encodeURIComponent(res.operation.id)}`);
    } catch (err) {
      toast.error('BOM 出库失败', err instanceof Error ? err.message : '请刷新库存后重试');
    } finally {
      setConfirming(false);
    }
  };

  return (
    <div className="bom-outbound-page">
      <PageHeader
        backTo="/outbound"
        backLabel="返回出库工作台"
        eyebrow="BOM OUTBOUND"
        title="BOM 配料出库"
        description="导入或粘贴 BOM，按计划生产套数计算需求，自动匹配库存并分析缺料。多批次库存按入库时间 FIFO 扣减，确认前不会改动任何库存。"
        actions={
          hasPreview ? (
            <Button variant="secondary" icon={<RotateCcw size={15} />} onClick={resetAll} disabled={confirming}>
              重新上传 BOM
            </Button>
          ) : (
            <Button variant="secondary" icon={<FileDown size={15} />} onClick={() => { void downloadTemplateCsv('bom').catch((err) => toast.error('模板下载失败', err instanceof Error ? err.message : '请稍后重试')); }}>
              下载 BOM 模板
            </Button>
          )
        }
      />

      {!hasPreview ? (
        <div className="intake-layout">
          <div className="card intake-card">
            <div className="segmented-tabs" role="tablist" aria-label="BOM 来源">
              <button type="button" role="tab" aria-selected={mode === 'file'} className={mode === 'file' ? 'is-active' : ''} onClick={() => setMode('file')}>
                <UploadCloud size={16} /> 上传 BOM 文件
              </button>
              <button type="button" role="tab" aria-selected={mode === 'paste'} className={mode === 'paste' ? 'is-active' : ''} onClick={() => setMode('paste')}>
                <ClipboardPaste size={16} /> 粘贴 BOM 表格
              </button>
            </div>
            {mode === 'file' ? (
              <div className="intake-body">
                <FileDrop
                  accept=".csv,.xlsx,.xlsm,.tsv,.txt"
                  onFile={(file) => void handleFile(file)}
                  title={parsing ? '正在解析 BOM…' : '点击选择 BOM 文件，或将文件拖到这里'}
                  hint="支持 .xlsx / .xlsm / .csv / .tsv / .txt · 单次最多 1,000 行 · 兼容立创 EDA、Altium、KiCad 与常见供应链 BOM"
                  icon={parsing ? <Loader2 size={24} className="spin" /> : <FileSpreadsheet size={24} />}
                />
                <div className="intake-or"><span>或者</span></div>
                <div className="intake-simple-actions">
                  <Button variant="secondary" icon={<ClipboardPaste size={15} />} onClick={() => setMode('paste')}>
                    改为粘贴 BOM 表格
                  </Button>
                  <Button variant="ghost" icon={<Sparkles size={15} />} onClick={loadSample}>
                    载入示例 BOM
                  </Button>
                </div>
              </div>
            ) : (
              <div className="intake-body">
                <Field
                  label="粘贴 BOM 表格"
                  hint="可直接从 Excel / WPS 复制带表头的单元格粘贴，也可粘贴 CSV / Tab 文本。"
                  htmlFor="bom-paste"
                >
                  <Textarea
                    id="bom-paste"
                    rows={12}
                    value={pasteText}
                    onChange={(e) => setPasteText(e.target.value)}
                    placeholder={'项目名称: 主控板 V1\nComment,Designator,Footprint,Quantity,Manufacturer Part,Supplier Part\n100nF,"C1 C2",0603,2,CL10B104KB8NNNC,C1591\n10k,"R1-R10",0603,10,0603WAF1002T5E,C25804'}
                    className="paste-area"
                  />
                </Field>
                <div className="intake-paste-actions">
                  <Button variant="ghost" icon={<Sparkles size={15} />} onClick={loadSample} disabled={parsing}>
                    载入示例 BOM
                  </Button>
                  <span className="flex-spacer" />
                  <Button icon={parsing ? <Loader2 size={16} className="spin" /> : <ArrowRight size={16} />} onClick={handlePasteParse} disabled={parsing || !pasteText.trim()}>
                    {parsing ? '解析中…' : '解析 BOM 并预览'}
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
              <div className="info-card-icon"><Layers size={20} /></div>
              <h3>BOM 配料如何工作？</h3>
              <ul className="check-list">
                <li><CheckCircle2 size={15} /><span>读取每行的用量，再乘以“计划生产套数”得到总需求。</span></li>
                <li><CheckCircle2 size={15} /><span>优先按立创编号匹配库存，其次按型号匹配；相同物料会自动合并。</span></li>
                <li><CheckCircle2 size={15} /><span>多批次按入库时间 FIFO 自动分配，未匹配行可手动指定库存物料。</span></li>
                <li><CheckCircle2 size={15} /><span>确认前只预览不扣库存；确认后才生成可撤销的出库单。</span></li>
              </ul>
            </div>
            <div className="card info-card info-soft">
              <div className="info-card-icon blue"><Info size={20} /></div>
              <h3>可识别的常见列名</h3>
              <div className="alias-cloud">
                {['位号 / Designator', '数量 / Quantity', 'Comment / Value', '封装 / Footprint', '制造商编号 / MPN', '供应商编号 / Supplier Part', '商品编号'].map((t) => (
                  <span key={t}>{t}</span>
                ))}
              </div>
              <p className="info-card-note">无需严格模板：只要表头中出现可识别的列名即可。列名支持中英文与大小写混用。</p>
            </div>
            <div className="card info-card info-green">
              <div className="info-card-icon green"><ShieldAlert size={20} /></div>
              <h3>缺料时怎么办？</h3>
              <p>缺料行会标红并列出缺口。你可以把套数改小、手动指定其它库存批次，或开启“允许部分出库”先领有货的部分；也可以导出缺料清单继续采购。</p>
              <button type="button" className="text-link" onClick={loadSample}>
                用示例 BOM 体验缺料分析 <ArrowRight size={14} />
              </button>
            </div>
          </aside>
        </div>
      ) : (
        <div className="bom-preview">
          <div className="card preview-toolbar">
            <div className="preview-meta-main">
              <span className="preview-file-icon"><ListChecks size={20} /></span>
              <div>
                <div className="preview-file-name">{sourceLabel}</div>
                <div className="preview-file-sub">
                  共 {draft.length} 种物料 · 基础需求 {formatNumber(draft.reduce((s, d) => s + d.baseQty, 0))} 件/套
                  {bomWarnings.length > 0 ? ` · ${bomWarnings.length} 条解析提示` : ''}
                </div>
              </div>
            </div>
            <div className="preview-toolbar-actions">
              <Button variant="ghost" size="sm" icon={<RotateCcw size={15} />} onClick={resetAll} disabled={confirming}>
                重新上传
              </Button>
            </div>
          </div>

          {bomWarnings.length > 0 && (
            <InlineAlert tone="warning" icon={<AlertTriangle size={18} />} title={`解析时有 ${bomWarnings.length} 条提示`}>
              {bomWarnings.slice(0, 4).join('；')}{bomWarnings.length > 4 ? ' …' : ''}
            </InlineAlert>
          )}

          <div className="card settings-inline-card">
            <div className="settings-inline-head">
              <span className="inline-step">1</span>
              <div>
                <strong>设置项目与计划套数</strong>
                <small>需求数量 = 每套用量 × 计划套数；项目名称会记录在出库单与流水中。</small>
              </div>
            </div>
            <div className="settings-inline-fields bom-settings-fields">
              <Field label="项目 / 工单名称" required htmlFor="bom-project" error={projectName.trim() ? undefined : '请填写项目名称'}>
                <Input id="bom-project" value={projectName} onChange={(e) => setProjectName(e.target.value)} placeholder="例如 环境节点主板 V1.2" />
              </Field>
              <Field
                label="计划生产套数"
                required
                htmlFor="bom-multiplier"
                hint={multiplierValid ? `每行用量 × ${multiplier} 套` : '必须为大于等于 1 的整数'}
                error={multiplierValid ? undefined : '请输入 ≥ 1 的整数'}
              >
                <div className="affix-input">
                  <input
                    id="bom-multiplier"
                    className={cn('input', !multiplierValid && 'is-invalid')}
                    type="number"
                    min={1}
                    step={1}
                    inputMode="numeric"
                    value={multiplierInput}
                    onChange={(e) => setMultiplierInput(e.target.value)}
                  />
                  <span className="affix suffix">套</span>
                </div>
              </Field>
              <div className="bom-partial-toggle">
                <div>
                  <strong>允许部分出库</strong>
                  <small>{allowPartial ? '有货的行会出库，缺料行跳过并保留缺口' : '只要有一行缺料就不允许出库（更安全）'}</small>
                </div>
                <Switch checked={allowPartial} onCheckedChange={setAllowPartial} label="允许部分出库" />
              </div>
            </div>
          </div>

          {plan && overLimit && (
            <InlineAlert tone="danger" icon={<AlertTriangle size={18} />} title="需求数量过大">
              某一行需求超过 10 亿件，请降低计划套数或拆分 BOM 后再试。
            </InlineAlert>
          )}

          {poolSelection?.error && (
            <InlineAlert tone="danger" icon={<AlertTriangle size={18} />} title="无法生成出库计划">
              {poolSelection.error}
            </InlineAlert>
          )}

          {plan && planIsDemo && (
            <InlineAlert tone="info" icon={<Info size={18} />} title="正在使用演示库存">
              当前 BOM 仅匹配演示条目；确认后生成演示出库记录，不会影响真实库存。
            </InlineAlert>
          )}

          {plan && plan.totalShortage > 0 && !overLimit && (
            <InlineAlert
              tone={allowPartial ? 'warning' : 'danger'}
              icon={<AlertTriangle size={18} />}
              title={`检测到缺料：${plan.shortages.length} 行共缺 ${formatNumber(plan.totalShortage)} 件`}
            >
              {plan.shortages.slice(0, 4).map((s) => `${s.requirement.label || '物料'} 缺 ${formatNumber(s.shortage)} 件`).join('；')}
              {plan.shortages.length > 4 ? ' 等' : ''}。
              {allowPartial
                ? '已开启“允许部分出库”：确认后只扣减有库存的部分，缺料行不会出库。'
                : '当前“允许部分出库”已关闭，需补齐库存、改选批次、降低套数，或开启该选项后才能确认。'}
            </InlineAlert>
          )}

          <div className="card order-table-card bom-table-card">
            <div className="order-table-head">
              <div>
                <span className="inline-step">2</span>
                <div>
                  <strong>核对配料与缺料明细</strong>
                  <small>多批次按入库时间 FIFO 自动分配；如果匹配错了物料，可以在最右列手动改选库存条目。</small>
                </div>
              </div>
              <div className="order-table-legend">
                <Badge tone="green">充足 {plan ? plan.lines.filter((l) => l.status === 'full').length : 0}</Badge>
                {plan && plan.lines.some((l) => l.status === 'partial') && <Badge tone="amber">部分 {plan.lines.filter((l) => l.status === 'partial').length}</Badge>}
                {plan && plan.lines.some((l) => l.status === 'shortage' || l.status === 'unmatched') && (
                  <Badge tone="red">缺料 / 未匹配 {plan.lines.filter((l) => l.status === 'shortage' || l.status === 'unmatched').length}</Badge>
                )}
              </div>
            </div>
            <div className="order-table-wrap">
              <table className="order-table bom-table">
                <thead>
                  <tr>
                    <th>行号 / 位号</th>
                    <th>BOM 物料</th>
                    <th className="num">每套</th>
                    <th className="num">总需求</th>
                    <th>匹配方式与批次分配（FIFO）</th>
                    <th>状态 / 缺口</th>
                    <th>手动改选库存条目</th>
                  </tr>
                </thead>
                <tbody>
                  {draft.map((line, idx) => {
                    const planned = plan?.lines[idx];
                    const meta = planned ? statusMeta(planned) : { tone: 'neutral' as BadgeTone, label: '—' };
                    return (
                      <tr key={line.key} className={planned && planned.shortage > 0 ? 'has-shortage' : ''}>
                        <td>
                          <div className="bom-line-cell">
                            <span className="bom-line-no">#{line.lineNo}</span>
                            {line.designators ? <code className="bom-designators" title={line.designators}>{line.designators}</code> : <span className="muted">—</span>}
                          </div>
                        </td>
                        <td>
                          <div className="bom-material">
                            <strong>{line.mpn || line.value || line.lcscCode || '未知物料'}</strong>
                            <div className="bom-material-sub">
                              {line.lcscCode && <span className="code-tag small">{line.lcscCode}</span>}
                              {line.value && line.mpn && line.value !== line.mpn && <span>{line.value}</span>}
                              {line.pkg && <span className="mono">{line.pkg}</span>}
                            </div>
                            {line.description && <small>{line.description}</small>}
                          </div>
                        </td>
                        <td className="num">{formatNumber(line.baseQty)}</td>
                        <td className="num"><strong>{formatNumber(line.baseQty * (multiplierValid ? multiplier : 1))}</strong></td>
                        <td>
                          {planned && planned.allocations.length > 0 ? (
                            <div className="allocation-list">
                              <span className={`match-method is-${planned.matchedBy}`}>{matchLabel(planned)}</span>
                              {planned.allocations.map((alloc) => {
                                const item = itemMap.get(alloc.itemId);
                                return (
                                  <span key={alloc.itemId} className="allocation-chip" title={item ? `${item.mpn} · ${item.location}${item.batch ? ' / ' + item.batch : ''}` : alloc.itemId}>
                                    <strong>{formatNumber(alloc.qty)}</strong> × {item ? `${item.location}${item.batch ? '/' + item.batch : ''}` : '未知批次'}
                                  </span>
                                );
                              })}
                            </div>
                          ) : (
                            <span className="muted">{planned ? matchLabel(planned) : '—'}</span>
                          )}
                        </td>
                        <td>
                          <div className="bom-status-cell">
                            <Badge tone={meta.tone}>{meta.label}</Badge>
                            {planned && planned.shortage > 0 && (
                              <span className="shortage-text">缺 <strong>{formatNumber(planned.shortage)}</strong> 件</span>
                            )}
                            {planned && planned.available > 0 && planned.shortage > 0 && (
                              <small>可用 {formatNumber(planned.available)} / 需求 {formatNumber(planned.requirement.qty)}</small>
                            )}
                            {planned && planned.status === 'full' && <small>已满足 {formatNumber(planned.fulfilled)} 件</small>}
                          </div>
                        </td>
                        <td>
                          <InventoryItemPicker
                            items={allItems}
                            value={preferredItemIdFor(line.key) ?? null}
                            onChange={(id) => setPreferredItem(line.key, id)}
                            onClear={() => setPreferredItem(line.key, undefined)}
                            placeholder="自动匹配，可改选"
                            size="sm"
                            includeZeroStock={false}
                            modalTitle={`为第 ${line.lineNo} 行选择库存物料`}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="order-confirm-bar bom-confirm-bar">
              <div className="order-summary">
                <div>
                  <span>BOM 物料</span>
                  <strong>{draft.length}<small> 种 · {multiplierValid ? multiplier : '—'} 套</small></strong>
                </div>
                <div>
                  <span>总需求</span>
                  <strong>{plan ? formatNumber(plan.totalRequested) : '—'}<small> 件</small></strong>
                </div>
                <div>
                  <span>本次可出库</span>
                  <strong className="positive">{plan ? formatNumber(plan.totalFulfilled) : '—'}<small> 件</small></strong>
                </div>
                <div>
                  <span>缺口</span>
                  <strong className={plan && plan.totalShortage > 0 ? 'negative' : ''}>{plan ? formatNumber(plan.totalShortage) : '—'}<small> 件</small></strong>
                </div>
                <div>
                  <span>预计出库成本</span>
                  <strong>{plan ? formatMoney(plan.totalCost) : '—'}</strong>
                </div>
              </div>
              <div className="order-confirm-actions">
                {!multiplierValid && <span className="confirm-warning"><AlertTriangle size={14} /> 计划套数必须为 ≥ 1 的整数</span>}
                {plan && plan.totalShortage > 0 && !allowPartial && (
                  <span className="confirm-warning"><AlertTriangle size={14} /> 存在缺料，开启“允许部分出库”后可继续</span>
                )}
                <Button variant="secondary" onClick={resetAll} disabled={confirming}>
                  取消
                </Button>
                <Button icon={<CheckCircle2 size={17} />} loading={confirming} disabled={confirmDisabled} onClick={() => void handleConfirm()}>
                  {plan && plan.totalShortage > 0 ? `确认部分出库（${formatNumber(plan.totalFulfilled)} 件）` : plan ? `确认出库（${formatNumber(plan.totalFulfilled)} 件）` : '确认出库'}
                </Button>
              </div>
            </div>
          </div>

          <div className="order-foot-note">
            <Info size={15} />
            <span>确认后会生成一张 BOM 出库单：按上方分配明细扣减对应批次库存，记录出库成本与缺口；如领错可在流水中整单撤销、原批次返还。</span>
          </div>
        </div>
      )}
    </div>
  );
}
