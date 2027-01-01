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
  ListChecks,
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
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { Field, Input, Textarea } from '@/components/ui/Field';
import { Switch } from '@/components/ui/Misc';
import { FileDrop } from '@/components/ui/FileDrop';
import { parseBulkOutboundFile, parseBulkOutboundText, type BulkOutboundLine } from '@/lib/parsers/bulk';
import { planOutboundForPool } from '@/lib/inventory';
import type { PlannedOutboundLine } from '@/types';
import { downloadTemplateCsv } from '@/lib/exporters';
import { formatMoney, formatNumber } from '@/lib/format';
import type { OutboundRequirement } from '@/types';

type BulkDraftLine = BulkOutboundLine & { key: string };

const SAMPLE_BULK = [
  '立创编号,型号,出库数量,备注',
  'C8734,STM32F103C8T6,2,样机 U1',
  'C7420318,1N4148W,100,教学套件',
  'C2913202,ESP32-S3-WROOM-1-N16R8,5,演示缺料行'
].join('\n');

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

export default function BulkOutbound() {
  const { items, settings, refresh } = useApp();
  const toast = useToast();
  const navigate = useNavigate();
  const [mode, setMode] = useState<'file' | 'paste'>('file');
  const [pasteText, setPasteText] = useState('');
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState('');
  const [draft, setDraft] = useState<BulkDraftLine[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [sourceLabel, setSourceLabel] = useState('');
  const [projectName, setProjectName] = useState('');
  const [allowPartial, setAllowPartial] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const itemMap = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  const hasPreview = draft.length > 0;
  const requirements: OutboundRequirement[] = useMemo(
    () =>
      draft.map((line) => ({
        id: line.key,
        lcscCode: line.lcscCode,
        mpn: line.mpn,
        qty: line.qty,
        label: line.mpn || line.lcscCode,
        note: line.note
      })),
    [draft]
  );
  const poolSelection = useMemo(() => {
    if (!hasPreview) return null;
    return planOutboundForPool(items, requirements);
  }, [items, requirements, hasPreview]);
  const plan = poolSelection?.plan ?? null;
  const planIsDemo = Boolean(plan && poolSelection?.isDemo);

  const loadDraft = (lines: BulkOutboundLine[], lineWarnings: string[], label: string) => {
    if (lines.length > 1000) throw new Error('单次最多导入 1,000 行出库清单，请拆分后分批出库');
    setDraft(lines.map((line, idx) => ({ ...line, key: `bulk-${idx}-${line.lineNo}` })));
    setWarnings(lineWarnings);
    setSourceLabel(label);
    setProjectName(label !== '粘贴的出库清单' ? stripExt(label) : '');
    setAllowPartial(false);
    setParseError('');
  };

  const handleFile = async (file: File) => {
    setParsing(true);
    setParseError('');
    try {
      const buffer = await file.arrayBuffer();
      const parsed = await parseBulkOutboundFile(buffer, file.name);
      loadDraft(parsed.lines, parsed.warnings, file.name);
      toast.success('出库清单解析完成', `识别到 ${parsed.lines.length} 行待出库物料，已自动匹配库存。`);
    } catch (err) {
      const message = err instanceof Error ? err.message : '无法解析出库清单';
      setParseError(message);
      toast.error('解析失败', message);
    } finally {
      setParsing(false);
    }
  };

  const handlePasteParse = () => {
    setParsing(true);
    setParseError('');
    try {
      const text = pasteText.trim();
      if (!text) throw new Error('请先粘贴出库清单');
      const parsed = parseBulkOutboundText(text);
      if (!parsed) throw new Error('没有识别到表头。请至少包含“立创编号 / 型号”和“出库数量（或数量）”列');
      loadDraft(parsed.lines, parsed.warnings, '粘贴的出库清单');
      toast.success('出库清单解析完成', `识别到 ${parsed.lines.length} 行待出库物料。`);
    } catch (err) {
      const message = err instanceof Error ? err.message : '无法解析粘贴内容';
      setParseError(message);
      toast.error('解析失败', message);
    } finally {
      setParsing(false);
    }
  };

  const loadSample = () => {
    const parsed = parseBulkOutboundText(SAMPLE_BULK);
    if (!parsed) {
      toast.error('示例清单解析失败');
      return;
    }
    setMode('paste');
    setPasteText(SAMPLE_BULK);
    loadDraft(parsed.lines, parsed.warnings, '教学套件领料清单.csv');
    toast.success('示例出库清单已载入', '其中 ESP32 模组数量超过当前库存，可用来体验缺料与“允许部分出库”。');
  };

  const resetAll = () => {
    setDraft([]);
    setWarnings([]);
    setSourceLabel('');
    setProjectName('');
    setAllowPartial(false);
    setParseError('');
  };

  const confirmDisabled = !plan || !projectName.trim() || confirming || plan.totalFulfilled <= 0 || (plan.totalShortage > 0 && !allowPartial);

  const handleConfirm = async () => {
    if (!plan) return;
    if (!projectName.trim()) {
      toast.warning('请填写项目名称');
      return;
    }
    if (plan.totalShortage > 0 && !allowPartial) {
      toast.warning('仍有缺料', '请开启“允许部分出库”，或调整清单数量后再试。');
      return;
    }
    setConfirming(true);
    try {
      const project = projectName.trim();
      const res = await repo.outbound(requirements, {
        method: 'bulk',
        actor: settings.actorName,
        project,
        title: `批量出库 · ${project}`,
        ref: project,
        allowPartial,
        sourceFile: sourceLabel,
        isDemo: planIsDemo,
        note: `批量清单 ${draft.length} 行，需求 ${plan.totalRequested} 件，出库 ${plan.totalFulfilled} 件，缺口 ${plan.totalShortage} 件`
      });
      await refresh();
      toast.success(
        '批量出库完成',
        `已出库 ${plan.lines.filter((l) => l.fulfilled > 0).length} 种物料、共 ${formatNumber(plan.totalFulfilled)} 件${plan.totalShortage > 0 ? `；仍有 ${formatNumber(plan.totalShortage)} 件缺口` : ''}`
      );
      navigate(`/history?focus=${encodeURIComponent(res.operation.id)}`);
    } catch (err) {
      toast.error('批量出库失败', err instanceof Error ? err.message : '请刷新库存后重试');
    } finally {
      setConfirming(false);
    }
  };

  return (
    <div className="bulk-outbound-page">
      <PageHeader
        backTo="/outbound"
        backLabel="返回出库工作台"
        eyebrow="BULK OUTBOUND"
        title="批量出库"
        description="上传 CSV / Excel 或粘贴领料清单，一次完成多种物料的库存扣减。每行按立创编号优先、型号其次匹配有库存的批次。"
        actions={
          hasPreview ? (
            <Button variant="secondary" icon={<RotateCcw size={15} />} onClick={resetAll} disabled={confirming}>
              重新上传清单
            </Button>
          ) : (
            <Button variant="secondary" icon={<FileDown size={15} />} onClick={() => { void downloadTemplateCsv('bulk-outbound').catch((err) => toast.error('模板下载失败', err instanceof Error ? err.message : '请稍后重试')); }}>
              下载出库模板
            </Button>
          )
        }
      />

      {!hasPreview ? (
        <div className="intake-layout">
          <div className="card intake-card">
            <div className="segmented-tabs" role="tablist" aria-label="出库清单来源">
              <button type="button" role="tab" aria-selected={mode === 'file'} className={mode === 'file' ? 'is-active' : ''} onClick={() => setMode('file')}>
                <UploadCloud size={16} /> 上传清单文件
              </button>
              <button type="button" role="tab" aria-selected={mode === 'paste'} className={mode === 'paste' ? 'is-active' : ''} onClick={() => setMode('paste')}>
                <ClipboardPaste size={16} /> 粘贴出库清单
              </button>
            </div>
            {mode === 'file' ? (
              <div className="intake-body">
                <FileDrop
                  accept=".csv,.xlsx,.xlsm,.tsv,.txt"
                  onFile={(file) => void handleFile(file)}
                  title={parsing ? '正在解析出库清单…' : '点击选择出库清单，或将文件拖到这里'}
                  hint="支持 .xlsx / .xlsm / .csv / .tsv / .txt · 列：立创编号、型号、出库数量、备注"
                  icon={parsing ? <Loader2 size={24} className="spin" /> : <FileSpreadsheet size={24} />}
                />
                <div className="intake-or"><span>或者</span></div>
                <div className="intake-simple-actions">
                  <Button variant="secondary" icon={<ClipboardPaste size={15} />} onClick={() => setMode('paste')}>
                    改为粘贴清单表格
                  </Button>
                  <Button variant="ghost" icon={<Sparkles size={15} />} onClick={loadSample}>
                    载入示例出库清单
                  </Button>
                </div>
              </div>
            ) : (
              <div className="intake-body">
                <Field label="粘贴出库清单" hint="从 Excel / WPS 复制的带表头表格，或 CSV / Tab 文本。" htmlFor="bulk-paste">
                  <Textarea
                    id="bulk-paste"
                    rows={12}
                    value={pasteText}
                    onChange={(e) => setPasteText(e.target.value)}
                    placeholder={'立创编号,型号,出库数量,备注\nC8734,STM32F103C8T6,2,样机 U1\n,0603WAF1002T5E,20,备用电阻'}
                    className="paste-area"
                  />
                </Field>
                <div className="intake-paste-actions">
                  <Button variant="ghost" icon={<Sparkles size={15} />} onClick={loadSample} disabled={parsing}>
                    载入示例出库清单
                  </Button>
                  <span className="flex-spacer" />
                  <Button icon={parsing ? <Loader2 size={16} className="spin" /> : <ArrowRight size={16} />} onClick={handlePasteParse} disabled={parsing || !pasteText.trim()}>
                    {parsing ? '解析中…' : '解析清单并预览'}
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
              <div className="info-card-icon"><ListChecks size={20} /></div>
              <h3>什么时候用批量出库？</h3>
              <ul className="check-list">
                <li><CheckCircle2 size={15} /><span>按领料清单一次发放多种物料，例如教学套件、维修包或备料清单。</span></li>
                <li><CheckCircle2 size={15} /><span>每行只需要“立创编号或型号”与“出库数量”，其余列均可选。</span></li>
                <li><CheckCircle2 size={15} /><span>库存按 FIFO 自动分配批次；缺料时默认拦截，也可允许部分出库。</span></li>
              </ul>
            </div>
            <div className="card info-card info-soft">
              <div className="info-card-icon blue"><Info size={20} /></div>
              <h3>推荐表头</h3>
              <div className="alias-cloud">
                {['立创编号', '型号', '出库数量（或“数量”）', '备注（可选）'].map((t) => <span key={t}>{t}</span>)}
              </div>
              <p className="info-card-note">立创编号优先匹配；没有填编号时按规范化型号匹配。同一物料的多条记录会按顺序占用库存。</p>
            </div>
            <div className="card info-card info-green">
              <div className="info-card-icon green"><FileDown size={20} /></div>
              <h3>需要 Excel 清单？</h3>
              <p>下载标准模板，填好后再上传。模板包含立创编号、型号、出库数量与备注四列，可直接用 Excel 或 WPS 编辑。</p>
              <button type="button" className="text-link" onClick={() => { void downloadTemplateCsv('bulk-outbound').catch((err) => toast.error('模板下载失败', err instanceof Error ? err.message : '请稍后重试')); }}>
                下载批量出库模板 <ArrowRight size={14} />
              </button>
            </div>
          </aside>
        </div>
      ) : (
        <div className="bom-preview">
          <div className="card preview-toolbar">
            <div className="preview-meta-main">
              <span className="preview-file-icon"><FileSpreadsheet size={20} /></span>
              <div>
                <div className="preview-file-name">{sourceLabel}</div>
                <div className="preview-file-sub">解析到 {draft.length} 行出库明细{warnings.length > 0 ? ` · ${warnings.length} 条跳过提示` : ''}</div>
              </div>
            </div>
            <div className="preview-toolbar-actions">
              <Button variant="ghost" size="sm" icon={<RotateCcw size={15} />} onClick={resetAll} disabled={confirming}>
                重新上传
              </Button>
            </div>
          </div>
          {warnings.length > 0 && (
            <InlineAlert tone="warning" icon={<AlertTriangle size={18} />} title={`有 ${warnings.length} 行未纳入出库`}>
              {warnings.slice(0, 4).join('；')}{warnings.length > 4 ? ' …' : ''}
            </InlineAlert>
          )}
          <div className="card settings-inline-card">
            <div className="settings-inline-head">
              <span className="inline-step">1</span>
              <div>
                <strong>确认项目与缺料策略</strong>
                <small>项目名称会记录在出库单与每条流水上；“允许部分出库”决定缺料时是否继续。</small>
              </div>
            </div>
            <div className="settings-inline-fields bom-settings-fields">
              <Field label="项目 / 工单名称" required htmlFor="bulk-project" error={projectName.trim() ? undefined : '请填写项目名称'}>
                <Input id="bulk-project" value={projectName} onChange={(e) => setProjectName(e.target.value)} placeholder="例如 教学套件 A · 第 2 批" />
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

          {plan && planIsDemo && (
            <InlineAlert tone="info" icon={<Info size={18} />} title="正在使用演示库存">
              当前清单仅匹配演示条目；确认后生成演示出库记录，不会影响真实库存。
            </InlineAlert>
          )}

          {poolSelection?.error && (
            <InlineAlert tone="danger" icon={<AlertTriangle size={18} />} title="无法生成出库计划">
              {poolSelection.error}
            </InlineAlert>
          )}

          {plan && plan.totalShortage > 0 && (
            <InlineAlert
              tone={allowPartial ? 'warning' : 'danger'}
              icon={<AlertTriangle size={18} />}
              title={`检测到缺料：${plan.shortages.length} 行共缺 ${formatNumber(plan.totalShortage)} 件`}
            >
              {plan.shortages.slice(0, 4).map((s) => `${s.requirement.label || '物料'} 缺 ${formatNumber(s.shortage)} 件`).join('；')}
              {plan.shortages.length > 4 ? ' 等' : ''}。
              {allowPartial ? '开启“允许部分出库”后，只会扣减有库存的部分。' : '关闭“允许部分出库”时无法确认，请调整清单 / 开启部分出库。'}
            </InlineAlert>
          )}

          <div className="card order-table-card">
            <div className="order-table-head">
              <div>
                <span className="inline-step">2</span>
                <div>
                  <strong>核对出库分配</strong>
                  <small>每行按“立创编号优先、型号其次”自动匹配，多批次按入库时间 FIFO 扣减。</small>
                </div>
              </div>
              <div className="order-table-legend">
                <Badge tone="green">充足 {plan ? plan.lines.filter((l) => l.status === 'full').length : 0}</Badge>
                {plan && plan.totalShortage > 0 && <Badge tone="red">缺料行 {plan.shortages.length}</Badge>}
              </div>
            </div>
            <div className="order-table-wrap">
              <table className="order-table bulk-table">
                <thead>
                  <tr>
                    <th>行号</th>
                    <th>物料</th>
                    <th className="num">出库需求</th>
                    <th>匹配方式与批次分配（FIFO）</th>
                    <th>状态 / 缺口</th>
                  </tr>
                </thead>
                <tbody>
                  {draft.map((line, idx) => {
                    const planned = plan?.lines[idx];
                    const meta = planned ? statusMeta(planned) : { tone: 'neutral' as BadgeTone, label: '—' };
                    return (
                      <tr key={line.key} className={planned && planned.shortage > 0 ? 'has-shortage' : ''}>
                        <td><span className="bom-line-no">#{line.lineNo}</span></td>
                        <td>
                          <div className="bom-material">
                            <strong>{line.mpn || line.lcscCode || '未知物料'}</strong>
                            <div className="bom-material-sub">
                              {line.lcscCode && <span className="code-tag small">{line.lcscCode}</span>}
                              {line.note && <span>{line.note}</span>}
                            </div>
                          </div>
                        </td>
                        <td className="num"><strong>{formatNumber(line.qty)}</strong></td>
                        <td>
                          {planned && planned.allocations.length > 0 ? (
                            <div className="allocation-list">
                              <span className={`match-method is-${planned.matchedBy}`}>{matchLabel(planned)}</span>
                              {planned.allocations.map((alloc) => {
                                const item = itemMap.get(alloc.itemId);
                                return (
                                  <span key={alloc.itemId} className="allocation-chip">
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
                            {planned && planned.status === 'full' && <small>已满足 {formatNumber(planned.fulfilled)} 件</small>}
                            {planned && planned.shortage > 0 && planned.available > 0 && <small>可用 {formatNumber(planned.available)} 件</small>}
                          </div>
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
                  <span>出库明细</span>
                  <strong>{draft.length}<small> 行</small></strong>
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
                {plan && plan.totalShortage > 0 && !allowPartial && (
                  <span className="confirm-warning"><AlertTriangle size={14} /> 存在缺料，开启“允许部分出库”后可继续</span>
                )}
                <Button variant="secondary" onClick={resetAll} disabled={confirming}>取消</Button>
                <Button icon={<CheckCircle2 size={17} />} loading={confirming} disabled={confirmDisabled} onClick={() => void handleConfirm()}>
                  {plan && plan.totalShortage > 0 ? `确认部分出库（${formatNumber(plan.totalFulfilled)} 件）` : plan ? `确认出库（${formatNumber(plan.totalFulfilled)} 件）` : '确认出库'}
                </Button>
              </div>
            </div>
          </div>
          <div className="order-foot-note">
            <Info size={15} />
            <span>确认后会生成一张批量出库单，按上方分配扣减对应批次库存并计入出库成本；如需更正可在流水中整单撤销、原批次返还。</span>
          </div>
        </div>
      )}
    </div>
  );
}
