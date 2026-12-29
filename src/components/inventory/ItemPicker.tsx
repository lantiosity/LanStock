import { useMemo, useState } from 'react';
import { Check, ChevronDown, PackageSearch, Search, X } from 'lucide-react';
import type { Item } from '@/types';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Field';
import { ItemGlyph } from '@/components/ui/ItemGlyph';
import { cn } from '@/lib/cn';
import { formatNumber, formatUnitPrice } from '@/lib/format';

export function InventoryItemPicker({
  items,
  value,
  onChange,
  onClear,
  placeholder = '选择库存物料…',
  size = 'md',
  block = false,
  includeZeroStock = false,
  modalTitle = '选择库存物料',
  disabled = false,
  className
}: {
  items: Item[];
  value?: string | null;
  onChange: (itemId: string) => void;
  onClear?: () => void;
  placeholder?: string;
  size?: 'sm' | 'md';
  block?: boolean;
  includeZeroStock?: boolean;
  modalTitle?: string;
  disabled?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const selected = value ? items.find((i) => i.id === value) : undefined;

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items
      .filter((i) => !i.deletedAt)
      .filter((i) => (includeZeroStock ? true : i.stock > 0))
      .filter((i) => {
        if (!q) return true;
        return `${i.mpn} ${i.lcscCode} ${i.brand} ${i.pkg} ${i.description} ${i.location} ${i.batch} ${i.category}`
          .toLowerCase()
          .includes(q);
      })
      .sort((a, b) => a.mpn.localeCompare(b.mpn) || b.stock - a.stock);
  }, [items, query, includeZeroStock]);

  return (
    <>
      <div className={cn('item-picker', className)}>
        <button
          type="button"
          className={cn('item-picker-trigger', size === 'sm' && 'is-sm', block && 'is-block')}
          onClick={() => {
            setQuery('');
            setOpen(true);
          }}
          disabled={disabled}
        >
          {selected ? (
            <>
              <ItemGlyph category={selected.category} imageUrl={selected.imageUrl} iconMode={selected.iconMode} size="xs" />
              <span className="item-picker-selected">
                <strong>{selected.mpn}</strong>
                <small>{selected.location}{selected.batch ? ` / ${selected.batch}` : ''} · 库存 {formatNumber(selected.stock)}</small>
              </span>
            </>
          ) : (
            <>
              <PackageSearch size={15} />
              <span className="item-picker-placeholder">{placeholder}</span>
            </>
          )}
          <ChevronDown size={15} className="item-picker-arrow" />
        </button>
        {selected && onClear && (
          <button type="button" className="item-picker-clear" onClick={onClear} aria-label="清除已选物料" title="清除">
            <X size={14} />
          </button>
        )}
      </div>

      <Modal open={open} onOpenChange={setOpen} title={modalTitle} description="按型号、立创编号、库位或批次搜索" size="lg">
        <div className="picker-search">
          <Search size={16} />
          <Input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入型号、立创编号、描述、库位…"
            aria-label="搜索库存物料"
          />
        </div>
        <div className="picker-list">
          {candidates.length === 0 ? (
            <div className="picker-empty">
              {items.some((i) => !i.deletedAt) ? '没有符合条件的库存物料' : '库存还是空的，请先入库'}
            </div>
          ) : (
            candidates.slice(0, 200).map((item) => {
              const active = item.id === value;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={cn('picker-row', active && 'is-selected')}
                  onClick={() => {
                    onChange(item.id);
                    setOpen(false);
                  }}
                >
                  <ItemGlyph category={item.category} imageUrl={item.imageUrl} iconMode={item.iconMode} size="sm" />
                  <span className="picker-row-main">
                    <strong>{item.mpn}</strong>
                    <small>
                      {item.lcscCode || '无编号'} · {item.brand || '未知品牌'} · {item.pkg || '未填封装'}
                    </small>
                  </span>
                  <span className="picker-row-meta">
                    <strong className={cn(item.stock <= 0 && 'is-zero')}>{formatNumber(item.stock)}</strong>
                    <small>{item.location}{item.batch ? ` · ${item.batch}` : ''}</small>
                  </span>
                  <span className="picker-row-price">{formatUnitPrice(item.unitCost)}</span>
                  {active && <Check size={16} className="picker-row-check" />}
                </button>
              );
            })
          )}
        </div>
        <div className="picker-foot">
          <span>只能选择有库存的物料；需要查看零库存条目请到库存页。</span>
          <Button variant="secondary" size="sm" onClick={() => setOpen(false)}>
            关闭
          </Button>
        </div>
      </Modal>
    </>
  );
}
