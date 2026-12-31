import type { Item, Movement, Operation } from '@/types';
import type { ParsedInventoryRow } from '@/lib/parsers/inventory-import';
import { applyStockCost } from '@/lib/cost';
import { matchExistingItems } from '@/lib/inventory';
import { cleanLine, inferCategory, normCode, normMpn, roundCost } from '@/lib/normalize';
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
import type { ImportOptions, StocktakeResult } from './types';

/**
 * 盘点导入：已有条目按文件数量写差额调整流水，新条目直接建立并按文件数量入库。
 * 所有变化汇总为一张可撤销的调整/入库单；元数据按文件中的非空字段更新。
 */
export async function stocktakeRows(core: RepositoryCore, rows: ParsedInventoryRow[], opts: ImportOptions): Promise<StocktakeResult> {
  const settings = await core.getSettings();
  const isDemo = Boolean(opts.isDemo);
  const seenTargets = new Map<string, number>();
  for (const row of rows) {
    if (row.qtyProvided === false) continue;
    const code = normCode(row.lcscCode);
    const mpn = normMpn(row.mpn);
    if (!code && !mpn) continue;
    const targetKey = JSON.stringify([
      isDemo,
      code ? `code:${code}` : `mpn:${mpn}`,
      cleanLine(row.location) || '默认库位',
      cleanLine(row.batch)
    ]);
    const previousRow = seenTargets.get(targetKey);
    if (previousRow !== undefined) {
      throw new Error(
        `盘点导入包含重复目标：第 ${previousRow} 行与第 ${row.rowNo} 行指向同一物料、库位与批次。请合并为一行后重试，避免覆盖顺序与撤销结果不确定`
      );
    }
    seenTargets.set(targetKey, row.rowNo);
  }
  const result = await core.runExclusive(async () => {
    const clock = await core.loadClock();
    const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
    const actor = clampText(opts.actor, 30) || '我';
    return core.db.transaction('rw', core.db.items, core.db.movements, core.db.operations, core.db.meta, async () => {
      const workingItems = await core.db.items.toArray();
      const touched = new Map<string, Item>();
      const movements: Movement[] = [];
      const opId = uid('op');
      let clockTouched = false;
      const tick = (): string => {
        clockTouched = true;
        return clock.tick(nowMs);
      };
      let created = 0;
      let updated = 0;
      let adjusted = 0;
      let unchanged = 0;
      let skipped = 0;
      const messages: string[] = [];
      const resolvedTargetRows = new Map<string, number>();
      for (const row of rows) {
        if (row.qtyProvided === false) {
          // 缺列 / 空单元格与显式 0 不同：盘点覆盖模式绝不能把“未填写”当作实盘为 0。
          skipped++;
          messages.push(
            `第 ${row.rowNo} 行未填写库存数量，已跳过（盘点覆盖模式不会将空数量当作 0）`
          );
          continue;
        }
        const qty = Number(row.qty);
        if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty < 0) {
          skipped++;
          messages.push(`第 ${row.rowNo} 行库存数量无效，已跳过（应为非负整数）`);
          continue;
        }
        const code = normCode(row.lcscCode);
        const mpn = normMpn(row.mpn);
        if (!code && !mpn) {
          unchanged++;
          continue;
        }
        const minStockIn = Number.isFinite(row.minStock) ? Math.max(0, Math.round(row.minStock)) : 0;
        const moqIn = Number.isFinite(row.moq) ? Math.max(0, Math.round(row.moq)) : 0;
        const rowUnitCost = Number.isFinite(row.unitCost) ? roundCost(Math.max(0, row.unitCost)) : 0;
        const matches = matchExistingItems(
          workingItems.filter((i) => Boolean(i.isDemo) === isDemo),
          {
            lcscCode: code,
            mpn,
            location: row.location,
            batch: row.batch
          }
        );
        const candidates = new Map<string, Item>();
        for (const item of [...matches.byCode, ...matches.byMpn]) candidates.set(item.id, item);
        if (candidates.size > 1) {
          skipped++;
          messages.push(
            `第 ${row.rowNo} 行匹配到多条库存（${Array.from(candidates.values())
              .map((item) => `${item.mpn || item.lcscCode}`)
              .join('、')}），无法唯一确定盘点目标，已跳过；请先合并重复条目或补充库位、批次后重试`
          );
          continue;
        }
        const existing = matches.byCode[0] ?? matches.byMpn[0];
        if (existing) {
          const previousRow = resolvedTargetRows.get(existing.id);
          if (previousRow !== undefined) {
            throw new Error(
              `盘点导入包含重复目标：第 ${previousRow} 行与第 ${row.rowNo} 行最终指向同一库存条目（${existing.mpn || existing.lcscCode}，库位 ${existing.location}${existing.batch ? '，批次 ' + existing.batch : ''}）。请合并为一行后重试，避免覆盖顺序与撤销结果不确定`
            );
          }
          resolvedTargetRows.set(existing.id, row.rowNo);
          const candidate: Item = { ...existing };
          let metaChanged = false;
          const setText = (key: 'brand' | 'pkg' | 'description' | 'supplier' | 'notes', value: string, max: number, multiline = false) => {
            const v = clampText(value, max, multiline);
            if (v && candidate[key] !== v) {
              candidate[key] = v;
              metaChanged = true;
            }
          };
          if (code && candidate.lcscCode !== code) {
            candidate.lcscCode = code;
            metaChanged = true;
          }
          if (mpn && candidate.mpn !== mpn) {
            candidate.mpn = mpn;
            metaChanged = true;
          }
          setText('brand', row.brand, 80);
          setText('pkg', row.pkg, 80);
          const nextCategory = mergeCategory(candidate.category, row.category);
          if (nextCategory && candidate.category !== nextCategory) {
            candidate.category = nextCategory;
            metaChanged = true;
          }
          setText('description', row.description, 500);
          setText('supplier', row.supplier, 60);
          setText('notes', row.notes, 2000, true);
          const ds = safeUrl(row.datasheetUrl);
          if (ds && candidate.datasheetUrl !== ds) {
            candidate.datasheetUrl = ds;
            metaChanged = true;
          }
          const pu = safeUrl(row.productUrl);
          if (pu && candidate.productUrl !== pu) {
            candidate.productUrl = pu;
            metaChanged = true;
          }
          const img = safeUrl(row.imageUrl);
          if (img && candidate.imageUrl !== img) {
            candidate.imageUrl = img;
            metaChanged = true;
          }
          const incomingParams = cleanParams(row.params);
          const mergedParams = { ...incomingParams, ...(candidate.params ?? {}) };
          if (
            Object.keys(incomingParams).length > 0 &&
            stableStringify(candidate.params ?? {}) !== stableStringify(mergedParams)
          ) {
            candidate.params = mergedParams;
            metaChanged = true;
          }
          if (!candidate.category) {
            candidate.category = inferCategory({ description: candidate.description, mpn: candidate.mpn, pkg: candidate.pkg });
            metaChanged = true;
          }
          if (minStockIn > 0 && candidate.minStock !== minStockIn) {
            candidate.minStock = minStockIn;
            metaChanged = true;
          }
          if (moqIn > 0 && candidate.moq !== moqIn) {
            candidate.moq = moqIn;
            metaChanged = true;
          }
          const delta = qty - existing.stock;
          let current: Item = candidate;
          if (metaChanged) {
            current = { ...candidate, lww: tick(), updatedAt: nowIso };
            updated++;
          }
          if (delta !== 0) {
            const sc = applyStockCost(existing.stock, existing.unitCost, delta, existing.unitCost);
            current = { ...current, stock: sc.stock, unitCost: sc.unitCost };
            movements.push({
              id: uid('mv'),
              operationId: opId,
              itemId: existing.id,
              itemLabel: itemLabel(current),
              itemMeta: itemMeta(current),
              type: 'adjust',
              delta,
              stockTarget: qty,
              unitCost: existing.unitCost,
              project: '',
              createdAt: nowIso,
              actor,
              note: `盘点导入：${existing.stock} → ${qty}`,
              source: 'import',
              ...(isDemo ? { isDemo: true } : {})
            });
            adjusted++;
          }
          if (!metaChanged && delta === 0) {
            unchanged++;
            continue;
          }
          touched.set(current.id, current);
          const idx = workingItems.findIndex((i) => i.id === current.id);
          if (idx >= 0) workingItems[idx] = current;
        } else {
          created++;
          const initialMpn = mpn || code;
          const initialMinStock = minStockIn > 0 ? minStockIn : safeNonNegInt(settings.defaultMinStock, 0);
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
            stock: qty,
            minStock: initialMinStock,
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
          resolvedTargetRows.set(item.id, row.rowNo);
          touched.set(item.id, item);
          if (qty > 0) {
            adjusted++;
            movements.push({
              id: uid('mv'),
              operationId: opId,
              itemId: item.id,
              itemLabel: itemLabel(item),
              itemMeta: itemMeta(item),
              type: 'in',
              delta: qty,
              unitCost: item.unitCost,
              project: '',
              createdAt: nowIso,
              actor,
              note: '盘点导入：新增物料',
              source: 'import',
              ...(isDemo ? { isDemo: true } : {})
            });
          }
        }
      }

      let operation: Operation | null = null;
      if (movements.length > 0) {
        operation = {
          id: opId,
          kind: 'adjust',
          method: 'import',
          title: `盘点导入${opts.sourceFile ? ' · ' + opts.sourceFile : ''}`,
          ref: opts.sourceFile || '',
          project: '',
          actor,
          note: clampText(opts.note, 1000, true) || '以表格数量覆盖现有库存并记录差额',
          ...(opts.sourceFile ? { sourceFile: clampText(opts.sourceFile, 160) } : {}),
          createdAt: nowIso,
          ...(isDemo ? { isDemo: true } : {})
        };
      }
      if (touched.size > 0) await core.db.items.bulkPut(Array.from(touched.values()));
      if (movements.length > 0) await core.db.movements.bulkAdd(movements);
      if (operation) await core.db.operations.add(operation);
      if (clockTouched) await core.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
      return {
        operation,
        created,
        updated,
        adjusted,
        unchanged,
        ...(skipped > 0 || messages.length > 0 ? { skipped, messages } : {})
      };
    });
  });
  if (result.created > 0 || result.updated > 0 || result.adjusted > 0) core.emitChange();
  return result;
}
