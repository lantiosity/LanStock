import type { Item, Movement, Operation } from '@/types';
import type { ParsedInventoryRow } from '@/lib/parsers/inventory-import';
import type { HlcClock } from '@/lib/sync/hlc';
import { findExistingItem } from '@/lib/inventory';
import { inferCategory, normCode, normMpn, roundCost } from '@/lib/normalize';
import { mergeCategory, normalizeCategory } from '@/lib/category';
import { STORAGE_KEYS } from '@/lib/constants';
import { stableStringify } from '@/lib/sync/merge';
import { uid } from '@/lib/utils';
import type { RepositoryCore } from './core';
import {
  clampText,
  cleanParams,
  itemLabel,
  itemMeta,
  parseIsoOrNow,
  safeNonNegInt,
  safeUrl
} from './shared';
import type { ImportOptions, MetadataImportResult } from './types';

/* 资料导入：只更新物料档案，零库存改价同时写入成本调整流水。 */
export async function upsertItemsMetadata(core: RepositoryCore, rows: ParsedInventoryRow[], opts: ImportOptions): Promise<MetadataImportResult> {
  const settings = await core.getSettings();
  const result = await core.runExclusive(async () => {
    const clock = await core.loadClock();
    const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
    return core.db.transaction('rw', core.db.items, core.db.movements, core.db.operations, core.db.meta, () =>
      upsertItemsMetadataInTransaction(core, clock, nowIso, nowMs, rows, opts, settings.defaultMinStock)
    );
  });
  if (result.created > 0 || result.updated > 0) core.emitChange();
  return result;
}

/** 元数据导入核心逻辑：调用方必须已持有写锁并开启包含 items/movements/operations/meta 的事务。 */
export async function upsertItemsMetadataInTransaction(
  core: RepositoryCore,
  clock: HlcClock,
  nowIso: string,
  nowMs: number,
  rows: ParsedInventoryRow[],
  opts: ImportOptions,
  defaultMinStock: number
): Promise<MetadataImportResult> {
  {
      const actor = clampText(opts.actor, 30) || '我';
      const isDemo = Boolean(opts.isDemo);
      const workingItems = await core.db.items.toArray();
      const touched = new Map<string, Item>();
      const costChanges = new Map<string, { item: Item; before: number; after: number }>();
      let created = 0;
      let updated = 0;
      let unchanged = 0;
      let clockTouched = false;
      const tick = (): string => {
        clockTouched = true;
        return clock.tick(nowMs);
      };

      for (const row of rows) {
        const code = normCode(row.lcscCode);
        const mpn = normMpn(row.mpn);
        if (!code && !mpn) {
          unchanged++;
          continue;
        }
        const minStockIn = Number.isFinite(row.minStock) ? Math.max(0, Math.round(row.minStock)) : 0;
        const moqIn = Number.isFinite(row.moq) ? Math.max(0, Math.round(row.moq)) : 0;
        const rowUnitCost = Number.isFinite(row.unitCost) ? roundCost(row.unitCost) : 0;
        const existing = findExistingItem(
          workingItems.filter((i) => Boolean(i.isDemo) === isDemo),
          { lcscCode: code, mpn, location: row.location, batch: row.batch }
        );
        if (existing) {
          const candidate: Item = { ...existing };
          let changed = false;
          if (code && candidate.lcscCode !== code) {
            candidate.lcscCode = code;
            changed = true;
          }
          if (mpn && candidate.mpn !== mpn) {
            candidate.mpn = mpn;
            changed = true;
          }
          const assign = (key: 'brand' | 'pkg' | 'description' | 'supplier' | 'notes', value: string, max: number) => {
            const v = clampText(value, max, key === 'notes');
            if (v && candidate[key] !== v) {
              candidate[key] = v;
              changed = true;
            }
          };
          assign('brand', row.brand, 80);
          assign('pkg', row.pkg, 80);
          const nextCategory = mergeCategory(candidate.category, row.category);
          if (nextCategory && candidate.category !== nextCategory) {
            candidate.category = nextCategory;
            changed = true;
          }
          assign('description', row.description, 500);
          assign('supplier', row.supplier, 60);
          assign('notes', row.notes, 2000);
          const ds = safeUrl(row.datasheetUrl);
          if (ds && candidate.datasheetUrl !== ds) {
            candidate.datasheetUrl = ds;
            changed = true;
          }
          const pu = safeUrl(row.productUrl);
          if (pu && candidate.productUrl !== pu) {
            candidate.productUrl = pu;
            changed = true;
          }
          const img = safeUrl(row.imageUrl);
          if (img && candidate.imageUrl !== img) {
            candidate.imageUrl = img;
            changed = true;
          }
          const incomingParams = cleanParams(row.params);
          const mergedParams = { ...incomingParams, ...(candidate.params ?? {}) };
          if (
            Object.keys(incomingParams).length > 0 &&
            stableStringify(candidate.params ?? {}) !== stableStringify(mergedParams)
          ) {
            candidate.params = mergedParams;
            changed = true;
          }
          if (!candidate.category) {
            candidate.category = inferCategory({ description: candidate.description, mpn: candidate.mpn, pkg: candidate.pkg });
            changed = true;
          }
          if (candidate.mpn === '' && candidate.lcscCode) {
            candidate.mpn = candidate.lcscCode;
            changed = true;
          }
          if (minStockIn > 0 && candidate.minStock !== minStockIn) {
            candidate.minStock = minStockIn;
            changed = true;
          }
          if (moqIn > 0 && candidate.moq !== moqIn) {
            candidate.moq = moqIn;
            changed = true;
          }
          if (candidate.stock === 0 && rowUnitCost > 0 && candidate.unitCost !== rowUnitCost) {
            candidate.unitCost = rowUnitCost;
            changed = true;
          }
          if (!changed) {
            unchanged++;
            continue;
          }
          const next: Item = { ...candidate, lww: tick(), updatedAt: nowIso };
          updated++;
          touched.set(next.id, next);
          const pendingCost = costChanges.get(next.id);
          if (candidate.unitCost !== existing.unitCost || pendingCost) {
            costChanges.set(next.id, {
              item: next,
              before: pendingCost ? pendingCost.before : existing.unitCost,
              after: candidate.unitCost
            });
          }
          const idx = workingItems.findIndex((i) => i.id === next.id);
          if (idx >= 0) workingItems[idx] = next;
        } else {
          created++;
          const initialMpn = mpn || code;
          const item: Item = {
            id: uid('item'),
            lcscCode: code,
            mpn: initialMpn,
            brand: clampText(row.brand, 80),
            pkg: clampText(row.pkg, 80),
            category: normalizeCategory(row.category) || inferCategory({ description: row.description, mpn: initialMpn, pkg: row.pkg }),
            description: clampText(row.description, 500),
            params: cleanParams(row.params),
            datasheetUrl: safeUrl(row.datasheetUrl),
            productUrl: safeUrl(row.productUrl),
            imageUrl: safeUrl(row.imageUrl),
            supplier: clampText(row.supplier, 60) || (code ? '立创商城' : ''),
            location: clampText(row.location, 40) || '默认库位',
            batch: clampText(row.batch, 80),
            stock: 0,
            minStock: minStockIn > 0 ? minStockIn : safeNonNegInt(defaultMinStock, 0),
            unitCost: rowUnitCost,
            moq: moqIn,
            notes: clampText(row.notes, 2000, true),
            createdAt: nowIso,
            updatedAt: nowIso,
            deletedAt: null,
            lww: tick(),
            ...(isDemo ? { isDemo: true } : {})
          };
          workingItems.push(item);
          touched.set(item.id, item);
        }
      }
      let operation: Operation | null = null;
      const priceMovements: Movement[] = [];
      if (costChanges.size > 0) {
        const opId = uid('op');
        for (const [itemId, change] of costChanges) {
          if (change.after === change.before) continue;
          priceMovements.push({
            id: uid('mv'),
            operationId: opId,
            itemId,
            itemLabel: itemLabel(change.item),
            itemMeta: itemMeta(change.item),
            type: 'adjust',
            delta: 0,
            unitCost: change.after,
            costBefore: change.before,
            project: '',
            createdAt: nowIso,
            actor,
            note: `更新库存单价：原移动均价 ¥${change.before.toFixed(4)} → ¥${change.after.toFixed(4)}`,
            source: 'import',
            ...(isDemo ? { isDemo: true } : {})
          });
        }
        if (priceMovements.length > 0) {
          operation = {
            id: opId,
            kind: 'adjust',
            method: 'import',
            title: `库存单价更新${opts.sourceFile ? ' · ' + opts.sourceFile : ''}`,
            ref: clampText(opts.sourceFile ?? '', 80),
            project: '',
            actor,
            note:
              clampText(opts.note, 1000, true) ||
              `为零库存条目更新库存单价，共 ${priceMovements.length} 条；不改变库存数量`,
            ...(opts.sourceFile ? { sourceFile: clampText(opts.sourceFile, 160) } : {}),
            createdAt: nowIso,
            ...(isDemo ? { isDemo: true } : {})
          };
        }
      }
      if (touched.size > 0) await core.db.items.bulkPut(Array.from(touched.values()));
      if (priceMovements.length > 0) await core.db.movements.bulkAdd(priceMovements);
      if (operation) await core.db.operations.add(operation);
      if (clockTouched) await core.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
      return { created, updated, unchanged, ...(operation ? { operation } : {}) };
  }
}
