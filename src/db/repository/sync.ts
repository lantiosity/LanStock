import type { DeviceInfo, HistoryCompaction, Item, Movement, Operation, ServerStorageConfig, SyncData } from '@/types';
import { normalizeAliasMap, type ItemAliasMap } from '@/lib/sync/aliases';
import { STORAGE_KEYS } from '@/lib/constants';
import { notifyOtherTabsDataChanged } from '@/lib/lock';
import type { RepositoryCore } from './core';
import { parseHistoryCompaction } from './compaction';
import { textOf } from './shared';

/* 本地快照读取、同步合并落库与团队快照替换。 */
function normalizeIdList(value: unknown): string[] {
  return Array.from(
    new Set(
      (Array.isArray(value) ? value : []).filter(
        (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200
      )
    )
  ).sort();
}

export async function loadAll(core: RepositoryCore): Promise<{ items: Item[]; movements: Movement[]; operations: Operation[]; devices: DeviceInfo[] }> {
  const [items, movements, operations, devices] = await Promise.all([
    core.db.items.toArray(),
    core.db.movements.toArray(),
    core.db.operations.toArray(),
    core.db.devices.toArray()
  ]);
  // 对历史遗留的损坏记录（缺失/非字符串时间或 ID）保持容错，避免启动或刷新时排序抛错导致无法进入工作区。
  movements.sort((a, b) => textOf(b.createdAt).localeCompare(textOf(a.createdAt)) || textOf(b.id).localeCompare(textOf(a.id)));
  operations.sort((a, b) => textOf(b.createdAt).localeCompare(textOf(a.createdAt)) || textOf(b.id).localeCompare(textOf(a.id)));
  items.sort((a, b) => textOf(b.updatedAt).localeCompare(textOf(a.updatedAt)) || textOf(a.id).localeCompare(textOf(b.id)));
  return { items, movements, operations, devices };
}

export async function loadSyncData(core: RepositoryCore): Promise<SyncData> {
  const [items, movements, operations, devices, aliasRow, suppressedRow, suppressedItemRow, suppressedOperationRow, sourceKeyRow, compactionRow] = await Promise.all([
    core.db.items.toArray(),
    core.db.movements.toArray(),
    core.db.operations.toArray(),
    core.db.devices.toArray(),
    core.db.meta.get(STORAGE_KEYS.itemAliases),
    core.db.meta.get(STORAGE_KEYS.suppressedMovementIds),
    core.db.meta.get(STORAGE_KEYS.suppressedItemIds),
    core.db.meta.get(STORAGE_KEYS.suppressedOperationIds),
    core.db.meta.get(STORAGE_KEYS.sourceKeySuppressedMovementIds),
    core.db.meta.get(STORAGE_KEYS.historyCompaction)
  ]);
  const byId = <T extends { id: string }>(a: T, b: T) => textOf(a.id).localeCompare(textOf(b.id));
  const suppressedMovementIds = normalizeIdList(suppressedRow?.value);
  const suppressedItemIds = normalizeIdList(suppressedItemRow?.value);
  const suppressedOperationIds = normalizeIdList(suppressedOperationRow?.value);
  const sourceKeySuppressedMovementIds = normalizeIdList(sourceKeyRow?.value);
  const historyCompaction = parseHistoryCompaction(compactionRow?.value);
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    items: items.sort(byId),
    movements: movements.sort(byId),
    operations: operations.sort(byId),
    devices: devices.sort(byId),
    itemAliases: normalizeAliasMap(aliasRow?.value),
    suppressedMovementIds,
    suppressedItemIds,
    suppressedOperationIds,
    sourceKeySuppressedMovementIds,
    ...(historyCompaction ? { historyCompaction } : {})
  };
}

export async function getItemAliases(core: RepositoryCore): Promise<ItemAliasMap> {
  const row = await core.db.meta.get(STORAGE_KEYS.itemAliases);
  return normalizeAliasMap(row?.value);
}

export async function getHistoryCompaction(core: RepositoryCore): Promise<HistoryCompaction | undefined> {
  const row = await core.db.meta.get(STORAGE_KEYS.historyCompaction);
  return parseHistoryCompaction(row?.value);
}

/** 同步引擎专用：调用方已持有 runExclusive 锁。 */
export async function applyMergedUnlocked(core: RepositoryCore, data: SyncData, serverConfigToSave?: ServerStorageConfig): Promise<void> {
  await core.db.transaction('rw', core.db.items, core.db.movements, core.db.operations, core.db.devices, core.db.meta, async () => {
    // 合并/规范化会移除重复冲正、重复扫码流水、随之变空的单据，以及被自然键归并移除的重复物料；
    // 本机必须同步清理这些残留，否则本地仍保留重复操作/流水/物料，并在下次合并时被反复规范化。
    // 调用方已持有写锁并保证 data 是“本机快照 ∪ 远端快照”经规范化后的完整结果，
    // 因此“本机存在但合并结果中不存在的流水/单据/物料 ID”就是应清理的残留。
    // 注意：同一条目内部的 R06 重复流水被去重后，条目仍存在于合并结果中（库存重算为 0），不会被删除。
    const mergedItemIds = new Set(data.items.map((i) => i.id));
    const mergedMovementIds = new Set(data.movements.map((m) => m.id));
    const mergedOperationIds = new Set(data.operations.map((o) => o.id));
    const localItemIds = (await core.db.items.toCollection().primaryKeys()) as string[];
    const localMovementIds = (await core.db.movements.toCollection().primaryKeys()) as string[];
    const localOperationIds = (await core.db.operations.toCollection().primaryKeys()) as string[];
    const staleItemIds = localItemIds.filter((id) => !mergedItemIds.has(id));
    const staleMovementIds = localMovementIds.filter((id) => !mergedMovementIds.has(id));
    const staleOperationIds = localOperationIds.filter((id) => !mergedOperationIds.has(id));
    if (data.items.length) await core.db.items.bulkPut(data.items);
    if (data.movements.length) await core.db.movements.bulkPut(data.movements);
    if (data.operations.length) await core.db.operations.bulkPut(data.operations);
    if (data.devices.length) await core.db.devices.bulkPut(data.devices);
    if (staleItemIds.length) await core.db.items.bulkDelete(staleItemIds);
    if (staleMovementIds.length) await core.db.movements.bulkDelete(staleMovementIds);
    if (staleOperationIds.length) await core.db.operations.bulkDelete(staleOperationIds);
    const aliases = normalizeAliasMap(data.itemAliases);
    if (Object.keys(aliases).length > 0) await core.db.meta.put({ key: STORAGE_KEYS.itemAliases, value: aliases });
    else await core.db.meta.delete(STORAGE_KEYS.itemAliases);
    const suppressed = Array.from(
      new Set(
        (Array.isArray(data.suppressedMovementIds) ? data.suppressedMovementIds : []).filter(
          (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200
        )
      )
    ).sort();
    if (suppressed.length > 0) {
      await core.db.meta.put({ key: STORAGE_KEYS.suppressedMovementIds, value: suppressed });
    } else {
      await core.db.meta.delete(STORAGE_KEYS.suppressedMovementIds);
    }
    for (const [key, source] of [
      [STORAGE_KEYS.suppressedItemIds, data.suppressedItemIds],
      [STORAGE_KEYS.suppressedOperationIds, data.suppressedOperationIds],
      [STORAGE_KEYS.sourceKeySuppressedMovementIds, data.sourceKeySuppressedMovementIds]
    ] as const) {
      const ids = normalizeIdList(source);
      if (ids.length > 0) await core.db.meta.put({ key, value: ids });
      else await core.db.meta.delete(key);
    }
    const historyCompaction = parseHistoryCompaction(data.historyCompaction);
    if (historyCompaction) {
      await core.db.meta.put({ key: STORAGE_KEYS.historyCompaction, value: historyCompaction });
    } else {
      await core.db.meta.delete(STORAGE_KEYS.historyCompaction);
    }
    const clock = await core.loadClock();
    for (const item of data.items) clock.observe(item.lww);
    await core.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
    if (serverConfigToSave) {
      await core.db.meta.put({ key: STORAGE_KEYS.serverStorage, value: serverConfigToSave });
    }
  });
  // 同步合并落库后同样通知其它标签页刷新（本标签页由同步上下文负责刷新与状态保存）。
  notifyOtherTabsDataChanged();
}

/**
 * 团队服务器模式专用：用服务器快照替换当前设备的本地缓存。
 * 保留本机设置、同步配置与团队服务器配置，并把当前设备登记到设备列表。
 */
export async function replaceLocalWithServerData(core: RepositoryCore, 
  data: SyncData,
  expected?: Pick<ServerStorageConfig, 'serverUrl' | 'token'>
): Promise<void> {
  await core.runExclusive(async () => {
    const current = await core.getServerStorageConfig();
    if (
      !current?.enabled ||
      (expected &&
        (current.serverUrl !== expected.serverUrl || current.token !== expected.token))
    ) {
      const error = Object.assign(new Error('团队服务器已退出或连接已变更，已取消本次操作'), {
        code: 'SYNC_ABORTED'
      });
      throw error;
    }
    const clock = await core.loadClock();
    const aliases = normalizeAliasMap(data.itemAliases);
    const suppressed = Array.from(
      new Set(
        (Array.isArray(data.suppressedMovementIds) ? data.suppressedMovementIds : []).filter(
          (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200
        )
      )
    ).sort();
    await core.db.transaction('rw', core.db.items, core.db.movements, core.db.operations, core.db.devices, core.db.meta, async () => {
      await core.db.items.clear();
      await core.db.movements.clear();
      await core.db.operations.clear();
      await core.db.devices.clear();
      if (data.items.length) await core.db.items.bulkPut(data.items);
      if (data.movements.length) await core.db.movements.bulkPut(data.movements);
      if (data.operations.length) await core.db.operations.bulkPut(data.operations);
      if (data.devices.length) await core.db.devices.bulkPut(data.devices);
      for (const item of data.items) clock.observe(item.lww);
      const settings = await core.ensureSettingsRecord();
      const now = new Date().toISOString();
      const localDevice = data.devices.find((device) => device.id === settings.deviceId);
      await core.db.devices.put({
        id: settings.deviceId,
        name: settings.deviceName,
        createdAt: localDevice?.createdAt ?? now,
        lastSeenAt: now
      });
      await core.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
      if (Object.keys(aliases).length > 0) await core.db.meta.put({ key: STORAGE_KEYS.itemAliases, value: aliases });
      else await core.db.meta.delete(STORAGE_KEYS.itemAliases);
      if (suppressed.length > 0) {
        await core.db.meta.put({ key: STORAGE_KEYS.suppressedMovementIds, value: suppressed });
      } else {
        await core.db.meta.delete(STORAGE_KEYS.suppressedMovementIds);
      }
      for (const [key, source] of [
        [STORAGE_KEYS.suppressedItemIds, data.suppressedItemIds],
        [STORAGE_KEYS.suppressedOperationIds, data.suppressedOperationIds],
        [STORAGE_KEYS.sourceKeySuppressedMovementIds, data.sourceKeySuppressedMovementIds]
      ] as const) {
        const ids = normalizeIdList(source);
        if (ids.length > 0) await core.db.meta.put({ key, value: ids });
        else await core.db.meta.delete(key);
      }
      const historyCompaction = parseHistoryCompaction(data.historyCompaction);
      if (historyCompaction) {
        await core.db.meta.put({ key: STORAGE_KEYS.historyCompaction, value: historyCompaction });
      } else {
        await core.db.meta.delete(STORAGE_KEYS.historyCompaction);
      }
    });
  });
  core.emitChange();
}
