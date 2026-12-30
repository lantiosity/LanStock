import { useSyncExternalStore } from 'react';
import type { AppUpdateChannel, AppUpdateStatus } from '@shared/contracts';
import { defaultUpdateChannelForVersion, isAppUpdateChannel, isUpdateAllowedForChannel } from '@shared/update';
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
let checkSeq = 0;

function emit(patch: Partial<UpdateClientState>): void {
  state = { ...state, ...patch };
  for (const listener of [...listeners]) listener();
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message.trim() : fallback;
}

/** 清除候选 update 并恢复为未检查 / 待重新检查状态，避免旧渠道候选继续触发下载或重试。 */
function stripCandidateStatus(
  status: AppUpdateStatus,
  overrides: Partial<AppUpdateStatus> = {}
): AppUpdateStatus {
  return {
    ...status,
    update: null,
    progress: 0,
    releaseSearchLimited: false,
    ...overrides
  };
}

/** 进行中的下载 / 已就绪 / 安装状态由服务端持有，不在本地清理，避免打断已校验的更新包。 */
function isActiveUpdatePhase(phase: AppUpdateStatus['phase']): boolean {
  return phase === 'downloading' || phase === 'ready' || phase === 'installing';
}

/**
 * 按当前渠道校验服务端返回的候选：不属于当前渠道的候选一律清除并回到未检查状态，
 * 避免渠道偏好（如另一标签页 / 设备切换）与服务端旧候选不一致时仍显示或下载旧包。
 */
function statusForChannel(status: AppUpdateStatus, channel: AppUpdateChannel): AppUpdateStatus {
  if (isActiveUpdatePhase(status.phase)) return status;
  const update = status.update;
  if (update && !isUpdateAllowedForChannel(update.version, update.prerelease, channel)) {
    return stripCandidateStatus(status, {
      phase: 'idle',
      message: '',
      error: '',
      checkedAt: null
    });
  }
  if (status.phase !== 'available' && update) {
    return stripCandidateStatus(status);
  }
  return status;
}

/** 检查更新的响应归一化：检查失败时旧候选必须作废，只保留错误提示供“重新检查”。 */
function normalizeCheckStatus(status: AppUpdateStatus, channel: AppUpdateChannel): AppUpdateStatus {
  if (isActiveUpdatePhase(status.phase)) return status;
  if (status.phase === 'error') {
    return stripCandidateStatus(status, {
      error: status.error || '检查更新失败，请稍后重试',
      message: status.message || '检查更新失败'
    });
  }
  if (status.phase === 'checking') return stripCandidateStatus(status);
  const sanitized = statusForChannel(status, channel);
  if (sanitized !== status) return sanitized;
  if (status.phase === 'available' && !status.update) {
    return stripCandidateStatus(status, {
      phase: 'error',
      message: '检查更新失败',
      error: '更新服务返回了无法识别的数据'
    });
  }
  return status;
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
        const status = statusForChannel(await requestStatus('/api/update/status'), state.channel);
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
      const safeStatus = statusForChannel(status, channel);
      emit({ status: safeStatus, channel, error: '' });
      return safeStatus;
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
  const requestedChannel = state.channel;
  const seq = ++checkSeq;
  const current = state.status;
  // 检查一开始就清除本地旧候选；服务端可能在检查失败时返回旧状态，客户端不信任其中的 update。
  const pendingStatus =
    current && current.supported && !isActiveUpdatePhase(current.phase)
      ? stripCandidateStatus(current, {
          phase: 'checking',
          message: '正在检查更新…',
          error: '',
          checkedAt: null
        })
      : current;
  emit({ busy: 'check', error: '', status: pendingStatus });
  try {
    const response = await requestStatus('/api/update/check', 'POST', { channel: requestedChannel });
    if (seq !== checkSeq) return getUpdateClientState().status;
    const responseChannel = state.channel;
    let status = normalizeCheckStatus(response, responseChannel);
    if (responseChannel !== requestedChannel && status.phase !== 'error') {
      // 请求期间渠道已被切换：旧渠道的检查结果（包括“已是最新”）不能代表当前渠道。
      status = stripCandidateStatus(response, {
        phase: 'idle',
        message: '',
        error: '',
        checkedAt: null
      });
    }
    emit({ status, busy: null, error: status.phase === 'error' ? status.error : '' });
    return status;
  } catch (error) {
    if (seq !== checkSeq) return getUpdateClientState().status;
    const message = errorText(error, '检查更新失败，请稍后重试');
    const failed = state.status;
    const status =
      failed && failed.supported
        ? stripCandidateStatus(failed, {
            phase: 'error',
            message: '检查更新失败',
            error: message,
            checkedAt: new Date().toISOString()
          })
        : failed;
    emit({ status, busy: null, error: message });
    return null;
  }
}

export async function downloadUpdate(): Promise<AppUpdateStatus | null> {
  const currentStatus = state.status;
  if (!currentStatus) {
    emit({ busy: null, error: '请先检查更新，确认有可用更新后再下载' });
    return null;
  }
  const candidate = currentStatus.update;
  if (
    currentStatus.supported &&
    candidate &&
    !isUpdateAllowedForChannel(candidate.version, candidate.prerelease, state.channel)
  ) {
    // 客户端双保险：旧渠道 / 尚未按当前渠道确认的候选不发起下载请求，只能重新检查。
    const message = '更新候选与当前渠道不一致，请重新检查更新';
    const status = stripCandidateStatus(currentStatus, {
      phase: 'error',
      message,
      error: message,
      checkedAt: new Date().toISOString()
    });
    emit({ busy: null, error: message, status });
    return status;
  }
  if (currentStatus.supported && !candidate) {
    // 检查失败或尚未检查：没有已确认的候选，不调用下载接口，避免服务端旧候选被重试逻辑拉起。
    const message = currentStatus.error || '请先检查更新，确认有可用更新后再下载';
    emit({ busy: null, error: currentStatus.phase === 'error' ? message : '' });
    return currentStatus;
  }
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
      nextStatus.phase === 'checking' ||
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
      checkedAt: null,
      releaseSearchLimited: false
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
  checkSeq = 0;
  state = {
    status: null,
    autoUpdate: true,
    channel: readUpdateChannelPreference() ?? defaultUpdateChannelForVersion(APP_VERSION),
    busy: null,
    error: ''
  };
  listeners.clear();
}
