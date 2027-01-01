import type { HistoryCompaction, InboundMethod, Item, Movement, Operation, OutboundMethod } from '@/types';
import type { SystemIdentity } from '@/lib/system-identity';

/* 仓储公开的输入/输出类型；由 @/db/repository 统一再导出，外部引用路径保持不变。 */

export type InboundOptions = {
  method: InboundMethod;
  actor: string;
  title?: string;
  ref?: string;
  project?: string;
  note?: string;
  sourceFile?: string;
  createdAt?: string;
  isDemo?: boolean;
};

export type InboundSkip = {
  index: number;
  reason: 'duplicate' | 'invalid';
  message: string;
};

export type InboundBatchResult = {
  operation: Operation | null;
  results: Array<{ index: number; item: Item; created: boolean; stockBefore: number; stockAfter: number }>;
  skipped: InboundSkip[];
};

export type OutboundOptions = {
  method: OutboundMethod;
  actor: string;
  title?: string;
  ref?: string;
  project?: string;
  note?: string;
  allowPartial?: boolean;
  sourceFile?: string;
  createdAt?: string;
  isDemo?: boolean;
};

export type AdjustOptions = {
  actor: string;
  note?: string;
  title?: string;
  createdAt?: string;
  isDemo?: boolean;
};

export type AdjustResult = {
  operation: Operation;
  item: Item;
  delta: number;
};

export type UndoOptions = {
  actor: string;
  note?: string;
  createdAt?: string;
};

export type UndoResult = {
  operation: Operation;
  originalOperationId: string;
  reverseMovements: Movement[];
};

export type UpdateItemPatch = Partial<
  Pick<
    Item,
    | 'lcscCode'
    | 'mpn'
    | 'brand'
    | 'pkg'
    | 'category'
    | 'description'
    | 'params'
    | 'datasheetUrl'
    | 'productUrl'
    | 'imageUrl'
    | 'iconMode'
    | 'supplier'
    | 'location'
    | 'batch'
    | 'minStock'
    | 'moq'
    | 'notes'
  >
>;

/** 批量补全立创资料时允许更新的非标识元数据字段（不修改数量、单价、库位与批次）。 */
export type MetadataBatchPatch = Partial<
  Pick<
    Item,
    | 'brand'
    | 'pkg'
    | 'category'
    | 'description'
    | 'params'
    | 'datasheetUrl'
    | 'productUrl'
    | 'imageUrl'
    | 'supplier'
    | 'notes'
  >
>;

export type MetadataBatchUpdate = {
  itemId: string;
  patch: MetadataBatchPatch;
  /** 发起查询时条目的立创编号；写入前若已被用户修改，则丢弃过时补全结果。 */
  expectedLcscCode?: string;
  /**
   * 发起查询时各资料字段的值。写入前字段若已被用户修改则保留当前值，
   * 仅把查询后仍未被改动的字段写入，避免等待期间的编辑被旧响应覆盖。
   */
  base?: Partial<MetadataBatchPatch>;
};

export type CostBasisUpdate = {
  itemId: string;
  unitCost: number;
  /** 发起价格查询时条目的立创编号；写入前若已变更，则跳过期价格。 */
  expectedLcscCode?: string;
  /** 立创商品阶梯价；提供时按写入瞬间的实际库存数量重新选价。 */
  pricing?: {
    price: number;
    priceTiers: Array<{ start: number; end: number; price: number }>;
  };
};

export type CostBasisBatchResult = {
  updated: number;
  skipped: number;
  operation: Operation | null;
  movements: Movement[];
};

export type ImportMode = 'merge' | 'stocktake' | 'metadata';

export type ImportOptions = {
  actor: string;
  createdAt?: string;
  sourceFile?: string;
  note?: string;
  isDemo?: boolean;
};

export type ImportSummary = {
  operation: Operation | null;
  metadataOperation?: Operation | null;
  created: number;
  updated: number;
  adjusted: number;
  unchanged: number;
  skipped: number;
  messages: string[];
};

export type MetadataImportResult = {
  created: number;
  updated: number;
  unchanged: number;
  /** 零库存条目改价时生成的 delta:0 成本调整单；没有改价时为 null。 */
  operation?: Operation | null;
};

export type StocktakeResult = {
  operation: Operation | null;
  created: number;
  updated: number;
  adjusted: number;
  unchanged: number;
  /** 缺少库存数量的行（不会当作 0 覆盖库存）。 */
  skipped?: number;
  messages?: string[];
};

/** 备份恢复入口：运行时逐字段校验并规范化，禁止把未校验数据直接写入数据库。 */
export type BackupRestoreInput = {
  items: unknown;
  movements: unknown;
  operations: unknown;
  itemAliases?: unknown;
  suppressedMovementIds?: unknown;
  suppressedItemIds?: unknown;
  suppressedOperationIds?: unknown;
  sourceKeySuppressedMovementIds?: unknown;
  historyCompaction?: unknown;
};

export type HistoryCompactionResult = {
  compaction: HistoryCompaction;
  compactedMovements: number;
  retainedMovements: number;
  openingMovements: number;
  removedOperations: number;
  suppressedMovementIds: number;
};

export type SystemIdentityInput = Partial<Pick<SystemIdentity, 'deviceName' | 'username'>>;
export type SystemIdentityResolver = () => Promise<SystemIdentityInput>;

export interface InventoryRepositoryOptions {
  /** 仅测试注入；缺省使用 /api/system/identity 与平台回退。 */
  resolveSystemIdentity?: SystemIdentityResolver;
}
