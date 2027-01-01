import { useEffect, useRef } from 'react';
import { Download } from 'lucide-react';
import { useConfirm } from '@/context/ConfirmContext';
import { useToast } from '@/context/ToastContext';
import {
  installUpdate,
  runAutoUpdateOnce,
  useUpdateClientState
} from '@/lib/update-client';

/**
 * 全局自动更新宿主：
 * - 应用启动后自动检查更新；发现高于当前版本的新发布时在后台下载并校验（仅桌面 / Android 原生版）；
 * - 下载就绪后显示可点击的悬浮提示，并在设置 → 软件更新中提供安装入口；
 * - 安装前始终由用户确认（桌面重启替换程序文件，Android 打开系统安装界面）。
 */
export function UpdateHost() {
  const { status } = useUpdateClientState();
  const toast = useToast();
  const confirm = useConfirm();
  const previousPhase = useRef<string | null>(null);

  useEffect(() => {
    void runAutoUpdateOnce();
  }, []);

  useEffect(() => {
    if (!status) return;
    const previous = previousPhase.current;
    previousPhase.current = status.phase;
    if (
      status.phase === 'ready' &&
      status.update &&
      status.installSupported &&
      previous !== 'ready' &&
      previous !== 'installing'
    ) {
      toast.success(
        '新版本已就绪',
        `v${status.update.version} 已下载并通过 SHA-256 校验，可在设置 → 软件更新或右下角提示中安装。`
      );
    }
    if (status.phase === 'error' && previous === 'downloading' && status.error) {
      toast.warning('更新包下载失败', status.error);
    }
  }, [status, toast]);

  if (!status || status.phase !== 'ready' || !status.update || !status.installSupported) return null;
  const platformName = status.platform === 'android' ? 'Android' : status.platform === 'windows' ? 'Windows' : 'Linux';

  const handleInstall = async () => {
    if (!status.update) return;
    const isAndroid = status.platform === 'android';
    const ok = await confirm({
      title: isAndroid ? `安装 LanStock ${status.update.version}？` : `重启并安装 LanStock ${status.update.version}？`,
      description: isAndroid ? (
        <span>
          将打开 <strong>Android 系统安装界面</strong>，请按提示确认安装。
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
    try {
      const result = await installUpdate();
      if (!result) {
        toast.error('安装更新失败', '未能启动更新安装，请稍后重试或查看设置 → 软件更新中的状态');
      } else if (result.error) {
        toast.error('安装更新失败', result.error);
      } else if (isAndroid && result.message) {
        toast.info('系统安装程序已启动', result.message);
      }
    } catch (error) {
      toast.error('安装更新失败', error instanceof Error ? error.message : '安装更新失败，请稍后重试');
    }
  };

  return (
    <button type="button" className="update-ready-fab" onClick={() => void handleInstall()} aria-label={`更新到 LanStock ${status.update.version}`}>
      <span className="update-ready-fab-icon"><Download size={17} /></span>
      <span className="update-ready-fab-text">
        <small>{platformName} 新版本已就绪</small>
        <strong>v{status.update.version}</strong>
      </span>
      <span className="update-ready-fab-action">立即更新</span>
    </button>
  );
}
