import type { Item, Movement, Operation } from '@/types';
import type { ItemAliasMap } from '@/lib/sync/aliases';
import { compactAliasMap, normalizeAliasMap } from '@/lib/sync/aliases';
import { replayStockCost } from '@/lib/sync/merge';
import { STORAGE_KEYS } from '@/lib/constants';
import type { RepositoryCore } from './core';
import { normalizeBackupData } from './backup';
import type { BackupRestoreInput } from './types';

/* 演示数据清理、清空库存及完整备份恢复。 */
function normalizeIdList(value: unknown): string[] {
  return Array.from(
    new Set(
      (Array.isArray(value) ? value : []).filter(
        (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200
      )
    )
  ).sort();
}

export async function clearDemoData(core: RepositoryCore): Promise<{ items: number; movements: number; operations: number }> {
  const result = await core.runExclusive(async () => {
    await core.assertLocalDataMutationAllowed('清除演示数据');
    const clock = await core.loadClock();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    return core.db.transaction('rw', core.db.items, core.db.movements, core.db.operations, core.db.meta, async () => {
      const [allItems, allMovements, allOperations, suppressedMovementRow, suppressedItemRow, suppressedOperationRow, aliasRow] = await Promise.all([
        core.db.items.toArray(),
        core.db.movements.toArray(),
        core.db.operations.toArray(),
        core.db.meta.get(STORAGE_KEYS.suppressedMovementIds),
        core.db.meta.get(STORAGE_KEYS.suppressedItemIds),
        core.db.meta.get(STORAGE_KEYS.suppressedOperationIds),
        core.db.meta.get(STORAGE_KEYS.itemAliases)
      ]);
      const demoMovements = allMovements.filter((m) => m.isDemo);
      const remainingMovements = allMovements.filter((m) => !m.isDemo);
      const remainingByItem = new Map<string, Movement[]>();
      for (const m of remainingMovements) {
        const list = remainingByItem.get(m.itemId);
        if (list) list.push(m);
        else remainingByItem.set(m.itemId, [m]);
      }
      const demoMovementCountByItem = new Map<string, number>();
      for (const m of demoMovements) {
        demoMovementCountByItem.set(m.itemId, (demoMovementCountByItem.get(m.itemId) ?? 0) + 1);
      }
      // 只删除演示单据；若历史脏数据中有真实流水挂在该演示单据下，保留单据以免真实流水失去归属。
      const realMovementOperationIds = new Set(remainingMovements.map((m) => m.operationId));
      const demoOperations = allOperations.filter((o) => o.isDemo && !realMovementOperationIds.has(o.id));
      // 历史脏数据中仍有真实流水挂在演示单据上时，将该单据转为真实单据，避免残留演示标记阻塞压缩或团队迁移。
      const retainedDemoOperations = allOperations.filter(
        (o): o is Operation => Boolean(o.isDemo) && realMovementOperationIds.has(o.id)
      );
      const operationsToUpdate: Operation[] = retainedDemoOperations.map((operation) => {
        const next = { ...operation };
        delete next.isDemo;
        return next;
      });

      const itemsToDelete: string[] = [];
      const itemsToUpdate: Item[] = [];
      for (const item of allItems) {
        const realMovements = remainingByItem.get(item.id) ?? [];
        const hadDemoMovements = demoMovementCountByItem.has(item.id);
        if (item.isDemo) {
          if (realMovements.length === 0) {
            // 纯演示条目（其流水均为演示流水）：随演示流水一起删除。
            itemsToDelete.push(item.id);
            continue;
          }
          // 历史脏数据：真实入库曾合并到演示条目。保留条目并转为真实条目，
          // 库存与成本仅按剩余的真实流水重放，随后删除全部演示流水。
          const replay = replayStockCost(realMovements);
          const next: Item = {
            ...item,
            stock: replay.stock,
            unitCost: replay.unitCost,
            updatedAt: nowIso,
            lww: clock.tick(nowMs)
          };
          delete next.isDemo;
          itemsToUpdate.push(next);
        } else if (hadDemoMovements) {
          // 历史脏数据：演示入库曾合并到真实条目。删除演示流水后按真实流水重算，
          // 不改动任何真实流水与单据。
          const replay = replayStockCost(realMovements);
          itemsToUpdate.push({
            ...item,
            stock: realMovements.length > 0 ? replay.stock : 0,
            unitCost: realMovements.length > 0 ? replay.unitCost : item.unitCost,
            updatedAt: nowIso,
            lww: clock.tick(nowMs)
          });
        }
      }

      if (itemsToDelete.length) await core.db.items.bulkDelete(itemsToDelete);
      if (itemsToUpdate.length) await core.db.items.bulkPut(itemsToUpdate);
      if (demoMovements.length) await core.db.movements.bulkDelete(demoMovements.map((m) => m.id));
      if (demoOperations.length) await core.db.operations.bulkDelete(demoOperations.map((o) => o.id));
      if (operationsToUpdate.length) await core.db.operations.bulkPut(operationsToUpdate);
      const suppressedMovements = new Set(normalizeIdList(suppressedMovementRow?.value));
      for (const movement of demoMovements) suppressedMovements.add(movement.id);
      const suppressedItems = new Set(normalizeIdList(suppressedItemRow?.value));
      for (const itemId of itemsToDelete) suppressedItems.add(itemId);
      // 已归并的演示别名条目也必须进入墓碑：旧设备快照仍携带 itemAliases 中指向已删除主条目的别名 ID 时，
      // 若只墓碑主条目，别名 ID 会因没有归并目标而以旧库存复活。
      const deletedItemIds = new Set(itemsToDelete);
      const remainingAliases: ItemAliasMap = {};
      for (const [oldId, targetId] of Object.entries(compactAliasMap(Object.entries(normalizeAliasMap(aliasRow?.value))))) {
        if (deletedItemIds.has(oldId) || deletedItemIds.has(targetId)) {
          suppressedItems.add(oldId);
          if (deletedItemIds.has(targetId)) suppressedItems.add(targetId);
        } else {
          Object.defineProperty(remainingAliases, oldId, {
            value: targetId,
            enumerable: true,
            writable: true,
            configurable: true
          });
        }
      }
      const suppressedOperations = new Set(normalizeIdList(suppressedOperationRow?.value));
      for (const operation of demoOperations) suppressedOperations.add(operation.id);
      if (suppressedMovements.size > 0) {
        await core.db.meta.put({ key: STORAGE_KEYS.suppressedMovementIds, value: Array.from(suppressedMovements).sort() });
      }
      if (suppressedItems.size > 0) {
        await core.db.meta.put({ key: STORAGE_KEYS.suppressedItemIds, value: Array.from(suppressedItems).sort() });
      }
      if (suppressedOperations.size > 0) {
        await core.db.meta.put({ key: STORAGE_KEYS.suppressedOperationIds, value: Array.from(suppressedOperations).sort() });
      }
      if (Object.keys(remainingAliases).length > 0) {
        await core.db.meta.put({ key: STORAGE_KEYS.itemAliases, value: remainingAliases });
      } else {
        await core.db.meta.delete(STORAGE_KEYS.itemAliases);
      }
      if (itemsToUpdate.length) {
        await core.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
      }
      return {
        items: itemsToDelete.length,
        movements: demoMovements.length,
        operations: demoOperations.length
      };
    });
  });
  if (result.items > 0 || result.movements > 0 || result.operations > 0) core.emitChange();
  return result;
}

/** 清空本机的库存、流水、单据与设备记录；保留设置与同步绑定。注意：已同步到云端的记录会在下次同步时被拉回。 */
export async function clearAllInventory(core: RepositoryCore): Promise<void> {
  await core.runExclusive(async () => {
    await core.assertLocalDataMutationAllowed('清空库存数据');
    await core.db.transaction('rw', core.db.items, core.db.movements, core.db.operations, core.db.devices, core.db.meta, async () => {
      await core.db.items.clear();
      await core.db.movements.clear();
      await core.db.operations.clear();
      await core.db.devices.clear();
      await core.db.meta.delete(STORAGE_KEYS.itemAliases);
      await core.db.meta.delete(STORAGE_KEYS.suppressedMovementIds);
      await core.db.meta.delete(STORAGE_KEYS.suppressedItemIds);
      await core.db.meta.delete(STORAGE_KEYS.suppressedOperationIds);
      await core.db.meta.delete(STORAGE_KEYS.sourceKeySuppressedMovementIds);
      await core.db.meta.delete(STORAGE_KEYS.historyCompaction);
    });
    const s = await core.ensureSettingsRecord();
    const now = new Date().toISOString();
    await core.db.devices.put({ id: s.deviceId, name: s.deviceName, createdAt: now, lastSeenAt: now });
  });
  core.emitChange();
}

/**
 * 用完整备份替换本机库存、流水和单据。
 * 写入前先逐字段严格校验并规范化（ID/时间/数值/URL）；任何校验失败都会在清空现有数据之前抛出，
 * 现有库存、流水与单据保持不变。校验通过后通过流水重算库存与成本。
 */
export async function restoreBackup(core: RepositoryCore, backup: BackupRestoreInput): Promise<{
  items: number;
  movements: number;
  operations: number;
}> {
  const normalized = normalizeBackupData(backup);
  const result = await core.runExclusive(async () => {
    // 在真正持有写锁后复核团队模式：等待写锁期间可能已被另一请求启用团队连接。
    await core.assertLocalDataMutationAllowed('恢复备份');
    const clock = await core.loadClock();
    return core.db.transaction('rw', core.db.items, core.db.movements, core.db.operations, core.db.devices, core.db.meta, async () => {
      // 完整备份代表已确认的完整状态：直接写回校验后的记录，不做跨端合并/流水重放，
      // 从而保留归档与后建条目的区分、历史单据归属和备份中的移动均价。
      await core.db.items.clear();
      await core.db.movements.clear();
      await core.db.operations.clear();
      if (normalized.items.length) await core.db.items.bulkPut(normalized.items);
      if (normalized.movements.length) await core.db.movements.bulkPut(normalized.movements);
      if (normalized.operations.length) await core.db.operations.bulkPut(normalized.operations);
      const itemIds = new Set(normalized.items.map((item) => item.id));
      const itemAliases: ItemAliasMap = {};
      for (const [oldId, targetId] of Object.entries(normalizeAliasMap(normalized.itemAliases))) {
        if (!itemIds.has(oldId) && itemIds.has(targetId)) itemAliases[oldId] = targetId;
      }
      if (Object.keys(itemAliases).length > 0) {
        await core.db.meta.put({ key: STORAGE_KEYS.itemAliases, value: itemAliases });
      } else {
        await core.db.meta.delete(STORAGE_KEYS.itemAliases);
      }
      const suppressed = normalized.suppressedMovementIds;
      if (suppressed.length > 0) {
        await core.db.meta.put({ key: STORAGE_KEYS.suppressedMovementIds, value: suppressed });
      } else {
        await core.db.meta.delete(STORAGE_KEYS.suppressedMovementIds);
      }
      for (const [key, ids] of [
        [STORAGE_KEYS.suppressedItemIds, normalized.suppressedItemIds],
        [STORAGE_KEYS.suppressedOperationIds, normalized.suppressedOperationIds],
        [STORAGE_KEYS.sourceKeySuppressedMovementIds, normalized.sourceKeySuppressedMovementIds]
      ] as const) {
        if (ids.length > 0) await core.db.meta.put({ key, value: ids });
        else await core.db.meta.delete(key);
      }
      if (normalized.historyCompaction) {
        await core.db.meta.put({ key: STORAGE_KEYS.historyCompaction, value: normalized.historyCompaction });
      } else {
        await core.db.meta.delete(STORAGE_KEYS.historyCompaction);
      }
      for (const item of normalized.items) clock.observe(item.lww);
      await core.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
      return {
        items: normalized.items.length,
        movements: normalized.movements.length,
        operations: normalized.operations.length
      };
    });
  });
  core.emitChange();
  return result;
}
