import type { Item, Movement, Operation } from '@/types';
import { applyStockCost } from '@/lib/cost';
import { replayStockCost } from '@/lib/sync/merge';
import { shortCode } from '@/lib/utils';
import type { RepositoryCore } from './core';
import {
  clampText,
  deterministicReversalMovementId,
  deterministicReversalOperationId,
  itemLabel,
  itemMeta,
  parseIsoOrNow,
  textOf
} from './shared';
import type { UndoOptions, UndoResult } from './types';

/**
 * 单据撤销：追加确定性冲正单。
 * 冲正入库需库存足够扣回；冲正出库/盘点按原成本回补；成本补价按 costBefore 恢复。
 * 盘点与成本流水需按历史成对移出重放，因此撤销时重算受影响条目。
 */
export async function undoOperation(core: RepositoryCore, operationId: string, opts: UndoOptions): Promise<UndoResult> {
  const result = await core.runExclusive(async () => {
    return core.db.transaction('rw', core.db.items, core.db.movements, core.db.operations, async () => {
      const original = await core.db.operations.get(operationId);
    if (!original) throw new Error('原单据不存在');
    if (original.kind === 'reversal') throw new Error('冲正单不能再次撤销');
    if (original.id.startsWith('opening-op-')) {
      throw new Error('期初结转单据不能撤销；如需恢复压缩前的完整历史，请使用压缩前导出的完整备份');
    }
    if (original.id.startsWith('syncfix-op-')) {
      throw new Error('同步冲突校正单由系统自动生成，不能撤销；如需调整库存，请使用盘点功能');
    }
      const operations = await core.db.operations.toArray();
      if (operations.some((o) => o.reversesOperationId === operationId)) {
        throw new Error('该单据已撤销，请勿重复操作');
      }
      // 冲正单 / 冲正流水使用由原单据与原流水推导出的确定性 ID：
      // 两台设备在同步前分别撤销同一张单据时会生成相同 ID，合并时按 ID 并集去重，不会重复回补库存。
      const newOpId = deterministicReversalOperationId(operationId);
      if (operations.some((o) => o.id === newOpId)) {
        throw new Error('该单据已撤销，请勿重复操作');
      }
      const originalIsDemo = Boolean(original.isDemo);
      const origMovements = (await core.db.movements.where('operationId').equals(operationId).toArray()).sort(
        (a, b) => textOf(a.createdAt).localeCompare(textOf(b.createdAt)) || textOf(a.id).localeCompare(textOf(b.id))
      );
      if (origMovements.length === 0) throw new Error('原单据没有库存流水，无法撤销');

      const allItems = await core.db.items.toArray();
      const originalItems = new Map(allItems.map((i) => [i.id, i]));
      const working = new Map<string, Item>();
      for (const m of origMovements) {
        if (working.has(m.itemId)) continue;
        const item = originalItems.get(m.itemId);
        if (!item) throw new Error('无法撤销：原单据关联的库存条目已不存在');
        if (item.deletedAt) throw new Error(`无法撤销：物料 ${itemLabel(item)} 已归档，请先恢复后再撤销`);
        if (Boolean(item.isDemo) !== originalIsDemo) {
          throw new Error('无法撤销：单据与库存条目的演示/真实归属不一致，请先核对演示数据');
        }
        working.set(m.itemId, { ...item });
      }

      const { iso: nowIso } = parseIsoOrNow(opts.createdAt);
      const actor = clampText(opts.actor, 30) || '我';
      const reverseMovements: Movement[] = [];
      // 盘点/成本调整必须按完整历史重放校验，不能先用单条 delta 做提前余额判断：
      // 例如 10→20→5 的两次盘点，撤销第一次时局部 5-10=-5，但真实重放结果仍为 5。
      const needsHistoryReplay = origMovements.some(
        (m) =>
          m.delta === 0 ||
          typeof m.stockTarget === 'number' ||
          m.source === 'count' ||
          (m.source === 'import' && /盘点/.test(m.note))
      );

      const reversalIdFor = (movementId: string): string =>
        deterministicReversalMovementId(original.id, movementId);

      for (const m of origMovements) {
        const current = working.get(m.itemId)!;
        if (m.delta === 0) {
          // 成本补全流水不涉及库存数量，冲正时恢复补全前的移动均价。
          const restoreCost =
            typeof m.costBefore === 'number' && Number.isFinite(m.costBefore)
              ? Math.max(0, m.costBefore)
              : current.unitCost;
          const restored: Item = { ...current, unitCost: restoreCost };
          working.set(m.itemId, restored);
          reverseMovements.push({
            id: reversalIdFor(m.id),
            operationId: newOpId,
            itemId: m.itemId,
            itemLabel: itemLabel(restored),
            itemMeta: itemMeta(restored),
            type: 'adjust',
            delta: 0,
            unitCost: restoreCost,
            costBefore: current.unitCost,
            project: original.project,
            createdAt: nowIso,
            actor,
            note: `冲正：${original.title}`,
            source: 'system',
            isReversal: true,
            reversesOperationId: original.id,
            ...(original.isDemo || m.isDemo ? { isDemo: true } : {})
          });
          continue;
        }
        const revDelta = -m.delta;
        if (!needsHistoryReplay && current.stock + revDelta < 0) {
          throw new Error(
            `无法撤销：“${itemLabel(current)}”剩余库存不足（需扣回 ${-revDelta}，当前仅 ${current.stock}）。请先处理已消耗的库存或调整后再试`
          );
        }
        // 盘点/成本重放类单据的真实余额由下方完整重放决定，这里不能再用 applyStockCost
        // 对单条流水做局部扣减（否则 10→20→5 后撤销第一次盘点会被中间态 5-10 误拦截）。
        const updated: Item = needsHistoryReplay
          ? { ...current, stock: Math.max(0, current.stock + revDelta) }
          : (() => {
              const sc = applyStockCost(current.stock, current.unitCost, revDelta, m.unitCost);
              return { ...current, stock: sc.stock, unitCost: sc.unitCost };
            })();
        working.set(m.itemId, updated);
        reverseMovements.push({
          id: reversalIdFor(m.id),
          operationId: newOpId,
          itemId: m.itemId,
          itemLabel: itemLabel(updated),
          itemMeta: itemMeta(updated),
          type: revDelta >= 0 ? 'in' : 'out',
          delta: revDelta,
          unitCost: m.unitCost,
          project: original.project,
          createdAt: nowIso,
          actor,
          note: `冲正：${original.title}`,
          source: 'system',
          isReversal: true,
          reversesOperationId: original.id,
          ...(original.isDemo || m.isDemo ? { isDemo: true } : {})
        });
      }

      // 盘点与成本补价的冲正不是简单的数量/成本加减：重放时需把原流水与冲正成对移出历史，
      // 才能让盘点恢复上一张有效盘点、补价撤销移除其对后续采购成本基础的影响。
      if (needsHistoryReplay) {
        const touchedIds = new Set(reverseMovements.map((m) => m.itemId));
        for (const itemId of touchedIds) {
          const existingMovements = await core.db.movements.where('itemId').equals(itemId).toArray();
          const nextMovements = [...existingMovements, ...reverseMovements.filter((m) => m.itemId === itemId)];
          const replay = replayStockCost(nextMovements);
          const current = working.get(itemId);
          if (!current) continue;
          if (replay.stock < 0) {
            throw new Error(
              `无法撤销：“${itemLabel(current)}”在重放历史后库存不足，将剩余 ${replay.stock} 件库存（不能为负）。请先处理后续出库或调整后再试`
            );
          }
          working.set(itemId, { ...current, stock: replay.stock, unitCost: replay.unitCost });
        }
      }

      const operation: Operation = {
        id: newOpId,
        kind: 'reversal',
        method: 'undo',
        title: `撤销 · ${original.title}`,
        ref: original.ref,
        project: original.project,
        actor,
        note: clampText(opts.note, 1000, true) || `冲正单据 ${shortCode(original.id)}`,
        createdAt: nowIso,
        reversesOperationId: original.id,
        ...(original.isDemo ? { isDemo: true } : {})
      };

      if (reverseMovements.length > 0) {
        const existingReverse = await core.db.movements.bulkGet(reverseMovements.map((m) => m.id));
        if (existingReverse.some((m) => m !== undefined)) {
          throw new Error('该单据的冲正流水已存在，请勿重复操作');
        }
      }
      await core.db.items.bulkPut(Array.from(working.values()));
      await core.db.movements.bulkAdd(reverseMovements);
      await core.db.operations.add(operation);
      return { operation, originalOperationId: original.id, reverseMovements };
    });
  });
  core.emitChange();
  return result;
}
