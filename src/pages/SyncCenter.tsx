import { Link } from 'react-router-dom';
import { AlertTriangle, Settings2 } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { PageHeader, InlineAlert } from '@/components/ui/Misc';
import { buttonClass } from '@/components/ui/Button';
import { ConnectedSync } from './sync-center/ConnectedSync';
import { SetupWizard } from './sync-center/SetupWizard';

/**
 * 多端同步页面入口：只负责当前同步目标切换、页面标题与向导/已连接视图选择。
 * 具体功能拆在 `./sync-center/*`：OAuth 授权 Hook 与面板、连接向导、
 * 已连接状态与列表面板、安全设置弹窗。
 */
export default function SyncCenter() {
  const { syncConfig, serverStorage } = useApp();
  const connected = Boolean(syncConfig && syncConfig.token && syncConfig.repo);
  if (serverStorage?.enabled) {
    return (
      <div className="sync-page">
        <PageHeader
          eyebrow="MULTI-DEVICE SYNC"
          title="多端同步"
          description="通过 GitHub、Gitee 或 GitLab 的专用私有仓库，在多台设备之间安全同步库存。"
        />
        <InlineAlert
          tone="warning"
          icon={<AlertTriangle size={18} />}
          title="当前使用团队服务器存储"
          actions={
            <Link to="/storage" className={buttonClass('primary', 'sm')}>
              <span className="btn-label">前往团队服务器</span>
            </Link>
          }
        >
          已启用团队服务器存储，库存集中保存在自定义服务器上，Git 多端同步暂不可用。如需改用 Git
          私有仓库同步，请先在「团队服务器」页退出团队服务器模式。
        </InlineAlert>
      </div>
    );
  }
  return (
    <div className="sync-page">
      {connected ? (
        <ConnectedSync />
      ) : (
        <>
          <PageHeader
            eyebrow="MULTI-DEVICE SYNC"
            title="多端同步"
            description="通过 GitHub、Gitee 或 GitLab 的专用私有仓库，在电脑、手机与平板等多台设备之间安全同步库存。无需公网 IP、NAS 或中心服务器，数据端到端加密；GitHub / GitLab 支持直接登录授权。"
            actions={
              <Link to="/settings" className={buttonClass('secondary', 'md')}>
                <Settings2 size={16} />
                <span className="btn-label">工作区设置</span>
              </Link>
            }
          />
          <SetupWizard />
        </>
      )}
    </div>
  );
}
