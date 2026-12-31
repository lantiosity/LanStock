import styles from './sync-center.module.css';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { AlertTriangle, Clock, Copy, ExternalLink, Loader2, LogIn, RefreshCw, ShieldCheck } from 'lucide-react';
import type { GitProviderId } from '@shared/contracts';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Field';
import { InlineAlert } from '@/components/ui/Misc';
import { cn } from '@/lib/cn';
import { formatCountdown } from './oauth';
import type { OAuthAuthorization } from './useOAuthAuthorization';

type Props = {
  provider: GitProviderId;
  providerInfo: { name: string };
  verifying: boolean;
  oauth: OAuthAuthorization;
  onOpenExternalLink: (event: ReactMouseEvent<HTMLAnchorElement>, url: string) => void;
};

/** 直接登录授权区：OAuth 入口、本机 Client ID 配置、设备码等待与失败重试。 */
export function OAuthLoginPanel({ provider, providerInfo, verifying, oauth, onOpenExternalLink }: Props) {
  if (!oauth.oauthSupported || !oauth.oauthStatus) return null;
  const oauthFlow = oauth.oauthFlow;
  const oauthInstallUrl = oauth.oauthInstallUrl;
  return (
    <div className={styles['oauth-entry']}>
      <div className={styles['oauth-head']}>
        <div>
          <strong><LogIn size={15} /> 直接登录授权</strong>
          <p>
            {provider === 'github'
              ? oauth.oauthCustomActive
                ? '通过本设备自定义的 GitHub App 授权；可访问范围由该 App 的细粒度权限与安装时选择的仓库决定。'
                : '通过内置 GitHub App 细粒度授权，只申请 Contents 读写、Repository creation 读写与 Metadata 只读；仅能访问安装时选中的仓库。'
              : '通过 GitLab 官方页面授权本设备；当前申请 api 权限（可访问账号可见的项目），权限范围较宽，建议仅在个人或受信账号使用。'}
          </p>
        </div>
        <Button
          variant="secondary"
          icon={<LogIn size={16} />}
          loading={oauth.oauthBusy}
          disabled={!oauth.oauthAvailable || oauth.oauthBusy || verifying || oauthFlow?.status === 'waiting'}
          onClick={() => void oauth.handleStart()}
        >
          {oauthFlow?.status === 'waiting' ? '等待授权确认…' : `使用 ${providerInfo.name} 授权登录`}
        </Button>
      </div>
      {oauthInstallUrl ? (
            <div className={cn(styles['oauth-install-guide'], 'oauth-install-guide')}>
          <span>
            首次使用请先
            <a
              href={oauthInstallUrl}
              target="_blank"
              rel="noreferrer noopener"
              onClick={(event) => onOpenExternalLink(event, oauthInstallUrl)}
            >
              安装 LanStock Sync GitHub App <ExternalLink size={12} />
            </a>
          </span>
          <span>安装时只选择需要同步（或允许 LanStock 创建同步仓库）的仓库。</span>
        </div>
      ) : null}
            <details className={cn(styles['oauth-setup'], 'oauth-setup')}>
        <summary>自定义 OAuth Client ID（可选）</summary>
        {oauth.oauthCustomizable ? (
          <>
            <p>
              发布版本已内置可直接登录的应用，无需填写 Client ID；只有需要使用自己的 OAuth 应用时才在此填写。
              {provider === 'github'
                ? ' 自定义 GitHub App 需启用 Device Flow，并按需授予 Contents 读写、Repository creation 读写（用于创建私有同步仓库）。'
                : ' 自定义 GitLab OAuth Application 需启用 Device authorization grant（Confidential: No），并允许 api scope（GitLab 17.1+）。'}
              {' '}Client ID 只保存在当前设备，不随同步上传；部署环境变量显式配置时优先于本机配置。
            </p>
            <div className={styles['oauth-client-row']}>
              <Input
                id="oauth-client-id"
                value={oauth.oauthClientIdInput}
                onChange={(e) => oauth.setOAuthClientIdInput(e.target.value)}
                placeholder={provider === 'github' ? 'GitHub App Client ID' : 'GitLab Application ID'}
                autoComplete="off"
                spellCheck={false}
              />
              <Button variant="secondary" size="sm" onClick={oauth.handleSaveClientId} disabled={!oauth.oauthClientIdInput.trim()}>
                保存并启用
              </Button>
            </div>
            <a
              href={oauth.oauthHelpUrl}
              target="_blank"
              rel="noreferrer noopener"
              className={styles['oauth-help-link']}
              onClick={(event) => onOpenExternalLink(event, oauth.oauthHelpUrl)}
            >
              {provider === 'github' ? '前往 GitHub 创建 GitHub App' : '前往 GitLab 创建 OAuth 应用'} <ExternalLink size={12} />
            </a>
          </>
        ) : (
          <p>
            当前 Client ID 由部署环境固定，设备本机自定义不会覆盖；如需调整请修改服务端环境变量或重新构建客户端。
          </p>
        )}
      </details>
      {oauth.oauthCustomActive ? (
                <div className={cn(styles['oauth-local-note'], 'oauth-local-note')}>
          <span><ShieldCheck size={14} /> 使用本设备保存的 OAuth Client ID：<code>{oauth.runtimeClientId}</code></span>
          <button type="button" className={styles['copy-inline']} onClick={oauth.handleRemoveClientId}>移除配置</button>
        </div>
      ) : null}
      {oauth.oauthError && !oauthFlow ? (
        <InlineAlert tone="danger" icon={<AlertTriangle size={16} />} title="直接登录授权未完成" className={styles['wizard-error']}>
          <span>{oauth.oauthError}</span>
        </InlineAlert>
      ) : null}
      {oauthFlow ? (
              <div className={`${styles['oauth-flow']} oauth-flow ${oauthFlow.status === 'waiting' ? 'is-waiting' : 'is-failed'}`} role="status" aria-live="polite">
          {oauthFlow.status === 'waiting' ? (
            <>
              <div className={styles['oauth-flow-head']}>
                <div>
                  <strong>在系统浏览器中完成 {providerInfo.name} 授权</strong>
                  <p>
                    {oauth.mobileOAuthClient
                      ? `手机端不会自动打开浏览器。请先复制下方一次性代码，再点击“打开授权页面”，在 ${providerInfo.name} 授权页面中输入并确认；完成后本页会自动登录。`
                      : `复制下方一次性代码，在 ${providerInfo.name} 授权页面中输入并确认；完成后本页会自动登录。`}
                  </p>
                </div>
                <span className={styles['oauth-timer']}><Clock size={13} /> {formatCountdown(oauth.oauthRemaining)}</span>
              </div>
              <div className={styles['oauth-code-row']}>
                <code className={styles['oauth-code-value']} data-testid="oauth-user-code">{oauthFlow.userCode}</code>
                <Button variant="secondary" size="sm" icon={<Copy size={14} />} onClick={() => void oauth.handleCopyCode()}>复制代码</Button>
                <Button variant={oauth.mobileOAuthClient ? 'primary' : 'secondary'} size="sm" icon={<ExternalLink size={14} />} onClick={() => void oauth.handleOpenAuthPage()}>打开授权页面</Button>
                <Button variant="ghost" size="sm" onClick={oauth.handleCancel}>取消</Button>
              </div>
                <p className={cn(styles['oauth-url'], 'oauth-url')}>
                授权页面：<a
                  href={oauthFlow.verificationUriComplete ?? oauthFlow.verificationUri}
                  target="_blank"
                  rel="noreferrer noopener"
                  onClick={(event) =>
                    onOpenExternalLink(
                      event,
                      oauthFlow.verificationUriComplete ?? oauthFlow.verificationUri
                    )
                  }
                >
                  {oauthFlow.verificationUriComplete ?? oauthFlow.verificationUri}
                </a>
              </p>
                <div className={cn(styles['oauth-waiting'], 'oauth-waiting')}>
                <Loader2 size={14} className="spin" />
                {oauth.mobileOAuthClient
                  ? '请先复制一次性代码，再手动打开授权页面并输入代码；完成后本页会自动登录。'
                  : '等待授权确认… 如系统浏览器未自动打开，请点击“打开授权页面”。'}
              </div>
            </>
          ) : (
            <>
              <p>
                {oauthFlow.status === 'expired'
                  ? '授权码已过期，请重新发起直接登录授权。'
                  : oauthFlow.status === 'denied'
                    ? '你已取消或拒绝了授权，可重新发起授权。'
                    : oauth.oauthError || '直接登录授权未完成，请重新发起或使用访问令牌登录。'}
              </p>
              <div className={styles['oauth-code-row']}>
                <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={() => void oauth.handleStart()} disabled={oauth.oauthBusy}>重新发起授权</Button>
                <Button variant="ghost" size="sm" onClick={oauth.handleCancel}>关闭</Button>
              </div>
            </>
          )}
        </div>
      ) : null}
      <div className={styles['oauth-divider']}><span>或使用个人访问令牌</span></div>
    </div>
  );
}
