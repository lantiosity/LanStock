import { Fragment, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Archive,
  ArchiveRestore,
  ChevronLeft,
  ChevronRight,
  Download,
  FileSpreadsheet,
  FileText,
  Filter,
  MoreHorizontal,
  PackageOpen,
  Plus,
  Printer,
  RotateCcw,
  Search,
  Sparkles,
  X
} from 'lucide-react';
import type { Item } from '@/types';
import { repo } from '@/db/repository';
import { seedDemoData } from '@/db/demo';
import { useApp } from '@/context/AppContext';
import { useConfirm } from '@/context/ConfirmContext';
import { useToast } from '@/context/ToastContext';
import { PageHeader, EmptyState, InlineAlert } from '@/components/ui/Misc';
import { Button, buttonClass } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Input, Select } from '@/components/ui/Field';
import {
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownLabel,
  DropdownSeparator,
  DropdownTrigger
} from '@/components/ui/Dropdown';
import { ItemGlyph } from '@/components/ui/ItemGlyph';
import { StockStatusBadge } from '@/components/ui/StockStatusBadge';
import { ItemDrawer } from '@/components/inventory/ItemDrawer';
import { cn } from '@/lib/cn';
import { formatMoney, formatNumber, formatShortDateTime, formatUnitPrice } from '@/lib/format';
import { itemStockState, safeText, sortInventoryItems, type InventorySortKey } from '@/lib/inventory';
import { inventoryTotals } from '@/lib/selectors';
import { exportInventory, type InventoryExportFormat } from '@/lib/exporters';
import { printItemLabels } from '@/lib/labels';
import {
  enrichInventoryLcscInfo,
  summarizeLcscEnrichment,
  type InventoryLcscEnrichmentProgress
} from '@/lib/lcsc-inventory-enrichment';
import { beginLcscEnrichment, preemptForForeground } from '@/lib/lcsc-enrichment-runtime';
import { useMediaQuery } from '@/lib/use-media-query';

type StatusFilter = 'all' | 'restock' | 'ok' | 'archived';
type SortKey = InventorySortKey;

const SORT_LABELS: Record<SortKey, string> = {
  category: '按类目排序',
  smart: '需补货优先',
  updated: '最近更新',
  'stock-asc': '库存从少到多',
  'stock-desc': '库存从多到少',
  'value-desc': '估值从高到低',
  name: '按型号 A → Z'
};

const DEFAULT_SORT: SortKey = 'category';
const INVENTORY_PAGE_SIZES = [10, 20, 30, 50] as const;
type InventoryPageSize = (typeof INVENTORY_PAGE_SIZES)[number];
const DEFAULT_INVENTORY_PAGE_SIZE: InventoryPageSize = 20;

function parseInventoryPageSize(value: string): InventoryPageSize | null {
  const size = Number(value);
  return INVENTORY_PAGE_SIZES.find((allowed) => allowed === size) ?? null;
}

/** 页码栏只展示首页、末页及当前页附近页码，避免大库存时渲染大量按钮。 */
function visiblePageNumbers(current: number, total: number): number[] {
  return Array.from(new Set([1, current - 1, current, current + 1, total]))
    .filter((page) => page >= 1 && page <= total)
    .sort((a, b) => a - b);
}

function matchesQuery(item: Item, query: string): boolean {
  if (!query) return true;
  const hay = `${item.mpn} ${item.lcscCode} ${item.brand} ${item.pkg} ${item.description} ${item.category} ${item.location} ${item.batch} ${item.notes} ${item.supplier}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => hay.includes(word));
}

function stockBarPercent(item: Item): number {
  if (item.stock <= 0) return 0;
  if (item.minStock > 0) return Math.min(100, Math.round((item.stock / (item.minStock * 2)) * 100));
  return 100;
}

function ItemRowMenu({
  item,
  onOpen,
  onPrint,
  onArchive,
  onRestore,
  onCopy,
  compact = false
}: {
  item: Item;
  onOpen: () => void;
  onPrint: () => void;
  onArchive: () => void;
  onRestore: () => void;
  onCopy: () => void;
  compact?: boolean;
}) {
  return (
    <Dropdown>
      <DropdownTrigger>
        <button
          type="button"
          className={cn('icon-btn', compact && 'on-light')}
          aria-label={`${item.mpn} 更多操作`}
          onClick={(e) => e.stopPropagation()}
        >
          <MoreHorizontal size={18} />
        </button>
      </DropdownTrigger>
      <DropdownContent>
        <DropdownLabel>物料操作</DropdownLabel>
        <DropdownItem icon={<PackageOpen size={15} />} onSelect={onOpen}>查看详情</DropdownItem>
        <DropdownItem icon={<Printer size={15} />} onSelect={() => setTimeout(onPrint, 10)}>打印标签</DropdownItem>
        {item.lcscCode && (
          <DropdownItem icon={<FileText size={15} />} onSelect={onCopy}>复制立创编号</DropdownItem>
        )}
        <DropdownSeparator />
        {item.deletedAt ? (
          <DropdownItem icon={<ArchiveRestore size={15} />} onSelect={onRestore}>恢复物料</DropdownItem>
        ) : (
          <DropdownItem
            icon={<Archive size={15} />}
            danger
            disabled={item.stock !== 0}
            onSelect={onArchive}
          >
            {item.stock !== 0 ? '归档（需库存为 0）' : '归档物料'}
          </DropdownItem>
        )}
      </DropdownContent>
    </Dropdown>
  );
}

export default function Inventory() {
  const { items, settings, serverStorage, refresh } = useApp();
  const toast = useToast();
  const confirm = useConfirm();
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState(searchParams.get('q') ?? '');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [exporting, setExporting] = useState<InventoryExportFormat | null>(null);
  const [printing, setPrinting] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [lcscProgress, setLcscProgress] = useState<InventoryLcscEnrichmentProgress | null>(null);
  const [lcscStopping, setLcscStopping] = useState(false);
  const [pageSize, setPageSize] = useState<InventoryPageSize>(DEFAULT_INVENTORY_PAGE_SIZE);
  const lcscCancelRef = useRef<(() => void) | null>(null);
  const serverMode = Boolean(serverStorage?.enabled);
  const compactView = useMediaQuery('(max-width: 860px)');
  const deferredQuery = useDeferredValue(query.trim());

  const statusParam = searchParams.get('status') ?? 'all';
  const status: StatusFilter = ['all', 'restock', 'ok', 'archived'].includes(statusParam) ? (statusParam as StatusFilter) : 'all';
  const category = searchParams.get('category') ?? 'all';
  const location = searchParams.get('location') ?? 'all';
  const sortParam = searchParams.get('sort') ?? DEFAULT_SORT;
  const sort: SortKey = sortParam in SORT_LABELS ? (sortParam as SortKey) : DEFAULT_SORT;
  const drawerId = searchParams.get('item');
  const filterKey = `${status}\u0000${category}\u0000${location}\u0000${deferredQuery}\u0000${sort}`;
  const [pageState, setPageState] = useState({ key: filterKey, page: 1 });
  // 筛选条件变化时在当次渲染就回到第一页，避免先按旧页码渲染新筛选结果。
  if (pageState.key !== filterKey) {
    setPageState({ key: filterKey, page: 1 });
  }

  const totals = useMemo(() => inventoryTotals(items), [items]);
  const lcscSummary = useMemo(() => summarizeLcscEnrichment(items), [items]);
  const categories = useMemo(
    () =>
      Array.from(new Set(items.map((i) => safeText(i.category)).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'zh-CN')),
    [items]
  );
  const locations = useMemo(
    () =>
      Array.from(new Set(items.map((i) => safeText(i.location)).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'zh-CN')),
    [items]
  );

  const filtered = useMemo(() => {
    let list = items.filter((item) => {
      if (status === 'archived') {
        if (!item.deletedAt) return false;
      } else {
        if (item.deletedAt) return false;
        const st = itemStockState(item);
        if (status === 'restock' && st === 'ok') return false;
        if (status === 'ok' && st !== 'ok') return false;
      }
      if (category !== 'all' && item.category !== category) return false;
      if (location !== 'all' && item.location !== location) return false;
      return matchesQuery(item, deferredQuery);
    });
    return sortInventoryItems(list, sort, status === 'archived');
  }, [items, status, category, location, deferredQuery, sort]);
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const requestedPage = pageState.key === filterKey ? pageState.page : 1;
  const currentPage = Math.min(Math.max(1, requestedPage), totalPages);
  // 数据减少导致末页消失时，把界面已回退到的页码写回内部状态；
  // 后续数据恢复/新增时保持当前阅读位置，不会自行跳回曾经的末页。
  if (pageState.key === filterKey && pageState.page !== currentPage) {
    setPageState({ key: filterKey, page: currentPage });
  }
  const pageStart = filtered.length === 0 ? 0 : (currentPage - 1) * pageSize;
  const visibleItems = useMemo(
    () => filtered.slice(pageStart, pageStart + pageSize),
    [filtered, pageStart, pageSize]
  );
  const pageRange =
    visibleItems.length === 0 ? '0' : `${pageStart + 1}–${pageStart + visibleItems.length}`;
  const pageNumbers = visiblePageNumbers(currentPage, totalPages);

  const selectedVisible = useMemo(() => filtered.filter((i) => selected.has(i.id)), [filtered, selected]);
  const allVisibleSelected = filtered.length > 0 && filtered.every((i) => selected.has(i.id));
  const hasActiveFilter = status !== 'all' || category !== 'all' || location !== 'all' || query.trim() !== '' || sort !== DEFAULT_SORT;
  const filteredValue = useMemo(
    () => filtered.reduce((sum, item) => sum + (item.deletedAt ? 0 : item.stock * item.unitCost), 0),
    [filtered]
  );
  const filteredUnits = useMemo(() => filtered.reduce((sum, item) => sum + item.stock, 0), [filtered]);

  // 清理失效的 drawer 参数（例如物料已不存在）
  useEffect(() => {
    if (drawerId && items.length > 0 && !items.some((i) => i.id === drawerId)) {
      const next = new URLSearchParams(searchParams);
      next.delete('item');
      setSearchParams(next, { replace: true });
    }
  }, [drawerId, items, searchParams, setSearchParams]);

  const updateParam = (key: string, value: string, defaultValue = 'all') => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (!value || value === defaultValue) next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: true }
    );
  };

  const goToPage = (nextPage: number) => {
    setPageState({ key: filterKey, page: Math.min(Math.max(1, nextPage), totalPages) });
  };

  const handlePageSizeChange = (value: string) => {
    const next = parseInventoryPageSize(value);
    if (!next) return;
    setPageSize(next);
    setPageState({ key: filterKey, page: 1 });
  };

  const openDrawer = (itemId: string) => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.set('item', itemId);
        return next;
      },
      { replace: true }
    );
  };
  const closeDrawer = () => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete('item');
        return next;
      },
      { replace: true }
    );
  };

  const resetFilters = () => {
    setQuery('');
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams();
        const id = previous.get('item');
        if (id) next.set('item', id);
        return next;
      },
      { replace: true }
    );
  };

  const toggleSelected = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleSelectAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) for (const item of filtered) next.delete(item.id);
      else for (const item of filtered) next.add(item.id);
      return next;
    });
  };

  const handleExport = async (format: InventoryExportFormat) => {
    if (filtered.length === 0) {
      toast.info('当前列表为空', '调整筛选条件后再导出。');
      return;
    }
    setExporting(format);
    try {
      const base = status === 'archived' ? 'lanstock-archived' : status === 'restock' ? 'lanstock-restock' : 'lanstock-inventory';
      await exportInventory(filtered, format, base);
      toast.success(`已导出 ${filtered.length} 条物料`, `格式：${format === 'csv' ? 'CSV（UTF-8，可直接用 Excel 打开）' : format === 'xlsx' ? 'Excel 工作簿' : 'JSON 数据文件'}`);
    } catch (err) {
      toast.error('导出失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setExporting(null);
    }
  };

  const handlePrintSelected = async () => {
    if (selectedVisible.length === 0) {
      toast.info('请先勾选要打印标签的物料', '使用列表左侧的复选框选择物料。');
      return;
    }
    setPrinting(true);
    try {
      const count = await printItemLabels(selectedVisible);
      toast.success(`已生成 ${count} 张物料标签`, '请在系统打印对话框中选择打印机，或另存为 PDF。');
    } catch (err) {
      toast.error('无法生成标签', err instanceof Error ? err.message : '请允许 LanStock 打开弹出窗口后重试');
    } finally {
      setPrinting(false);
    }
  };

  const handlePrintOne = async (item: Item) => {
    try {
      await printItemLabels([item]);
      toast.success('已生成物料标签', '请在系统打印对话框中选择打印机，或另存为 PDF。');
    } catch (err) {
      toast.error('无法生成标签', err instanceof Error ? err.message : '请允许 LanStock 打开弹出窗口后重试');
    }
  };

  const handleCopyCode = async (item: Item) => {
    try {
      await navigator.clipboard.writeText(item.lcscCode);
      toast.success('已复制立创编号', item.lcscCode);
    } catch {
      toast.error('复制失败', '无法访问剪贴板，请检查系统或应用权限。');
    }
  };

  const handleArchive = async (item: Item) => {
    if (item.stock !== 0) {
      toast.warning('暂时不能归档', '请先将库存出库或盘点调整为 0，再归档此物料。');
      return;
    }
    const ok = await confirm({
      title: `归档 ${item.mpn}？`,
      description: '归档后不会出现在入库与出库候选中，历史流水仍会保留，可在“已归档”中恢复。',
      confirmText: '确认归档',
      tone: 'danger'
    });
    if (!ok) return;
    try {
      await repo.archiveItem(item.id);
      await refresh();
      setSelected((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
      toast.success('物料已归档');
    } catch (err) {
      toast.error('归档失败', err instanceof Error ? err.message : '请稍后重试');
    }
  };

  const handleRestore = async (item: Item) => {
    try {
      await repo.restoreItem(item.id);
      await refresh();
      toast.success('物料已恢复', '可以继续入库、出库或编辑。');
    } catch (err) {
      toast.error('恢复失败', err instanceof Error ? err.message : '请稍后重试');
    }
  };

  const handleSeed = async () => {
    if (serverMode) {
      toast.warning('团队服务器模式下不可载入演示数据', '请先退出团队服务器模式，避免将演示记录写入共享库存。');
      return;
    }
    setSeeding(true);
    try {
      const res = await seedDemoData(repo);
      await refresh();
      toast.success('演示数据已就绪', `已生成 ${res.items} 个库存条目，可随时在设置或工作台清除。`);
    } catch (err) {
      toast.error('载入演示数据失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setSeeding(false);
    }
  };

  const handleStopLcsc = () => {
    if (!lcscCancelRef.current) return;
    setLcscStopping(true);
    lcscCancelRef.current();
  };

  const handleEnrichLcsc = async () => {
    if (lcscProgress) return;
    const summary = summarizeLcscEnrichment(items);
    if (summary.toComplete === 0 && summary.zeroPrice === 0) {
      toast.info(
        '没有需要补全的立创信息',
        summary.codeItems === 0
          ? '当前没有含立创编号的库存条目。'
          : `含立创编号的条目资料已完整；${summary.nonzeroPrice} 个已有非 0 单价的条目不会导入立创价格。`
      );
      return;
    }
    const ok = await confirm({
      title: '主动补全库存立创信息？',
      description: (
        <span>
          将检查 <strong>{summary.codeItems}</strong> 个含立创编号的库存条目。
          <br />
          资料补全：<strong>{summary.toComplete}</strong> 个条目缺少主图、参数、类目、品牌、封装、描述或链接，将只补全缺失字段，已有参数与备注优先保留。
          <br />
          立创价格：<strong>{summary.zeroPrice}</strong> 个库存单价为 0 的条目会按当前库存数量匹配立创阶梯价补全；<strong>{summary.nonzeroPrice}</strong> 个已有非 0 单价的条目<strong>不会导入或覆盖立创价格</strong>。
          <br />
          <span className="confirm-sub">
            补全不会改变库存数量；价格补全会生成“立创价格补全”调整单并写入成本调整流水，可在流水中撤销。价格查询较多时立创接口限流会自动等待，可随时取消或跳过剩余价格。
          </span>
        </span>
      ),
      confirmText: '开始补全',
      tone: 'primary'
    });
    if (!ok) return;
    const foregroundReady = await preemptForForeground('active');
    if (!foregroundReady) {
      toast.info('已有立创任务正在运行', '请等待当前立创信息补全或数据导入完成后再试。');
      return;
    }
    const run = beginLcscEnrichment('active');
    if (!run) {
      toast.info('已有立创任务正在运行', '请稍后重试。');
      return;
    }
    lcscCancelRef.current = () => run.cancel();
    setLcscStopping(false);
    setLcscProgress({
      phase: 'metadata',
      done: 0,
      total: summary.toComplete,
      metadataDone: 0,
      metadataTotal: summary.toComplete,
      priceDone: 0,
      priceTotal: 0
    });
    try {
      const freshItems = (await repo.loadAll()).items;
      const result = await enrichInventoryLcscInfo({
        repository: repo,
        items: freshItems,
        importPrice: true,
        actor: settings.actorName,
        shouldStop: run.shouldStop,
        onProgress: (progress) => {
          if (!run.shouldStop()) setLcscProgress(progress);
        }
      });
      await refresh();
      const parts: string[] = [];
      if (result.metadataUpdated > 0) parts.push(`补全资料 ${result.metadataUpdated} 条`);
      if (result.metadataMissing > 0) parts.push(`${result.metadataMissing} 条未查到或未补全资料`);
      if (result.priceUpdated > 0) parts.push(`写入立创价 ${result.priceUpdated} 条`);
      if (result.priceMissing > 0) parts.push(`${result.priceMissing} 条未获取到立创价`);
      if (result.priceSkippedExisting > 0) parts.push(`${result.priceSkippedExisting} 条已有非 0 价格未改动`);
      const description = parts.length > 0 ? `${parts.join('；')}。` : '没有需要更新的立创信息。';
      if (result.stopped) toast.info('已停止立创信息补全', description);
      else toast.success('立创信息补全完成', description);
    } catch (err) {
      toast.error('补全立创信息失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      lcscCancelRef.current = null;
      run.finish();
      setLcscProgress(null);
      setLcscStopping(false);
    }
  };

  const statusTabs: Array<{ id: StatusFilter; label: string; count: number }> = [
    { id: 'all', label: '全部在库', count: totals.skuCount },
    { id: 'restock', label: '待补货', count: totals.restockCount },
    { id: 'ok', label: '库存正常', count: totals.skuCount - totals.restockCount },
    { id: 'archived', label: '已归档', count: totals.archivedCount }
  ];

  return (
    <div className="inventory-page">
      <PageHeader
        eyebrow="INVENTORY"
        title="库存管理"
        description={`${settings.workspaceName} 的全部库存条目，按物料 × 库位 × 批次管理，支持多格式导出与标签打印。`}
        actions={
          <>
            <Link to="/data" className={buttonClass('secondary', 'md')}>
              <Download size={16} />
              <span className="btn-label">导入数据</span>
            </Link>
            <Link to="/inbound/manual" className={buttonClass('primary', 'md')}>
              <Plus size={16} />
              <span className="btn-label">新建入库</span>
            </Link>
          </>
        }
      />

      {lcscProgress && (
        <InlineAlert
          tone="info"
          icon={<Sparkles size={18} />}
          title={
            lcscProgress.phase === 'metadata'
              ? '正在补全库存立创信息'
              : lcscProgress.waitSeconds
                ? '等待立创价格接口限流'
                : '正在补全零价格条目的立创阶梯价'
          }
          actions={
            <Button variant="secondary" size="sm" loading={lcscStopping} onClick={handleStopLcsc}>
              {lcscProgress.phase === 'metadata'
                ? lcscStopping
                  ? '正在取消…'
                  : '取消'
                : lcscStopping
                  ? '正在跳过…'
                  : '跳过剩余价格'}
            </Button>
          }
        >
          {lcscProgress.phase === 'metadata'
            ? `正在处理 ${lcscProgress.metadataDone}/${lcscProgress.metadataTotal} 个立创编号：补全缺失的主图、规格参数、类目、品牌、封装、描述与链接；已有参数优先保留。`
            : lcscProgress.waitSeconds
              ? `立创价格接口限流，等待约 ${lcscProgress.waitSeconds} 秒后继续（${lcscProgress.priceDone}/${lcscProgress.priceTotal} 个编号）…`
              : `正在按当前库存数量匹配立创阶梯价 ${lcscProgress.priceDone}/${lcscProgress.priceTotal} 个编号；已有非 0 单价的条目不会导入。`}
        </InlineAlert>
      )}

      <div className="inventory-summary">
        <div><span>在库条目</span><strong>{totals.skuCount}<small> 条</small></strong></div>
        <div><span>库存总量</span><strong>{formatNumber(totals.totalUnits)}<small> 件</small></strong></div>
        <div><span>库存估值</span><strong>{formatMoney(totals.totalValue)}</strong></div>
        <div className={cn(totals.restockCount > 0 && 'has-warning')}>
          <span>待补货</span>
          <strong>{totals.restockCount}<small> 项</small></strong>
          {totals.restockCount > 0 && <i>{totals.outCount} 项缺货</i>}
        </div>
      </div>

      <div className="inventory-toolbar card">
        <div className="status-tabs" role="tablist" aria-label="库存状态筛选">
          {statusTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={status === tab.id}
              className={cn('status-tab', status === tab.id && 'is-active', tab.id === 'restock' && tab.count > 0 && 'has-alert')}
              onClick={() => updateParam('status', tab.id)}
            >
              {tab.label}
              <span>{tab.count}</span>
            </button>
          ))}
        </div>
        <div className="toolbar-actions">
          <Button
            variant="secondary"
            size="sm"
            icon={<Sparkles size={15} />}
            loading={Boolean(lcscProgress)}
            disabled={Boolean(lcscProgress) || (lcscSummary.toComplete === 0 && lcscSummary.zeroPrice === 0)}
            onClick={() => void handleEnrichLcsc()}
            title={
              lcscSummary.toComplete === 0 && lcscSummary.zeroPrice === 0
                ? '当前没有需要补全的立创信息'
                : '主动补全库存物料的立创资料；已有非 0 单价不导入立创价格'
            }
          >
            {lcscProgress
              ? lcscProgress.phase === 'metadata'
                ? `补全立创信息 ${lcscProgress.metadataDone}/${lcscProgress.metadataTotal}`
                : lcscProgress.waitSeconds
                  ? `等待立创价格 ${lcscProgress.waitSeconds}s`
                  : `获取立创价格 ${lcscProgress.priceDone}/${lcscProgress.priceTotal}`
              : '补全立创信息'}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<Printer size={15} />}
            loading={printing}
            onClick={handlePrintSelected}
            disabled={selectedVisible.length === 0}
            title={selectedVisible.length === 0 ? '先勾选要打印标签的物料' : '打印所选物料标签'}
          >
            {selectedVisible.length > 0 ? `打印标签 (${selectedVisible.length})` : '打印标签'}
          </Button>
          <Dropdown>
            <DropdownTrigger>
              <button type="button" className="btn btn-secondary btn-sm" disabled={filtered.length === 0 || exporting !== null}>
                <Download size={15} />
                <span className="btn-label">{exporting ? '正在导出…' : '导出当前列表'}</span>
              </button>
            </DropdownTrigger>
            <DropdownContent>
              <DropdownLabel>导出 {filtered.length} 条物料</DropdownLabel>
              <DropdownItem icon={<FileSpreadsheet size={15} />} onSelect={() => void handleExport('xlsx')}>Excel 工作簿（.xlsx）</DropdownItem>
              <DropdownItem icon={<FileText size={15} />} onSelect={() => void handleExport('csv')}>CSV 表格（UTF-8）</DropdownItem>
              <DropdownItem icon={<FileText size={15} />} onSelect={() => void handleExport('json')}>JSON 数据（可再次导入）</DropdownItem>
            </DropdownContent>
          </Dropdown>
        </div>
      </div>

      <div className="inventory-filters">
        <div className="filter-search">
          <Search size={16} />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索型号、立创编号、描述、库位、批次…"
            aria-label="搜索库存"
          />
          {query && (
            <button type="button" className="filter-clear" onClick={() => setQuery('')} aria-label="清空搜索">
              <X size={14} />
            </button>
          )}
        </div>
        <div className="filter-selects">
          <span className="filter-icon"><Filter size={15} /></span>
          <Select aria-label="按分类筛选" value={category} onChange={(e) => updateParam('category', e.target.value)}>
            <option value="all">全部分类</option>
            {categories.map((c) => <option key={c} value={c}>{c}</option>)}
          </Select>
          <Select aria-label="按库位筛选" value={location} onChange={(e) => updateParam('location', e.target.value)}>
            <option value="all">全部库位</option>
            {locations.map((l) => <option key={l} value={l}>{l}</option>)}
          </Select>
          <Select aria-label="排序方式" value={sort} onChange={(e) => updateParam('sort', e.target.value, DEFAULT_SORT)}>
            {Object.entries(SORT_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </Select>
          {hasActiveFilter && (
            <Button variant="ghost" size="sm" icon={<RotateCcw size={14} />} onClick={resetFilters}>
              重置
            </Button>
          )}
        </div>
      </div>

      {items.length === 0 ? (
        <div className="card inventory-empty-card">
          <EmptyState
            icon={<PackageOpen size={30} />}
            title="库存还是空的"
            description={
              serverMode
                ? '当前为团队服务器模式，库存由团队共享。请从立创订单、包装二维码、立创商城搜索或手动录入开始建立元件库；演示数据仅在本地模式下可用。'
                : '从立创订单、包装二维码、立创商城搜索或手动录入开始建立你的元件库。也可以先载入一份演示数据看看完整效果。'
            }
            actions={
              <>
                <Link to="/inbound" className={buttonClass('primary', 'md')}>
                  <Plus size={16} /> <span className="btn-label">选择入库方式</span>
                </Link>
                <Button
                  variant="secondary"
                  icon={<Sparkles size={16} />}
                  loading={seeding}
                  disabled={serverMode || seeding}
                  title={serverMode ? '团队服务器模式下不可载入演示数据，请先退出团队服务器模式' : undefined}
                  onClick={handleSeed}
                >
                  载入演示数据
                </Button>
              </>
            }
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="card inventory-empty-card">
          <EmptyState
            compact
            icon={<Search size={26} />}
            title="没有符合条件的物料"
            description="试试调整关键词、分类或状态筛选。归档的物料可以在“已归档”标签下查看。"
            actions={
              <Button variant="secondary" icon={<RotateCcw size={15} />} onClick={resetFilters}>
                清除全部筛选
              </Button>
            }
          />
        </div>
      ) : (
        <>
          <div className="inventory-result-meta">
            <span>
              显示 <strong>{pageRange}</strong> / {filtered.length} 条
              {filtered.length !== (status === 'archived' ? totals.archivedCount : totals.skuCount) && <>（共 {status === 'archived' ? totals.archivedCount : totals.skuCount} 条）</>}
              {status !== 'archived' && <> · 合计 {formatNumber(filteredUnits)} 件 · 估值 {formatMoney(filteredValue)}</>}
            </span>
            {selected.size > 0 && (
              <button type="button" className="text-link" onClick={() => setSelected(new Set())}>
                已选 {selected.size} 项 · 取消选择
              </button>
            )}
          </div>

          <div className="card inventory-table-card">
            {compactView ? (
              <div className="inventory-cards">
                {visibleItems.map((item) => {
                  const state = itemStockState(item);
                  return (
                    <article
                      key={item.id}
                      className={cn('inv-card', item.deletedAt && 'is-archived', state !== 'ok' && !item.deletedAt && 'needs-attention')}
                      onClick={() => openDrawer(item.id)}
                    >
                      <div className="inv-card-head">
                        <span onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            aria-label={`选择 ${item.mpn}`}
                            checked={selected.has(item.id)}
                            onChange={() => toggleSelected(item.id)}
                          />
                        </span>
                        <ItemGlyph category={item.category} imageUrl={item.imageUrl} iconMode={item.iconMode} size="md" />
                        <div className="inv-card-title">
                          <strong>{item.mpn}</strong>
                          <span>{item.lcscCode || '无编号'} · {item.brand || '未知品牌'}</span>
                        </div>
                        <span onClick={(e) => e.stopPropagation()}>
                          <ItemRowMenu
                            compact
                            item={item}
                            onOpen={() => openDrawer(item.id)}
                            onPrint={() => void handlePrintOne(item)}
                            onArchive={() => void handleArchive(item)}
                            onRestore={() => void handleRestore(item)}
                            onCopy={() => void handleCopyCode(item)}
                          />
                        </span>
                      </div>
                      <div className="inv-card-mid">
                        <div>
                          <span>当前库存</span>
                          <strong className={cn(state === 'out' && 'is-out', state === 'low' && 'is-low')}>
                            {formatNumber(item.stock)} <small>件</small>
                          </strong>
                        </div>
                        <div>
                          <span>安全库存</span>
                          <strong>{item.minStock > 0 ? `${formatNumber(item.minStock)} 件` : '未设置'}</strong>
                        </div>
                        <div>
                          <span>库存估值</span>
                          <strong>{formatMoney(item.stock * item.unitCost)}</strong>
                        </div>
                      </div>
                      <div className="inv-card-foot">
                        <span className="inv-card-category" title={item.category || '其他'}>{item.category || '其他'}</span>
                        <span className="location-chip">{item.location}</span>
                        {item.batch && <span className="mono">{item.batch}</span>}
                        <span className="inv-card-spacer" />
                        <StockStatusBadge item={item} short />
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              <div className="inventory-table-wrap">
              <table className="inventory-table">
                <thead>
                  <tr>
                    <th className="col-check">
                      <input
                        type="checkbox"
                        aria-label="全选当前列表"
                        checked={allVisibleSelected}
                        onChange={toggleSelectAll}
                      />
                    </th>
                    <th>物料</th>
                    <th>分类 / 封装</th>
                    <th>库存状态</th>
                    <th>库位 / 批次</th>
                    <th className="num">库存单价</th>
                    <th className="num">库存估值</th>
                    <th className="col-menu"><span className="sr-only">操作</span></th>
                  </tr>
                </thead>
                <tbody>
                  {visibleItems.map((item) => {
                    const state = itemStockState(item);
                    return (
                      <tr
                        key={item.id}
                        className={cn('inventory-row', item.deletedAt && 'is-archived', state !== 'ok' && !item.deletedAt && 'needs-attention')}
                        onClick={() => openDrawer(item.id)}
                      >
                        <td className="col-check" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            aria-label={`选择 ${item.mpn}`}
                            checked={selected.has(item.id)}
                            onChange={() => toggleSelected(item.id)}
                          />
                        </td>
                        <td>
                          <div className="item-cell">
                            <ItemGlyph category={item.category} imageUrl={item.imageUrl} iconMode={item.iconMode} size="md" />
                            <div className="item-cell-main">
                              <button
                                type="button"
                                className="item-mpn-btn"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openDrawer(item.id);
                                }}
                              >
                                {item.mpn}
                              </button>
                              <div className="item-cell-sub">
                                {item.lcscCode && <span className="code-tag small">{item.lcscCode}</span>}
                                <span>{item.brand || '未知品牌'}</span>
                                {item.deletedAt && <Badge tone="neutral">已归档</Badge>}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td>
                          <div className="cell-stack">
                            <span className="cell-category" title={item.category || '其他'}>{item.category || '其他'}</span>
                            <small className="mono">{item.pkg || '—'}</small>
                          </div>
                        </td>
                        <td>
                          <div className="stock-cell">
                            <div className="stock-cell-top">
                              <strong className={cn(state === 'out' && 'is-out', state === 'low' && 'is-low')}>
                                {formatNumber(item.stock)}<small> 件</small>
                              </strong>
                              <StockStatusBadge item={item} short />
                            </div>
                            <div className="stock-meter" title={item.minStock > 0 ? `安全库存 ${item.minStock}` : '未设置安全库存'}>
                              <span
                                className={cn(state === 'out' && 'is-out', state === 'low' && 'is-low')}
                                style={{ width: `${Math.max(2, stockBarPercent(item))}%` }}
                              />
                            </div>
                            <small className="stock-min">
                              {item.minStock > 0 ? `安全库存 ${formatNumber(item.minStock)} 件` : '未设置安全库存'}
                            </small>
                          </div>
                        </td>
                        <td>
                          <div className="cell-stack">
                            <span className="location-chip">{item.location}</span>
                            <small className="mono">{item.batch || '无批次'}</small>
                          </div>
                        </td>
                        <td className="num">
                          <span className="money-cell">{formatUnitPrice(item.unitCost)}</span>
                          <small className="cell-sub">{item.moq > 0 ? `MOQ ${formatNumber(item.moq)}` : '—'}</small>
                        </td>
                        <td className="num">
                          <span className="money-cell strong">{formatMoney(item.stock * item.unitCost)}</span>
                          <small className="cell-sub">{formatShortDateTime(item.updatedAt)}</small>
                        </td>
                        <td className="col-menu" onClick={(e) => e.stopPropagation()}>
                          <ItemRowMenu
                            item={item}
                            onOpen={() => openDrawer(item.id)}
                            onPrint={() => void handlePrintOne(item)}
                            onArchive={() => void handleArchive(item)}
                            onRestore={() => void handleRestore(item)}
                            onCopy={() => void handleCopyCode(item)}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              </div>
            )}

            <div className="pagination-bar inventory-pagination" aria-label="库存分页">
              <div className="inventory-pagination-meta">
                <span>
                  第 <strong>{currentPage}</strong> / {totalPages} 页 · 共 {filtered.length} 条
                </span>
                <label className="inventory-page-size">
                  <span>每页</span>
                  <Select
                    aria-label="每页显示数量"
                    className="select-sm"
                    value={pageSize}
                    onChange={(e) => handlePageSizeChange(e.target.value)}
                  >
                    {INVENTORY_PAGE_SIZES.map((size) => (
                      <option key={size} value={size}>
                        {size}
                      </option>
                    ))}
                  </Select>
                  <span>条</span>
                </label>
              </div>
              <div className="pagination-pages" aria-label="分页导航">
                <button
                  type="button"
                  className="pagination-btn"
                  disabled={currentPage <= 1}
                  onClick={() => goToPage(currentPage - 1)}
                >
                  <ChevronLeft size={15} /> 上一页
                </button>
                {pageNumbers.map((page, index) => (
                  <Fragment key={page}>
                    {index > 0 && page - pageNumbers[index - 1] > 1 && (
                      <span className="pagination-gap">…</span>
                    )}
                    <button
                      type="button"
                      className={`pagination-num${page === currentPage ? ' is-active' : ''}`}
                      onClick={() => goToPage(page)}
                      disabled={page === currentPage}
                      aria-current={page === currentPage ? 'page' : undefined}
                      aria-label={`第 ${page} 页`}
                    >
                      {page}
                    </button>
                  </Fragment>
                ))}
                <button
                  type="button"
                  className="pagination-btn"
                  disabled={currentPage >= totalPages}
                  onClick={() => goToPage(currentPage + 1)}
                >
                  下一页 <ChevronRight size={15} />
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      <ItemDrawer itemId={drawerId} onClose={closeDrawer} />
    </div>
  );
}
