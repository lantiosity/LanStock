import { Fragment, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Database,
  ExternalLink,
  FileText,
  Info,
  Loader2,
  PackagePlus,
  RefreshCw,
  Search,
  Sparkles,
  X
} from 'lucide-react';
import type { LcscProduct, LcscSearchResponse } from '@shared/contracts';
import { repo } from '@/db/repository';
import { useApp } from '@/context/AppContext';
import { useToast } from '@/context/ToastContext';
import { PageHeader, InlineAlert, EmptyState } from '@/components/ui/Misc';
import { Button, buttonClass } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Field, Input } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { ItemGlyph } from '@/components/ui/ItemGlyph';
import { StockStatusBadge } from '@/components/ui/StockStatusBadge';
import { lcscCategoryOf, priceForQuantity, searchLcsc } from '@/lib/lcsc';
import { applyLcscMetadata, lookupLcscEnrichmentProduct } from '@/lib/lcsc-enrichment';
import { applyStockCost } from '@/lib/cost';
import { cn } from '@/lib/cn';
import { formatMoney, formatNumber, formatUnitPrice } from '@/lib/format';
import { findExistingItem, itemStockState } from '@/lib/inventory';
import { parseMoney, parseQty } from '@/lib/normalize';
import { openExternalPage } from '@/lib/external-browser';

const QUICK_QUERIES = ['STM32F103C8T6', 'C8734', 'NE555', '100nF 0603', 'AMS1117-3.3', 'SS34'];

type SortKey = 'default' | 'price-asc' | 'price-desc' | 'stock-desc';

function timeLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function ProductThumb({ product }: { product: LcscProduct }) {
  const [failed, setFailed] = useState(false);
  const category = lcscCategoryOf(product);
  if (!product.imageUrl || failed) return <ItemGlyph category={category} size="xl" />;
  return (
    <img
      src={product.imageUrl}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="lcsc-thumb-img"
    />
  );
}

function SkeletonList() {
  return (
    <div className="lcsc-list" aria-label="正在加载立创搜索结果">
      {[0, 1, 2].map((n) => (
        <div key={n} className="lcsc-card skeleton-card">
          <div className="skeleton skeleton-thumb" />
          <div className="lcsc-main">
            <div className="skeleton skeleton-line w-30" />
            <div className="skeleton skeleton-line w-80" />
            <div className="skeleton skeleton-line w-55" />
            <div className="skeleton skeleton-line w-70" />
          </div>
        </div>
      ))}
      <div className="lcsc-loading-label"><Loader2 size={16} className="spin" /> 正在连接立创商城并解析搜索结果…</div>
    </div>
  );
}

export default function LcscSearch() {
  const { items, settings, refresh } = useApp();
  const toast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const qParam = (searchParams.get('q') ?? '').trim();
  const lcscSiteSearchUrl = `https://so.szlcsc.com/global.html?k=${encodeURIComponent(qParam)}`;
  const pageParam = Math.max(1, Math.floor(Number(searchParams.get('page')) || 1));
  const [input, setInput] = useState(qParam);
  const [result, setResult] = useState<LcscSearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [retryTick, setRetryTick] = useState(0);
  const [inStockOnly, setInStockOnly] = useState(false);
  const [sortBy, setSortBy] = useState<SortKey>('default');
  const [selected, setSelected] = useState<LcscProduct | null>(null);
  const [qtyInput, setQtyInput] = useState('1');
  const [costInput, setCostInput] = useState('0');
  const [costTouched, setCostTouched] = useState(false);
  const [location, setLocation] = useState(settings.defaultLocation);
  const [batch, setBatch] = useState('');
  const [minStockInput, setMinStockInput] = useState(String(settings.defaultMinStock));
  const [notes, setNotes] = useState('');
  const [formError, setFormError] = useState('');
  const [adding, setAdding] = useState(false);
  const [lastAdded, setLastAdded] = useState<{ itemId: string; mpn: string; qty: number; location: string } | null>(null);
  const resultsRef = useRef<HTMLDivElement>(null);

  const locations = useMemo(
    () => Array.from(new Set([settings.defaultLocation, ...items.filter((i) => !i.deletedAt).map((i) => i.location)].filter(Boolean))),
    [items, settings.defaultLocation]
  );

  useEffect(() => {
    setInput(qParam);
  }, [qParam]);

  useEffect(() => {
    if (!qParam) {
      setResult(null);
      setLoading(false);
      setError('');
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    // 查询词或页码变化时先清空旧结果，避免加载期间仍展示上一页并让人误以为翻页无效
    setResult(null);
    searchLcsc(qParam, pageParam)
      .then((res) => {
        if (cancelled) return;
        setResult(res);
      })
      .catch((err) => {
        if (cancelled) return;
        setResult(null);
        setError(err instanceof Error ? err.message : '立创商城搜索失败，请稍后重试');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [qParam, pageParam, retryTick]);

  useEffect(() => {
    setInStockOnly(false);
    setSortBy('default');
  }, [qParam]);

  const submitSearch = (keyword?: string) => {
    const q = (keyword ?? input).trim();
    if (!q) {
      toast.info('请输入搜索关键词', '可以输入型号、立创编号，或封装 + 参数，例如 “10k 0603”。');
      return;
    }
    setInput(q);
    const next = new URLSearchParams(searchParams);
    next.set('q', q);
    next.delete('page');
    if (q === qParam && pageParam === 1) setRetryTick((n) => n + 1);
    else setSearchParams(next);
  };

  const goToPage = (page: number) => {
    if (!qParam) return;
    const safePage = Math.max(1, Math.floor(page));
    const next = new URLSearchParams(searchParams);
    if (safePage <= 1) next.delete('page');
    else next.set('page', String(safePage));
    setSearchParams(next);
    setTimeout(() => resultsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
  };

  const displayed = useMemo(() => {
    if (!result) return [];
    let list = result.items.slice();
    if (inStockOnly) list = list.filter((p) => p.stock > 0);
    if (sortBy === 'price-asc') list.sort((a, b) => a.price - b.price || b.stock - a.stock);
    else if (sortBy === 'price-desc') list.sort((a, b) => b.price - a.price);
    else if (sortBy === 'stock-desc') list.sort((a, b) => b.stock - a.stock);
    return list;
  }, [result, inStockOnly, sortBy]);

  const pageOutOfRange = Boolean(result && result.total > 0 && result.items.length === 0 && pageParam > 1);
  const maxNavigablePage = result ? Math.min(Math.max(1, result.totalPages), 50) : 1;

  const openAdd = (product: LcscProduct) => {
    setSelected(product);
    setQtyInput('1');
    setCostInput(String(product.price ?? 0));
    setCostTouched(false);
    setLocation(settings.defaultLocation);
    setBatch('');
    setMinStockInput(String(settings.defaultMinStock));
    setNotes('');
    setFormError('');
  };

  const selectedCategory = selected ? lcscCategoryOf(selected) : '其他';
  const modalQty = parseQty(qtyInput);
  const modalCost = parseMoney(costInput);
  const modalExisting = useMemo(() => {
    if (!selected) return undefined;
    return findExistingItem(items, {
      lcscCode: selected.lcscCode,
      mpn: selected.mpn,
      location,
      batch
    });
  }, [items, selected, location, batch]);
  const modalPreviewStock = useMemo(() => {
    if (!selected || modalQty === null || modalQty <= 0 || modalCost === null) return null;
    if (modalExisting) return applyStockCost(modalExisting.stock, modalExisting.unitCost, modalQty, modalCost);
    return { stock: modalQty, unitCost: modalCost };
  }, [selected, modalQty, modalCost, modalExisting]);
  const modalStatePreview = itemStockState({
    stock: modalPreviewStock?.stock ?? 0,
    minStock: Number(minStockInput) || 0
  });

  const handleQtyChange = (value: string) => {
    setQtyInput(value);
    setFormError('');
    if (!selected || costTouched) return;
    const q = parseQty(value);
    if (q !== null && q > 0) {
      setCostInput(String(priceForQuantity(selected, q)));
    }
  };

  const handleAdd = async () => {
    if (!selected) return;
    setFormError('');
    if (modalQty === null || modalQty <= 0) {
      setFormError('入库数量必须为正整数');
      return;
    }
    if (modalCost === null) {
      setFormError('采购单价必须为非负数');
      return;
    }
    if (!location.trim()) {
      setFormError('请填写库位');
      return;
    }
    const minStock = Number(minStockInput || 0);
    if (!Number.isFinite(minStock) || minStock < 0 || !Number.isInteger(minStock)) {
      setFormError('安全库存必须为非负整数');
      return;
    }
    setAdding(true);
    try {
      let product = selected;
      try {
        // 搜索列表不含规格参数，入库前再取一次商品详情；失败时回退到搜索结果。
        const detail = await lookupLcscEnrichmentProduct({
          lcscCode: selected.lcscCode,
          productUrl: selected.productUrl
        });
        if (detail) product = detail;
      } catch {
        // 详情查询失败不阻断入库
      }
      const meta = applyLcscMetadata(
        {
          lcscCode: selected.lcscCode,
          mpn: selected.mpn || selected.lcscCode,
          brand: selected.brand,
          pkg: selected.pkg,
          category: selectedCategory,
          description: selected.description,
          params: selected.params || {},
          datasheetUrl: selected.datasheetUrl,
          productUrl: selected.productUrl,
          imageUrl: selected.imageUrl,
          supplier: '立创商城'
        },
        product
      );
      const enrichedMpn = meta.mpn || selected.mpn || selected.lcscCode;
      const res = await repo.inbound(
        [
          {
            lcscCode: meta.lcscCode || selected.lcscCode,
            mpn: enrichedMpn,
            brand: meta.brand || '',
            pkg: meta.pkg || '',
            category: meta.category || selectedCategory,
            description: meta.description || '',
            params: meta.params || {},
            datasheetUrl: meta.datasheetUrl || '',
            productUrl: meta.productUrl || '',
            imageUrl: meta.imageUrl || '',
            supplier: meta.supplier || '立创商城',
            location: location.trim(),
            batch: batch.trim(),
            qty: modalQty,
            unitCost: modalCost,
            minStock,
            moq: selected.moq || 0,
            notes: notes.trim()
          }
        ],
        {
          method: 'lcsc',
          actor: settings.actorName,
          title: `立创商城入库 · ${enrichedMpn}`,
          ref: batch.trim() || selected.lcscCode,
          note: `来自立创商城搜索（${selected.lcscCode}），数量 ${modalQty}，单价 ${formatUnitPrice(modalCost)}`
        }
      );
      if (res.results.length === 0) {
        setFormError(res.skipped[0]?.message ?? '未能入库，请稍后重试');
        return;
      }
      const added = res.results[0];
      await refresh();
      const addedInfo = { itemId: added.item.id, mpn: enrichedMpn, qty: modalQty, location: location.trim() };
      setLastAdded(addedInfo);
      toast.success(
        `${added.created ? '已新建物料并' : '已合并入库'} ${formatNumber(modalQty)} 件`,
        `${enrichedMpn} · ${location.trim()} · 入库后库存 ${formatNumber(added.stockAfter)} 件`
      );
      setSelected(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '入库失败，请稍后重试');
    } finally {
      setAdding(false);
    }
  };

  const handleOpenExternalLink = (event: ReactMouseEvent<HTMLAnchorElement>, url: string) => {
    event.preventDefault();
    void openExternalPage(url).catch(() => {
      toast.error('无法打开系统浏览器', '请复制链接后在浏览器中手动打开');
    });
  };

  return (
    <div className="lcsc-page">
      <PageHeader
        backTo="/inbound"
        backLabel="返回入库工作台"
        eyebrow="LCSC SEARCH"
        title="搜索立创商城"
        description="输入型号、立创编号或关键词查询立创商城公开商品信息。选择入库数量后，系统会按当前数量匹配人民币阶梯价，入库前自动补取商品详情并保存立创主图与规格参数。"
        actions={
          <Link to="/inbound/manual" className={buttonClass('secondary', 'md')}>
            <PackagePlus size={16} />
            <span className="btn-label">手动录入物料</span>
          </Link>
        }
      />

      <div className="lcsc-search-card card">
        <form
          className="lcsc-search-form"
          onSubmit={(e) => {
            e.preventDefault();
            submitSearch();
          }}
        >
          <Search size={20} className="lcsc-search-icon" />
          <input
            className="lcsc-search-input"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="输入型号、立创编号或关键词，例如 STM32F103C8T6 / C8734 / 10k 0603"
            aria-label="搜索立创商城"
            autoComplete="off"
            spellCheck={false}
          />
          {input && (
            <button type="button" className="lcsc-clear-btn" onClick={() => setInput('')} aria-label="清空关键词">
              <X size={16} />
            </button>
          )}
          <Button type="submit" loading={loading} icon={<Search size={16} />}>
            搜索立创商城
          </Button>
        </form>
        <div className="lcsc-quick-queries">
          <span>试试：</span>
          {QUICK_QUERIES.map((q) => (
            <button
              key={q}
              type="button"
              className={cn('query-chip', qParam === q && 'is-active')}
              onClick={() => {
                setInput(q);
                submitSearch(q);
              }}
            >
              {q}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <InlineAlert
          tone="danger"
          icon={<AlertTriangle size={19} />}
          title="立创商城查询失败"
          actions={
            <>
              <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={() => setRetryTick((n) => n + 1)}>
                重试
              </Button>
              <Link to="/inbound/manual" className={buttonClass('secondary', 'sm')}>
                手动录入
              </Link>
            </>
          }
        >
          {error}
        </InlineAlert>
      )}

      {loading && !result && <SkeletonList />}

      {!qParam && !loading && !result && (
        <div className="lcsc-intro card">
          <div className="lcsc-intro-art" aria-hidden="true">
            <span className="intro-orbit" />
            <span className="intro-icon main"><Search size={30} /></span>
            <span className="intro-icon chip"><Sparkles size={18} /></span>
            <span className="intro-icon data"><Database size={18} /></span>
          </div>
          <div className="lcsc-intro-copy">
            <span className="eyebrow">立创商城 · 元件检索</span>
            <h2>查得到，才算真正入库的第一步。</h2>
            <p>
              输入型号或立创编号，我们会从立创商城公开搜索页读取当前展示的商品信息：人民币阶梯价、库存数量、封装、关键参数与规格书链接。
              选好数量后按阶梯价估算采购成本，一键建立库存条目。
            </p>
            <div className="lcsc-intro-features">
              <span><CheckCircle2 size={15} /> 型号 / C 编号 / 关键词</span>
              <span><CheckCircle2 size={15} /> 人民币阶梯价匹配</span>
              <span><CheckCircle2 size={15} /> 自动带入参数与规格书</span>
            </div>
          </div>
        </div>
      )}

      {lastAdded && (
        <InlineAlert
          tone="success"
          icon={<CheckCircle2 size={18} />}
          title={`已入库：${lastAdded.mpn} × ${formatNumber(lastAdded.qty)} 件`}
          actions={
            <>
              <Link to={`/inventory?item=${encodeURIComponent(lastAdded.itemId)}`} className={buttonClass('secondary', 'sm')}>
                查看库存详情
              </Link>
              <button type="button" className="icon-btn" onClick={() => setLastAdded(null)} aria-label="关闭提示">
                <X size={15} />
              </button>
            </>
          }
        >
          物料已放入库位 {lastAdded.location}，可在库存中继续编辑、打印标签或出库。
        </InlineAlert>
      )}

      {result && (
        <div className="lcsc-results" ref={resultsRef}>
          <div className="lcsc-results-head">
            <div>
              <h2>“{qParam}” 的搜索结果</h2>
              <div className="lcsc-results-meta">
                <Badge tone="green">立创商城</Badge>
                <span>共约 <strong>{formatNumber(result.total)}</strong> 条</span>
                <span className="dot-sep">·</span>
                <span>第 <strong>{pageParam}</strong> / {maxNavigablePage} 页</span>
                <span className="dot-sep">·</span>
                <span>更新于 {timeLabel(result.fetchedAt)}</span>
              </div>
            </div>
            <div className="lcsc-results-controls">
              <label className="check-label">
                <input type="checkbox" checked={inStockOnly} onChange={(e) => setInStockOnly(e.target.checked)} />
                <span>仅看有货（本页）</span>
              </label>
              <select className="select select-sm" value={sortBy} onChange={(e) => setSortBy(e.target.value as SortKey)} aria-label="结果排序">
                <option value="default">综合排序</option>
                <option value="price-asc">单价从低到高</option>
                <option value="price-desc">单价从高到低</option>
                <option value="stock-desc">库存从多到少</option>
              </select>
            </div>
          </div>

          <div className="lcsc-data-note">
            <Info size={15} />
            <span>
              数据来自立创商城公开商品接口，价格均为人民币参考价，库存与价格以立创商城页面实时信息为准。当前页共 {result.items.length} 条，本页显示 {displayed.length} 条。
              <a
                href={lcscSiteSearchUrl}
                target="_blank"
                rel="noreferrer noopener"
                onClick={(event) => handleOpenExternalLink(event, lcscSiteSearchUrl)}
              >
                在立创商城打开 <ExternalLink size={12} />
              </a>
            </span>
          </div>

          {displayed.length === 0 ? (
            <div className="card">
              <EmptyState
                compact
                icon={<Search size={26} />}
                title={
                  pageOutOfRange
                    ? '这一页没有更多商品'
                    : inStockOnly
                      ? '当前页没有有货的商品'
                      : `没有找到与“${qParam}”相关的商品`
                }
                description={
                  pageOutOfRange
                    ? `“${qParam}” 的搜索结果不足 ${pageParam} 页，请回到第一页继续浏览。`
                    : inStockOnly
                    ? '取消“只看有货”可查看其余结果，或换一个更精确的型号 / 立创编号再搜索。'
                    : '请检查型号拼写，或尝试输入立创编号（C 开头）、减少关键词。你也可以直接手动录入物料。'
                }
                actions={
                  <>
                    {pageOutOfRange && (
                      <Button variant="secondary" onClick={() => goToPage(1)}>回到第一页</Button>
                    )}
                    {inStockOnly && (
                      <Button variant="secondary" onClick={() => setInStockOnly(false)}>取消只看有货</Button>
                    )}
                    <Link to="/inbound/manual" className={buttonClass('primary', 'md')}>
                      <PackagePlus size={16} /> <span className="btn-label">手动录入该物料</span>
                    </Link>
                  </>
                }
              />
            </div>
          ) : (
            <div className="lcsc-list">
              {displayed.map((product) => {
                const category = lcscCategoryOf(product);
                const params = Object.entries(product.params || {}).slice(0, 4);
                const tiers = product.priceTiers || [];
                return (
                  <article key={`${product.lcscCode}-${product.mpn}`} className="lcsc-card card">
                    <div className="lcsc-thumb">
                      <ProductThumb product={product} />
                    </div>
                    <div className="lcsc-main">
                      <div className="lcsc-title-row">
                        <div className="lcsc-title">
                          <span className="lcsc-brand">{product.brand || '未知品牌'}</span>
                          <h3>{product.mpn}</h3>
                        </div>
                        <div className="lcsc-price">
                          <div className="lcsc-price-main">
                            <strong>{formatUnitPrice(product.price)}</strong>
                            <span>起</span>
                          </div>
                          <small>人民币参考价{product.minBuy > 1 ? ` · 起订 ${formatNumber(product.minBuy)}` : ''}</small>
                        </div>
                      </div>
                      <p className="lcsc-desc">{product.description || '暂无描述'}</p>
                      <div className="lcsc-tags">
                        <span className="code-tag">{product.lcscCode}</span>
                        {product.pkg && <Badge tone="outline">{product.pkg}</Badge>}
                        <Badge tone="neutral">{category}</Badge>
                        {product.isMro && <Badge tone="blue">工业品</Badge>}
                        {product.stock > 0 ? (
                          <Badge tone="green" dot>有货</Badge>
                        ) : (
                          <Badge tone="red" dot>无货</Badge>
                        )}
                      </div>
                      {params.length > 0 && (
                        <div className="lcsc-params">
                          {params.map(([key, value]) => (
                            <span key={key}><em>{key}</em>{value}</span>
                          ))}
                        </div>
                      )}
                      <div className="lcsc-tier-row">
                        <span className="tier-label">阶梯价</span>
                        {tiers.length === 0 ? (
                          <span className="muted">—</span>
                        ) : (
                          tiers.slice(0, 4).map((tier) => (
                            <span key={tier.start} className="tier-chip">
                              {formatNumber(tier.start)}+ <strong>{formatUnitPrice(tier.price)}</strong>
                            </span>
                          ))
                        )}
                        {tiers.length > 4 && <span className="tier-more">+{tiers.length - 4} 档</span>}
                      </div>
                    </div>
                    <div className="lcsc-side">
                      <div className="lcsc-stock-box">
                        <span>立创库存</span>
                        <strong className={product.stock > 0 ? '' : 'is-out'}>
                          {formatNumber(product.stock)}<small> {product.unit || '件'}</small>
                        </strong>
                        <div className="lcsc-stock-meta">
                          {product.minPackageQty > 0 && <span>整盘 {formatNumber(product.minPackageQty)} {product.minPackageUnit || '个'}</span>}
                          {product.moq > 0 && <span>起订 {formatNumber(product.moq)}</span>}
                        </div>
                      </div>
                      <Button icon={<PackagePlus size={16} />} onClick={() => openAdd(product)} block>
                        入库
                      </Button>
                      <div className="lcsc-links">
                        {product.productUrl && (
                          <a
                            href={product.productUrl}
                            target="_blank"
                            rel="noreferrer noopener"
                            onClick={(event) => handleOpenExternalLink(event, product.productUrl)}
                          >
                            立创商品页 <ExternalLink size={12} />
                          </a>
                        )}
                        {product.datasheetUrl && (
                          <a
                            href={product.datasheetUrl}
                            target="_blank"
                            rel="noreferrer noopener"
                            onClick={(event) => handleOpenExternalLink(event, product.datasheetUrl)}
                          >
                            <FileText size={12} /> 数据手册
                          </a>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {result.totalPages > 1 && !pageOutOfRange && (
            <div className="pagination-bar">
              <span>
                第 <strong>{pageParam}</strong> / {maxNavigablePage} 页 · 共约 {formatNumber(result.total)} 条
                {result.totalPages > 50 ? '（最多展示前 50 页）' : ''}
              </span>
              <div className="pagination-pages">
                <button
                  type="button"
                  className="pagination-btn"
                  disabled={pageParam <= 1 || loading}
                  onClick={() => goToPage(pageParam - 1)}
                >
                  <ChevronLeft size={15} /> 上一页
                </button>
                {Array.from({ length: maxNavigablePage }, (_, i) => i + 1)
                  .filter((p) => p === 1 || p === maxNavigablePage || Math.abs(p - pageParam) <= 1)
                  .map((p, idx, arr) => (
                    <Fragment key={p}>
                      {idx > 0 && p - arr[idx - 1] > 1 && <span className="pagination-gap">…</span>}
                      <button
                        type="button"
                        className={`pagination-num${p === pageParam ? ' is-active' : ''}`}
                        onClick={() => goToPage(p)}
                        disabled={loading || p === pageParam}
                        aria-current={p === pageParam ? 'page' : undefined}
                        aria-label={`第 ${p} 页`}
                      >
                        {p}
                      </button>
                    </Fragment>
                  ))}
                <button
                  type="button"
                  className="pagination-btn"
                  disabled={pageParam >= maxNavigablePage || loading}
                  onClick={() => goToPage(pageParam + 1)}
                >
                  下一页 <ChevronRight size={15} />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <Modal
        open={Boolean(selected)}
        onOpenChange={(open) => {
          if (!open && !adding) setSelected(null);
        }}
        size="lg"
        eyebrow="立创商城入库"
        title={selected ? `${selected.mpn} · 确认入库` : '确认入库'}
        description={selected ? `${selected.brand || '未知品牌'} · ${selected.pkg || '未填封装'} · ${selected.lcscCode}` : undefined}
        footer={
          <>
            <Button variant="secondary" onClick={() => setSelected(null)} disabled={adding}>
              取消
            </Button>
            <Button icon={<PackagePlus size={16} />} loading={adding} onClick={() => void handleAdd()}>
              {modalQty && modalQty > 0 ? `确认入库 ${formatNumber(modalQty)} 件` : '确认入库'}
            </Button>
          </>
        }
      >
        {selected && (
          <div className="lcsc-add-modal">
            {formError && (
              <InlineAlert tone="danger" icon={<AlertTriangle size={17} />} title="无法入库">
                {formError}
              </InlineAlert>
            )}
            <div className="lcsc-add-product">
              <ItemGlyph category={selectedCategory} imageUrl={selected.imageUrl} size="lg" />
              <div className="lcsc-add-product-main">
                <strong>{selected.mpn}</strong>
                <span>{selected.lcscCode} · {selected.brand || '未知品牌'} · {selected.pkg || '未填封装'} · {selectedCategory}</span>
                <p>{selected.description}</p>
              </div>
              <div className="lcsc-add-ref-price">
                <span>当前数量阶梯价</span>
                <strong>{formatUnitPrice(modalQty && modalQty > 0 ? priceForQuantity(selected, modalQty) : selected.price)}</strong>
              </div>
            </div>

            <div className="lcsc-add-form form-grid two compact">
              <Field label="入库数量" required htmlFor="lcsc-qty" hint="数量变化时会自动匹配对应的阶梯价">
                <Input
                  id="lcsc-qty"
                  type="number"
                  min={1}
                  step={1}
                  inputMode="numeric"
                  value={qtyInput}
                  onChange={(e) => handleQtyChange(e.target.value)}
                  autoFocus
                />
              </Field>
              <Field label="采购单价" required htmlFor="lcsc-cost" hint={costTouched ? '已手动修改；清空数量重填可恢复阶梯价' : '按当前数量的立创阶梯价带出，可手动修改'}>
                <div className="affix-input">
                  <span className="affix prefix">¥</span>
                  <input
                    id="lcsc-cost"
                    className="input"
                    inputMode="decimal"
                    value={costInput}
                    onChange={(e) => {
                      setCostInput(e.target.value);
                      setCostTouched(true);
                      setFormError('');
                    }}
                  />
                </div>
              </Field>
              <Field label="入库库位" required htmlFor="lcsc-loc">
                <Input
                  id="lcsc-loc"
                  list="lcsc-location-list"
                  value={location}
                  onChange={(e) => setLocation(e.target.value)}
                  placeholder="例如 A-01"
                />
                <datalist id="lcsc-location-list">
                  {locations.map((loc) => <option key={loc} value={loc} />)}
                </datalist>
              </Field>
              <Field label="批次 / 订单号" htmlFor="lcsc-batch" hint="可留空；同库位同批次会合并">
                <Input id="lcsc-batch" value={batch} onChange={(e) => setBatch(e.target.value)} placeholder="例如 SO20261228001" />
              </Field>
              <Field label="安全库存" htmlFor="lcsc-min" hint="0 表示不参与低库存告警">
                <Input
                  id="lcsc-min"
                  type="number"
                  min={0}
                  step={1}
                  inputMode="numeric"
                  value={minStockInput}
                  onChange={(e) => setMinStockInput(e.target.value)}
                />
              </Field>
              <Field label="备注" htmlFor="lcsc-notes">
                <Input id="lcsc-notes" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="可选，记录在流水与物料备注中" />
              </Field>
            </div>

            <div className="lcsc-add-preview">
              <div>
                <span>入库后库存</span>
                <strong className={cn(modalStatePreview === 'out' && 'is-out', modalStatePreview === 'low' && 'is-low')}>
                  {formatNumber(modalPreviewStock?.stock ?? 0)}<small> 件</small>
                </strong>
                <StockStatusBadge item={{ stock: modalPreviewStock?.stock ?? 0, minStock: Number(minStockInput) || 0 }} />
              </div>
              <div>
                <span>入库后移动均价</span>
                <strong>{modalPreviewStock ? formatUnitPrice(modalPreviewStock.unitCost) : '—'}</strong>
              </div>
              <div>
                <span>本次入库金额</span>
                <strong>{modalQty !== null && modalQty > 0 && modalCost !== null ? formatMoney(modalQty * modalCost) : '—'}</strong>
              </div>
            </div>
            {modalExisting && modalPreviewStock && (
              <div className="lcsc-add-merge-note">
                <Info size={15} />
                <span>
                  将合并到已有条目（库位 {modalExisting.location}{modalExisting.batch ? ` / ${modalExisting.batch}` : ''}）：库存 {formatNumber(modalExisting.stock)} → {formatNumber(modalPreviewStock.stock)} 件，均价 {formatUnitPrice(modalExisting.unitCost)} → {formatUnitPrice(modalPreviewStock.unitCost)}。
                </span>
              </div>
            )}
            <div className="lcsc-add-footnote">
              <Info size={14} />
              <span>商品资料与参考价格来自立创商城公开页面，最终以立创商城实时信息为准。本次入库将记录为“立创商城入库”。</span>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
