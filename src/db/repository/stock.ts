import type { HlcClock } from '@/lib/sync/hlc';
import type {
  AdjustOptions,
  AdjustResult,
  InboundBatchResult,
  InboundOptions,
  InboundSkip,
  OutboundOptions
} from './types';
import type { InboundInput, Item, Movement, Operation, OutboundRequirement, OutboundResult } from '@/types';
import { applyStockCost } from '@/lib/cost';
import { findExistingItem, getReversedOperationIds, planOutbound, validateOutboundPlan } from '@/lib/inventory';
import { cleanLine, inferCategory, normCode, normMpn, roundCost } from '@/lib/normalize';
import { mergeCategory, normalizeCategory } from '@/lib/category';
import { METHOD_LABELS, STORAGE_KEYS } from '@/lib/constants';
import { shortCode, uid } from '@/lib/utils';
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

type InboundProcessed = {
  input: InboundInput;
  item: Item;
  created: boolean;
  stockBefore: number;
  stockAfter: number;
  movement: Movement;
  metadataChanged: boolean;
};

/* 入库、出库与盘点的库存流水写入。 */
export async function inbound(core: RepositoryCore, inputs: InboundInput[], opts: InboundOptions): Promise<InboundBatchResult> {
  const result = await core.runExclusive(async () => {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      return { operation: null, results: [], skipped: [] };
    }
    const clock = await core.loadClock();
    const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
    return core.db.transaction('rw', core.db.items, core.db.movements, core.db.operations, core.db.meta, () =>
      inboundInTransaction(core, clock, nowIso, nowMs, inputs, opts)
    );
  });
  if (result.results.length > 0) core.emitChange();
  return result;
}

export async function inboundInTransaction(core: RepositoryCore, 
  clock: HlcClock,
  nowIso: string,
  nowMs: number,
  inputs: InboundInput[],
  opts: InboundOptions
): Promise<InboundBatchResult> {
  const actor = clampText(opts.actor, 30) || '我';
  const isDemo = Boolean(opts.isDemo);

  {
    // 演示与真实库存严格隔离：真实入库只能匹配真实物料，演示入库只能匹配演示物料。
    const workingItems = (await core.db.items.toArray()).filter((i) => Boolean(i.isDemo) === isDemo);
    const allMovements = await core.db.movements.toArray();
    const allOperations = await core.db.operations.toArray();
    const opMap = new Map(allOperations.map((o) => [o.id, o]));
    const reversed = getReversedOperationIds(allOperations);
    const activeSourceKeys = new Set<string>();
    for (const m of allMovements) {
      if (!m.sourceKey || m.type !== 'in') continue;
      if (Boolean(m.isDemo) !== isDemo) continue;
      const op = opMap.get(m.operationId);
      if (!op || !reversed.has(op.id)) activeSourceKeys.add(m.sourceKey);
    }

    const processed: InboundProcessed[] = [];
    const skipped: InboundSkip[] = [];
    let clockTouched = false;
    const tick = (): string => {
      clockTouched = true;
      return clock.tick(nowMs);
    };

    inputs.forEach((rawInput, index) => {
      const qty = Number(rawInput.qty);
      if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty <= 0) {
        skipped.push({ index, reason: 'invalid', message: '入库数量必须为正整数' });
        return;
      }
      const code = normCode(rawInput.lcscCode);
      const mpn = normMpn(rawInput.mpn);
      if (!code && !mpn) {
        skipped.push({ index, reason: 'invalid', message: '缺少立创编号或型号' });
        return;
      }
      const sourceKey = rawInput.sourceKey ? cleanLine(rawInput.sourceKey) : '';
      if (sourceKey && activeSourceKeys.has(sourceKey)) {
        skipped.push({ index, reason: 'duplicate', message: '该包装/来源已入库，已阻止重复入库' });
        return;
      }

      const location = clampText(rawInput.location, 40) || '默认库位';
      const batch = clampText(rawInput.batch, 80);
      const unitCost =
        Number.isFinite(Number(rawInput.unitCost)) && Number(rawInput.unitCost) >= 0 ? roundCost(Number(rawInput.unitCost)) : 0;
      const identityInput = { lcscCode: code, mpn, location, batch };
      const existing = findExistingItem(workingItems, identityInput);

      let item: Item;
      let created = false;
      let metadataChanged: boolean;
      let stockBefore = 0;

      if (existing) {
        stockBefore = existing.stock;
        const desc = existing.description || clampText(rawInput.description, 500);
        const existingMpn = typeof existing.mpn === 'string' ? existing.mpn : '';
        // 初始用编号充当型号占位；后续补全真实型号时升级占位值，避免合并结果保留占位型号。
        const placeholderMpn = !existingMpn || Boolean(code && normCode(existingMpn) === code);
        const nextMpn = placeholderMpn && mpn ? mpn : existingMpn || mpn;
        const nextPkg = existing.pkg || clampText(rawInput.pkg, 80);
        const candidate: Item = {
          ...existing,
          lcscCode: existing.lcscCode || code,
          mpn: nextMpn,
          brand: existing.brand || clampText(rawInput.brand, 80),
          pkg: nextPkg,
          category:
            mergeCategory(existing.category, rawInput.category) ||
            inferCategory({ description: desc, mpn: nextMpn, pkg: nextPkg }),
          description: desc,
          params: { ...cleanParams(rawInput.params), ...existing.params },
          datasheetUrl: existing.datasheetUrl || safeUrl(rawInput.datasheetUrl),
          productUrl: existing.productUrl || safeUrl(rawInput.productUrl),
          imageUrl: safeUrl(rawInput.imageUrl) || existing.imageUrl,
          supplier:
            existing.supplier || clampText(rawInput.supplier, 60) || (existing.lcscCode || code ? '立创商城' : ''),
          minStock: existing.minStock > 0 ? existing.minStock : safeNonNegInt(rawInput.minStock, 0),
          moq: existing.moq > 0 ? existing.moq : safeNonNegInt(rawInput.moq, 0),
          notes: existing.notes || clampText(rawInput.notes, 2000, true)
        };
        metadataChanged = !metadataEquals(existing, candidate);
        const sc = applyStockCost(existing.stock, existing.unitCost, qty, unitCost);
        item = { ...candidate, stock: sc.stock, unitCost: sc.unitCost };
        if (metadataChanged) {
          item.lww = tick();
          item.updatedAt = nowIso;
        }
        const idx = workingItems.findIndex((i) => i.id === item.id);
        if (idx >= 0) workingItems[idx] = item;
        else workingItems.push(item);
      } else {
        created = true;
        metadataChanged = true;
        const initialMpn = mpn || code;
        const description = clampText(rawInput.description, 500);
        const pkg = clampText(rawInput.pkg, 80);
        const hlc = tick();
        const sc = applyStockCost(0, 0, qty, unitCost);
        item = {
          id: uid('item'),
          lcscCode: code,
          mpn: initialMpn,
          brand: clampText(rawInput.brand, 80),
          pkg,
          category: normalizeCategory(rawInput.category) || inferCategory({ description, mpn: initialMpn, pkg }),
          description,
          params: cleanParams(rawInput.params),
          datasheetUrl: safeUrl(rawInput.datasheetUrl),
          productUrl: safeUrl(rawInput.productUrl),
          imageUrl: safeUrl(rawInput.imageUrl),
          supplier: clampText(rawInput.supplier, 60) || (code ? '立创商城' : ''),
          location,
          batch,
          stock: sc.stock,
          minStock: safeNonNegInt(rawInput.minStock, 0),
          unitCost: sc.unitCost,
          moq: safeNonNegInt(rawInput.moq, 0),
          notes: clampText(rawInput.notes, 2000, true),
          createdAt: nowIso,
          updatedAt: nowIso,
          deletedAt: null,
          lww: hlc,
          ...(isDemo ? { isDemo: true } : {})
        };
        workingItems.push(item);
      }

      const movement: Movement = {
        id: uid('mv'),
        operationId: '',
        itemId: item.id,
        itemLabel: itemLabel(item),
        itemMeta: itemMeta(item),
        type: 'in',
        delta: qty,
        unitCost,
        project: clampText(opts.project, 80),
        createdAt: nowIso,
        actor,
        note: clampText(rawInput.notes, 500, true) || clampText(opts.note, 500, true),
        source: opts.method,
        ...(sourceKey ? { sourceKey } : {}),
        ...(isDemo ? { isDemo: true } : {})
      };
      if (sourceKey) activeSourceKeys.add(sourceKey);
      processed.push({
        input: rawInput,
        item,
        created,
        stockBefore,
        stockAfter: item.stock,
        movement,
        metadataChanged
      });
    });

    if (processed.length === 0) {
      return { operation: null, results: [], skipped };
    }

    const operationId = uid('op');
    const operation: Operation = {
      id: operationId,
      kind: 'inbound',
      method: opts.method,
      title: clampText(opts.title, 120) || `${METHOD_LABELS[opts.method] ?? '手动'}入库${opts.ref ? ' · ' + opts.ref : ''}`,
      ref: clampText(opts.ref, 80),
      project: clampText(opts.project, 80),
      actor,
      note: clampText(opts.note, 1000, true),
      ...(opts.sourceFile ? { sourceFile: clampText(opts.sourceFile, 160) } : {}),
      createdAt: nowIso,
      ...(isDemo ? { isDemo: true } : {})
    };
    const newMovements = processed.map((p) => ({ ...p.movement, operationId }));
    const touchedItems = Array.from(new Map(processed.map((p) => [p.item.id, p.item])).values());
    await core.db.items.bulkPut(touchedItems);
    await core.db.movements.bulkAdd(newMovements);
    await core.db.operations.add(operation);
    if (clockTouched) {
      await core.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
    }
    const inputIndex = new Map(inputs.map((inp, i) => [inp, i]));
    return {
      operation,
      results: processed.map((p) => ({
        index: inputIndex.get(p.input) ?? 0,
        item: p.item,
        created: p.created,
        stockBefore: p.stockBefore,
        stockAfter: p.stockAfter
      })),
      skipped
    };
  }
}

export async function outbound(core: RepositoryCore, requirements: OutboundRequirement[], opts: OutboundOptions): Promise<OutboundResult> {
  const result = await core.runExclusive(async () => {
    return core.db.transaction('rw', core.db.items, core.db.movements, core.db.operations, async () => {
      // 演示/真实出库互不占用对方库存；未带 isDemo 的真实操作不会消耗演示批次。
      const isDemo = Boolean(opts.isDemo);
      const items = (await core.db.items.toArray()).filter((i) => Boolean(i.isDemo) === isDemo);
      const plan = planOutbound(items, requirements);
      validateOutboundPlan(plan, Boolean(opts.allowPartial));
      const { iso: nowIso } = parseIsoOrNow(opts.createdAt);
      const actor = clampText(opts.actor, 30) || '我';
      const opId = uid('op');
      const project = clampText(opts.project, 80);
      const ref = clampText(opts.ref, 80) || project;
      const operation: Operation = {
        id: opId,
        kind: 'outbound',
        method: opts.method,
        title:
          clampText(opts.title, 120) ||
          `${opts.project ? opts.project + ' · ' : ''}${METHOD_LABELS[opts.method] ?? '手动'}出库`,
        ref,
        project,
        actor,
        note: clampText(opts.note, 1000, true),
        ...(opts.sourceFile ? { sourceFile: clampText(opts.sourceFile, 160) } : {}),
        createdAt: nowIso,
        ...(isDemo ? { isDemo: true } : {})
      };
      const itemMap = new Map(items.map((i) => [i.id, i]));
      const touched = new Map<string, Item>();
      const newMovements: Movement[] = [];

      for (const line of plan.lines) {
        for (const alloc of line.allocations) {
          const current = touched.get(alloc.itemId) ?? itemMap.get(alloc.itemId);
          if (!current) throw new Error('出库失败：库存条目不存在，请刷新后重试');
          if (current.deletedAt) throw new Error(`出库失败：物料 ${itemLabel(current)} 已归档`);
          const sc = applyStockCost(current.stock, current.unitCost, -alloc.qty, current.unitCost);
          const updated: Item = { ...current, stock: sc.stock, unitCost: sc.unitCost };
          touched.set(alloc.itemId, updated);
          newMovements.push({
            id: uid('mv'),
            operationId: opId,
            itemId: alloc.itemId,
            itemLabel: itemLabel(current),
            itemMeta: itemMeta(current),
            type: 'out',
            delta: -alloc.qty,
            unitCost: current.unitCost,
            project,
            createdAt: nowIso,
            actor,
            note: clampText(line.requirement.note, 500, true) || clampText(opts.note, 500, true),
            source: opts.method,
            ...(isDemo ? { isDemo: true } : {})
          });
        }
      }
      if (newMovements.length === 0) throw new Error('没有可出库的明细');
      await core.db.items.bulkPut(Array.from(touched.values()));
      await core.db.movements.bulkAdd(newMovements);
      await core.db.operations.add(operation);
      return { operation, lines: plan.lines, totalCost: plan.totalCost };
    });
  });
  core.emitChange();
  return result;
}

export async function adjustStock(core: RepositoryCore, itemId: string, newStock: number, opts: AdjustOptions): Promise<AdjustResult> {
  if (!Number.isFinite(newStock) || !Number.isInteger(newStock) || newStock < 0) {
    throw new Error('盘点数量必须为非负整数');
  }
  const result = await core.runExclusive(async () => {
    return core.db.transaction('rw', core.db.items, core.db.movements, core.db.operations, async () => {
      const current = await core.db.items.get(itemId);
      if (!current) throw new Error('库存条目不存在');
      if (current.deletedAt) throw new Error('已归档的物料不能调整库存，请先恢复');
      const isDemo = Boolean(opts.isDemo);
      if (Boolean(current.isDemo) !== isDemo) {
        throw new Error(
          current.isDemo
            ? '演示物料不能执行真实盘点调整，请先清除演示数据或使用演示操作'
            : '演示盘点只能调整演示物料'
        );
      }
      const delta = newStock - current.stock;
      if (delta === 0) throw new Error('盘点数量与当前库存一致，无需调整');
      const { iso: nowIso } = parseIsoOrNow(opts.createdAt);
      const actor = clampText(opts.actor, 30) || '我';
      const sc = applyStockCost(current.stock, current.unitCost, delta, current.unitCost);
      const updated: Item = { ...current, stock: sc.stock, unitCost: sc.unitCost };
      const opId = uid('op');
      const operation: Operation = {
        id: opId,
        kind: 'adjust',
        method: 'count',
        title: clampText(opts.title, 120) || `库存盘点 · ${current.mpn}`,
        ref: shortCode(opId),
        project: '',
        actor,
        note: clampText(opts.note, 1000, true) || `盘点调整 ${current.stock} → ${newStock}`,
        createdAt: nowIso,
        ...(isDemo ? { isDemo: true } : {})
      };
      const movement: Movement = {
        id: uid('mv'),
        operationId: opId,
        itemId,
        itemLabel: itemLabel(current),
        itemMeta: itemMeta(current),
        type: 'adjust',
        delta,
        stockTarget: newStock,
        unitCost: current.unitCost,
        project: '',
        createdAt: nowIso,
        actor,
        note: clampText(opts.note, 500, true) || `盘点：${current.stock} → ${newStock}`,
        source: 'count',
        ...(isDemo ? { isDemo: true } : {})
      };
      await core.db.items.put(updated);
      await core.db.movements.add(movement);
      await core.db.operations.add(operation);
      return { operation, item: updated, delta };
    });
  });
  core.emitChange();
  return result;
}
