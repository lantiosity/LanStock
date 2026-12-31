import type {
  AppSettings,
  DeviceInfo,
  ServerStorageConfig,
  SyncConfig,
  SyncLogEntry
} from '@/types';
import type { LanStockDB } from '../db';
import {
  AsyncMutex,
  crossTabWriteLockName,
  notifyOtherTabsDataChanged,
  withCrossTabWriteLock
} from '@/lib/lock';
import { HlcClock } from '@/lib/sync/hlc';
import { STORAGE_KEYS } from '@/lib/constants';
import { detectSystemIdentity, sanitizeSystemIdentityText } from '@/lib/system-identity';
import { clampText, defaultSettings, safeNonNegInt } from './shared';
import type { InventoryRepositoryOptions, SystemIdentityInput, SystemIdentityResolver } from './types';

const IDENTITY_DEFAULTS_VERSION = 1;
const LEGACY_DEVICE_NAMES = new Set(['Windows 电脑', 'Linux 电脑', 'Mac 电脑', '手机端', '我的设备']);
const LEGACY_ACTOR_NAMES = new Set(['我']);

/**
 * 仓储共享内核：持有数据库、写锁、HLC 与设置/同步连接配置。
 * 各领域函数只依赖该内核，不直接互相依赖，公开 API 由 InventoryRepository 门面统一转发。
 */
export class RepositoryCore {
  readonly db: LanStockDB;
  private lock: AsyncMutex;
  private readonly identityResolver: SystemIdentityResolver;
  private identityPromise: Promise<SystemIdentityInput> | null = null;
  private clock: HlcClock | null = null;
  private listeners = new Set<() => void>();

  constructor(db: LanStockDB, lock: AsyncMutex, options: InventoryRepositoryOptions = {}) {
    this.db = db;
    this.lock = lock;
    this.identityResolver = options.resolveSystemIdentity ?? detectSystemIdentity;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emitChange(): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {
        // 监听器异常不影响数据写入
      }
    }
    // 通知同一浏览器中的其它标签页：只广播“数据已变化”，接收方按签名变化决定是否刷新；不回送给本标签页。
    notifyOtherTabsDataChanged();
  }

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.lock.run(() => withCrossTabWriteLock(this.crossTabLockName, fn));
  }

  private get crossTabLockName(): string {
    return crossTabWriteLockName(this.db.name);
  }

  private resolveSystemIdentity(): Promise<SystemIdentityInput> {
    if (!this.identityPromise) {
      this.identityPromise = Promise.resolve()
        .then(() => this.identityResolver())
        .catch(() => ({}));
    }
    return this.identityPromise;
  }

  async ensureSettingsRecord(): Promise<AppSettings> {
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

  async loadClock(): Promise<HlcClock> {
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

  async assertLocalDataMutationAllowed(action: string): Promise<void> {
    const config = await this.getServerStorageConfig();
    if (config?.enabled) {
      throw new Error(
        `已启用团队服务器存储，不能在本机${action}。请先在「团队服务器」页退出服务器模式，或使用「从服务器重新载入本机缓存」。`
      );
    }
  }
}
