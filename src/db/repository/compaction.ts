import type { HistoryCompaction, Item, Movement, Operation, SyncData } from '@/types';
import { normalizeAliasMap } from '@/lib/sync/aliases';
import { planHistoryCompaction } from '@/lib/sync/compaction';
import { syncDataContentSignature } from '@/lib/sync/engine';
import { STORAGE_KEYS } from '@/lib/constants';
import type { RepositoryCore } from './core';
import type { HistoryCompactionResult } from './types';

/** 从本地 meta / 同步快照中解析历史压缩元数据；字段不合法时视为不存在（备份校验会严格拒绝）。 */
export function parseHistoryCompaction(value: unknown): HistoryCompaction | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const cutoffAt = typeof raw.cutoffAt === 'string' ? raw.cutoffAt : '';
  const compactedAt = typeof raw.compactedAt === 'string' ? raw.compactedAt : '';
  const openingOperationId =
    typeof raw.openingOperationId === 'string' ? raw.openingOperationId.trim() : '';
  const compactedMovementCount = raw.compactedMovementCount;
  const openingMovementCount = raw.openingMovementCount;
  if (
    !id ||
    id.length > 200 ||
    !Number.isFinite(Date.parse(cutoffAt)) ||
    !Number.isFinite(Date.parse(compactedAt)) ||
    !openingOperationId ||
    openingOperationId.length > 200 ||
    typeof compactedMovementCount !== 'number' ||
    !Number.isSafeInteger(compactedMovementCount) ||
    compactedMovementCount < 0 ||
    typeof openingMovementCount !== 'number' ||
    !Number.isSafeInteger(openingMovementCount) ||
    openingMovementCount < 0 ||
    !Array.isArray(raw.lineage) ||
    raw.lineage.length === 0 ||
    raw.lineage.length > 100
  ) {
    return undefined;
  }
  const lineage: string[] = [];
  const seen = new Set<string>();
  for (const value of raw.lineage) {
    if (typeof value !== 'string' || !value || value.length > 200 || seen.has(value)) return undefined;
    seen.add(value);
    lineage.push(value);
  }
  if (lineage[lineage.length - 1] !== id) return undefined;
  return {
    id,
    cutoffAt: new Date(Date.parse(cutoffAt)).toISOString(),
    compactedAt: new Date(Date.parse(compactedAt)).toISOString(),
    openingOperationId,
    compactedMovementCount,
    openingMovementCount,
    lineage
  };
}

/**
 * 手动执行历史流水压缩（期初结转）：
 * 调用方应先导出完整备份；本方法在单次写事务内重放、生成期初余额并替换活动流水/单据。
 */
export async function compactHistory(
  core: RepositoryCore,
  options: { cutoffAt: string; actor?: string; now?: Date; expectedSnapshotSignature?: string }
): Promise<HistoryCompactionResult> {
  const result = await core.runExclusive(async () => {
    // 团队服务器模式以服务器快照为准，禁止在本机缓存上执行不可逆的流水压缩。
    await core.assertLocalDataMutationAllowed('压缩历史流水');
    const compacted = await core.db.transaction(
      'rw',
      core.db.items,
      core.db.movements,
      core.db.operations,
      core.db.devices,
      core.db.meta,
      async () => {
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
        const now = options.now ?? new Date();
        const suppressedMovementIds = Array.from(
          new Set(
            (Array.isArray(suppressedRow?.value) ? (suppressedRow.value as unknown[]) : []).filter(
              (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200
            )
          )
        ).sort();
        const snapshot: SyncData = {
          schemaVersion: 1,
          generatedAt: now.toISOString(),
          items: items as Item[],
          movements: movements as Movement[],
          operations: operations as Operation[],
          devices: devices as SyncData['devices'],
          itemAliases: normalizeAliasMap(aliasRow?.value),
          suppressedMovementIds,
          suppressedItemIds: Array.isArray(suppressedItemRow?.value)
            ? (suppressedItemRow.value as string[])
            : [],
          suppressedOperationIds: Array.isArray(suppressedOperationRow?.value)
            ? (suppressedOperationRow.value as string[])
            : [],
          sourceKeySuppressedMovementIds: Array.isArray(sourceKeyRow?.value)
            ? (sourceKeyRow.value as string[])
            : [],
          historyCompaction: parseHistoryCompaction(compactionRow?.value)
        };
        if (
          options.expectedSnapshotSignature !== undefined &&
          syncDataContentSignature(snapshot) !== options.expectedSnapshotSignature
        ) {
          throw new Error('备份生成后本机数据已发生变化，已取消历史流水压缩；请重新导出备份后再试');
        }
        const plan = planHistoryCompaction(snapshot, {
          cutoffAt: options.cutoffAt,
          actor: options.actor,
          now
        });
        await core.db.movements.clear();
        if (plan.data.movements.length) await core.db.movements.bulkPut(plan.data.movements);
        await core.db.operations.clear();
        if (plan.data.operations.length) await core.db.operations.bulkPut(plan.data.operations);
        const suppressed = plan.data.suppressedMovementIds ?? [];
        if (suppressed.length) {
          await core.db.meta.put({ key: STORAGE_KEYS.suppressedMovementIds, value: suppressed });
        } else {
          await core.db.meta.delete(STORAGE_KEYS.suppressedMovementIds);
        }
        if (plan.data.historyCompaction) {
          await core.db.meta.put({ key: STORAGE_KEYS.historyCompaction, value: plan.data.historyCompaction });
        } else {
          await core.db.meta.delete(STORAGE_KEYS.historyCompaction);
        }
        return {
          compaction: plan.compaction,
          compactedMovements: plan.summary.compactedMovements,
          retainedMovements: plan.summary.retainedMovements,
          openingMovements: plan.summary.openingMovements,
          removedOperations: plan.summary.removedOperations,
          suppressedMovementIds: plan.summary.suppressedMovementIds
        } satisfies HistoryCompactionResult;
      }
    );
    return compacted;
  });
  core.emitChange();
  return result;
}
