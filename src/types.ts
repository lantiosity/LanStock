import type { GitProviderId } from '@shared/contracts';

export type MovementType = 'in' | 'out' | 'adjust';

export type InboundMethod = 'order' | 'scan' | 'lcsc' | 'manual' | 'import';
export type OutboundMethod = 'quick' | 'scan' | 'bom' | 'bulk';
export type OperationMethod = InboundMethod | OutboundMethod | 'count' | 'undo' | 'system';
export type MovementSource = InboundMethod | OutboundMethod | 'count' | 'system';

export type OperationKind = 'inbound' | 'outbound' | 'adjust' | 'reversal';

/** 物料图标偏好：auto 优先立创主图，builtin 使用内置类目图标。 */
export type IconMode = 'auto' | 'builtin';

export type ItemCategory =
  | '电阻'
  | '电容'
  | '电感'
  | '二极管'
  | '三极管'
  | '集成电路'
  | '连接器'
  | '传感器'
  | '电源'
  | '晶振'
  | '开发板'
  | '结构件'
  | '其他';

/**
 * 库存条目 = 物料 × 库位 × 批次。
 * stock 字段是由 movements 聚合得到的缓存；同步时以流水并集重新计算。
 */
export type NaturalKeyLifetime = {
  id: string;
  createdAt: string;
  deletedAt: string | null;
};

export type Item = {
  id: string;
  lcscCode: string;
  mpn: string;
  brand: string;
  pkg: string;
  category: string;
  description: string;
  params: Record<string, string>;
  datasheetUrl: string;
  productUrl: string;
  imageUrl: string;
  /** 缺省视为 auto：有立创主图时展示主图，否则展示内置类目图标。 */
  iconMode?: IconMode;
  supplier: string;
  location: string;
  batch: string;
  stock: number;
  minStock: number;
  unitCost: number;
  moq: number;
  notes: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  lww: string;
  isDemo?: boolean;
  /**
   * 自然键归并时记录各原始成员的生存区间，用于非传递重叠关系的稳定分群：
   * 只有两个归并组的全部成员两两重叠才可继续合并，避免旧归档成员在再次合并时被重新牵连。
   */
  naturalKeyHistory?: NaturalKeyLifetime[];
};

/** 库存流水：同步时按 id 取并集，永不修改（append-only）。 */
export type Movement = {
  id: string;
  operationId: string;
  itemId: string;
  itemLabel: string;
  itemMeta: {
    mpn: string;
    lcscCode: string;
    pkg: string;
    location: string;
    batch: string;
  };
  type: MovementType;
  delta: number;
  unitCost: number;
  /**
   * 仅 delta === 0 的“成本补全”调整流水使用：
   * 记录调整前的移动均价，撤销时用于恢复原成本。
   */
  costBefore?: number;
  /**
   * 盘点/盘点导入等“设置为绝对库存”的调整流水记录目标库存。
   * 合并重放时以该目标覆盖当时余额，因此离线两端盘点为同一数量不会相加为 6。
   */
  stockTarget?: number;
  project: string;
  createdAt: string;
  actor: string;
  note: string;
  source: MovementSource;
  sourceKey?: string;
  isReversal?: boolean;
  reversesOperationId?: string;
  /** 历史流水压缩生成的期初结转流水；仅用于排序/审计识别，仍可按普通 in/adjust 流水重放。 */
  isOpening?: boolean;
  isDemo?: boolean;
};

/** 业务单据：同步时按 id 取并集，撤销通过新增冲正单据表达，不修改原单。 */
export type Operation = {
  id: string;
  kind: OperationKind;
  method: OperationMethod;
  title: string;
  ref: string;
  project: string;
  actor: string;
  note: string;
  sourceFile?: string;
  createdAt: string;
  reversesOperationId?: string | null;
  isDemo?: boolean;
};

export type DeviceInfo = {
  id: string;
  name: string;
  lastSeenAt: string;
  createdAt: string;
};

export type SyncData = {
  schemaVersion: 1;
  generatedAt: string;
  items: Item[];
  movements: Movement[];
  operations: Operation[];
  devices: DeviceInfo[];
  /** 自然键归并的历史物料 ID → 当前主条目 ID；随快照传播，供旧设备与旧标签解析。 */
  itemAliases?: Record<string, string>;
  /** 因包装 sourceKey 去重而被移除的入库流水 ID；防止已撤销去重结果的旧快照复活旧流水。 */
  suppressedMovementIds?: string[];
  /** 已明确清除（如演示数据）的物料 ID；合并时永久过滤，避免旧快照将已清除条目复活。 */
  suppressedItemIds?: string[];
  /** 已明确清除（如演示数据）的单据 ID；合并时永久过滤，避免旧快照将已清除单据复活。 */
  suppressedOperationIds?: string[];
  /** 仅因包装 sourceKey 重复而去重的原入库流水 ID（从未计入库存），用于与期初结转抑制区分。 */
  sourceKeySuppressedMovementIds?: string[];
  /** 最近一次手动历史流水压缩（期初结转）的元数据；用于跨设备兼容合并与冲突检测。 */
  historyCompaction?: HistoryCompaction;
};

export type HistoryCompaction = {
  id: string;
  /** 早于该时间点的流水已结转；保留流水均不早于该时间（期初结转流水除外）。 */
  cutoffAt: string;
  compactedAt: string;
  openingOperationId: string;
  compactedMovementCount: number;
  openingMovementCount: number;
  /** 压缩链路（旧→新，末项为当前 id）；用于判断两次压缩是否来自同一演进链。 */
  lineage: string[];
};

export type SyncEnvelope =
  | {
      format: 'lanstock-sync';
      version: 1;
      encrypted: false;
      updatedAt: string;
      deviceId: string;
      data: SyncData;
    }
  | {
      format: 'lanstock-sync';
      version: 1;
      encrypted: true;
      updatedAt: string;
      deviceId: string;
      kdf: {
        name: 'PBKDF2';
        hash: 'SHA-256';
        iterations: number;
        salt: string;
      };
      cipher: {
        name: 'AES-GCM';
        iv: string;
        tagLength: 128;
      };
      payload: string;
    };

export type SyncTransportState = {
  exists: boolean;
  version: string | null;
  revision: string | null;
  rawText: string | null;
  envelope: SyncEnvelope | null;
};

export type AppSettings = {
  workspaceName: string;
  actorName: string;
  deviceId: string;
  deviceName: string;
  defaultLocation: string;
  defaultSupplier: string;
  defaultMinStock: number;
  onboardingDismissed: boolean;
};

export type SyncConfig = {
  provider: GitProviderId;
  token: string;
  /** GitHub App 授权：用于访问令牌到期前自动续期的刷新令牌（仅保存在本机） */
  refreshToken?: string;
  /** 访问令牌过期时间（Unix 毫秒）；手动令牌或未返回有效期时为空 */
  tokenExpiresAt?: number;
  /** 刷新令牌过期时间（Unix 毫秒） */
  refreshTokenExpiresAt?: number;
  /** 用户在本设备自定义的公开 Client ID；使用内置默认时为空（不保存内置值） */
  oauthClientId?: string;
  accountLogin: string;
  accountName: string;
  accountAvatarUrl: string;
  accountHtmlUrl: string;
  owner: string;
  repo: string;
  repoId: string;
  branch: string;
  repoUrl: string;
  encryption: boolean;
  passphrase: string;
  autoSync: boolean;
  createdAt: string;
  lastSyncAt: string | null;
  lastStatus: 'idle' | 'success' | 'error';
  lastMessage: string;
  lastError: string;
  lastRemoteVersion: string | null;
  lastRemoteRevision: string | null;
  lastSummary: string;
};

export type SyncLogEntry = {
  id: string;
  at: string;
  status: 'success' | 'error';
  direction: string;
  message: string;
  stats?: {
    itemsAdded: number;
    itemsUpdated: number;
    movementsAdded: number;
    operationsAdded: number;
    pulled: boolean;
    pushed: boolean;
  };
};

/** 团队服务器存储配置（仅保存在当前设备）。 */
export type ServerStorageConfig = {
  enabled: boolean;
  /** 团队服务器根地址，例如 https://inventory.example.com（无尾随斜杠） */
  serverUrl: string;
  /** 团队共享访问令牌 */
  token: string;
  /** 服务器状态接口返回的显示名称 */
  serverName: string;
  lastSyncAt: string | null;
  lastStatus: 'idle' | 'success' | 'error';
  lastError: string;
  lastRevision: string | null;
};

/* ------------------------------ 业务输入输出 ------------------------------ */

export type InboundInput = {
  lcscCode?: string;
  mpn: string;
  brand?: string;
  pkg?: string;
  category?: string;
  description?: string;
  params?: Record<string, string>;
  datasheetUrl?: string;
  productUrl?: string;
  imageUrl?: string;
  supplier?: string;
  location: string;
  batch?: string;
  qty: number;
  unitCost: number;
  minStock?: number;
  moq?: number;
  notes?: string;
  sourceKey?: string;
};

export type InboundResult = {
  item: Item;
  created: boolean;
  stockBefore: number;
  stockAfter: number;
};

export type PlannedAllocation = {
  itemId: string;
  qty: number;
  unitCost: number;
  location: string;
  batch: string;
  createdAt: string;
};

export type PlannedOutboundLine = {
  requirement: OutboundRequirement;
  matchedBy: 'lcsc' | 'mpn' | 'manual' | 'none' | 'single';
  allocations: PlannedAllocation[];
  available: number;
  fulfilled: number;
  shortage: number;
  status: 'full' | 'partial' | 'shortage' | 'unmatched';
};

export type OutboundRequirement = {
  id: string;
  lcscCode?: string;
  mpn?: string;
  label?: string;
  qty: number;
  preferredItemId?: string;
  note?: string;
};

export type OutboundPlan = {
  lines: PlannedOutboundLine[];
  totalRequested: number;
  totalFulfilled: number;
  totalShortage: number;
  totalCost: number;
  shortages: PlannedOutboundLine[];
};

export type OutboundResult = {
  operation: Operation;
  lines: PlannedOutboundLine[];
  totalCost: number;
};

export type QrParsed =
  | {
      kind: 'package';
      raw: string;
      lcscCode: string;
      mpn: string;
      qty: number;
      pdi: string;
      orderNo: string;
      extra: Record<string, string>;
    }
  | { kind: 'item-label'; raw: string; itemId: string }
  | { kind: 'product-code'; raw: string; lcscCode: string }
  | { kind: 'product-url'; raw: string; lcscCode: string }
  | { kind: 'unknown'; raw: string; hint: string };
