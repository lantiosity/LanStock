import type { Item, Movement, Operation } from '@/types';
import { priceForQuantity } from '@/lib/lcsc';
import { findExistingItem } from '@/lib/inventory';
import { cleanLine, inferCategory, normCode, normMpn, roundCost } from '@/lib/normalize';
import { normalizeCategory } from '@/lib/category';
import { STORAGE_KEYS } from '@/lib/constants';
import { stableStringify } from '@/lib/sync/merge';
import { uid } from '@/lib/utils';
import type { RepositoryCore } from './core';
import {
  clampText,
  cleanParams,
  itemLabel,
  itemMeta,
  metadataEquals,
  parseIsoOrNow,
  safeNonNegInt,
  safeUrl
} from './shared';
import type {
  CostBasisBatchResult,
  CostBasisUpdate,
  MetadataBatchPatch,
  MetadataBatchUpdate,
  UpdateItemPatch
} from './types';

/* 物料资料编辑、后台补全合并、阶梯成本补全及归档恢复。 */
export async function updateItem(core: RepositoryCore, itemId: string, patch: UpdateItemPatch, opts: { createdAt?: string } = {}): Promise<Item> {
  const result = await core.runExclusive(async () => {
    const clock = await core.loadClock();
    const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
    return core.db.transaction('rw', core.db.items, core.db.meta, async () => {
      const existing = await core.db.items.get(itemId);
      if (!existing) throw new Error('库存条目不存在');
      if (existing.deletedAt) throw new Error('已归档的物料不能编辑，请先恢复');
      const candidate: Item = { ...existing };
      if (patch.lcscCode !== undefined) candidate.lcscCode = normCode(patch.lcscCode);
      if (patch.mpn !== undefined) candidate.mpn = normMpn(patch.mpn);
      if (patch.brand !== undefined) candidate.brand = clampText(patch.brand, 80);
      if (patch.pkg !== undefined) candidate.pkg = clampText(patch.pkg, 80);
      if (patch.category !== undefined) candidate.category = normalizeCategory(patch.category);
      if (patch.description !== undefined) candidate.description = clampText(patch.description, 500);
      if (patch.params !== undefined) candidate.params = cleanParams(patch.params);
      if (patch.datasheetUrl !== undefined) {
        if (cleanLine(patch.datasheetUrl) && !safeUrl(patch.datasheetUrl)) throw new Error('数据手册链接需以 http:// 或 https:// 开头');
        candidate.datasheetUrl = safeUrl(patch.datasheetUrl);
      }
      if (patch.productUrl !== undefined) {
        if (cleanLine(patch.productUrl) && !safeUrl(patch.productUrl)) throw new Error('商品链接需以 http:// 或 https:// 开头');
        candidate.productUrl = safeUrl(patch.productUrl);
      }
      if (patch.imageUrl !== undefined) {
        if (cleanLine(patch.imageUrl) && !safeUrl(patch.imageUrl)) throw new Error('图片链接需以 http:// 或 https:// 开头');
        candidate.imageUrl = safeUrl(patch.imageUrl);
      }
      if (patch.iconMode !== undefined) candidate.iconMode = patch.iconMode === 'builtin' ? 'builtin' : 'auto';
      if (patch.supplier !== undefined) candidate.supplier = clampText(patch.supplier, 60);
      if (patch.location !== undefined) candidate.location = clampText(patch.location, 40) || existing.location;
      if (patch.batch !== undefined) candidate.batch = clampText(patch.batch, 80);
      if (patch.minStock !== undefined) candidate.minStock = safeNonNegInt(patch.minStock, existing.minStock);
      if (patch.moq !== undefined) candidate.moq = safeNonNegInt(patch.moq, existing.moq);
      if (patch.notes !== undefined) candidate.notes = clampText(patch.notes, 2000, true);
      if (!candidate.mpn && !candidate.lcscCode) throw new Error('型号与立创编号至少填写一项');
      if (!candidate.category) candidate.category = inferCategory({ description: candidate.description, mpn: candidate.mpn, pkg: candidate.pkg });
      if (candidate.lcscCode && !candidate.mpn) candidate.mpn = candidate.lcscCode;

      const others = (await core.db.items.toArray()).filter(
        (i) => i.id !== itemId && Boolean(i.isDemo) === Boolean(candidate.isDemo)
      );
      const collision = findExistingItem(others, {
        lcscCode: candidate.lcscCode,
        mpn: candidate.mpn,
        location: candidate.location,
        batch: candidate.batch
      });
      if (collision) {
        throw new Error(
          `已存在相同物料、库位与批次的库存条目（${collision.location}${collision.batch ? ' / ' + collision.batch : ''}），请直接修改该条目`
        );
      }
      if (metadataEquals(existing, candidate)) return existing;
      const updated: Item = { ...candidate, lww: clock.tick(nowMs), updatedAt: nowIso };
      await core.db.items.put(updated);
      await core.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
      return updated;
    });
  });
  core.emitChange();
  return result;
}

/**
 * 批量补全物料元数据（立创信息补全专用）：
 * 仅更新描述性字段与参数，不修改标识字段、库位、批次、库存数量或单价；
 * 全部变更在同一事务内落库并只触发一次刷新 / 自动同步。
 */
export async function updateItemMetadataBatch(core: RepositoryCore, 
  updates: MetadataBatchUpdate[],
  opts: { createdAt?: string } = {}
): Promise<{ updated: number; unchanged: number; items: Item[] }> {
  if (updates.length === 0) return { updated: 0, unchanged: 0, items: [] };
  const result = await core.runExclusive(async () => {
    const clock = await core.loadClock();
    const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
    return core.db.transaction('rw', core.db.items, core.db.meta, async () => {
      const all = await core.db.items.toArray();
      const byId = new Map(all.map((item) => [item.id, item]));
      const touched = new Map<string, Item>();
      let updated = 0;
      let unchanged = 0;
      let clockTouched = false;
      const tick = (): string => {
        clockTouched = true;
        return clock.tick(nowMs);
      };
      for (const update of updates) {
        const existing = byId.get(update.itemId);
        if (!existing || existing.deletedAt) {
          unchanged += 1;
          continue;
        }
        if (
          update.expectedLcscCode !== undefined &&
          normCode(existing.lcscCode) !== normCode(update.expectedLcscCode)
        ) {
          // 查询期间用户已改编号：旧编号的资料响应不得覆盖当前条目的手填字段。
          unchanged += 1;
          continue;
        }
        const patch = update.patch;
        const candidate: Item = { ...existing };
        const base = update.base;
        const unchangedFromBase = (key: keyof MetadataBatchPatch): boolean =>
          !base || stableStringify(existing[key]) === stableStringify(base[key]);
        if (patch.brand !== undefined && unchangedFromBase('brand')) candidate.brand = clampText(patch.brand, 80);
        if (patch.pkg !== undefined && unchangedFromBase('pkg')) candidate.pkg = clampText(patch.pkg, 80);
        if (patch.category !== undefined && unchangedFromBase('category')) {
          candidate.category = normalizeCategory(patch.category);
        }
        if (patch.description !== undefined && unchangedFromBase('description')) {
          candidate.description = clampText(patch.description, 500);
        }
        if (patch.params !== undefined && unchangedFromBase('params')) candidate.params = cleanParams(patch.params);
        if (patch.datasheetUrl !== undefined && unchangedFromBase('datasheetUrl')) {
          if (cleanLine(patch.datasheetUrl) && !safeUrl(patch.datasheetUrl)) {
            throw new Error('数据手册链接需以 http:// 或 https:// 开头');
          }
          candidate.datasheetUrl = safeUrl(patch.datasheetUrl);
        }
        if (patch.productUrl !== undefined && unchangedFromBase('productUrl')) {
          if (cleanLine(patch.productUrl) && !safeUrl(patch.productUrl)) {
            throw new Error('商品链接需以 http:// 或 https:// 开头');
          }
          candidate.productUrl = safeUrl(patch.productUrl);
        }
        if (patch.imageUrl !== undefined && unchangedFromBase('imageUrl')) {
          if (cleanLine(patch.imageUrl) && !safeUrl(patch.imageUrl)) {
            throw new Error('图片链接需以 http:// 或 https:// 开头');
          }
          candidate.imageUrl = safeUrl(patch.imageUrl);
        }
        if (patch.supplier !== undefined && unchangedFromBase('supplier')) {
          candidate.supplier = clampText(patch.supplier, 60);
        }
        if (patch.notes !== undefined && unchangedFromBase('notes')) {
          candidate.notes = clampText(patch.notes, 2000, true);
        }
        if (!candidate.category) {
          candidate.category = inferCategory({
            description: candidate.description,
            mpn: candidate.mpn,
            pkg: candidate.pkg
          });
        }
        if (metadataEquals(existing, candidate)) {
          unchanged += 1;
          continue;
        }
        candidate.lww = tick();
        candidate.updatedAt = nowIso;
        byId.set(candidate.id, candidate);
        touched.set(candidate.id, candidate);
        updated += 1;
      }
      if (touched.size > 0) await core.db.items.bulkPut(Array.from(touched.values()));
      if (clockTouched) {
        await core.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
      }
      return { updated, unchanged, items: Array.from(touched.values()) };
    });
  });
  if (result.updated > 0) core.emitChange();
  return result;
}

/**
 * 按立创阶梯价补全“零价格”物料的移动均价。
 * - 已有非 0 单价（含并发后变为非 0）的条目一律跳过，不覆盖；
 * - 以 delta = 0 的成本调整流水记录，不改变库存数量；同步时由流水重放得到一致成本；
 * - 同一批变更汇总为一张可撤销的调整单，撤销后恢复补全前成本。
 */
export async function applyCostBasisUpdates(core: RepositoryCore, 
  updates: CostBasisUpdate[],
  opts: { actor: string; note?: string; createdAt?: string }
): Promise<CostBasisBatchResult> {
  if (updates.length === 0) return { updated: 0, skipped: 0, operation: null, movements: [] };
  const result = await core.runExclusive(async () => {
    const { iso: nowIso } = parseIsoOrNow(opts.createdAt);
    const actor = clampText(opts.actor, 30) || '我';
    return core.db.transaction('rw', core.db.items, core.db.movements, core.db.operations, async () => {
      const all = await core.db.items.toArray();
      const byId = new Map(all.map((item) => [item.id, item]));
      const touched = new Map<string, Item>();
      const movements: Movement[] = [];
      const opId = uid('op');
      let skipped = 0;
      for (const update of updates) {
        const existing = byId.get(update.itemId);
        if (!existing || existing.deletedAt) {
          skipped += 1;
          continue;
        }
        if (
          update.expectedLcscCode !== undefined &&
          normCode(existing.lcscCode) !== normCode(update.expectedLcscCode)
        ) {
          // 价格查询结果属于旧编号，编号已变更时丢弃，避免写入旧价格。
          skipped += 1;
          continue;
        }
        const resolvedPrice = update.pricing
          ? priceForQuantity(update.pricing, Math.max(1, Math.floor(existing.stock)))
          : update.unitCost;
        const rounded = Number.isFinite(resolvedPrice) ? roundCost(resolvedPrice) : 0;
        if (rounded <= 0 || existing.unitCost !== 0) {
          skipped += 1;
          continue;
        }
        const changed: Item = { ...existing, unitCost: rounded };
        byId.set(changed.id, changed);
        touched.set(changed.id, changed);
        movements.push({
          id: uid('mv'),
          operationId: opId,
          itemId: changed.id,
          itemLabel: itemLabel(changed),
          itemMeta: itemMeta(changed),
          type: 'adjust',
          delta: 0,
          unitCost: rounded,
          costBefore: existing.unitCost,
          project: '',
          createdAt: nowIso,
          actor,
          note: `补全立创阶梯价：原移动均价 ¥${existing.unitCost.toFixed(4)} → ¥${rounded.toFixed(4)}`,
          source: 'import'
        });
      }
      let operation: Operation | null = null;
      if (movements.length > 0) {
        operation = {
          id: opId,
          kind: 'adjust',
          method: 'import',
          title: '立创价格补全',
          ref: '',
          project: '',
          actor,
          note:
            clampText(opts.note, 1000, true) ||
            `为 ${movements.length} 个零价格条目补全立创阶梯价；已有非 0 单价未修改`,
          createdAt: nowIso
        };
        await core.db.items.bulkPut(Array.from(touched.values()));
        await core.db.movements.bulkAdd(movements);
        await core.db.operations.add(operation);
      }
      return { updated: movements.length, skipped, operation, movements };
    });
  });
  if (result.updated > 0) core.emitChange();
  return result;
}

export async function archiveItem(core: RepositoryCore, itemId: string): Promise<Item> {
  const result = await core.runExclusive(async () => {
    const clock = await core.loadClock();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    return core.db.transaction('rw', core.db.items, core.db.meta, async () => {
      const existing = await core.db.items.get(itemId);
      if (!existing) throw new Error('库存条目不存在');
      if (existing.deletedAt) return existing;
      if (existing.stock !== 0) throw new Error('仍有库存，无法归档。请先出库或盘点调整为 0');
      const updated: Item = { ...existing, deletedAt: nowIso, updatedAt: nowIso, lww: clock.tick(nowMs) };
      await core.db.items.put(updated);
      await core.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
      return updated;
    });
  });
  core.emitChange();
  return result;
}

export async function restoreItem(core: RepositoryCore, itemId: string): Promise<Item> {
  const result = await core.runExclusive(async () => {
    const clock = await core.loadClock();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    return core.db.transaction('rw', core.db.items, core.db.meta, async () => {
      const existing = await core.db.items.get(itemId);
      if (!existing) throw new Error('库存条目不存在');
      if (!existing.deletedAt) return existing;
      const others = (await core.db.items.toArray()).filter(
        (i) => i.id !== itemId && !i.deletedAt && Boolean(i.isDemo) === Boolean(existing.isDemo)
      );
      const collision = findExistingItem(others, {
        lcscCode: existing.lcscCode,
        mpn: existing.mpn,
        location: existing.location,
        batch: existing.batch
      });
      if (collision) throw new Error('恢复失败：已存在相同物料、库位与批次的有效库存条目，请先调整库位或删除重复项');
      const updated: Item = { ...existing, deletedAt: null, updatedAt: nowIso, lww: clock.tick(nowMs) };
      await core.db.items.put(updated);
      await core.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
      return updated;
    });
  });
  core.emitChange();
  return result;
}
