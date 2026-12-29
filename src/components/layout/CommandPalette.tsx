import { useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useNavigate } from 'react-router-dom';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  CloudCog,
  DatabaseBackup,
  Info,
  LayoutDashboard,
  PackageSearch,
  Search,
  Server,
  Settings2,
  Sparkles,
  X
} from 'lucide-react';
import { cn } from '@/lib/cn';
import { useApp } from '@/context/AppContext';
import { ItemGlyph } from '@/components/ui/ItemGlyph';

type CommandEntry = {
  id: string;
  title: string;
  subtitle?: string;
  keywords: string;
  to: string;
  icon?: React.ReactNode;
  group: '快捷操作' | '页面' | '库存物料';
};

/** 对中文/英文查询都更宽容的匹配：先按包含匹配，再按“压缩分隔符后的子序列”兜底。 */
function fuzzyIncludes(haystack: string, terms: string[]): boolean {
  const raw = haystack.toLowerCase();
  const compact = raw.replace(/[\s\-_/·,，|]+/g, '');
  return terms.every((term) => {
    if (raw.includes(term)) return true;
    const needle = term.replace(/[\s\-_/·,，|]+/g, '');
    if (!needle) return true;
    let cursor = 0;
    for (const ch of compact) {
      if (ch === needle[cursor]) cursor++;
      if (cursor === needle.length) return true;
    }
    return false;
  });
}

export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { items } = useApp();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      // Radix 会自动聚焦第一个可聚焦元素，这里确保聚焦搜索框
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  const actions: CommandEntry[] = useMemo(
    () => [
      { id: 'act-order', title: '导入嘉立创 / 立创商城订单', subtitle: '上传 CSV / Excel 或粘贴订单明细', keywords: '订单 导入 excel csv 立创 嘉立创 inbound order', to: '/inbound/order', icon: <ArrowDownToLine size={17} />, group: '快捷操作' },
      { id: 'act-scan-in', title: '扫描包装二维码入库', subtitle: '立创小包标签 / 摄像头 / 图片 / 扫码枪', keywords: '扫码 二维码 入库 包装 pdi scan inbound', to: '/inbound/scan', icon: <ArrowDownToLine size={17} />, group: '快捷操作' },
      { id: 'act-lcsc', title: '搜索立创商城并入库', subtitle: '型号、编号或关键词，实时库存与阶梯价', keywords: '立创 商城 搜索 采购 lcsc inbound', to: '/inbound/lcsc', icon: <Sparkles size={17} />, group: '快捷操作' },
      { id: 'act-manual-in', title: '手动录入物料', subtitle: '没有订单或包装码时直接建立库存', keywords: '手动 新建 录入 inbound manual', to: '/inbound/manual', icon: <ArrowDownToLine size={17} />, group: '快捷操作' },
      { id: 'act-bom', title: 'BOM 配料出库', subtitle: '上传 BOM，自动匹配库存与缺料分析', keywords: 'BOM 配料 出库 领料 缺料 bom outbound', to: '/outbound/bom', icon: <ArrowUpFromLine size={17} />, group: '快捷操作' },
      { id: 'act-quick-out', title: '手动出库 / 扫码出库', subtitle: '选择批次或扫描 LanStock 标签', keywords: '出库 领料 手动 扫码 quick outbound', to: '/outbound/quick', icon: <ArrowUpFromLine size={17} />, group: '快捷操作' },
      { id: 'act-data', title: '导入 / 导出库存数据', subtitle: 'CSV、Excel、JSON 与完整备份', keywords: '导入 导出 excel csv json 备份 数据 data', to: '/data', icon: <DatabaseBackup size={17} />, group: '快捷操作' },
      { id: 'act-sync', title: '多端同步', subtitle: 'GitHub / Gitee / GitLab 私有仓库', keywords: '同步 git github gitee gitlab 加密 云端 sync', to: '/sync', icon: <CloudCog size={17} />, group: '快捷操作' },
      { id: 'act-storage', title: '团队服务器', subtitle: '库存集中保存到自定义服务器，成员共享', keywords: '团队 服务器 集中 共享 server storage team', to: '/storage', icon: <Server size={17} />, group: '快捷操作' }
    ],
    []
  );

  const pages: CommandEntry[] = useMemo(
    () => [
      { id: 'page-dash', title: '工作台', subtitle: '库存概览与运营指标', keywords: '首页 工作台 仪表盘 dashboard', to: '/', icon: <LayoutDashboard size={17} />, group: '页面' },
      { id: 'page-inv', title: '库存管理', subtitle: '搜索、筛选、编辑与标签打印', keywords: '库存 物料 列表 inventory', to: '/inventory', icon: <PackageSearch size={17} />, group: '页面' },
      { id: 'page-history', title: '出入库流水', subtitle: '完整审计记录与撤销冲正', keywords: '流水 记录 历史 单据 审计 history', to: '/history', icon: <DatabaseBackup size={17} />, group: '页面' },
      { id: 'page-sync', title: '多端同步', subtitle: '连接 Git 私有仓库，多设备安全同步', keywords: '同步 云 多端 sync', to: '/sync', icon: <CloudCog size={17} />, group: '页面' },
      { id: 'page-storage', title: '团队服务器', subtitle: '将库存集中保存在团队自己的服务器', keywords: '团队 服务器 集中 存储 server storage team', to: '/storage', icon: <Server size={17} />, group: '页面' },
      { id: 'page-settings', title: '设置', subtitle: '外观主题、工作区默认值与本地数据', keywords: '设置 偏好 工作区 主题 配色 深色 外观 theme dark settings', to: '/settings', icon: <Settings2 size={17} />, group: '页面' },
      { id: 'page-about', title: '关于 LanStock', subtitle: '版本信息、核心能力与技术栈', keywords: '关于 版本 信息 技术栈 about version info', to: '/about', icon: <Info size={17} />, group: '页面' }
    ],
    []
  );

  const { groups, flat } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const terms = q.split(/\s+/).filter(Boolean);
    const matchText = (e: CommandEntry) => `${e.title} ${e.subtitle ?? ''} ${e.keywords}`.toLowerCase();
    const matchedActions = actions.filter((e) => !q || fuzzyIncludes(matchText(e), terms));
    const matchedPages = pages.filter((e) => !q || fuzzyIncludes(matchText(e), terms));
    const matchedItems: CommandEntry[] = q
      ? items
          .filter((i) => !i.deletedAt)
          .filter((i) => {
            const hay = `${i.mpn} ${i.lcscCode} ${i.brand} ${i.pkg} ${i.description} ${i.location} ${i.batch} ${i.category}`.toLowerCase();
            return fuzzyIncludes(hay, terms);
          })
          .slice(0, 8)
          .map((i) => ({
            id: `item-${i.id}`,
            title: `${i.mpn}${i.lcscCode ? ' · ' + i.lcscCode : ''}`,
            subtitle: `${i.category || '其他'} · ${i.brand || '未知品牌'} · 库存 ${i.stock.toLocaleString('zh-CN')} · ${i.location}`,
            keywords: '',
            to: `/inventory?item=${encodeURIComponent(i.id)}`,
            icon: <ItemGlyph category={i.category} imageUrl={i.imageUrl} iconMode={i.iconMode} size="xs" />,
            group: '库存物料' as const
          }))
      : [];
    const resultGroups: Array<{ label: CommandEntry['group']; entries: CommandEntry[] }> = [
      { label: '快捷操作', entries: matchedActions },
      { label: '页面', entries: matchedPages }
    ];
    if (matchedItems.length) resultGroups.push({ label: '库存物料', entries: matchedItems });
    const flatEntries = resultGroups.flatMap((g) => g.entries);
    return { groups: resultGroups.filter((g) => g.entries.length > 0), flat: flatEntries };
  }, [query, actions, pages, items]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const choose = (entry: CommandEntry | undefined) => {
    if (!entry) return;
    onOpenChange(false);
    navigate(entry.to);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((i) => (flat.length ? (i + 1) % flat.length : 0));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((i) => (flat.length ? (i - 1 + flat.length) % flat.length : 0));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      choose(flat[activeIndex]);
    }
  };

  let runningIndex = -1;
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-overlay command-overlay" />
        <Dialog.Content className="command-content" aria-describedby={undefined}>
          <Dialog.Title className="sr-only">全局搜索</Dialog.Title>
          <div className="command-input-wrap">
            <Search size={19} className="command-search-icon" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="搜索物料、立创编号、库位，或输入功能名称…"
              className="command-input"
              autoComplete="off"
              spellCheck={false}
              aria-label="全局搜索"
            />
            <Dialog.Close asChild>
              <button type="button" className="icon-btn" aria-label="关闭搜索">
                <X size={17} />
              </button>
            </Dialog.Close>
          </div>
          <div className="command-results" ref={listRef}>
            {groups.length === 0 ? (
              <div className="command-empty">
                <Search size={24} />
                <p>没有找到与“{query}”匹配的物料或页面</p>
                <span>换个型号、立创编号或关键词试试</span>
              </div>
            ) : (
              groups.map((group) => (
                <div key={group.label} className="command-group">
                  <div className="command-group-label">{group.label}</div>
                  {group.entries.map((entry) => {
                    runningIndex += 1;
                    const index = runningIndex;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        data-index={index}
                        className={cn('command-item', index === activeIndex && 'is-active')}
                        onMouseEnter={() => setActiveIndex(index)}
                        onClick={() => choose(entry)}
                      >
                        <span className="command-item-icon">{entry.icon}</span>
                        <span className="command-item-text">
                          <strong>{entry.title}</strong>
                          {entry.subtitle && <small>{entry.subtitle}</small>}
                        </span>
                        <kbd>↵</kbd>
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
          <div className="command-foot">
            <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
            <span><kbd>Enter</kbd> 打开</span>
            <span><kbd>Esc</kbd> 关闭</span>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
