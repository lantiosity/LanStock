import type {
  AppSettings,
  DeviceInfo,
  HistoryCompaction,
  InboundInput,
  Item,
  Movement,
  Operation,
  OutboundRequirement,
  OutboundResult,
  ServerStorageConfig,
  SyncConfig,
  SyncData,
  SyncLogEntry
} from '@/types';
import type { ParsedInventoryRow } from '@/lib/parsers/inventory-import';
import type { LanStockDB } from './db';
import { getDb } from './db';
import { AsyncMutex, dataWriteMutex } from '@/lib/lock';
import type { ItemAliasMap } from '@/lib/sync/aliases';
import { RepositoryCore } from './repository/core';
import * as syncPersistence from './repository/sync';
import * as stockOperations from './repository/stock';
import { undoOperation as undoOperationImpl } from './repository/undo';
import * as itemManagement from './repository/items';
import { stocktakeRows as stocktakeRowsImpl } from './repository/stocktake';
import { upsertItemsMetadata as upsertItemsMetadataImpl } from './repository/metadata-import';
import { importRows as importRowsImpl } from './repository/imports';
import * as maintenance from './repository/maintenance';
import { compactHistory as compactHistoryImpl } from './repository/compaction';
import type {
  AdjustOptions,
  AdjustResult,
  BackupRestoreInput,
  CostBasisBatchResult,
  CostBasisUpdate,
  HistoryCompactionResult,
  ImportMode,
  ImportOptions,
  ImportSummary,
  InboundBatchResult,
  InboundOptions,
  InventoryRepositoryOptions,
  MetadataBatchUpdate,
  MetadataImportResult,
  OutboundOptions,
  StocktakeResult,
  UndoOptions,
  UndoResult,
  UpdateItemPatch
} from './repository/types';

export type {
  AdjustOptions,
  AdjustResult,
  BackupRestoreInput,
  CostBasisBatchResult,
  CostBasisUpdate,
  HistoryCompactionResult,
  ImportMode,
  ImportOptions,
  ImportSummary,
  InboundBatchResult,
  InboundOptions,
  InboundSkip,
  InventoryRepositoryOptions,
  MetadataBatchPatch,
  MetadataBatchUpdate,
  MetadataImportResult,
  OutboundOptions,
  StocktakeResult,
  SystemIdentityInput,
  SystemIdentityResolver,
  UndoOptions,
  UndoResult,
  UpdateItemPatch
} from './repository/types';

/**
 * 本地库存仓储门面。
 *
 * 公开方法保持不变，实际实现按业务域拆在 `./repository/*`：
 * - core：数据库、写锁、HLC、设置与同步连接配置；
 * - stock / undo：入库、出库、盘点调整、撤销冲正；
 * - items：资料编辑、后台补全合并、阶梯成本补全、归档恢复；
 * - stocktake / metadata-import / imports：盘点、资料与合并导入；
 * - sync：快照读取、合并落库、团队快照替换；
 * - backup / maintenance：备份校验、演示清理、清空与恢复。
 */
export class InventoryRepository {
  readonly db: LanStockDB;
  private readonly core: RepositoryCore;

  constructor(db: LanStockDB = getDb(), lock: AsyncMutex = dataWriteMutex, options: InventoryRepositoryOptions = {}) {
    this.core = new RepositoryCore(db, lock, options);
    this.db = db;
  }

  subscribe(listener: () => void): () => void {
    return this.core.subscribe(listener);
  }

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.core.runExclusive(fn);
  }

  /* ------------------------------ 设置与本地同步配置 ------------------------------ */

  init(): Promise<AppSettings> {
    return this.core.init();
  }

  getSettings(): Promise<AppSettings> {
    return this.core.getSettings();
  }

  updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    return this.core.updateSettings(patch);
  }

  getDeviceInfo(): Promise<DeviceInfo> {
    return this.core.getDeviceInfo();
  }

  getSyncConfig(): Promise<SyncConfig | null> {
    return this.core.getSyncConfig();
  }

  saveSyncConfig(config: SyncConfig | null): Promise<void> {
    return this.core.saveSyncConfig(config);
  }

  getSyncLogs(): Promise<SyncLogEntry[]> {
    return this.core.getSyncLogs();
  }

  appendSyncLog(entry: SyncLogEntry): Promise<void> {
    return this.core.appendSyncLog(entry);
  }

  clearSyncLogs(): Promise<void> {
    return this.core.clearSyncLogs();
  }

  getServerStorageConfig(): Promise<ServerStorageConfig | null> {
    return this.core.getServerStorageConfig();
  }

  saveServerStorageConfig(config: ServerStorageConfig | null): Promise<void> {
    return this.core.saveServerStorageConfig(config);
  }

  /* ------------------------------ 快照与同步落库 ------------------------------ */

  loadAll(): Promise<{ items: Item[]; movements: Movement[]; operations: Operation[]; devices: DeviceInfo[] }> {
    return syncPersistence.loadAll(this.core);
  }

  loadSyncData(): Promise<SyncData> {
    return syncPersistence.loadSyncData(this.core);
  }

  getItemAliases(): Promise<ItemAliasMap> {
    return syncPersistence.getItemAliases(this.core);
  }

  getHistoryCompaction(): Promise<HistoryCompaction | undefined> {
    return syncPersistence.getHistoryCompaction(this.core);
  }

  /** 同步引擎专用：调用方已持有 runExclusive 锁。 */
  applyMergedUnlocked(data: SyncData, serverConfigToSave?: ServerStorageConfig): Promise<void> {
    return syncPersistence.applyMergedUnlocked(this.core, data, serverConfigToSave);
  }

  replaceLocalWithServerData(
    data: SyncData,
    expected?: Pick<ServerStorageConfig, 'serverUrl' | 'token'>
  ): Promise<void> {
    return syncPersistence.replaceLocalWithServerData(this.core, data, expected);
  }

  /* ------------------------------ 库存流水 ------------------------------ */

  inbound(inputs: InboundInput[], opts: InboundOptions): Promise<InboundBatchResult> {
    return stockOperations.inbound(this.core, inputs, opts);
  }

  outbound(requirements: OutboundRequirement[], opts: OutboundOptions): Promise<OutboundResult> {
    return stockOperations.outbound(this.core, requirements, opts);
  }

  adjustStock(itemId: string, newStock: number, opts: AdjustOptions): Promise<AdjustResult> {
    return stockOperations.adjustStock(this.core, itemId, newStock, opts);
  }

  undoOperation(operationId: string, opts: UndoOptions): Promise<UndoResult> {
    return undoOperationImpl(this.core, operationId, opts);
  }

  /* ------------------------------ 物料资料与状态 ------------------------------ */

  updateItem(itemId: string, patch: UpdateItemPatch, opts: { createdAt?: string } = {}): Promise<Item> {
    return itemManagement.updateItem(this.core, itemId, patch, opts);
  }

  updateItemMetadataBatch(
    updates: MetadataBatchUpdate[],
    opts: { createdAt?: string } = {}
  ): Promise<{ updated: number; unchanged: number; items: Item[] }> {
    return itemManagement.updateItemMetadataBatch(this.core, updates, opts);
  }

  applyCostBasisUpdates(
    updates: CostBasisUpdate[],
    opts: { actor: string; note?: string; createdAt?: string }
  ): Promise<CostBasisBatchResult> {
    return itemManagement.applyCostBasisUpdates(this.core, updates, opts);
  }

  archiveItem(itemId: string): Promise<Item> {
    return itemManagement.archiveItem(this.core, itemId);
  }

  restoreItem(itemId: string): Promise<Item> {
    return itemManagement.restoreItem(this.core, itemId);
  }

  /* ------------------------------ 导入 ------------------------------ */

  stocktakeRows(rows: ParsedInventoryRow[], opts: ImportOptions): Promise<StocktakeResult> {
    return stocktakeRowsImpl(this.core, rows, opts);
  }

  upsertItemsMetadata(rows: ParsedInventoryRow[], opts: ImportOptions): Promise<MetadataImportResult> {
    return upsertItemsMetadataImpl(this.core, rows, opts);
  }

  importRows(rows: ParsedInventoryRow[], mode: ImportMode, opts: ImportOptions): Promise<ImportSummary> {
    return importRowsImpl(this.core, rows, mode, opts);
  }

  /* ------------------------------ 清理与备份 ------------------------------ */

  clearDemoData(): Promise<{ items: number; movements: number; operations: number }> {
    return maintenance.clearDemoData(this.core);
  }

  clearAllInventory(): Promise<void> {
    return maintenance.clearAllInventory(this.core);
  }

  /**
   * 手动将 cutoffAt 之前的流水压缩为期初结转。调用方应先导出完整备份；
   * 压缩与后续同步合并由历史压缩元数据与 suppressedMovementIds 共同保护。
   */
  compactHistory(options: {
    cutoffAt: string;
    actor?: string;
    now?: Date;
    /** 若提供，则压缩事务内重新读取的数据签名必须与导出备份时一致，否则取消压缩。 */
    expectedSnapshotSignature?: string;
  }): Promise<HistoryCompactionResult> {
    return compactHistoryImpl(this.core, options);
  }

  /**
   * 用完整备份替换本机库存、流水和单据。
   * 所有校验与规范化在清空现有数据前完成，任何校验失败都不会改动本机数据。
   */
  restoreBackup(backup: BackupRestoreInput): Promise<{ items: number; movements: number; operations: number }> {
    return maintenance.restoreBackup(this.core, backup);
  }
}

export function createRepository(
  db: LanStockDB = getDb(),
  lock: AsyncMutex = dataWriteMutex,
  options: InventoryRepositoryOptions = {}
): InventoryRepository {
  return new InventoryRepository(db, lock, options);
}

/** 前端默认单例；测试请使用 createRepository(createDb(uniqueName))。 */
export const repo = createRepository();
