import type {
  AppSettings,
  DeviceInfo,
  Item,
  Movement,
  Operation,
  ServerStorageConfig,
  SyncConfig,
  SyncLogEntry
} from '@/types';
import { computeDataSignature } from '@/lib/sync/signature';
import { shortHash } from '@/lib/utils';

/** 简单的异步互斥队列：保证所有库存写操作与同步合并顺序执行。 */
export class AsyncMutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}

/** 进程内共享的数据写锁（库存写操作与同步引擎共用）。 */
export const dataWriteMutex = new AsyncMutex();

/* ------------------------------ Web 跨标签写锁 ------------------------------ */

export const CROSS_TAB_WRITE_LOCK_PREFIX = 'lanstock-data-write:';

export function crossTabWriteLockName(dbName: string): string {
  return `${CROSS_TAB_WRITE_LOCK_PREFIX}${dbName || 'lanstock'}`;
}

type WebLockManager = {
  request<T>(
    name: string,
    options: { mode: 'exclusive' },
    callback: () => Promise<T> | T
  ): Promise<T>;
};

function getWebLockManager(): WebLockManager | null {
  try {
    const nav = (globalThis as { navigator?: { locks?: unknown } }).navigator;
    const locks = nav?.locks as Partial<WebLockManager> | undefined;
    return locks && typeof locks.request === 'function' ? (locks as WebLockManager) : null;
  } catch {
    return null;
  }
}

/**
 * 浏览器中通过 Web Locks API 串行化跨标签页写操作，避免两个标签同时读改写 IndexedDB。
 * 不支持 navigator.locks 的环境（Node / fake-indexeddb 测试等）直接执行，由进程内 AsyncMutex 保证顺序。
 */
export function withCrossTabWriteLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const locks = getWebLockManager();
  if (!locks) return fn();
  let started = false;
  const run = (): Promise<T> => {
    started = true;
    return fn();
  };
  try {
    return Promise.resolve(locks.request(name, { mode: 'exclusive' }, run)).catch((err: unknown) => {
      if (!started) return fn();
      throw err;
    });
  } catch {
    if (!started) return fn();
    throw new Error('无法获取跨标签写锁，请刷新页面后重试');
  }
}

/* ------------------------------ 跨标签数据变化通知 ------------------------------ */

export const DATA_CHANGE_CHANNEL = 'lanstock-data-sync';
export const DATA_CHANGE_MESSAGE_TYPE = 'lanstock:data-changed';

type DataChangeMessage = { type: typeof DATA_CHANGE_MESSAGE_TYPE; source: string; at: number };
type BroadcastChannelLike = {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: MessageEvent) => void) | null;
};
type BroadcastChannelCtor = new (name: string) => BroadcastChannelLike;

function createTabId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    // ignore
  }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

const TAB_ID = createTabId();

function getBroadcastChannelCtor(): BroadcastChannelCtor | null {
  try {
    // 仅在浏览器标签页启用；Node 测试环境（即使内置 BroadcastChannel）不开启，避免测试间串扰与句柄残留。
    if (typeof window === 'undefined') return null;
    const ctor = (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
    return typeof ctor === 'function' ? (ctor as BroadcastChannelCtor) : null;
  } catch {
    return null;
  }
}

let outboundChannel: BroadcastChannelLike | null = null;
let outboundCtor: BroadcastChannelCtor | null = null;

function getOutboundChannel(): BroadcastChannelLike | null {
  const ctor = getBroadcastChannelCtor();
  if (!ctor) return null;
  if (outboundChannel && outboundCtor === ctor) return outboundChannel;
  try {
    outboundChannel?.close();
  } catch {
    // ignore
  }
  try {
    outboundChannel = new ctor(DATA_CHANGE_CHANNEL);
    outboundCtor = ctor;
  } catch {
    outboundChannel = null;
    outboundCtor = null;
  }
  return outboundChannel;
}

/** 写操作完成后通知其它标签页刷新；无 BroadcastChannel 时静默降级，且不会回送给本标签页。 */
export function notifyOtherTabsDataChanged(): void {
  try {
    const channel = getOutboundChannel();
    if (!channel) return;
    const message: DataChangeMessage = { type: DATA_CHANGE_MESSAGE_TYPE, source: TAB_ID, at: Date.now() };
    channel.postMessage(message);
  } catch {
    // 广播失败不影响本地写入
  }
}

/** 订阅其它标签页的写后通知；返回取消订阅函数。 */
export function subscribeOtherTabDataChanges(onChange: () => void): () => void {
  const ctor = getBroadcastChannelCtor();
  if (!ctor) return () => undefined;
  let channel: BroadcastChannelLike;
  try {
    channel = new ctor(DATA_CHANGE_CHANNEL);
  } catch {
    return () => undefined;
  }
  channel.onmessage = (event: MessageEvent) => {
    const data = (event as { data?: unknown } | null)?.data as Partial<DataChangeMessage> | null | undefined;
    if (!data || data.type !== DATA_CHANGE_MESSAGE_TYPE || data.source === TAB_ID) return;
    try {
      onChange();
    } catch {
      // 监听器异常不影响通道
    }
  };
  return () => {
    try {
      channel.onmessage = null;
      channel.close();
    } catch {
      // ignore
    }
  };
}

/* ------------------------------ 应用数据签名（标签页刷新判定） ------------------------------ */

export type AppDataSignatureInput = {
  settings: AppSettings;
  items: Item[];
  movements: Movement[];
  operations: Operation[];
  devices: DeviceInfo[];
  syncConfig: SyncConfig | null;
  syncLogs: SyncLogEntry[];
  serverStorage: ServerStorageConfig | null;
};

/** 秘密值的不可逆指纹：长度 + 两段独立 FNV，避免相同长度的新令牌被误判为“数据未变化”。 */
function secretFingerprint(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '0';
  return `${value.length}:${shortHash(value)}:${shortHash(`lanstock-secret-v2|${value}`)}`;
}

/**
 * 标签页刷新判定用的应用数据签名：库存/流水/单据/设备沿用 computeDataSignature，
 * 再叠加设置与同步状态（不含令牌、刷新令牌或口令原文，只记录其不可逆指纹）。
 */
export function computeAppDataSignature(data: AppDataSignatureInput): string {
  const inventory = computeDataSignature(data.items, data.movements, data.operations, data.devices);
  const s = data.settings;
  const settingsPart = [
    s.workspaceName,
    s.actorName,
    s.deviceId,
    s.deviceName,
    s.defaultLocation,
    s.defaultSupplier,
    String(s.defaultMinStock),
    s.onboardingDismissed ? '1' : '0'
  ].join('|');
  const sync = data.syncConfig;
  const syncPart = sync
    ? [
        sync.provider,
        sync.repoId ?? '',
        sync.oauthClientId ?? '',
        sync.owner,
        sync.repo,
        sync.branch,
        sync.accountLogin,
        sync.repoUrl,
        sync.encryption ? '1' : '0',
        sync.autoSync ? '1' : '0',
        sync.lastSyncAt ?? '',
        sync.lastStatus,
        sync.lastMessage,
        sync.lastError,
        sync.lastRemoteVersion ?? '',
        sync.lastRemoteRevision ?? '',
        secretFingerprint(sync.token),
        secretFingerprint(sync.passphrase),
        secretFingerprint(sync.refreshToken),
        sync.tokenExpiresAt === undefined ? '' : String(sync.tokenExpiresAt),
        sync.refreshTokenExpiresAt === undefined ? '' : String(sync.refreshTokenExpiresAt)
      ].join('|')
    : '';
  const storage = data.serverStorage;
  const storagePart = storage
    ? [
        storage.enabled ? '1' : '0',
        storage.serverUrl,
        storage.serverName,
        storage.lastSyncAt ?? '',
        storage.lastStatus,
        storage.lastError,
        storage.lastRevision ?? '',
        secretFingerprint(storage.token)
      ].join('|')
    : '';
  const latestLog = data.syncLogs[0];
  const logPart = latestLog
    ? `${data.syncLogs.length}:${latestLog.id}:${latestLog.at}:${latestLog.status}:${latestLog.message}`
    : String(data.syncLogs.length);
  return [inventory, settingsPart, syncPart, storagePart, logPart].join('::');
}
