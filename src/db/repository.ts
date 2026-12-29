import type {
  AppSettings,
  DeviceInfo,
  InboundInput,
  InboundMethod,
  Item,
  Movement,
  Operation,
  OutboundMethod,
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
import { HlcClock } from '@/lib/sync/hlc';
import { emptySyncData, mergeSyncData, stableStringify } from '@/lib/sync/merge';
import { applyStockCost } from '@/lib/cost';
import {
  cleanLine,
  cleanText,
  inferCategory,
  normCode,
  normMpn,
  roundCost
} from '@/lib/normalize';
import {
  findExistingItem,
  getReversedOperationIds,
  planOutbound,
  validateOutboundPlan
} from '@/lib/inventory';
import { shortCode, uid } from '@/lib/utils';
import { METHOD_LABELS, STORAGE_KEYS } from '@/lib/constants';
import { mergeCategory, normalizeCategory } from '@/lib/category';
import {
  detectSystemIdentity,
  guessDeviceName,
  sanitizeSystemIdentityText,
  type SystemIdentity
} from '@/lib/system-identity';

/* ------------------------------ 选项与返回类型 ------------------------------ */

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
};

export type CostBasisUpdate = {
  itemId: string;
  unitCost: number;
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
};

export type StocktakeResult = {
  operation: Operation | null;
  created: number;
  updated: number;
  adjusted: number;
  unchanged: number;
};

type InboundProcessed = {
  input: InboundInput;
  item: Item;
  created: boolean;
  stockBefore: number;
  stockAfter: number;
  movement: Movement;
  metadataChanged: boolean;
};

/* ------------------------------ 工具函数 ------------------------------ */

const META_KEYS = [
  'lcscCode', 'mpn', 'brand', 'pkg', 'category', 'description', 'params',
  'datasheetUrl', 'productUrl', 'imageUrl', 'iconMode', 'supplier', 'location', 'batch',
  'minStock', 'moq', 'notes'
] as const;

export type SystemIdentityInput = Partial<Pick<SystemIdentity, 'deviceName' | 'username'>>;
export type SystemIdentityResolver = () => Promise<SystemIdentityInput>;

export interface InventoryRepositoryOptions {
  /** 仅测试注入；缺省使用 /api/system/identity 与平台回退。 */
  resolveSystemIdentity?: SystemIdentityResolver;
}

const IDENTITY_DEFAULTS_VERSION = 1;
const LEGACY_DEVICE_NAMES = new Set(['Windows 电脑', 'Linux 电脑', 'Mac 电脑', '手机端', '我的设备']);
const LEGACY_ACTOR_NAMES = new Set(['我']);

function safeUrl(value: unknown): string {
  const s = cleanLine(value).replace(/^[<"']+|[>"']+$/g, '');
  if (!s) return '';
  return /^https?:\/\//i.test(s) ? s.slice(0, 1000) : '';
}

function safeNonNegInt(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(1_000_000_000, Math.round(n));
}

function clampText(value: unknown, max: number, multiline = false): string {
  const s = multiline ? cleanText(value) : cleanLine(value);
  return s.length > max ? s.slice(0, max) : s;
}

function cleanParams(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== 'object') return out;
  let count = 0;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = cleanLine(k).slice(0, 60);
    const val = cleanLine(v).slice(0, 240);
    if (key && val) out[key] = val;
    if (++count >= 60) break;
  }
  return out;
}

function metadataEquals(a: Item, b: Item): boolean {
  for (const key of META_KEYS) {
    if (stableStringify(a[key]) !== stableStringify(b[key])) return false;
  }
  return true;
}

function itemLabel(item: Pick<Item, 'mpn' | 'lcscCode'>): string {
  return `${item.mpn || item.lcscCode || '未命名物料'}${item.lcscCode ? ' · ' + item.lcscCode : ''}`;
}

function itemMeta(item: Item): Movement['itemMeta'] {
  return { mpn: item.mpn, lcscCode: item.lcscCode, pkg: item.pkg, location: item.location, batch: item.batch };
}

function parseIsoOrNow(createdAt?: string): { iso: string; ms: number } {
  if (createdAt) {
    const ms = new Date(createdAt).getTime();
    if (Number.isFinite(ms)) return { iso: new Date(ms).toISOString(), ms };
  }
  const ms = Date.now();
  return { iso: new Date(ms).toISOString(), ms };
}

function defaultSettings(identity: SystemIdentityInput = {}): AppSettings {
  return {
    workspaceName: '我的元件库',
    actorName: sanitizeSystemIdentityText(identity.username, 30) || '我',
    deviceId:
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
    deviceName: sanitizeSystemIdentityText(identity.deviceName, 40) || guessDeviceName(),
    defaultLocation: '默认库位',
    defaultSupplier: '立创商城',
    defaultMinStock: 10,
    onboardingDismissed: false
  };
}

/* ------------------------------ 仓储实现 ------------------------------ */

export class InventoryRepository {
  readonly db: LanStockDB;
  private lock: AsyncMutex;
  private readonly identityResolver: SystemIdentityResolver;
  private identityPromise: Promise<SystemIdentityInput> | null = null;
  private clock: HlcClock | null = null;
  private listeners = new Set<() => void>();

  constructor(db: LanStockDB = getDb(), lock: AsyncMutex = dataWriteMutex, options: InventoryRepositoryOptions = {}) {
    this.db = db;
    this.lock = lock;
    this.identityResolver = options.resolveSystemIdentity ?? detectSystemIdentity;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emitChange(): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {
        // 监听器异常不影响数据写入
      }
    }
  }

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.lock.run(fn);
  }

  private resolveSystemIdentity(): Promise<SystemIdentityInput> {
    if (!this.identityPromise) {
      this.identityPromise = Promise.resolve()
        .then(() => this.identityResolver())
        .catch(() => ({}));
    }
    return this.identityPromise;
  }

  private async ensureSettingsRecord(): Promise<AppSettings> {
    const [row, identityVersionRow] = await Promise.all([
      this.db.meta.get(STORAGE_KEYS.settings),
      this.db.meta.get(STORAGE_KEYS.identityDefaultsVersion)
    ]);
    const stored = row && row.value && typeof row.value === 'object' ? (row.value as Partial<AppSettings>) : {};
    const storedActorName = typeof stored.actorName === 'string' && stored.actorName.trim() ? stored.actorName : '';
    const storedDeviceName = typeof stored.deviceName === 'string' && stored.deviceName.trim() ? stored.deviceName : '';
    const identityApplied =
      typeof identityVersionRow?.value === 'number' && identityVersionRow.value >= IDENTITY_DEFAULTS_VERSION;
    const identity = identityApplied && storedActorName && storedDeviceName ? {} : await this.resolveSystemIdentity();
    const def = defaultSettings(identity);
    let actorName = storedActorName || def.actorName;
    let deviceName = storedDeviceName || def.deviceName;
    if (!identityApplied) {
      const detectedActor = sanitizeSystemIdentityText(identity.username, 30);
      const detectedDevice = sanitizeSystemIdentityText(identity.deviceName, 40);
      if ((!storedActorName || LEGACY_ACTOR_NAMES.has(storedActorName.trim())) && detectedActor) {
        actorName = detectedActor;
      }
      if ((!storedDeviceName || LEGACY_DEVICE_NAMES.has(storedDeviceName.trim())) && detectedDevice) {
        deviceName = detectedDevice;
      }
    }
    const merged: AppSettings = {
      workspaceName: typeof stored.workspaceName === 'string' && stored.workspaceName.trim() ? stored.workspaceName : def.workspaceName,
      actorName,
      deviceId: typeof stored.deviceId === 'string' && stored.deviceId ? stored.deviceId : def.deviceId,
      deviceName,
      defaultLocation: typeof stored.defaultLocation === 'string' && stored.defaultLocation.trim() ? stored.defaultLocation : def.defaultLocation,
      defaultSupplier: typeof stored.defaultSupplier === 'string' ? stored.defaultSupplier : def.defaultSupplier,
      defaultMinStock:
        Number.isFinite(Number(stored.defaultMinStock)) && Number(stored.defaultMinStock) >= 0
          ? Math.round(Number(stored.defaultMinStock))
          : def.defaultMinStock,
      onboardingDismissed: Boolean(stored.onboardingDismissed)
    };
    if (!row || merged.actorName !== storedActorName || merged.deviceName !== storedDeviceName) {
      await this.db.meta.put({ key: STORAGE_KEYS.settings, value: merged });
    }
    if (!identityApplied) {
      await this.db.meta.put({ key: STORAGE_KEYS.identityDefaultsVersion, value: IDENTITY_DEFAULTS_VERSION });
    }
    return merged;
  }

  async init(): Promise<AppSettings> {
    const settings = await this.ensureSettingsRecord();
    const now = new Date().toISOString();
    const existing = await this.db.devices.get(settings.deviceId);
    if (!existing) {
      await this.db.devices.put({ id: settings.deviceId, name: settings.deviceName, createdAt: now, lastSeenAt: now });
    } else if (existing.name !== settings.deviceName) {
      await this.db.devices.put({ ...existing, name: settings.deviceName });
    }
    return settings;
  }

  async getSettings(): Promise<AppSettings> {
    return this.ensureSettingsRecord();
  }

  async updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    const result = await this.runExclusive(async () => {
      const current = await this.ensureSettingsRecord();
      const next: AppSettings = {
        ...current,
        workspaceName: patch.workspaceName !== undefined ? clampText(patch.workspaceName, 40) || current.workspaceName : current.workspaceName,
        actorName: patch.actorName !== undefined ? clampText(patch.actorName, 30) || current.actorName : current.actorName,
        deviceName: patch.deviceName !== undefined ? clampText(patch.deviceName, 40) || current.deviceName : current.deviceName,
        defaultLocation: patch.defaultLocation !== undefined ? clampText(patch.defaultLocation, 40) || current.defaultLocation : current.defaultLocation,
        defaultSupplier: patch.defaultSupplier !== undefined ? clampText(patch.defaultSupplier, 60) : current.defaultSupplier,
        defaultMinStock:
          patch.defaultMinStock !== undefined ? safeNonNegInt(patch.defaultMinStock, current.defaultMinStock) : current.defaultMinStock,
        onboardingDismissed: patch.onboardingDismissed !== undefined ? Boolean(patch.onboardingDismissed) : current.onboardingDismissed
      };
      await this.db.meta.put({ key: STORAGE_KEYS.settings, value: next });
      if (next.deviceName !== current.deviceName) {
        const dev = await this.db.devices.get(next.deviceId);
        if (dev) await this.db.devices.put({ ...dev, name: next.deviceName });
      }
      return next;
    });
    this.emitChange();
    return result;
  }

  async getDeviceInfo(): Promise<DeviceInfo> {
    const s = await this.ensureSettingsRecord();
    const existing = await this.db.devices.get(s.deviceId);
    const now = new Date().toISOString();
    return {
      id: s.deviceId,
      name: s.deviceName,
      createdAt: existing?.createdAt ?? now,
      lastSeenAt: now
    };
  }

  private async loadClock(): Promise<HlcClock> {
    const settings = await this.ensureSettingsRecord();
    const row = await this.db.meta.get(STORAGE_KEYS.hlcLast);
    const last = row && typeof row.value === 'string' ? row.value : null;
    if (!this.clock || this.clock.deviceId !== settings.deviceId) {
      this.clock = new HlcClock(settings.deviceId, last);
    } else if (last) {
      this.clock.observe(last);
    }
    return this.clock;
  }

  /* ------------------------------ 同步配置与日志（仅本地） ------------------------------ */

  async getSyncConfig(): Promise<SyncConfig | null> {
    const row = await this.db.meta.get(STORAGE_KEYS.syncConfig);
    if (!row || !row.value || typeof row.value !== 'object') return null;
    return row.value as SyncConfig;
  }

  async saveSyncConfig(config: SyncConfig | null): Promise<void> {
    await this.runExclusive(async () => {
      if (config === null) await this.db.meta.delete(STORAGE_KEYS.syncConfig);
      else await this.db.meta.put({ key: STORAGE_KEYS.syncConfig, value: config });
    });
    this.emitChange();
  }

  async getSyncLogs(): Promise<SyncLogEntry[]> {
    const row = await this.db.meta.get(STORAGE_KEYS.syncLogs);
    return Array.isArray(row?.value) ? (row.value as SyncLogEntry[]) : [];
  }

  async appendSyncLog(entry: SyncLogEntry): Promise<void> {
    await this.runExclusive(async () => {
      const row = await this.db.meta.get(STORAGE_KEYS.syncLogs);
      const current = Array.isArray(row?.value) ? (row.value as SyncLogEntry[]) : [];
      await this.db.meta.put({ key: STORAGE_KEYS.syncLogs, value: [entry, ...current].slice(0, 30) });
    });
    this.emitChange();
  }

  async clearSyncLogs(): Promise<void> {
    await this.runExclusive(async () => {
      await this.db.meta.put({ key: STORAGE_KEYS.syncLogs, value: [] });
    });
    this.emitChange();
  }

  /* ------------------------------ 团队服务器存储配置（仅本地） ------------------------------ */

  async getServerStorageConfig(): Promise<ServerStorageConfig | null> {
    const row = await this.db.meta.get(STORAGE_KEYS.serverStorage);
    const value = row?.value;
    if (!value || typeof value !== 'object') return null;
    const config = value as Partial<ServerStorageConfig>;
    if (typeof config.enabled !== 'boolean' || typeof config.serverUrl !== 'string' || typeof config.token !== 'string') {
      return null;
    }
    return {
      enabled: config.enabled,
      serverUrl: config.serverUrl,
      token: config.token,
      serverName: typeof config.serverName === 'string' ? config.serverName : '团队库存服务器',
      lastSyncAt: typeof config.lastSyncAt === 'string' ? config.lastSyncAt : null,
      lastStatus: config.lastStatus === 'success' || config.lastStatus === 'error' ? config.lastStatus : 'idle',
      lastError: typeof config.lastError === 'string' ? config.lastError : '',
      lastRevision: typeof config.lastRevision === 'string' ? config.lastRevision : null
    };
  }

  async saveServerStorageConfig(config: ServerStorageConfig | null): Promise<void> {
    await this.runExclusive(async () => {
      if (config === null) await this.db.meta.delete(STORAGE_KEYS.serverStorage);
      else await this.db.meta.put({ key: STORAGE_KEYS.serverStorage, value: config });
    });
    this.emitChange();
  }

  /* ------------------------------ 读取与同步落库 ------------------------------ */

  async loadAll(): Promise<{ items: Item[]; movements: Movement[]; operations: Operation[]; devices: DeviceInfo[] }> {
    const [items, movements, operations, devices] = await Promise.all([
      this.db.items.toArray(),
      this.db.movements.toArray(),
      this.db.operations.toArray(),
      this.db.devices.toArray()
    ]);
    movements.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    operations.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    return { items, movements, operations, devices };
  }

  async loadSyncData(): Promise<SyncData> {
    const [items, movements, operations, devices] = await Promise.all([
      this.db.items.toArray(),
      this.db.movements.toArray(),
      this.db.operations.toArray(),
      this.db.devices.toArray()
    ]);
    const byId = <T extends { id: string }>(a: T, b: T) => a.id.localeCompare(b.id);
    return {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      items: items.sort(byId),
      movements: movements.sort(byId),
      operations: operations.sort(byId),
      devices: devices.sort(byId)
    };
  }

  /** 同步引擎专用：调用方已持有 runExclusive 锁。 */
  async applyMergedUnlocked(data: SyncData): Promise<void> {
    await this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.devices, this.db.meta, async () => {
      if (data.items.length) await this.db.items.bulkPut(data.items);
      if (data.movements.length) await this.db.movements.bulkPut(data.movements);
      if (data.operations.length) await this.db.operations.bulkPut(data.operations);
      if (data.devices.length) await this.db.devices.bulkPut(data.devices);
      const clock = await this.loadClock();
      for (const item of data.items) clock.observe(item.lww);
      await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
    });
  }

  /**
   * 团队服务器模式专用：用服务器快照替换当前设备的本地缓存。
   * 保留本机设置、同步配置与团队服务器配置，并把当前设备登记到设备列表。
   */
  async replaceLocalWithServerData(data: SyncData): Promise<void> {
    await this.runExclusive(async () => {
      const clock = await this.loadClock();
      await this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.devices, this.db.meta, async () => {
        await this.db.items.clear();
        await this.db.movements.clear();
        await this.db.operations.clear();
        await this.db.devices.clear();
        if (data.items.length) await this.db.items.bulkPut(data.items);
        if (data.movements.length) await this.db.movements.bulkPut(data.movements);
        if (data.operations.length) await this.db.operations.bulkPut(data.operations);
        if (data.devices.length) await this.db.devices.bulkPut(data.devices);
        for (const item of data.items) clock.observe(item.lww);
        const settings = await this.ensureSettingsRecord();
        const now = new Date().toISOString();
        const localDevice = data.devices.find((device) => device.id === settings.deviceId);
        await this.db.devices.put({
          id: settings.deviceId,
          name: settings.deviceName,
          createdAt: localDevice?.createdAt ?? now,
          lastSeenAt: now
        });
        await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
      });
    });
    this.emitChange();
  }

  /* ------------------------------ 入库 ------------------------------ */

  async inbound(inputs: InboundInput[], opts: InboundOptions): Promise<InboundBatchResult> {
    const result = await this.runExclusive(() => this.inboundUnlocked(inputs, opts));
    if (result.results.length > 0) this.emitChange();
    return result;
  }

  private async inboundUnlocked(inputs: InboundInput[], opts: InboundOptions): Promise<InboundBatchResult> {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      return { operation: null, results: [], skipped: [] };
    }
    const clock = await this.loadClock();
    const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
    const actor = clampText(opts.actor, 30) || '我';

    return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.meta, async () => {
      const allItems = await this.db.items.toArray();
      const workingItems = [...allItems];
      const allMovements = await this.db.movements.toArray();
      const allOperations = await this.db.operations.toArray();
      const opMap = new Map(allOperations.map((o) => [o.id, o]));
      const reversed = getReversedOperationIds(allOperations);
      const activeSourceKeys = new Set<string>();
      for (const m of allMovements) {
        if (!m.sourceKey || m.type !== 'in') continue;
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
        let metadataChanged = false;
        let stockBefore = 0;

        if (existing) {
          stockBefore = existing.stock;
          const desc = existing.description || clampText(rawInput.description, 500);
          const nextMpn = existing.mpn || mpn;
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
            ...(opts.isDemo ? { isDemo: true } : {})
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
          ...(opts.isDemo ? { isDemo: true } : {})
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
        ...(opts.isDemo ? { isDemo: true } : {})
      };
      const newMovements = processed.map((p) => ({ ...p.movement, operationId }));
      const touchedItems = Array.from(new Map(processed.map((p) => [p.item.id, p.item])).values());
      await this.db.items.bulkPut(touchedItems);
      await this.db.movements.bulkAdd(newMovements);
      await this.db.operations.add(operation);
      if (clockTouched) {
        await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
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
    });
  }

  /* ------------------------------ 出库 ------------------------------ */

  async outbound(requirements: OutboundRequirement[], opts: OutboundOptions): Promise<OutboundResult> {
    const result = await this.runExclusive(async () => {
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, async () => {
        const items = await this.db.items.toArray();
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
          ...(opts.isDemo ? { isDemo: true } : {})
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
              ...(opts.isDemo ? { isDemo: true } : {})
            });
          }
        }
        if (newMovements.length === 0) throw new Error('没有可出库的明细');
        await this.db.items.bulkPut(Array.from(touched.values()));
        await this.db.movements.bulkAdd(newMovements);
        await this.db.operations.add(operation);
        return { operation, lines: plan.lines, totalCost: plan.totalCost };
      });
    });
    this.emitChange();
    return result;
  }

  /* ------------------------------ 盘点调整 ------------------------------ */

  async adjustStock(itemId: string, newStock: number, opts: AdjustOptions): Promise<AdjustResult> {
    if (!Number.isFinite(newStock) || !Number.isInteger(newStock) || newStock < 0) {
      throw new Error('盘点数量必须为非负整数');
    }
    const result = await this.runExclusive(async () => {
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, async () => {
        const current = await this.db.items.get(itemId);
        if (!current) throw new Error('库存条目不存在');
        if (current.deletedAt) throw new Error('已归档的物料不能调整库存，请先恢复');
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
          ...(opts.isDemo ? { isDemo: true } : {})
        };
        const movement: Movement = {
          id: uid('mv'),
          operationId: opId,
          itemId,
          itemLabel: itemLabel(current),
          itemMeta: itemMeta(current),
          type: 'adjust',
          delta,
          unitCost: current.unitCost,
          project: '',
          createdAt: nowIso,
          actor,
          note: clampText(opts.note, 500, true) || `盘点：${current.stock} → ${newStock}`,
          source: 'count',
          ...(opts.isDemo ? { isDemo: true } : {})
        };
        await this.db.items.put(updated);
        await this.db.movements.add(movement);
        await this.db.operations.add(operation);
        return { operation, item: updated, delta };
      });
    });
    this.emitChange();
    return result;
  }

  /* ------------------------------ 编辑、归档、恢复 ------------------------------ */

  async updateItem(itemId: string, patch: UpdateItemPatch, opts: { createdAt?: string } = {}): Promise<Item> {
    const result = await this.runExclusive(async () => {
      const clock = await this.loadClock();
      const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
      return this.db.transaction('rw', this.db.items, this.db.meta, async () => {
        const existing = await this.db.items.get(itemId);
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

        const others = (await this.db.items.toArray()).filter((i) => i.id !== itemId);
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
        await this.db.items.put(updated);
        await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        return updated;
      });
    });
    this.emitChange();
    return result;
  }

  /**
   * 批量补全物料元数据（立创信息补全专用）：
   * 仅更新描述性字段与参数，不修改标识字段、库位、批次、库存数量或单价；
   * 全部变更在同一事务内落库并只触发一次刷新 / 自动同步。
   */
  async updateItemMetadataBatch(
    updates: MetadataBatchUpdate[],
    opts: { createdAt?: string } = {}
  ): Promise<{ updated: number; unchanged: number; items: Item[] }> {
    if (updates.length === 0) return { updated: 0, unchanged: 0, items: [] };
    const result = await this.runExclusive(async () => {
      const clock = await this.loadClock();
      const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
      return this.db.transaction('rw', this.db.items, this.db.meta, async () => {
        const all = await this.db.items.toArray();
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
          const patch = update.patch;
          const candidate: Item = { ...existing };
          if (patch.brand !== undefined) candidate.brand = clampText(patch.brand, 80);
          if (patch.pkg !== undefined) candidate.pkg = clampText(patch.pkg, 80);
          if (patch.category !== undefined) candidate.category = normalizeCategory(patch.category);
          if (patch.description !== undefined) candidate.description = clampText(patch.description, 500);
          if (patch.params !== undefined) candidate.params = cleanParams(patch.params);
          if (patch.datasheetUrl !== undefined) {
            if (cleanLine(patch.datasheetUrl) && !safeUrl(patch.datasheetUrl)) {
              throw new Error('数据手册链接需以 http:// 或 https:// 开头');
            }
            candidate.datasheetUrl = safeUrl(patch.datasheetUrl);
          }
          if (patch.productUrl !== undefined) {
            if (cleanLine(patch.productUrl) && !safeUrl(patch.productUrl)) {
              throw new Error('商品链接需以 http:// 或 https:// 开头');
            }
            candidate.productUrl = safeUrl(patch.productUrl);
          }
          if (patch.imageUrl !== undefined) {
            if (cleanLine(patch.imageUrl) && !safeUrl(patch.imageUrl)) {
              throw new Error('图片链接需以 http:// 或 https:// 开头');
            }
            candidate.imageUrl = safeUrl(patch.imageUrl);
          }
          if (patch.supplier !== undefined) candidate.supplier = clampText(patch.supplier, 60);
          if (patch.notes !== undefined) candidate.notes = clampText(patch.notes, 2000, true);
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
        if (touched.size > 0) await this.db.items.bulkPut(Array.from(touched.values()));
        if (clockTouched) {
          await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        }
        return { updated, unchanged, items: Array.from(touched.values()) };
      });
    });
    if (result.updated > 0) this.emitChange();
    return result;
  }

  /**
   * 按立创阶梯价补全“零价格”物料的移动均价。
   * - 已有非 0 单价（含并发后变为非 0）的条目一律跳过，不覆盖；
   * - 以 delta = 0 的成本调整流水记录，不改变库存数量；同步时由流水重放得到一致成本；
   * - 同一批变更汇总为一张可撤销的调整单，撤销后恢复补全前成本。
   */
  async applyCostBasisUpdates(
    updates: CostBasisUpdate[],
    opts: { actor: string; note?: string; createdAt?: string }
  ): Promise<CostBasisBatchResult> {
    if (updates.length === 0) return { updated: 0, skipped: 0, operation: null, movements: [] };
    const result = await this.runExclusive(async () => {
      const { iso: nowIso } = parseIsoOrNow(opts.createdAt);
      const actor = clampText(opts.actor, 30) || '我';
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, async () => {
        const all = await this.db.items.toArray();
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
          const rounded = Number.isFinite(update.unitCost) ? roundCost(update.unitCost) : 0;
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
          await this.db.items.bulkPut(Array.from(touched.values()));
          await this.db.movements.bulkAdd(movements);
          await this.db.operations.add(operation);
        }
        return { updated: movements.length, skipped, operation, movements };
      });
    });
    if (result.updated > 0) this.emitChange();
    return result;
  }

  async archiveItem(itemId: string): Promise<Item> {
    const result = await this.runExclusive(async () => {
      const clock = await this.loadClock();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      return this.db.transaction('rw', this.db.items, this.db.meta, async () => {
        const existing = await this.db.items.get(itemId);
        if (!existing) throw new Error('库存条目不存在');
        if (existing.deletedAt) return existing;
        if (existing.stock !== 0) throw new Error('仍有库存，无法归档。请先出库或盘点调整为 0');
        const updated: Item = { ...existing, deletedAt: nowIso, updatedAt: nowIso, lww: clock.tick(nowMs) };
        await this.db.items.put(updated);
        await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        return updated;
      });
    });
    this.emitChange();
    return result;
  }

  async restoreItem(itemId: string): Promise<Item> {
    const result = await this.runExclusive(async () => {
      const clock = await this.loadClock();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      return this.db.transaction('rw', this.db.items, this.db.meta, async () => {
        const existing = await this.db.items.get(itemId);
        if (!existing) throw new Error('库存条目不存在');
        if (!existing.deletedAt) return existing;
        const others = (await this.db.items.toArray()).filter((i) => i.id !== itemId && !i.deletedAt);
        const collision = findExistingItem(others, {
          lcscCode: existing.lcscCode,
          mpn: existing.mpn,
          location: existing.location,
          batch: existing.batch
        });
        if (collision) throw new Error('恢复失败：已存在相同物料、库位与批次的有效库存条目，请先调整库位或删除重复项');
        const updated: Item = { ...existing, deletedAt: null, updatedAt: nowIso, lww: clock.tick(nowMs) };
        await this.db.items.put(updated);
        await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        return updated;
      });
    });
    this.emitChange();
    return result;
  }

  /* ------------------------------ 撤销冲正 ------------------------------ */

  /**
   * 冲正一张单据：不修改原单据，而是追加一张相反方向的冲正单。
   * - 冲正入库单：需要对应库存仍足够扣回，否则拒绝并说明。
   * - 冲正出库单/盘点单：按原成本加回库存，成本按移动加权平均重新计算。
   * - 冲正单本身不可再次撤销；每张单据最多撤销一次。
   */
  async undoOperation(operationId: string, opts: UndoOptions): Promise<UndoResult> {
    const result = await this.runExclusive(async () => {
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, async () => {
        const original = await this.db.operations.get(operationId);
        if (!original) throw new Error('原单据不存在');
        if (original.kind === 'reversal') throw new Error('冲正单不能再次撤销');
        const operations = await this.db.operations.toArray();
        if (operations.some((o) => o.reversesOperationId === operationId)) {
          throw new Error('该单据已撤销，请勿重复操作');
        }
        const origMovements = (await this.db.movements.where('operationId').equals(operationId).toArray()).sort(
          (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
        );
        if (origMovements.length === 0) throw new Error('原单据没有库存流水，无法撤销');

        const allItems = await this.db.items.toArray();
        const originalItems = new Map(allItems.map((i) => [i.id, i]));
        const working = new Map<string, Item>();
        for (const m of origMovements) {
          if (working.has(m.itemId)) continue;
          const item = originalItems.get(m.itemId);
          if (!item) throw new Error('无法撤销：原单据关联的库存条目已不存在');
          if (item.deletedAt) throw new Error(`无法撤销：物料 ${itemLabel(item)} 已归档，请先恢复后再撤销`);
          working.set(m.itemId, { ...item });
        }

        const { iso: nowIso } = parseIsoOrNow(opts.createdAt);
        const actor = clampText(opts.actor, 30) || '我';
        const newOpId = uid('op');
        const reverseMovements: Movement[] = [];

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
              id: uid('mv'),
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
          if (current.stock + revDelta < 0) {
            throw new Error(
              `无法撤销：“${itemLabel(current)}”剩余库存不足（需扣回 ${-revDelta}，当前仅 ${current.stock}）。请先处理已消耗的库存或调整后再试`
            );
          }
          const sc = applyStockCost(current.stock, current.unitCost, revDelta, m.unitCost);
          const updated: Item = { ...current, stock: sc.stock, unitCost: sc.unitCost };
          working.set(m.itemId, updated);
          reverseMovements.push({
            id: uid('mv'),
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

        await this.db.items.bulkPut(Array.from(working.values()));
        await this.db.movements.bulkAdd(reverseMovements);
        await this.db.operations.add(operation);
        return { operation, originalOperationId: original.id, reverseMovements };
      });
    });
    this.emitChange();
    return result;
  }

  /* ------------------------------ 盘点导入 / 元数据导入 ------------------------------ */

  /**
   * 盘点导入：已有条目按文件数量调整库存（差额写入调整流水），新条目直接建立并按文件数量入库。
   * 所有变化汇总为一张可撤销的调整/入库单；元数据按文件中的非空字段更新。
   */
  async stocktakeRows(rows: ParsedInventoryRow[], opts: ImportOptions): Promise<StocktakeResult> {
    const settings = await this.getSettings();
    const result = await this.runExclusive(async () => {
      const clock = await this.loadClock();
      const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
      const actor = clampText(opts.actor, 30) || '我';
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.meta, async () => {
        const workingItems = await this.db.items.toArray();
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

        for (const row of rows) {
          const code = normCode(row.lcscCode);
          const mpn = normMpn(row.mpn);
          if (!code && !mpn) {
            unchanged++;
            continue;
          }
          const existing = findExistingItem(workingItems, {
            lcscCode: code,
            mpn,
            location: row.location,
            batch: row.batch
          });
          if (existing) {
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
            if (row.minStock > 0 && candidate.minStock !== Math.round(row.minStock)) {
              candidate.minStock = Math.round(row.minStock);
              metaChanged = true;
            }
            if (row.moq > 0 && candidate.moq !== Math.round(row.moq)) {
              candidate.moq = Math.round(row.moq);
              metaChanged = true;
            }
            const delta = row.qty - existing.stock;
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
                unitCost: existing.unitCost,
                project: '',
                createdAt: nowIso,
                actor,
                note: `盘点导入：${existing.stock} → ${row.qty}`,
                source: 'import',
                ...(opts.isDemo ? { isDemo: true } : {})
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
            const initialMinStock = row.minStock > 0 ? Math.round(row.minStock) : safeNonNegInt(settings.defaultMinStock, 0);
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
              stock: row.qty,
              minStock: initialMinStock,
              unitCost: roundCost(Math.max(0, row.unitCost)),
              moq: safeNonNegInt(row.moq, 0),
              notes: clampText(row.notes, 2000, true),
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: null,
              lww: tick(),
              ...(opts.isDemo ? { isDemo: true } : {})
            };
            workingItems.push(item);
            touched.set(item.id, item);
            if (row.qty > 0) {
              adjusted++;
              movements.push({
                id: uid('mv'),
                operationId: opId,
                itemId: item.id,
                itemLabel: itemLabel(item),
                itemMeta: itemMeta(item),
                type: 'in',
                delta: row.qty,
                unitCost: item.unitCost,
                project: '',
                createdAt: nowIso,
                actor,
                note: '盘点导入：新增物料',
                source: 'import',
                ...(opts.isDemo ? { isDemo: true } : {})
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
            ...(opts.isDemo ? { isDemo: true } : {})
          };
        }
        if (touched.size > 0) await this.db.items.bulkPut(Array.from(touched.values()));
        if (movements.length > 0) await this.db.movements.bulkAdd(movements);
        if (operation) await this.db.operations.add(operation);
        if (clockTouched) await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        return { operation, created, updated, adjusted, unchanged };
      });
    });
    if (result.created > 0 || result.updated > 0 || result.adjusted > 0) this.emitChange();
    return result;
  }

  /**
   * 仅导入/更新物料信息，不产生库存流水。已有条目只覆盖文件中非空的字段；
   * 数量为 0 的零库存条目不创建流水。
   */
  async upsertItemsMetadata(rows: ParsedInventoryRow[], opts: ImportOptions): Promise<MetadataImportResult> {
    const settings = await this.getSettings();
    const result = await this.runExclusive(async () => {
      const clock = await this.loadClock();
      const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
      return this.db.transaction('rw', this.db.items, this.db.meta, async () => {
        const workingItems = await this.db.items.toArray();
        const touched = new Map<string, Item>();
        let created = 0;
        let updated = 0;
        let unchanged = 0;
        let clockTouched = false;
        const tick = (): string => {
          clockTouched = true;
          return clock.tick(nowMs);
        };

        for (const row of rows) {
          const code = normCode(row.lcscCode);
          const mpn = normMpn(row.mpn);
          if (!code && !mpn) {
            unchanged++;
            continue;
          }
          const existing = findExistingItem(workingItems, {
            lcscCode: code,
            mpn,
            location: row.location,
            batch: row.batch
          });
          if (existing) {
            const candidate: Item = { ...existing };
            let changed = false;
            if (code && candidate.lcscCode !== code) {
              candidate.lcscCode = code;
              changed = true;
            }
            if (mpn && candidate.mpn !== mpn) {
              candidate.mpn = mpn;
              changed = true;
            }
            const assign = (key: 'brand' | 'pkg' | 'description' | 'supplier' | 'notes', value: string, max: number) => {
              const v = clampText(value, max, key === 'notes');
              if (v && candidate[key] !== v) {
                candidate[key] = v;
                changed = true;
              }
            };
            assign('brand', row.brand, 80);
            assign('pkg', row.pkg, 80);
            const nextCategory = mergeCategory(candidate.category, row.category);
            if (nextCategory && candidate.category !== nextCategory) {
              candidate.category = nextCategory;
              changed = true;
            }
            assign('description', row.description, 500);
            assign('supplier', row.supplier, 60);
            assign('notes', row.notes, 2000);
            const ds = safeUrl(row.datasheetUrl);
            if (ds && candidate.datasheetUrl !== ds) {
              candidate.datasheetUrl = ds;
              changed = true;
            }
            const pu = safeUrl(row.productUrl);
            if (pu && candidate.productUrl !== pu) {
              candidate.productUrl = pu;
              changed = true;
            }
            const img = safeUrl(row.imageUrl);
            if (img && candidate.imageUrl !== img) {
              candidate.imageUrl = img;
              changed = true;
            }
            const incomingParams = cleanParams(row.params);
            const mergedParams = { ...incomingParams, ...(candidate.params ?? {}) };
            if (
              Object.keys(incomingParams).length > 0 &&
              stableStringify(candidate.params ?? {}) !== stableStringify(mergedParams)
            ) {
              candidate.params = mergedParams;
              changed = true;
            }
            if (!candidate.category) {
              candidate.category = inferCategory({ description: candidate.description, mpn: candidate.mpn, pkg: candidate.pkg });
              changed = true;
            }
            if (candidate.mpn === '' && candidate.lcscCode) {
              candidate.mpn = candidate.lcscCode;
              changed = true;
            }
            if (row.minStock > 0 && candidate.minStock !== Math.round(row.minStock)) {
              candidate.minStock = Math.round(row.minStock);
              changed = true;
            }
            if (row.moq > 0 && candidate.moq !== Math.round(row.moq)) {
              candidate.moq = Math.round(row.moq);
              changed = true;
            }
            if (candidate.stock === 0 && row.unitCost > 0 && candidate.unitCost !== roundCost(row.unitCost)) {
              candidate.unitCost = roundCost(row.unitCost);
              changed = true;
            }
            if (!changed) {
              unchanged++;
              continue;
            }
            const next: Item = { ...candidate, lww: tick(), updatedAt: nowIso };
            updated++;
            touched.set(next.id, next);
            const idx = workingItems.findIndex((i) => i.id === next.id);
            if (idx >= 0) workingItems[idx] = next;
          } else {
            created++;
            const initialMpn = mpn || code;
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
              stock: 0,
              minStock: row.minStock > 0 ? Math.round(row.minStock) : safeNonNegInt(settings.defaultMinStock, 0),
              unitCost: roundCost(Math.max(0, row.unitCost)),
              moq: safeNonNegInt(row.moq, 0),
              notes: clampText(row.notes, 2000, true),
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: null,
              lww: tick(),
              ...(opts.isDemo ? { isDemo: true } : {})
            };
            workingItems.push(item);
            touched.set(item.id, item);
          }
        }
        if (touched.size > 0) await this.db.items.bulkPut(Array.from(touched.values()));
        if (clockTouched) await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        return { created, updated, unchanged };
      });
    });
    if (result.created > 0 || result.updated > 0) this.emitChange();
    return result;
  }

  async importRows(rows: ParsedInventoryRow[], mode: ImportMode, opts: ImportOptions): Promise<ImportSummary> {
    if (mode === 'stocktake') {
      const res = await this.stocktakeRows(rows, opts);
      return { ...res, metadataOperation: null, skipped: 0, messages: [] };
    }
    if (mode === 'metadata') {
      const meta = await this.upsertItemsMetadata(rows, opts);
      return { operation: null, metadataOperation: null, ...meta, adjusted: 0, skipped: 0, messages: [] };
    }
    const settings = await this.getSettings();
    const summary: ImportSummary = {
      operation: null,
      metadataOperation: null,
      created: 0,
      updated: 0,
      adjusted: 0,
      unchanged: 0,
      skipped: 0,
      messages: []
    };
    const stockRows = rows.filter((r) => r.qty > 0);
    const metaRows = rows.filter((r) => r.qty === 0);
    if (stockRows.length > 0) {
      const inputs: InboundInput[] = stockRows.map((r) => ({
        lcscCode: r.lcscCode,
        mpn: r.mpn || r.lcscCode,
        brand: r.brand,
        pkg: r.pkg,
        category: r.category,
        description: r.description,
        params: r.params,
        datasheetUrl: r.datasheetUrl,
        productUrl: r.productUrl,
        imageUrl: r.imageUrl,
        supplier: r.supplier,
        location: r.location,
        batch: r.batch,
        qty: r.qty,
        unitCost: r.unitCost,
        minStock: r.minStock > 0 ? r.minStock : safeNonNegInt(settings.defaultMinStock, 0),
        moq: r.moq,
        notes: r.notes
      }));
      const res = await this.inbound(inputs, {
        method: 'import',
        actor: opts.actor,
        title: `数据导入 · 合并入库${opts.sourceFile ? ' · ' + opts.sourceFile : ''}`,
        ref: opts.sourceFile || '',
        note: opts.note || '从表格合并入库',
        sourceFile: opts.sourceFile,
        createdAt: opts.createdAt,
        isDemo: opts.isDemo
      });
      summary.operation = res.operation;
      summary.created = res.results.filter((r) => r.created).length;
      summary.updated = res.results.filter((r) => !r.created).length;
      summary.adjusted = res.results.length;
      summary.skipped += res.skipped.length;
      for (const s of res.skipped) summary.messages.push(s.message);
    }
    if (metaRows.length > 0) {
      const meta = await this.upsertItemsMetadata(metaRows, opts);
      summary.created += meta.created;
      summary.updated += meta.updated;
      summary.unchanged += meta.unchanged;
    }
    return summary;
  }

  /* ------------------------------ 清理与备份恢复 ------------------------------ */

  private async assertLocalDataMutationAllowed(action: string): Promise<void> {
    const config = await this.getServerStorageConfig();
    if (config?.enabled) {
      throw new Error(
        `已启用团队服务器存储，不能在本机${action}。请先在「团队服务器」页退出服务器模式，或使用「从服务器重新载入本机缓存」。`
      );
    }
  }

  async clearDemoData(): Promise<{ items: number; movements: number; operations: number }> {
    await this.assertLocalDataMutationAllowed('清除演示数据');
    const result = await this.runExclusive(async () => {
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, async () => {
        const demoItems = (await this.db.items.toArray()).filter((i) => i.isDemo).map((i) => i.id);
        const demoMovements = (await this.db.movements.toArray()).filter((m) => m.isDemo).map((m) => m.id);
        const demoOperations = (await this.db.operations.toArray()).filter((o) => o.isDemo).map((o) => o.id);
        if (demoItems.length) await this.db.items.bulkDelete(demoItems);
        if (demoMovements.length) await this.db.movements.bulkDelete(demoMovements);
        if (demoOperations.length) await this.db.operations.bulkDelete(demoOperations);
        return { items: demoItems.length, movements: demoMovements.length, operations: demoOperations.length };
      });
    });
    if (result.items || result.movements || result.operations) this.emitChange();
    return result;
  }

  /** 清空本机的库存、流水、单据与设备记录；保留设置与同步绑定。注意：已同步到云端的记录会在下次同步时被拉回。 */
  async clearAllInventory(): Promise<void> {
    await this.assertLocalDataMutationAllowed('清空库存数据');
    await this.runExclusive(async () => {
      await this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.devices, async () => {
        await this.db.items.clear();
        await this.db.movements.clear();
        await this.db.operations.clear();
        await this.db.devices.clear();
      });
      const s = await this.ensureSettingsRecord();
      const now = new Date().toISOString();
      await this.db.devices.put({ id: s.deviceId, name: s.deviceName, createdAt: now, lastSeenAt: now });
    });
    this.emitChange();
  }

  /** 用完整备份替换本机库存、流水和单据；会校验数据并通过流水重算库存与成本。 */
  async restoreBackup(backup: { items: Item[]; movements: Movement[]; operations: Operation[] }): Promise<{
    items: number;
    movements: number;
    operations: number;
  }> {
    await this.assertLocalDataMutationAllowed('恢复备份');
    if (!Array.isArray(backup.items) || !Array.isArray(backup.movements) || !Array.isArray(backup.operations)) {
      throw new Error('备份文件缺少 items / movements / operations 数据');
    }
    for (const item of backup.items) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || (!item.mpn && !item.lcscCode)) {
        throw new Error('备份文件中包含无效的物料记录，已取消恢复');
      }
    }
    for (const m of backup.movements) {
      if (
        !m || typeof m !== 'object' || typeof m.id !== 'string' || typeof m.itemId !== 'string' ||
        typeof m.operationId !== 'string' || !Number.isFinite(m.delta)
      ) {
        throw new Error('备份文件中包含无效的流水记录，已取消恢复');
      }
    }
    for (const o of backup.operations) {
      if (!o || typeof o !== 'object' || typeof o.id !== 'string') {
        throw new Error('备份文件中包含无效的单据记录，已取消恢复');
      }
    }
    const result = await this.runExclusive(async () => {
      const clock = await this.loadClock();
      return this.db.transaction('rw', this.db.items, this.db.movements, this.db.operations, this.db.devices, this.db.meta, async () => {
        const devices = await this.db.devices.toArray();
        const nowIso = new Date().toISOString();
        const source: SyncData = {
          schemaVersion: 1,
          generatedAt: nowIso,
          items: backup.items,
          movements: backup.movements,
          operations: backup.operations,
          devices
        };
        const { merged } = mergeSyncData(source, emptySyncData(nowIso));
        await this.db.items.clear();
        await this.db.movements.clear();
        await this.db.operations.clear();
        if (merged.items.length) await this.db.items.bulkPut(merged.items);
        if (merged.movements.length) await this.db.movements.bulkPut(merged.movements);
        if (merged.operations.length) await this.db.operations.bulkPut(merged.operations);
        for (const item of merged.items) clock.observe(item.lww);
        await this.db.meta.put({ key: STORAGE_KEYS.hlcLast, value: clock.current() });
        return { items: merged.items.length, movements: merged.movements.length, operations: merged.operations.length };
      });
    });
    this.emitChange();
    return result;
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
