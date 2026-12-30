import { useEffect, type MouseEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
  Sparkles
} from 'lucide-react';
import type { AppUpdateChannel, AppUpdatePhase, AppUpdatePlatform } from '@shared/contracts';
import { getUpdateAssetSources, isUpdateAllowedForChannel } from '@shared/update';
import { APP_VERSION } from '@shared/version';
import { useConfirm } from '@/context/ConfirmContext';
import { useToast } from '@/context/ToastContext';
import { Badge } from '@/components/ui/Badge';
import { Button, buttonClass } from '@/components/ui/Button';
import { InlineAlert } from '@/components/ui/Misc';
import { cn } from '@/lib/cn';
import { openExternalPage } from '@/lib/external-browser';
import { formatShortDateTime } from '@/lib/format';
import {
  checkForUpdates,
  downloadUpdate,
  getUpdateClientState,
  installUpdate,
  refreshUpdateStatus,
  setAutoUpdateEnabled,
  setUpdateChannel,
  useUpdateClientState
} from '@/lib/update-client';

const RELEASES_PAGE_URL = 'https://github.com/lantiosity/LanStock/releases';
const UPDATE_CHANNEL_OPTIONS: Array<{ value: AppUpdateChannel; label: string }> = [
  { value: 'alpha', label: 'Alpha' },
  { value: 'rc', label: 'RC' },
  { value: 'release', label: 'Release' }
];
const UPDATE_CHANNEL_LABELS: Record<AppUpdateChannel, string> = {
  alpha: 'Alpha',
  rc: 'RC',
  release: 'Release'
};

function platformLabel(platform: AppUpdatePlatform): string {
  if (platform === 'windows') return 'Windows 桌面版';
  if (platform === 'linux') return 'Linux 桌面版';
  if (platform === 'android') return 'Android 应用';
  return 'Web / PWA';
}

function phaseBadge(
  phase: AppUpdatePhase,
  updateVersion?: string,
  searchLimited = false
): { tone: 'green' | 'blue' | 'amber' | 'red' | 'outline'; label: string } {
  if (phase === 'available') return { tone: 'blue', label: `发现 v${updateVersion ?? ''}` };
  if (phase === 'downloading') return { tone: 'blue', label: '下载中' };
  if (phase === 'ready') return { tone: 'green', label: '已就绪' };
  if (phase === 'installing') return { tone: 'amber', label: '安装中' };
  if (phase === 'up-to-date') {
    return searchLimited
      ? { tone: 'amber', label: '搜索受限' }
      : { tone: 'green', label: '已是最新' };
  }
  if (phase === 'checking') return { tone: 'blue', label: '检查中' };
  if (phase === 'error') return { tone: 'red', label: '更新失败' };
  return { tone: 'outline', label: '未检查' };
}

/**
 * 设置页「软件更新」卡片：
 * - 显示当前版本、运行形态与自动更新偏好；
 * - 可手动检查、下载、重启安装（桌面）或打开系统安装程序（Android）；
 * - Web/PWA 显示由部署服务器更新的说明与发布页链接。
 */
export function UpdateSettingsCard({ embedded = false }: { embedded?: boolean } = {}) {
  const { status, autoUpdate, channel, busy, error } = useUpdateClientState();
  const toast = useToast();
  const confirm = useConfirm();

  useEffect(() => {
    if (!status) void refreshUpdateStatus();
  }, [status]);

  const platform = status?.platform ?? 'web';
  const currentVersion = status?.currentVersion ?? APP_VERSION;
  const supported = Boolean(status?.supported);
  const installSupported = Boolean(status?.installSupported);
  const phase = status?.phase ?? 'idle';
  const searchLimited = Boolean(status?.releaseSearchLimited);
  const badge = phaseBadge(phase, status?.update?.version, searchLimited);
  const isChecking = busy === 'check' || phase === 'checking';
  const isDownloading = phase === 'downloading';
  const isInstalling = busy === 'install' || phase === 'installing';
  const isReady = phase === 'ready';
  const errorText = error || status?.error || '';
  const update = status?.update ?? null;
  const updateAllowedForChannel = update
    ? isUpdateAllowedForChannel(update.version, update.prerelease, channel)
    : false;
  const downloadSources = update?.asset ? getUpdateAssetSources(update.asset) : [];
  const canManualUpdate = installSupported && !isDownloading && !isInstalling;
  // 只有属于当前渠道的候选才可能显示下载 / 重试入口；渠道切换后的检查失败只提供“重新检查”。
  const canRetryDownload =
    phase === 'error' && installSupported && updateAllowedForChannel && Boolean(update?.asset?.sha256);
  const channelLocked = busy !== null || isDownloading || isInstalling || isReady;

  const handleOpenExternalLink = (event: MouseEvent<HTMLAnchorElement>, url: string) => {
    event.preventDefault();
    void openExternalPage(url).catch(() => {
      toast.error('无法打开系统浏览器', '请复制链接后在浏览器中手动打开');
    });
  };

  const handleCheck = async () => {
    const result = await checkForUpdates();
    if (!result) {
      toast.error('检查更新失败', getUpdateClientState().error || '请稍后重试');
      return;
    }
    if (result.phase === 'error') {
      toast.error('检查更新失败', result.error || '请稍后重试');
      return;
    }
    if (result.phase === 'up-to-date') {
      if (result.releaseSearchLimited) {
        toast.info(
          '检查完成，但搜索范围有限',
          result.message || '未能确认当前是否已是最新版本，请前往 GitHub 发布页查看。'
        );
        return;
      }
      toast.success('当前已是最新版本', `v${result.currentVersion} 无需更新。`);
      return;
    }
    if (result.phase === 'available') {
      toast.info('发现新版本', `v${result.update?.version ?? ''} 可用。`);
      if (getUpdateClientState().autoUpdate && result.installSupported) {
        const started = await downloadUpdate();
        if (started?.phase === 'error') toast.error('下载更新失败', started.error || '请稍后重试');
      }
    }
  };

  const handleChannelChange = async (nextChannel: AppUpdateChannel) => {
    if (nextChannel === channel || channelLocked) return;
    setUpdateChannel(nextChannel);
    if (!supported) return;
    const result = await checkForUpdates();
    if (!result) {
      toast.error('检查更新失败', getUpdateClientState().error || '请稍后重试');
      return;
    }
    if (result.phase === 'error') {
      toast.error('检查更新失败', result.error || '请稍后重试');
      return;
    }
    if (result.phase === 'available') {
      toast.info('发现新版本', `v${result.update?.version ?? ''} 可用。`);
      if (getUpdateClientState().autoUpdate && result.installSupported) {
        const started = await downloadUpdate();
        if (started?.phase === 'error') toast.error('下载更新失败', started.error || '请稍后重试');
      }
    }
  };

  const handleDownload = async () => {
    const result = await downloadUpdate();
    if (!result) {
      toast.error('下载更新失败', getUpdateClientState().error || '请稍后重试');
      return;
    }
    if (result.phase === 'error') toast.error('下载更新失败', result.error || '请稍后重试');
  };

  const handleInstall = async () => {
    if (!update) return;
    const isAndroid = platform === 'android';
    const ok = await confirm({
      title: isAndroid ? `安装 LanStock ${update.version}？` : `重启并安装 LanStock ${update.version}？`,
      description: isAndroid ? (
        <span>
          将打开 <strong>Android 系统安装界面</strong>，请按系统提示确认安装。
          <br />
          <span className="confirm-sub">库存数据保存在应用私有存储中，升级不会清除数据；如提示“禁止安装未知应用”，请在系统设置中允许本应用安装未知应用后重试。</span>
        </span>
      ) : (
        <span>
          LanStock 将退出并替换当前程序目录，随后自动重新启动。
          <br />
          <span className="confirm-sub">本地库存、流水与设置保存在用户数据目录，不会被替换；更新包已通过 SHA-256 与版本校验。</span>
        </span>
      ),
      confirmText: isAndroid ? '打开安装程序' : '重启并更新',
      tone: 'primary'
    });
    if (!ok) return;
    const result = await installUpdate();
    // 服务端安装失败会保留 phase='ready' 并设置 error 字段，因此以 error 为准；
    // 兼容旧服务端返回 phase='error' 的情况。Android 失败时不得再弹“系统安装程序已启动”。
    if (result?.error || result?.phase === 'error') {
      toast.error('安装更新失败', result.error || '请稍后重试');
    } else if (isAndroid && result?.message) {
      toast.info('系统安装程序已启动', result.message);
    }
  };

  return (
    <section className="card settings-card update-card" id="software-update">
      {!embedded && (
        <div className="data-card-head">
          <div>
            <span className="eyebrow">SOFTWARE UPDATE</span>
            <h2>软件更新</h2>
            <p>
              自动检查 GitHub 公开仓库的新版本；下载前对 GitHub 官方与镜像测速并优先使用最快来源，失败时自动切换，安装前校验 SHA-256 并再次确认。
            </p>
          </div>
          <span className="settings-card-icon blue"><RefreshCw size={21} /></span>
        </div>
      )}

      {errorText && (
        <InlineAlert tone="danger" icon={<AlertTriangle size={17} />} title="更新未完成">
          {errorText}
        </InlineAlert>
      )}

      <div className="update-status-panel">
        <div className="update-version-block">
          <span>当前版本</span>
          <strong>v{currentVersion}</strong>
          <small>{platformLabel(platform)}</small>
        </div>
        <div className="update-status-copy">
          <div className="update-status-line">
            <Badge tone={badge.tone}>{badge.label}</Badge>
            {status?.checkedAt && <span className="muted">上次检查 {formatShortDateTime(status.checkedAt)}</span>}
          </div>
          <p>{status?.message || '正在读取版本信息…'}</p>
          {phase === 'up-to-date' && (
            <p className="update-muted">
              当前更新渠道：{UPDATE_CHANNEL_LABELS[channel]}。
              {channel === 'alpha'
                ? '接受 Alpha / Beta / RC 与正式版。'
                : channel === 'rc'
                  ? '接受 RC 与正式版。'
                  : '仅接受正式版。'}
              {searchLimited ? '本次搜索范围有限，未能确认是否已是最新版本。' : ''}
            </p>
          )}
        </div>
      </div>

      <div className="update-channel-row">
        <div className="update-channel-copy">
          <strong>更新渠道</strong>
          <span>
            Alpha 接受 Alpha / Beta / RC 与正式版；RC 接受 RC 与正式版；Release 只接受正式版。渠道偏好仅保存在当前设备。
          </span>
        </div>
        <div className="segmented-tabs update-channel-tabs" role="radiogroup" aria-label="更新渠道">
          {UPDATE_CHANNEL_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={channel === option.value}
              aria-label={`${option.label} 渠道`}
              className={channel === option.value ? 'is-active' : ''}
              disabled={channelLocked}
              onClick={() => void handleChannelChange(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      {isDownloading && (
        <div className="update-progress" role="status" aria-live="polite">
          <div className="update-progress-track">
            <span style={{ width: `${Math.max(2, Math.min(100, status?.progress ?? 0))}%` }} />
          </div>
          <small>
            正在下载并校验 v{update?.version}… {status?.progress ?? 0}%
          </small>
        </div>
      )}

      {update && updateAllowedForChannel && phase !== 'up-to-date' && (
        <div className="update-release">
          <div className="update-release-head">
            <div>
              <span className="eyebrow">NEW RELEASE</span>
              <h3>{update.name || `LanStock ${update.version}`}</h3>
            </div>
            <Badge tone={update.prerelease ? 'amber' : 'green'}>{update.prerelease ? '预发布' : '正式版'}</Badge>
          </div>
          <div className="update-release-meta">
            <span>版本 <strong>v{update.version}</strong></span>
            {update.publishedAt && <span>发布于 {formatShortDateTime(update.publishedAt)}</span>}
            {update.asset && (
              <span>
                安装包 <code>{update.asset.name}</code>
                {update.asset.size > 0 ? ` · ${(update.asset.size / 1024 / 1024).toFixed(1)} MB` : ''}
              </span>
            )}
          </div>
          {update.notes && (
            <div className="update-release-notes">
              {update.notes.length > 900 ? `${update.notes.slice(0, 900).trimEnd()}…` : update.notes}
            </div>
          )}
          {downloadSources.length > 0 && (
            <div className="update-source-list" aria-label="可用下载源">
              <span className="update-source-title">下载源</span>
              <div className="update-source-badges">
                {downloadSources.map((source) => (
                  <span key={source.id} className="update-source-chip" data-source-kind={source.kind}>
                    {source.label}
                  </span>
                ))}
              </div>
              <p className="update-muted">下载前自动测速择优；当前来源失败或校验不通过时，自动切换下一来源。</p>
            </div>
          )}
          {update.htmlUrl && (
            <a
              className="update-release-link"
              href={update.htmlUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => handleOpenExternalLink(event, update.htmlUrl)}
            >
              查看完整发布说明 <ExternalLink size={13} />
            </a>
          )}
        </div>
      )}

      {!supported && status ? (
        <>
          <InlineAlert tone="info" icon={<Sparkles size={17} />} title="Web / PWA 版本更新方式">
            {status.platform === 'web'
              ? 'Web / PWA 版本由部署服务器提供。管理员部署新版本后，刷新页面或重新打开应用即可获取最新资源；自动下载与安装仅适用于 Windows / Linux 桌面版和 Android 独立应用。'
              : '当前运行形态不支持应用内自动更新。'}
          </InlineAlert>
          <div className="settings-action-row update-actions-row">
            <div>
              <strong>发布页面</strong>
              <span>可在 GitHub 发布页手动查看并下载适合当前平台的最新安装包。</span>
            </div>
            <a
              className={buttonClass('secondary', 'sm')}
              href={RELEASES_PAGE_URL}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => handleOpenExternalLink(event, RELEASES_PAGE_URL)}
            >
              打开发布页 <ExternalLink size={13} />
            </a>
          </div>
        </>
      ) : (
        <>
          <div className="settings-action-row update-auto-row">
            <div>
              <strong>自动检查并下载更新</strong>
              <span>
                应用启动后自动检查新版本，在后台下载并校验更新包；安装前始终会再次确认。仅更新当前设备，不影响库存数据。
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoUpdate}
              aria-label="自动检查并下载更新"
              className={cn('switch', autoUpdate && 'is-on')}
              disabled={!supported || !installSupported || isDownloading || isInstalling}
              onClick={() => setAutoUpdateEnabled(!autoUpdate)}
            >
              <span className="switch-thumb" />
            </button>
          </div>

          <div className="settings-action-row update-actions-row">
            <div>
              <strong>更新操作</strong>
              <span>
                {!installSupported
                  ? '当前为开发模式，仅可检查更新；正式安装包支持下载与自动安装。'
                  : phase === 'ready'
                    ? platform === 'android'
                      ? '更新包已下载并校验，点击“打开安装程序”后按系统提示完成安装。'
                      : '更新包已下载并校验，点击“重启并更新”后自动替换程序并重启。'
                    : phase === 'available'
                      ? '发现可用新版本；下载完成后会再次提示安装。'
                      : '通常数秒内完成检查；发现新版本且自动更新开启时会自动开始后台下载。'}
              </span>
            </div>
            <div className="update-action-buttons">
              {canManualUpdate && !isReady && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<RefreshCw size={14} />}
                  loading={isChecking}
                  disabled={isChecking || busy !== null}
                  onClick={() => void handleCheck()}
                >
                  {phase === 'up-to-date' || phase === 'error' ? '重新检查' : '检查更新'}
                </Button>
              )}
              {phase === 'available' && installSupported && (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Download size={15} />}
                  loading={busy === 'download'}
                  disabled={busy !== null}
                  onClick={() => void handleDownload()}
                >
                  下载更新
                </Button>
              )}
              {canRetryDownload && (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Download size={15} />}
                  loading={busy === 'download'}
                  disabled={busy !== null}
                  onClick={() => void handleDownload()}
                >
                  重试下载
                </Button>
              )}
              {isReady && installSupported && (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Download size={15} />}
                  loading={isInstalling}
                  disabled={isInstalling}
                  onClick={() => void handleInstall()}
                >
                  {platform === 'android' ? '打开安装程序' : '重启并更新'}
                </Button>
              )}
              {phase === 'ready' && installSupported && (
                <span className="update-ready-hint">
                  <CheckCircle2 size={14} /> 校验通过
                </span>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
