import { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  ClipboardPaste,
  DatabaseBackup,
  Download,
  FileDown,
  FileJson,
  FileSpreadsheet,
  FileText,
  Info,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  UploadCloud
} from 'lucide-react';
import type { InventoryExportFormat } from '@/lib/exporters';
import {
  backupFileName,
  downloadJsonFile,
  downloadTemplateCsv,
  exportInventory,
  parseBackupFile
} from '@/lib/exporters';
import {
  applyInventoryMapping,
  INVENTORY_FIELDS,
  INVENTORY_FIELD_LABELS,
  parseInventoryText,
  readInventoryFile,
  type InventoryField,
  type InventoryImportDefaults,
  type RawInventoryTable
} from '@/lib/parsers/inventory-import';
import { repo } from '@/db/repository';
import type { ImportMode, ImportSummary } from '@/db/repository';
import { enrichInventoryRows, type InventoryEnrichmentStats } from '@/lib/lcsc-enrichment';
import { beginLcscEnrichment, preemptForForeground } from '@/lib/lcsc-enrichment-runtime';
import { findExistingItem } from '@/lib/inventory';
import { useApp } from '@/context/AppContext';
import { useConfirm } from '@/context/ConfirmContext';
import { useToast } from '@/context/ToastContext';
import { PageHeader, InlineAlert, SectionHeading } from '@/components/ui/Misc';
import { Button, buttonClass } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Field, Select, Textarea } from '@/components/ui/Field';
import { FileDrop } from '@/components/ui/FileDrop';
import { cn } from '@/lib/cn';
import { formatMoney, formatNumber, timestampForFile } from '@/lib/format';
import { inventoryTotals } from '@/lib/selectors';

const MODE_OPTIONS: Array<{ id: ImportMode; title: string; desc: string; icon: typeof Sparkles }> = [
  {
    id: 'merge',
    title: '合并累加库存',
    desc: '按“物料 + 库位 + 批次”匹配已有条目，数量累加并重新计算加权均价；数量为 0 的行只建物料档案。',
    icon: Sparkles
  },
  {
    id: 'stocktake',
    title: '盘点覆盖库存',
    desc: '用表格数量覆盖已有条目的库存并记录差额调整流水，表外条目不处理；新物料按表格数量新建。',
    icon: RefreshCw
  },
  {
    id: 'metadata',
    title: '仅更新物料信息',
    desc: '只创建或更新物料档案、库位、安全库存与备注，忽略表格数量，不产生任何库存变动。',
    icon: ShieldCheck
  }
];

const MODE_LABELS: Record<ImportMode, string> = {
  merge: '合并累加库存',
  stocktake: '盘点覆盖库存',
  metadata: '仅更新物料信息'
};

type ImportSuccess = {
  mode: ImportMode;
  sourceLabel: string;
  summary: ImportSummary;
  skippedErrors: number;
  lcsc: InventoryEnrichmentStats;
};

export default function DataCenter() {
  const { items, movements, operations, settings, serverStorage, refresh } = useApp();
  const toast = useToast();
  const confirm = useConfirm();

  const [importModeTab, setImportModeTab] = useState<'file' | 'paste'>('file');
  const [raw, setRaw] = useState<RawInventoryTable | null>(null);
  const [sourceLabel, setSourceLabel] = useState('');
  const [mapping, setMapping] = useState<Array<InventoryField | null>>([]);
  const [mode, setMode] = useState<ImportMode>('merge');
  const [pasteText, setPasteText] = useState('');
  const [importError, setImportError] = useState('');
  const [parsing, setParsing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importLcscPrice, setImportLcscPrice] = useState(false);
  const [enrichProgress, setEnrichProgress] = useState<{ done: number; total: number } | null>(null);
  const [priceProgress, setPriceProgress] = useState<{ done: number; total: number } | null>(null);
  const [priceWaitSeconds, setPriceWaitSeconds] = useState<number | null>(null);
  const [skippingPrice, setSkippingPrice] = useState(false);
  const skipPriceRef = useRef(false);
  const [importSuccess, setImportSuccess] = useState<ImportSuccess | null>(null);
  const [exporting, setExporting] = useState<InventoryExportFormat | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [backingUp, setBackingUp] = useState(false);
  const serverMode = Boolean(serverStorage?.enabled);

  const defaults: InventoryImportDefaults = useMemo(
    () => ({
      defaultLocation: settings.defaultLocation,
      defaultSupplier: settings.defaultSupplier,
      defaultMinStock: settings.defaultMinStock
    }),
    [settings.defaultLocation, settings.defaultSupplier, settings.defaultMinStock]
  );

  const activeItems = useMemo(() => items.filter((i) => !i.deletedAt), [items]);
  const totals = useMemo(() => inventoryTotals(items), [items]);

  const result = useMemo(() => {
    if (!raw) return null;
    return applyInventoryMapping(raw, mapping, defaults);
  }, [raw, mapping, defaults]);

  const previewRows = useMemo(() => {
    if (!raw || !result) return [];
    const validByRow = new Map(result.rows.map((r) => [r.rowNo, r]));
    const errorByRow = new Map(result.errors.map((e) => [e.rowNo, e.message]));
    return raw.rows.map((cells, index) => {
      const rowNo = raw.dataStartRow + index;
      return { rowNo, cells, valid: validByRow.get(rowNo), error: errorByRow.get(rowNo) };
    });
  }, [raw, result]);

  const globalMappingError = result?.errors.find((e) => e.rowNo === 0)?.message ?? '';
  const rowErrors = result?.errors.filter((e) => e.rowNo > 0) ?? [];
  const lcscCodeCount = useMemo(() => {
    if (!result) return 0;
    return new Set(
      result.rows
        .map((row) => row.lcscCode.trim().toUpperCase())
        .filter(Boolean)
    ).size;
  }, [result]);
  const canImport = Boolean(raw && result && result.rows.length > 0 && !importing && !globalMappingError);

  const setMappingAt = (index: number, value: string) => {
    setMapping((prev) => {
      const next = prev.slice();
      next[index] = (value || null) as InventoryField | null;
      return next;
    });
  };

  const openRaw = (table: RawInventoryTable, label: string) => {
    setRaw(table);
    setMapping(table.mapping.slice());
    setSourceLabel(label);
    setImportError('');
    setImportSuccess(null);
    setMode('merge');
    setImportLcscPrice(false);
    setEnrichProgress(null);
    setPriceProgress(null);
    setPriceWaitSeconds(null);
    setSkippingPrice(false);
    skipPriceRef.current = false;
  };

  const handleInventoryFile = async (file: File) => {
    setParsing(true);
    setImportError('');
    try {
      const buffer = await file.arrayBuffer();
      const table = await readInventoryFile(buffer, file.name);
      openRaw(table, file.name);
      if (table.sourceKind === 'backup') {
        toast.success(
          '库存备份解析完成',
          `已自动关联物料与库位，识别到 ${table.rows.length} 条库存记录，请确认列映射与导入方式。`
        );
      } else {
        toast.success('文件解析完成', `识别到 ${table.rows.length} 行数据、${table.headers.length} 列，请确认列映射与导入方式。`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : '无法解析库存文件';
      setImportError(message);
      toast.error('文件解析失败', message);
    } finally {
      setParsing(false);
    }
  };

  const handlePasteParse = () => {
    setParsing(true);
    setImportError('');
    try {
      const text = pasteText.trim();
      if (!text) throw new Error('请先粘贴带表头的库存表格');
      const table = parseInventoryText(text);
      openRaw(table, '粘贴的库存表格');
      toast.success('表格解析完成', `识别到 ${table.rows.length} 行数据，请确认列映射与导入方式。`);
    } catch (err) {
      const message = err instanceof Error ? err.message : '无法解析粘贴内容';
      setImportError(message);
      toast.error('解析失败', message);
    } finally {
      setParsing(false);
    }
  };

  const resetImport = () => {
    setRaw(null);
    setMapping([]);
    setSourceLabel('');
    setImportError('');
    setMode('merge');
    setImportLcscPrice(false);
    setEnrichProgress(null);
    setPriceProgress(null);
    setPriceWaitSeconds(null);
    setSkippingPrice(false);
    skipPriceRef.current = false;
  };

  const handleSkipPrice = () => {
    skipPriceRef.current = true;
    setSkippingPrice(true);
  };

  const handleImport = async () => {
    if (!raw || !result || result.rows.length === 0) return;
    const label = MODE_LABELS[mode];
    const ok = await confirm({
      title: `确认${label}？`,
      description: (
        <span>
          将处理表格中 <strong>{result.rows.length}</strong> 行有效数据
          {rowErrors.length > 0 ? `，跳过 ${rowErrors.length} 行有错误的数据` : ''}。导入方式：<strong>{label}</strong>。
          <br />
          <span className="confirm-sub">
            {mode === 'merge'
              ? '数量会累加到匹配的库存条目；同物料、同库位、同批次自动合并并重算移动加权均价。'
              : mode === 'stocktake'
                ? '表格数量会覆盖已有条目的库存并写入调整流水，可用流水的撤销功能整单回退；表格中未出现的条目不处理。'
                : '只更新物料信息，不改变任何数量，也不会产生库存流水。'}
            <br />
            含立创编号的行会自动补全立创主图、参数与类目（查询失败不影响导入）。
            {importLcscPrice
              ? '已勾选“从立创商城导入价格”：仅对库存单价为 0 的行按导入数量匹配立创阶梯价写入库存单价；已有非 0 单价（导入行或匹配到的现有库存条目）不导入立创价格，未查到价格时保留原价。'
              : '未勾选“从立创商城导入价格”：单价沿用表格内容。'}
            {importLcscPrice && lcscCodeCount > 20
              ? '本次编号较多，价格查询会按立创接口限流自动等待（约每 20 个编号等待 1 分钟），导入中可点击“跳过剩余价格”。'
              : ''}
          </span>
        </span>
      ),
      confirmText: `确认${label}`,
      tone: mode === 'stocktake' ? 'accent' : 'primary'
    });
    if (!ok) return;
    const foregroundReady = await preemptForForeground('import');
    if (!foregroundReady) {
      toast.warning('正在补全立创信息', '请等待当前立创信息补全完成后再导入。');
      return;
    }
    const runHandle = beginLcscEnrichment('import');
    if (!runHandle) {
      toast.warning('立创任务正在进行', '请稍后重试导入。');
      return;
    }
    const priceRequested = importLcscPrice;
    skipPriceRef.current = false;
    setSkippingPrice(false);
    setPriceProgress(null);
    setPriceWaitSeconds(null);
    setImporting(true);
    try {
      const estimatedCodes = new Set(result.rows.map((row) => row.lcscCode).filter(Boolean)).size;
      setEnrichProgress(estimatedCodes > 0 ? { done: 0, total: estimatedCodes } : null);
      const freshItems = (await repo.loadAll()).items;
      const existingUnitCosts = result.rows.map((row) => {
        const existing = findExistingItem(freshItems, {
          lcscCode: row.lcscCode,
          mpn: row.mpn,
          location: row.location,
          batch: row.batch
        });
        return existing?.unitCost ?? 0;
      });
      const enriched = await enrichInventoryRows(result.rows, {
        importPrice: priceRequested,
        existingUnitCosts,
        onProgress: (done, total) => setEnrichProgress({ done, total }),
        onPriceProgress: (done, total) => {
          setPriceProgress({ done, total });
          setPriceWaitSeconds(null);
        },
        onPriceWait: (info) => setPriceWaitSeconds(Math.max(1, Math.ceil(info.waitMs / 1000))),
        shouldStopPrice: () => skipPriceRef.current || runHandle.shouldStop()
      });
      setEnrichProgress(null);
      setPriceProgress(null);
      setPriceWaitSeconds(null);
      const stats = enriched.stats;
      const noteParts = [
        `数据中心导入 · ${label}${rowErrors.length > 0 ? `，跳过 ${rowErrors.length} 行错误数据` : ''}`,
        stats.requestedCodes > 0 ? '自动补全立创主图与参数' : '',
        priceRequested ? '价格选项：从立创商城导入' : ''
      ].filter(Boolean);
      const summary = await repo.importRows(enriched.rows, mode, {
        actor: settings.actorName,
        sourceFile: sourceLabel,
        note: noteParts.join('；')
      });
      await refresh();
      setImportSuccess({ mode, sourceLabel, summary, skippedErrors: rowErrors.length, lcsc: stats });
      resetImport();
      const skipped = summary.skipped > 0 ? `，${summary.skipped} 行被跳过` : '';
      const missingCodes = stats.notFoundCodes + stats.failedCodes;
      const lcscExtra =
        stats.requestedCodes > 0
          ? `；立创资料补全 ${stats.enrichedRows} 行${missingCodes > 0 ? `，${missingCodes} 个编号未查到或失败` : ''}`
          : '';
      const priceExtra = priceRequested && stats.requestedCodes > 0
        ? stats.priceRows > 0
          ? `，按立创阶梯价写入 ${stats.priceRows} 行单价${
              stats.priceMissingRows > 0 ? `（${stats.priceMissingRows} 行保留原价）` : ''
            }`
          : '，未写入立创价格（保留原单价）'
        : '';
      toast.success(
        `${label}完成`,
        `新建 ${summary.created} 条、更新 ${summary.updated} 条、写入 ${summary.adjusted} 条库存变动${skipped}${lcscExtra}${priceExtra}。`
      );
    } catch (err) {
      toast.error('导入失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setImporting(false);
      setEnrichProgress(null);
      setPriceProgress(null);
      setPriceWaitSeconds(null);
      setSkippingPrice(false);
      skipPriceRef.current = false;
      runHandle.finish();
    }
  };

  const handleExport = async (format: InventoryExportFormat) => {
    if (activeItems.length === 0) {
      toast.info('还没有可导出的库存', '请先录入或导入物料。');
      return;
    }
    setExporting(format);
    try {
      await exportInventory(activeItems, format, 'lanstock-inventory');
      toast.success(`已导出 ${activeItems.length} 条在库物料`, format === 'xlsx' ? 'Excel 工作簿（.xlsx）' : format === 'csv' ? 'CSV 文件（UTF-8，可直接用 Excel 打开）' : 'JSON 文件（可再次导入）');
    } catch (err) {
      toast.error('导出失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setExporting(null);
    }
  };

  const handleBackup = () => {
    setBackingUp(true);
    try {
      downloadJsonFile(
        {
          format: 'lanstock-backup',
          version: 1,
          exportedAt: new Date().toISOString(),
          workspaceName: settings.workspaceName,
          data: { items, movements, operations }
        },
        backupFileName()
      );
      toast.success('完整备份已生成', `包含 ${items.length} 个物料条目、${movements.length} 条流水、${operations.length} 张单据；不含同步令牌与口令。`);
    } catch (err) {
      toast.error('备份失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setBackingUp(false);
    }
  };

  const handleRestoreFile = async (file: File) => {
    if (serverMode) {
      toast.warning('团队服务器模式下不可在本机恢复备份', '请先退出团队服务器模式，避免单台设备的备份覆盖团队库存。');
      return;
    }
    setRestoring(true);
    try {
      const text = await file.text();
      const payload = parseBackupFile(text);
      const ok = await confirm({
        title: '用备份替换本机库存数据？',
        description: (
          <span>
            将用备份中的 <strong>{payload.data.items.length}</strong> 个物料条目、<strong>{payload.data.movements.length}</strong> 条流水和 <strong>{payload.data.operations.length}</strong> 张单据，
            <strong>替换当前设备上的全部库存、流水和单据</strong>（设置与同步连接保留）。此操作会先清空本机现有库存数据，建议先导出当前备份。
            <br />
            <span className="confirm-sub">若已连接多端同步，下一次同步仍会与云端合并（不会删除已同步到其他设备的历史记录）。</span>
          </span>
        ),
        confirmText: '确认恢复备份',
        tone: 'danger'
      });
      if (!ok) return;
      const res = await repo.restoreBackup(payload.data);
      await refresh();
      toast.success('备份已恢复', `已恢复 ${res.items} 个物料条目、${res.movements} 条流水、${res.operations} 张单据；库存已按流水重算并校验。`);
    } catch (err) {
      toast.error('恢复备份失败', err instanceof Error ? err.message : '备份文件可能已损坏或不兼容');
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="data-page">
      <PageHeader
        eyebrow="DATA CENTER"
        title="数据中心"
        description="把库存带走、搬进新设备，或为当前工作区保留一份可恢复的快照。支持 CSV、Excel、JSON 多格式导入导出与完整本地备份。"
        actions={
          <Link to="/inventory" className={buttonClass('secondary', 'md')}>
            <ArrowRight size={16} />
            <span className="btn-label">前往库存管理</span>
          </Link>
        }
      />

      {importSuccess && (
        <InlineAlert
          tone="success"
          icon={<CheckCircle2 size={19} />}
          title={`${MODE_LABELS[importSuccess.mode]}完成 · ${importSuccess.sourceLabel}`}
          actions={
            <>
              <Link to="/inventory" className={buttonClass('secondary', 'sm')}>
                查看库存
              </Link>
              <Link to="/history" className={buttonClass('secondary', 'sm')}>
                查看流水
              </Link>
            </>
          }
        >
          新建 {importSuccess.summary.created} 条、更新 {importSuccess.summary.updated} 条、库存变动 {importSuccess.summary.adjusted} 行
          {importSuccess.summary.unchanged > 0 ? `、无变化 ${importSuccess.summary.unchanged} 条` : ''}
          {importSuccess.skippedErrors > 0 ? `；表格中有 ${importSuccess.skippedErrors} 行错误数据未导入` : ''}。
          {importSuccess.lcsc.requestedCodes > 0 && (
            <>
              {' '}
              立创资料：补全 {importSuccess.lcsc.enrichedRows} 行（{importSuccess.lcsc.foundCodes}/
              {importSuccess.lcsc.requestedCodes} 个编号）
              {importSuccess.lcsc.notFoundCodes + importSuccess.lcsc.failedCodes > 0
                ? `，${importSuccess.lcsc.notFoundCodes + importSuccess.lcsc.failedCodes} 个编号未查到或查询失败`
                : ''}
              {importSuccess.lcsc.priceRequested
                ? `；按立创阶梯价写入 ${importSuccess.lcsc.priceRows} 行单价${
                    importSuccess.lcsc.priceMissingRows > 0
                      ? `，${importSuccess.lcsc.priceMissingRows} 行保留原价`
                      : ''
                  }`
                : ''}
              。
            </>
          )}
        </InlineAlert>
      )}

      <div className="data-layout">
        <div className="data-main">
          <div className="card import-card">
            {!raw ? (
              <>
                <div className="data-card-head">
                  <div>
                    <span className="eyebrow">IMPORT INVENTORY</span>
                    <h2>导入库存数据</h2>
                    <p>上传或粘贴库存清单，确认列映射后选择导入方式。支持 CSV、Excel、LanStock JSON 与多表库存备份；兼容了更多格式的库存记录导入。</p>
                  </div>
                  <Badge tone="green"><ShieldCheck size={13} /> 导入前预览</Badge>
                </div>
                <div className="segmented-tabs" role="tablist" aria-label="库存导入来源">
                  <button type="button" role="tab" aria-selected={importModeTab === 'file'} className={importModeTab === 'file' ? 'is-active' : ''} onClick={() => setImportModeTab('file')}>
                    <UploadCloud size={16} /> 上传文件
                  </button>
                  <button type="button" role="tab" aria-selected={importModeTab === 'paste'} className={importModeTab === 'paste' ? 'is-active' : ''} onClick={() => setImportModeTab('paste')}>
                    <ClipboardPaste size={16} /> 粘贴表格
                  </button>
                </div>
                {importModeTab === 'file' ? (
                  <div className="data-import-input">
                    <FileDrop
                      accept=".csv,.xlsx,.xlsm,.json,.tsv,.txt"
                      onFile={(file) => void handleInventoryFile(file)}
                      title={parsing ? '正在解析文件…' : '点击选择库存文件，或将文件拖到这里'}
                      hint="支持 .xlsx / .xlsm / .csv / .tsv / .txt / .json · 兼容多表库存备份与衍生格式 · 单次最多 10,000 行"
                      icon={parsing ? <Loader2 size={24} className="spin" /> : <FileSpreadsheet size={24} />}
                    />
                  </div>
                ) : (
                  <div className="data-import-input">
                    <Field
                      label="粘贴库存表格"
                      hint="从 Excel / WPS 复制带表头的单元格，或粘贴 CSV 文本。列名可以是中文或英文，下一步可手动调整列映射。"
                      htmlFor="inventory-paste"
                    >
                      <Textarea
                        id="inventory-paste"
                        rows={9}
                        value={pasteText}
                        onChange={(e) => setPasteText(e.target.value)}
                        placeholder={'立创编号,型号,品牌,封装,分类,描述,库存数量,库存单价(¥),库位,批次,安全库存,供应商\nC25804,0603WAF1002T5E,UNI-ROYAL(厚声),0603,电阻,10kΩ ±1%,500,0.0043,A-01,,100,立创商城'}
                        className="paste-area"
                      />
                    </Field>
                    <div className="intake-paste-actions">
                      <Button variant="ghost" icon={<RotateCcw size={14} />} onClick={() => setPasteText('')} disabled={!pasteText || parsing}>
                        清空
                      </Button>
                      <span className="flex-spacer" />
                      <Button icon={parsing ? <Loader2 size={16} className="spin" /> : <ArrowRight size={16} />} onClick={handlePasteParse} disabled={!pasteText.trim() || parsing}>
                        解析并预览
                      </Button>
                    </div>
                  </div>
                )}
                {importError && (
                  <InlineAlert tone="danger" icon={<AlertTriangle size={18} />} title="无法读取导入内容" className="data-import-error">
                    {importError}
                  </InlineAlert>
                )}
                <div className="data-import-tips">
                  <div><strong>推荐表头：</strong>立创编号、型号、品牌、封装、分类、描述、库存数量、库存单价(¥)、库位、批次、安全库存、供应商、最小起订量、数据手册、商品链接、备注</div>
                  <div><strong>最小要求：</strong>至少要包含“立创编号”或“型号”之一，以及“库存数量”列（仅更新信息模式可无数量列）。</div>
                  <div><strong>多表库存备份：</strong>包含 components / inventory_items / storage_locations 等关联工作表的 Excel，会自动按物料 ID 与库位 ID 关联并展开为库存清单；已展平的衍生格式同样支持。</div>
                </div>
              </>
            ) : (
              <div className="import-mapping">
                <div className="data-card-head">
                  <div>
                    <span className="eyebrow">MAP &amp; PREVIEW</span>
                    <h2>确认列映射与导入方式</h2>
                    <p>
                      来源：<strong>{sourceLabel}</strong> · {raw.rows.length} 行数据 · {raw.headers.length} 列
                      {raw.sourceKind === 'json'
                        ? ' · JSON 已自动识别字段'
                        : raw.sourceKind === 'backup'
                          ? ' · 库存备份格式已自动关联工作表'
                          : ''}
                    </p>
                  </div>
                  <Button variant="secondary" size="sm" icon={<RotateCcw size={14} />} onClick={resetImport} disabled={importing}>
                    重新选择文件
                  </Button>
                </div>

                <section className="mapping-section">
                  <div className="mapping-head">
                    <div>
                      <h3><span className="inline-step">1</span> 列映射</h3>
                      <p>把文件中的每一列对应到 LanStock 的物料字段。映射错误的列可以忽略。</p>
                    </div>
                    <Button variant="ghost" size="sm" icon={<Sparkles size={14} />} onClick={() => setMapping(raw.mapping.slice())}>
                      恢复自动映射
                    </Button>
                  </div>
                  <div className="mapping-grid">
                    {raw.headers.map((header, idx) => {
                      const mapped = mapping[idx];
                      return (
                        <div key={`${header}-${idx}`} className={cn('mapping-row', mapped && 'is-mapped')}>
                          <span className="mapping-source" title={header}>{header}</span>
                          <ArrowRight size={14} className="mapping-arrow" />
                          <Select
                            aria-label={`第 ${idx + 1} 列映射`}
                            value={mapped ?? ''}
                            onChange={(e) => setMappingAt(idx, e.target.value)}
                            className={cn('select-sm', mapped && 'is-mapped')}
                          >
                            <option value="">忽略此列</option>
                            {INVENTORY_FIELDS.map((field) => (
                              <option key={field} value={field}>{INVENTORY_FIELD_LABELS[field]}</option>
                            ))}
                          </Select>
                        </div>
                      );
                    })}
                  </div>
                  {globalMappingError && (
                    <div className="field-error mapping-error"><AlertTriangle size={14} /> {globalMappingError}</div>
                  )}
                </section>

                <section className="mapping-section">
                  <div className="mapping-head">
                    <div>
                      <h3><span className="inline-step">2</span> 选择导入方式</h3>
                      <p>不同方式决定库存数量如何处理。导入前不会修改任何数据。</p>
                    </div>
                  </div>
                  <div className="import-mode-grid" role="radiogroup" aria-label="导入方式">
                    {MODE_OPTIONS.map((opt) => {
                      const Icon = opt.icon;
                      const active = mode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={cn('import-mode-card', active && 'is-active')}
                          onClick={() => setMode(opt.id)}
                        >
                          <span className="mode-radio">{active && <span />}</span>
                          <span className="mode-icon"><Icon size={19} /></span>
                          <span className="mode-text">
                            <strong>{opt.title}</strong>
                            <small>{opt.desc}</small>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="import-lcsc-enrich">
                    <p className="import-lcsc-auto">
                      <Sparkles size={14} />
                      含立创编号的行会在导入前自动补全立创主图、规格参数与类目；单个编号查询失败不影响导入。
                    </p>
                    <label className={cn('import-lcsc-option', importLcscPrice && 'is-checked')}>
                      <input
                        id="import-lcsc-price"
                        type="checkbox"
                        aria-label="从立创商城导入价格"
                        checked={importLcscPrice}
                        onChange={(e) => setImportLcscPrice(e.target.checked)}
                        disabled={importing}
                      />
                      <span>
                        <strong>从立创商城导入价格</strong>
                        <small>
                          可选：仅对库存单价为 0 的行按导入数量匹配立创阶梯价写入库存单价；已有非 0 单价（导入行或匹配到的现有库存条目）不导入立创价格，未查到价格时保留表格原价。
                          {mode === 'merge'
                            ? '新条目直接采用该价格；已有条目按该价格作为本次入库成本重算移动加权均价。'
                            : mode === 'stocktake'
                              ? '新条目直接采用该价格；已有库存条目仍保留原移动加权均价（盘点只调整数量）。'
                              : '新增或零库存条目采用该价格；已有库存条目仍保留原移动加权均价。'}
                        </small>
                      </span>
                    </label>
                    {importLcscPrice && lcscCodeCount > 20 && (
                      <p className="import-lcsc-ratehint">
                        本次含 {lcscCodeCount} 个立创编号：主图与参数可快速补全；立创价格接口约每 20 个编号触发限流并需等待约
                        1 分钟，价格获取最多预计约 {Math.ceil(lcscCodeCount / 20)} 分钟（仅零单价行会查询）。可在导入中点击「跳过剩余价格」，或取消勾选价格先快速导入。
                      </p>
                    )}
                  </div>
                </section>

                <section className="mapping-section">
                  <div className="mapping-head">
                    <div>
                      <h3><span className="inline-step">3</span> 校验与预览</h3>
                      <p>
                        有效 <strong className="positive">{result?.rows.length ?? 0}</strong> 行
                        {rowErrors.length > 0 && <> · 错误 <strong className="negative">{rowErrors.length}</strong> 行（将跳过）</>}
                        {result && result.warnings.length > 0 && <> · 提示 {result.warnings.length} 条</>}
                        {previewRows.length > 30 ? ` · 下方仅显示前 30 行` : ''}
                      </p>
                    </div>
                    {rowErrors.length > 0 && (
                      <Badge tone="amber"><AlertTriangle size={13} /> 有 {rowErrors.length} 行需要修正</Badge>
                    )}
                  </div>
                  {result && result.warnings.map((w) => (
                    <div key={w} className="mapping-warning"><Info size={14} /> {w}</div>
                  ))}
                  <div className="import-preview-wrap">
                    <table className="import-preview-table">
                      <thead>
                        <tr>
                          <th>行号</th>
                          <th>状态</th>
                          <th>立创编号</th>
                          <th>型号</th>
                          <th>描述</th>
                          <th className="num">数量</th>
                          <th className="num">单价</th>
                          <th>库位 / 批次</th>
                          <th>分类 / 品牌</th>
                        </tr>
                      </thead>
                      <tbody>
                        {previewRows.slice(0, 30).map((row) => {
                          if (row.valid) {
                            const v = row.valid;
                            return (
                              <tr key={row.rowNo}>
                                <td>{row.rowNo}</td>
                                <td><Badge tone="green">可导入</Badge></td>
                                <td>{v.lcscCode ? <span className="code-tag small">{v.lcscCode}</span> : <span className="muted">—</span>}</td>
                                <td><strong>{v.mpn || v.lcscCode}</strong></td>
                                <td><span className="preview-desc" title={v.description}>{v.description || '—'}</span></td>
                                <td className="num">{formatNumber(v.qty)}</td>
                                <td className="num">{formatMoney(v.unitCost)}</td>
                                <td>{v.location}{v.batch ? <small className="mono"> / {v.batch}</small> : ''}</td>
                                <td>{v.category || '自动'}{v.brand ? <small> · {v.brand}</small> : ''}</td>
                              </tr>
                            );
                          }
                          return (
                            <tr key={row.rowNo} className="is-error">
                              <td>{row.rowNo}</td>
                              <td><Badge tone="red">错误</Badge></td>
                              <td colSpan={7}><span className="import-row-error"><AlertTriangle size={14} /> {row.error || '数据无效，将跳过'}</span></td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  {rowErrors.length > 0 && (
                    <div className="import-error-list">
                      <strong>错误明细（{rowErrors.length} 行将跳过）</strong>
                      <ul>
                        {rowErrors.slice(0, 6).map((e) => <li key={e.rowNo}>第 {e.rowNo} 行：{e.message}</li>)}
                        {rowErrors.length > 6 && <li>… 还有 {rowErrors.length - 6} 行错误</li>}
                      </ul>
                    </div>
                  )}
                </section>

                <div className="import-confirm-bar">
                  <div>
                    <strong>{MODE_LABELS[mode]}</strong>
                    <span>
                      {result && result.rows.length > 0
                        ? `将处理 ${result.rows.length} 行${rowErrors.length > 0 ? `，跳过 ${rowErrors.length} 行错误数据` : ''}`
                        : '当前没有可导入的有效数据'}
                    </span>
                    {importing && enrichProgress && !priceProgress && (
                      <span className="import-enrich-progress" role="status">
                        正在从立创商城补全主图与参数 {enrichProgress.done}/{enrichProgress.total}…
                      </span>
                    )}
                    {importing && priceProgress && (
                      <span className="import-enrich-progress" role="status">
                        {priceWaitSeconds !== null
                          ? `立创价格接口限流，等待约 ${priceWaitSeconds} 秒后继续（已匹配 ${priceProgress.done}/${priceProgress.total}）…`
                          : `正在从立创商城获取阶梯价 ${priceProgress.done}/${priceProgress.total}…`}
                      </span>
                    )}
                  </div>
                  <div className="import-confirm-actions">
                    {importing && priceProgress ? (
                      <Button variant="secondary" onClick={handleSkipPrice} disabled={skippingPrice}>
                        {skippingPrice ? '正在跳过…' : '跳过剩余价格'}
                      </Button>
                    ) : (
                      <Button variant="secondary" onClick={resetImport} disabled={importing}>
                        取消
                      </Button>
                    )}
                    <Button icon={<CheckCircle2 size={17} />} loading={importing} disabled={!canImport} onClick={() => void handleImport()}>
                      {importing
                        ? priceProgress
                          ? priceWaitSeconds !== null
                            ? `等待立创限流约 ${priceWaitSeconds} 秒`
                            : `获取立创阶梯价 ${priceProgress.done}/${priceProgress.total}`
                          : enrichProgress
                            ? `补全立创资料 ${enrichProgress.done}/${enrichProgress.total}`
                            : '正在导入…'
                        : `确认${MODE_LABELS[mode]}${result && result.rows.length > 0 ? `（${result.rows.length} 行）` : ''}`}
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        <aside className="data-aside">
          <div className="card export-card">
            <div className="data-card-head compact">
              <div>
                <span className="eyebrow">EXPORT</span>
                <h2>导出库存</h2>
                <p>导出当前全部在库条目（{activeItems.length} 条、{formatNumber(totals.totalUnits)} 件，估值 {formatMoney(totals.totalValue)}）；已归档条目不包含在内。</p>
              </div>
            </div>
            <div className="export-options">
              <button type="button" className="export-option" onClick={() => void handleExport('xlsx')} disabled={exporting !== null}>
                <span className="export-icon excel"><FileSpreadsheet size={21} /></span>
                <span className="export-text">
                  <strong>Excel 工作簿</strong>
                  <small>带表头样式、筛选与数字格式，适合直接交付或继续整理</small>
                </span>
                {exporting === 'xlsx' ? <Loader2 size={17} className="spin" /> : <Download size={17} />}
              </button>
              <button type="button" className="export-option" onClick={() => void handleExport('csv')} disabled={exporting !== null}>
                <span className="export-icon csv"><FileText size={21} /></span>
                <span className="export-text">
                  <strong>CSV 表格</strong>
                  <small>UTF-8 带 BOM 编码，可直接用 Excel / WPS 打开，通用性最好</small>
                </span>
                {exporting === 'csv' ? <Loader2 size={17} className="spin" /> : <Download size={17} />}
              </button>
              <button type="button" className="export-option" onClick={() => void handleExport('json')} disabled={exporting !== null}>
                <span className="export-icon json"><FileJson size={21} /></span>
                <span className="export-text">
                  <strong>JSON 数据</strong>
                  <small>结构化数据，可被本应用再次导入，适合迁移或程序处理</small>
                </span>
                {exporting === 'json' ? <Loader2 size={17} className="spin" /> : <Download size={17} />}
              </button>
            </div>
            <div className="export-note">
              <Info size={14} />
              <span>需要按筛选条件导出？请到 <Link to="/inventory" className="text-link small">库存管理</Link> 使用“导出当前列表”。</span>
            </div>
          </div>

          <div className="card templates-card">
            <div className="data-card-head compact">
              <div>
                <span className="eyebrow">TEMPLATES</span>
                <h2>下载模板</h2>
                <p>从标准表头开始整理数据，减少列映射成本。</p>
              </div>
            </div>
            <div className="template-list">
              <button type="button" className="template-row" onClick={() => downloadTemplateCsv('inventory')}>
                <span className="template-icon"><FileDown size={17} /></span>
                <span><strong>库存导入模板</strong><small>16 列 · CSV · 带示例行</small></span>
                <Download size={15} />
              </button>
              <button type="button" className="template-row" onClick={() => downloadTemplateCsv('order')}>
                <span className="template-icon"><FileDown size={17} /></span>
                <span><strong>订单导入模板</strong><small>立创 / 嘉立创订单明细</small></span>
                <Download size={15} />
              </button>
              <button type="button" className="template-row" onClick={() => downloadTemplateCsv('bom')}>
                <span className="template-icon"><FileDown size={17} /></span>
                <span><strong>BOM 配料模板</strong><small>位号、封装、数量与料号</small></span>
                <Download size={15} />
              </button>
              <button type="button" className="template-row" onClick={() => downloadTemplateCsv('bulk-outbound')}>
                <span className="template-icon"><FileDown size={17} /></span>
                <span><strong>批量出库模板</strong><small>编号 / 型号 / 数量 / 备注</small></span>
                <Download size={15} />
              </button>
            </div>
          </div>

          <div className="card backup-card">
            <div className="data-card-head compact">
              <div>
                <span className="eyebrow">BACKUP &amp; RESTORE</span>
                <h2>完整本地备份</h2>
                <p>包含所有物料、流水与单据的完整快照，可迁移到新设备或新浏览器（Windows / Linux / Android / Web）。不含访问令牌与口令。</p>
              </div>
              <span className="backup-icon"><DatabaseBackup size={22} /></span>
            </div>
            <div className="backup-stats">
              <div><span>物料条目</span><strong>{items.length}</strong></div>
              <div><span>流水</span><strong>{movements.length}</strong></div>
              <div><span>单据</span><strong>{operations.length}</strong></div>
            </div>
            <Button variant="primary" block icon={<Download size={16} />} loading={backingUp} onClick={handleBackup}>
              导出完整备份（.json）
            </Button>
            <div className="backup-restore">
              {serverMode ? (
                <div className="backup-restore-label">
                  <strong>从备份恢复（团队服务器模式下不可用）</strong>
                  <span>
                    为避免单台设备的备份覆盖团队库存，团队服务器模式禁用了本机恢复。请先退出团队服务器模式，在本地模式恢复后再按需连接；服务器数据目录的备份请由管理员处理。
                  </span>
                </div>
              ) : (
                <>
                  <div className="backup-restore-label">
                    <strong>从备份恢复</strong>
                    <span>恢复会替换本机的库存、流水与单据，请先确认已保存当前备份。</span>
                  </div>
                  <FileDrop
                    compact
                    accept=".json"
                    onFile={(file) => void handleRestoreFile(file)}
                    title={restoring ? '正在校验备份…' : '选择备份文件（.json）恢复'}
                    hint="仅接受 LanStock 完整备份文件"
                    icon={restoring ? <Loader2 size={18} className="spin" /> : <UploadCloud size={18} />}
                  />
                </>
              )}
            </div>
            <div className="backup-note">
              <ShieldCheck size={14} />
              <span>
                {serverMode
                  ? '团队服务器模式下，完整备份可导出当前团队库存；服务器端数据目录仍应由管理员定期备份。'
                  : '多端同步与本地备份互不替代：同步在设备间合并流水；备份用于完整保存或迁移单台设备的数据。'}
              </span>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
