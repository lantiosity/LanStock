import { useSyncExternalStore } from 'react';
import type { AppUpdateChannel, AppUpdateStatus } from '@shared/contracts';
import { defaultUpdateChannelForVersion, isAppUpdateChannel } from '@shared/update';
import { APP_VERSION } from '@shared/version';

export type UpdateClientState = {
  status: AppUpdateStatus | null;
  /** 是否在启动后自动检查并下载更新（仅本机偏好，默认开启）。 */
  autoUpdate: boolean;
  /** 允许接收的更新渠道（仅本机偏好；未保存时按当前版本类型选择默认值）。 */
  channel: AppUpdateChannel;
  busy: 'check' | 'download' | 'install' | null;
  error: string;
};

const AUTO_UPDATE_KEY = 'lanstock.update.auto.v1';
const UPDATE_CHANNEL_KEY = 'lanstock.update.channel.v1';

function readAutoUpdatePreference(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    const saved = localStorage.getItem(AUTO_UPDATE_KEY);
    return saved === null ? true : saved !== '0';
  } catch {
    return true;
  }
}

function readUpdateChannelPreference(): AppUpdateChannel | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const saved = localStorage.getItem(UPDATE_CHANNEL_KEY);
    return isAppUpdateChannel(saved) ? saved : null;
  } catch {
    return null;
  }
}

let state: UpdateClientState = {
  status: null,
  autoUpdate: readAutoUpdatePreference(),
  channel: readUpdateChannelPreference() ?? defaultUpdateChannelForVersion(APP_VERSION),
  busy: null,
  error: ''
};
const listeners = new Set<() => void>();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let refreshOnce: Promise<AppUpdateStatus | null> | null = null;
let autoRunPromise: Promise<void> | null = null;

function emit(patch: Partial<UpdateClientState>): void {
  state = { ...state, ...patch };
  for (const listener of [...listeners]) listener();
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message.trim() : fallback;
}

async function requestStatus(
  path: string,
  method: 'GET' | 'POST' = 'GET',
  body?: unknown
): Promise<AppUpdateStatus> {
  let response: Response;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    response = await fetch(path, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
  } catch {
    throw new Error('无法连接更新服务，请稍后重试');
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    // 非 JSON 响应由下方统一报错
  }
  if (!response.ok) {
    const message =
      payload && typeof payload === 'object' && 'error' in payload
        ? (payload as { error?: { message?: string } }).error?.message
        : '';
    throw new Error(message || `更新服务请求失败（HTTP ${response.status}）`);
  }
  if (!payload || typeof payload !== 'object' || typeof (payload as { phase?: unknown }).phase !== 'string') {
    throw new Error('更新服务返回了无法识别的数据');
  }
  return payload as AppUpdateStatus;
}

function stopPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPolling(): void {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    void (async () => {
      try {
        const status = await requestStatus('/api/update/status');
        if (status.phase !== 'downloading') stopPolling();
        emit({ status, error: '' });
      } catch (error) {
        stopPolling();
        emit({ error: errorText(error, '无法读取更新进度') });
      }
    })();
  }, 500);
}

/** 读取运行形态与当前版本等信息；Web/PWA 返回 supported=false。 */
export async function refreshUpdateStatus(): Promise<AppUpdateStatus | null> {
  if (refreshOnce) return refreshOnce;
  refreshOnce = (async () => {
    try {
      const status = await requestStatus('/api/update/status');
      if (status.phase === 'downloading') startPolling();
      const savedChannel = readUpdateChannelPreference();
      const channel = savedChannel ?? defaultUpdateChannelForVersion(status.currentVersion || APP_VERSION);
      emit({ status, channel, error: '' });
      return status;
    } catch (error) {
      emit({ error: errorText(error, '无法连接更新服务') });
      return null;
    } finally {
      refreshOnce = null;
    }
  })();
  return refreshOnce;
}

export async function checkForUpdates(): Promise<AppUpdateStatus | null> {
  emit({ busy: 'check', error: '' });
  try {
    const status = await requestStatus('/api/update/check', 'POST', { channel: state.channel });
    emit({ status, busy: null, error: status.phase === 'error' ? status.error : '' });
    return status;
  } catch (error) {
    emit({ busy: null, error: errorText(error, '检查更新失败，请稍后重试') });
    return null;
  }
}

export async function downloadUpdate(): Promise<AppUpdateStatus | null> {
  emit({ busy: 'download', error: '' });
  try {
    const status = await requestStatus('/api/update/download', 'POST');
    if (status.phase === 'downloading') startPolling();
    emit({ status, busy: null, error: status.phase === 'error' ? status.error : '' });
    return status;
  } catch (error) {
    emit({ busy: null, error: errorText(error, '下载更新失败，请稍后重试') });
    return null;
  }
}

export async function installUpdate(): Promise<AppUpdateStatus | null> {
  emit({ busy: 'install', error: '' });
  try {
    const status = await requestStatus('/api/update/install', 'POST');
    emit({ status, busy: null, error: status.error || '' });
    return status;
  } catch (error) {
    emit({ busy: null, error: errorText(error, '安装更新失败，请稍后重试') });
    return null;
  }
}

export function setAutoUpdateEnabled(enabled: boolean): void {
  if (state.autoUpdate === enabled) return;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(AUTO_UPDATE_KEY, enabled ? '1' : '0');
  } catch {
    // 本地存储不可用时仅在当前会话生效
  }
  emit({ autoUpdate: enabled });
}

/** 更新渠道偏好：保存在当前设备，切换后清除旧的可更新提示，由界面按新渠道重新检查。 */
export function setUpdateChannel(channel: AppUpdateChannel): void {
  if (!isAppUpdateChannel(channel) || state.channel === channel) return;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(UPDATE_CHANNEL_KEY, channel);
  } catch {
    // 本地存储不可用时仅在当前会话生效
  }
  let nextStatus = state.status;
  if (
    nextStatus &&
    nextStatus.supported &&
    (nextStatus.phase === 'idle' ||
      nextStatus.phase === 'available' ||
      nextStatus.phase === 'up-to-date' ||
      nextStatus.phase === 'error')
  ) {
    nextStatus = {
      ...nextStatus,
      phase: 'idle',
      update: null,
      progress: 0,
      message: '',
      error: '',
      checkedAt: null
    };
  }
  emit({ channel, status: nextStatus });
}

/**
 * 启动时自动更新流程：读取状态 → 检查更新 → 如有新版本则后台下载并校验。
 * 不自动安装，避免在用户操作中重启应用或弹出系统安装界面。
 */
export function runAutoUpdateOnce(): Promise<void> {
  if (autoRunPromise) return autoRunPromise;
  autoRunPromise = (async () => {
    const initial = await refreshUpdateStatus();
    if (!initial || !initial.supported || !initial.installSupported || !state.autoUpdate) return;
    if (initial.phase === 'ready' || initial.phase === 'downloading' || initial.phase === 'installing') return;
    const checked = await checkForUpdates();
    if (checked?.phase === 'available' && state.autoUpdate) await downloadUpdate();
  })();
  return autoRunPromise;
}

export function getUpdateClientState(): UpdateClientState {
  return state;
}

export function subscribeUpdateClient(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useUpdateClientState(): UpdateClientState {
  return useSyncExternalStore(subscribeUpdateClient, getUpdateClientState, getUpdateClientState);
}

/** 仅测试使用：停止轮询并清空模块状态（保留当前自动更新偏好）。 */
export function resetUpdateClientForTests(): void {
  stopPolling();
  refreshOnce = null;
  autoRunPromise = null;
  state = {
    status: null,
    autoUpdate: true,
    channel: readUpdateChannelPreference() ?? defaultUpdateChannelForVersion(APP_VERSION),
    busy: null,
    error: ''
  };
  listeners.clear();
}
