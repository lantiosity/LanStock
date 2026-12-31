import { useCallback, useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Cloud,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  History,
  Info,
  KeyRound,
  Link2,
  Loader2,
  LogIn,
  Lock,
  Monitor,
  Plus,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Smartphone,
  Trash2
} from 'lucide-react';
import type {
  GitAccount,
  GitOAuthProviderId,
  GitOAuthStartResponse,
  GitOAuthStatusResponse,
  GitProviderId,
  GitRepoInfo
} from '@shared/contracts';
import type { SyncConfig, SyncLogEntry } from '@/types';
import { repo } from '@/db/repository';
import { gitClient, GIT_PROVIDERS } from '@/lib/sync/client';
import { gitSyncSessionKey, releaseConflictingGitBinding, withSyncTargetBindingLock } from '@/lib/sync/engine';
import { isMobileOAuthClient, shouldAutoOpenOAuthPage } from '@/lib/oauth-browser';
import { openExternalPage } from '@/lib/external-browser';
import { useApp } from '@/context/AppContext';
import { useSync } from '@/context/SyncContext';
import { useConfirm } from '@/context/ConfirmContext';
import { useToast } from '@/context/ToastContext';
import { PageHeader, InlineAlert, SectionHeading } from '@/components/ui/Misc';
import { Button, buttonClass } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Field, Input } from '@/components/ui/Field';
import { Switch } from '@/components/ui/Misc';
import { Modal } from '@/components/ui/Modal';
import { cn } from '@/lib/cn';
import { formatDateTime, formatNumber, relativeTime } from '@/lib/format';

const OAUTH_CLIENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;

type OAuthFlowState = GitOAuthStartResponse & {
  /** 本设备自定义的 Client ID；使用部署配置或内置默认时为 undefined */
  clientId?: string;
  expiresAt: number;
  status: 'waiting' | 'error' | 'expired' | 'denied';
};

type OAuthGrantInfo = {
  provider: GitOAuthProviderId;
  clientId?: string;
  refreshToken?: string;
  tokenExpiresAt?: number;
  refreshTokenExpiresAt?: number;
};

function isOAuthProvider(provider: GitProviderId): provider is GitOAuthProviderId {
  return provider === 'github' || provider === 'gitlab';
}

function oauthStorageKey(provider: GitOAuthProviderId): string {
  return `lanstock.oauth.clientId.${provider}`;
}

function readStoredOAuthClientId(provider: GitProviderId): string {
  if (!isOAuthProvider(provider)) return '';
  try {
    return localStorage.getItem(oauthStorageKey(provider))?.trim() ?? '';
  } catch {
    return '';
  }
}

function storeOAuthClientId(provider: GitOAuthProviderId, value: string): void {
  try {
    if (value) localStorage.setItem(oauthStorageKey(provider), value);
    else localStorage.removeItem(oauthStorageKey(provider));
  } catch {
    // 隐私模式禁用 localStorage 时忽略；本次会话仍可继续使用。
  }
}

function formatCountdown(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}

function ProviderMark({ provider, size = 'md' }: { provider: GitProviderId; size?: 'sm' | 'md' | 'lg' }) {
  const p = GIT_PROVIDERS.find((x) => x.id === provider)!;
  return (
    <span
      className={cn('provider-mark', `provider-${provider}`, `mark-${size}`)}
      style={{ background: p.color }}
      aria-hidden="true"
    >
      {p.shortName}
    </span>
  );
}

function SetupWizard() {
  const { refresh } = useApp();
  const { syncNow } = useSync();
  const toast = useToast();
  const [provider, setProvider] = useState<GitProviderId>('github');
  const [token, setToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [account, setAccount] = useState<GitAccount | null>(null);
  const [repoMode, setRepoMode] = useState<'create' | 'existing'>('create');
  const [repoName, setRepoName] = useState('lanstock-sync');
  const [existingRepo, setExistingRepo] = useState('');
  const [encryption, setEncryption] = useState(true);
  const [passphrase, setPassphrase] = useState('');
  const [passphrase2, setPassphrase2] = useState('');
  const [wizardError, setWizardError] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [oauthStatus, setOAuthStatus] = useState<GitOAuthStatusResponse['providers'] | null>(null);
  const [oauthFlow, setOAuthFlow] = useState<OAuthFlowState | null>(null);
  const [oauthGrant, setOAuthGrant] = useState<OAuthGrantInfo | null>(null);
  const [oauthBusy, setOAuthBusy] = useState(false);
  const [oauthError, setOAuthError] = useState('');
  const [runtimeClientId, setRuntimeClientId] = useState(() => readStoredOAuthClientId('github'));
  const [oauthClientIdInput, setOAuthClientIdInput] = useState(() => readStoredOAuthClientId('github'));
  const [oauthNow, setOAuthNow] = useState(() => Date.now());

  const providerInfo = GIT_PROVIDERS.find((p) => p.id === provider)!;
  const mobileOAuthClient = isMobileOAuthClient(
    import.meta.env.VITE_TARGET,
    typeof navigator === 'undefined' ? '' : navigator.userAgent
  );
  const oauthSupported = isOAuthProvider(provider);
  const oauthEnvEnabled = Boolean(oauthStatus?.[provider]?.enabled);
  const oauthCustomizable = oauthStatus?.[provider]?.customizable !== false;
  const oauthCustomActive = Boolean(runtimeClientId) && oauthCustomizable;
  const oauthAvailable = oauthSupported && (oauthEnvEnabled || oauthCustomActive);
  const oauthInstallUrl =
    provider === 'github' && oauthSupported && oauthStatus?.github?.installUrl && !oauthCustomActive
      ? oauthStatus.github.installUrl
      : null;
  const oauthHelpUrl =
    provider === 'github'
      ? 'https://github.com/settings/apps/new'
      : 'https://gitlab.com/-/user_settings/applications';
  const oauthRemaining = oauthFlow ? Math.max(0, Math.ceil((oauthFlow.expiresAt - oauthNow) / 1000)) : 0;

  const verifyGitToken = useCallback(
    async (providerId: GitProviderId, rawToken: string, viaOAuth: boolean): Promise<boolean> => {
      const info = GIT_PROVIDERS.find((p) => p.id === providerId)!;
      setVerifying(true);
      setWizardError('');
      if (!viaOAuth) setOAuthGrant(null);
      try {
        const acc = await gitClient.verify(providerId, rawToken);
        setToken(rawToken);
        setAccount(acc);
        setExistingRepo(`${acc.login}/lanstock-sync`);
        setOAuthFlow(null);
        setOAuthError('');
        toast.success(`已登录 ${info.name}`, viaOAuth ? `授权成功，账号：${acc.login}` : `账号：${acc.login}`);
        return true;
      } catch (err) {
        setAccount(null);
        const message = err instanceof Error ? err.message : '访问令牌验证失败，请检查令牌与网络';
        if (viaOAuth) {
          setOAuthGrant(null);
          setOAuthError(message);
        } else setWizardError(message);
        return false;
      } finally {
        setVerifying(false);
      }
    },
    [toast]
  );

  useEffect(() => {
    let cancelled = false;
    void gitClient
      .oauthStatus()
      .then((res) => {
        if (!cancelled) setOAuthStatus(res.providers);
      })
      .catch(() => {
        // 旧服务端或网络不可用时静默回退到访问令牌登录
        if (!cancelled) setOAuthStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const stored = readStoredOAuthClientId(provider);
    setRuntimeClientId(stored);
    setOAuthClientIdInput(stored);
  }, [provider]);

  useEffect(() => {
    if (!oauthFlow || oauthFlow.status !== 'waiting') return;
    setOAuthNow(Date.now());
    const id = window.setInterval(() => setOAuthNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [oauthFlow]);

  useEffect(() => {
    const flow = oauthFlow;
    if (!flow || flow.status !== 'waiting') return;
    let cancelled = false;
    let timer: number | undefined;
    let interval = Math.max(1, flow.interval);
    const finishWith = (status: 'error' | 'expired' | 'denied') => {
      if (cancelled) return;
      setOAuthFlow((prev) => (prev && prev.deviceCode === flow.deviceCode ? { ...prev, status } : prev));
    };
    const pollOnce = async (): Promise<void> => {
      if (cancelled) return;
      if (Date.now() >= flow.expiresAt) {
        finishWith('expired');
        return;
      }
      try {
        const result = await gitClient.oauthPoll(flow.provider, flow.deviceCode, flow.clientId);
        if (cancelled) return;
        if (result.status === 'success') {
          const grantedAt = Date.now();
          setToken(result.token);
          setOAuthGrant({
            provider: flow.provider,
            clientId: flow.clientId,
            refreshToken: result.refreshToken,
            tokenExpiresAt: result.expiresIn ? grantedAt + result.expiresIn * 1000 : undefined,
            refreshTokenExpiresAt: result.refreshTokenExpiresIn
              ? grantedAt + result.refreshTokenExpiresIn * 1000
              : undefined
          });
          const ok = await verifyGitToken(flow.provider, result.token, true);
          if (!cancelled && !ok) finishWith('error');
          return;
        }
        if (result.status === 'expired') {
          finishWith('expired');
          return;
        }
        if (result.status === 'denied') {
          finishWith('denied');
          return;
        }
        if (result.status === 'slow_down') interval = Math.max(interval + 5, result.interval || 0);
        if (Date.now() >= flow.expiresAt) {
          finishWith('expired');
          return;
        }
        if (!cancelled) timer = window.setTimeout(() => void pollOnce(), interval * 1000);
      } catch (err) {
        if (cancelled) return;
        setOAuthError(err instanceof Error ? err.message : '查询授权状态失败，请重新发起授权');
        finishWith('error');
      }
    };
    timer = window.setTimeout(() => void pollOnce(), interval * 1000);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [oauthFlow, verifyGitToken]);

  const switchProvider = (next: GitProviderId) => {
    setProvider(next);
    setAccount(null);
    setToken('');
    setWizardError('');
    setExistingRepo('');
    setShowToken(false);
    setOAuthFlow(null);
    setOAuthGrant(null);
    setOAuthError('');
    setOAuthNow(Date.now());
  };

  const handleVerify = async () => {
    setWizardError('');
    const t = token.trim();
    if (!t) {
      setWizardError('请先填写访问令牌');
      return;
    }
    await verifyGitToken(provider, t, false);
  };

  const handleOAuthStart = async () => {
    if (!isOAuthProvider(provider)) return;
    if (!oauthAvailable) {
      setOAuthError('直接登录授权暂不可用，请展开下方“自定义 OAuth Client ID”填写公开的 Client ID，或使用访问令牌登录');
      return;
    }
    const clientId = oauthCustomActive ? runtimeClientId : undefined;
    setOAuthBusy(true);
    setOAuthError('');
    setWizardError('');
    setOAuthGrant(null);
    try {
      const started = await gitClient.oauthStart(provider, clientId);
      const flow: OAuthFlowState = {
        ...started,
        clientId,
        expiresAt: Date.now() + started.expiresIn * 1000,
        status: 'waiting'
      };
      setOAuthNow(Date.now());
      setOAuthFlow(flow);
      if (shouldAutoOpenOAuthPage(import.meta.env.VITE_TARGET, navigator.userAgent)) {
        try {
          await openExternalPage(started.verificationUriComplete ?? started.verificationUri);
        } catch {
          // 浏览器未能自动打开时，授权面板仍提供可点击的授权页面链接。
        }
      }
    } catch (err) {
      setOAuthError(err instanceof Error ? err.message : '发起直接登录授权失败，请稍后重试');
    } finally {
      setOAuthBusy(false);
    }
  };

  const handleOpenAuthPage = async () => {
    if (!oauthFlow) return;
    try {
      await openExternalPage(oauthFlow.verificationUriComplete ?? oauthFlow.verificationUri);
    } catch {
      setOAuthError('无法打开授权页面，请复制授权页面链接后在浏览器中手动打开');
    }
  };

  const handleOpenExternalLink = (event: ReactMouseEvent<HTMLAnchorElement>, url: string) => {
    event.preventDefault();
    void openExternalPage(url).catch(() => {
      toast.error('无法打开系统浏览器', '请复制链接后在浏览器中手动打开');
    });
  };

  const handleCopyOAuthCode = async () => {
    if (!oauthFlow) return;
    try {
      await navigator.clipboard.writeText(oauthFlow.userCode);
      toast.success('授权码已复制', oauthFlow.userCode);
    } catch {
      toast.error('复制失败', '请手动选择并复制一次性授权码');
    }
  };

  const handleCancelOAuth = () => {
    setOAuthFlow(null);
    setOAuthGrant(null);
    setOAuthError('');
  };

  const handleSaveOAuthClientId = () => {
    if (!isOAuthProvider(provider)) return;
    const value = oauthClientIdInput.trim();
    if (!OAUTH_CLIENT_ID_RE.test(value)) {
      setOAuthError('OAuth Client ID 格式不正确：应为 8–128 位字母、数字、点、下划线或短横线');
      return;
    }
    storeOAuthClientId(provider, value);
    setRuntimeClientId(value);
    setOAuthClientIdInput(value);
    setOAuthFlow(null);
    setOAuthGrant(null);
    setOAuthError('');
  };

  const handleRemoveOAuthClientId = () => {
    if (!isOAuthProvider(provider)) return;
    storeOAuthClientId(provider, '');
    setRuntimeClientId('');
    setOAuthClientIdInput('');
    setOAuthFlow(null);
    setOAuthGrant(null);
    setOAuthError('');
  };

  const handleConnect = async () => {
    setWizardError('');
    if (!account) {
      setWizardError('请先完成第一步：验证并登录 Git 账号');
      return;
    }
    const t = token.trim();
    let repoInfo: GitRepoInfo;
    const name = repoName.trim();
    if (repoMode === 'create') {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,79}$/.test(name)) {
        setWizardError('仓库名称需为 2–80 位字母、数字、点、下划线或短横线，且以字母或数字开头');
        return;
      }
    } else {
      const slash = existingRepo.lastIndexOf('/');
      if (slash <= 0 || slash === existingRepo.length - 1) {
        setWizardError('请按 “owner/repo” 格式填写已有仓库路径，例如 alice/lanstock-sync');
        return;
      }
    }
    if (encryption) {
      if (passphrase.length < 8) {
        setWizardError('端到端加密口令至少需要 8 位字符');
        return;
      }
      if (passphrase !== passphrase2) {
        setWizardError('两次输入的同步口令不一致');
        return;
      }
    }
    setConnecting(true);
    try {
      if (repoMode === 'create') {
        repoInfo = await gitClient.createRepo(provider, t, name, 'LanStock 库存同步专用仓库（端到端加密数据交换）');
      } else {
        const slash = existingRepo.lastIndexOf('/');
        const owner = existingRepo.slice(0, slash).trim();
        const repoNamePart = existingRepo.slice(slash + 1).trim();
        repoInfo = await gitClient.getRepo(provider, t, owner, repoNamePart);
      }
      if (!repoInfo.private) {
        throw new Error('这个仓库当前是公开仓库。LanStock 只允许使用私有仓库进行同步，请先将仓库设为私有，或返回创建新仓库。');
      }
      const grant = oauthGrant && oauthGrant.provider === provider ? oauthGrant : null;
      const config: SyncConfig = {
        provider,
        token: t,
        ...(grant?.refreshToken ? { refreshToken: grant.refreshToken } : {}),
        ...(grant?.tokenExpiresAt ? { tokenExpiresAt: grant.tokenExpiresAt } : {}),
        ...(grant?.refreshTokenExpiresAt ? { refreshTokenExpiresAt: grant.refreshTokenExpiresAt } : {}),
        ...(grant?.clientId ? { oauthClientId: grant.clientId } : {}),
        accountLogin: account.login,
        accountName: account.name || account.login,
        accountAvatarUrl: account.avatarUrl || '',
        accountHtmlUrl: account.htmlUrl || '',
        owner: repoInfo.owner,
        repo: repoInfo.name,
        repoId: repoInfo.id,
        branch: repoInfo.branch,
        repoUrl: repoInfo.url,
        encryption,
        passphrase: encryption ? passphrase : '',
        autoSync: true,
        createdAt: new Date().toISOString(),
        lastSyncAt: null,
        lastStatus: 'idle',
        lastMessage: '',
        lastError: '',
        lastRemoteVersion: null,
        lastRemoteRevision: null,
        lastSummary: ''
      };
      const bindingKey = gitSyncSessionKey(config);
      const TEAM_CONFLICT =
        '团队服务器存储已启用，已取消 Git 同步绑定。请先在「团队服务器」页退出后再连接 Git 同步。';
      // N02：与团队服务器连接共用短临界区互斥，并在临界区内以当时生效的持久化配置为准复核，
      // 保证两个目标不会同时绑定成功，更不会把 Git 私有仓库数据上传到团队端。
      await withSyncTargetBindingLock(async () => {
        const [team, existing] = await Promise.all([repo.getServerStorageConfig(), repo.getSyncConfig()]);
        if (team?.enabled) throw new Error(TEAM_CONFLICT);
        if (existing?.token && existing.repo) {
          throw new Error('已有其他 Git 同步绑定生效，已取消本次绑定；请刷新页面查看当前连接。');
        }
        await repo.saveSyncConfig(config);
        // 保存后再复核一次：若团队连接在保存瞬间由其他标签页生效，撤回本次刚写入的冲突配置，
        // 绝不改动团队配置或本机库存数据。
        const teamAfter = await repo.getServerStorageConfig();
        if (teamAfter?.enabled) {
          const current = await repo.getSyncConfig();
          if (current && gitSyncSessionKey(current) === bindingKey) await repo.saveSyncConfig(null);
          throw new Error(TEAM_CONFLICT);
        }
      });
      // 首次同步内部会在开始/读远端后/写本地前/上传前/上传后逐次核对持久化会话绑定。
      const outcome = await syncNow(undefined, { quiet: true });
      if (outcome.aborted) {
        // 会话被团队连接或新的绑定替代：仅清理仍属于本次且因冲突目标生效而失效的 Git 配置。
        const cleaned = await releaseConflictingGitBinding(repo, bindingKey);
        await refresh().catch(() => undefined);
        if (cleaned) toast.error('Git 同步绑定已取消', TEAM_CONFLICT);
        throw new Error(cleaned ? TEAM_CONFLICT : outcome.error || '同步连接已变更，已取消本次 Git 绑定');
      }
      await refresh().catch(() => undefined);
      if (outcome.ok) {
        toast.success('多端同步已开启', '私有仓库已绑定，首次同步完成。现在可以在其他设备上连接同一个仓库。');
      } else {
        toast.error('仓库已绑定，但首次同步未完成', outcome.error ?? '请检查同步口令或访问令牌后重试。');
      }
    } catch (err) {
      setWizardError(err instanceof Error ? err.message : '绑定仓库失败，请稍后重试');
    } finally {
      setConnecting(false);
    }
  };

  return (
    <div className="sync-setup-grid">
      <div className="card sync-wizard">
        <div className="wizard-head">
          <div>
            <span className="eyebrow">GET STARTED</span>
            <h2>连接你的 Git 私有仓库</h2>
            <p>只需一次设置。之后每台设备连接同一个仓库，就能通过同一套口令安全合并库存流水。</p>
          </div>
          <Badge tone="green"><Lock size={13} /> 端到端加密</Badge>
        </div>

        <div className="wizard-steps">
          <span className="wizard-step-pill is-active"><i>1</i> 选择平台并登录</span>
          <span className="wizard-step-line" />
          <span className={cn('wizard-step-pill', account && 'is-active')}><i>2</i> 绑定私有仓库</span>
          <span className="wizard-step-line" />
          <span className={cn('wizard-step-pill', account && 'is-soft')}><i>3</i> 安全设置</span>
        </div>

        {wizardError && (
          <InlineAlert tone="danger" icon={<AlertTriangle size={18} />} title="请检查以下问题" className="wizard-error">
            {wizardError}
            {wizardError.includes('同名仓库已存在') && (
              <div className="wizard-error-hint">
                可以切换到第二步的“绑定已有仓库”，填写相同路径后继续；也可以更换一个仓库名称。
              </div>
            )}
          </InlineAlert>
        )}

        <section className="wizard-section">
          <div className="wizard-section-head">
            <span className="wizard-num">01</span>
            <div>
              <h3>选择 Git 平台并登录</h3>
              <p>LanStock 不运营中心服务器，仓库创建在你的 Git 账号下。GitHub / GitLab 可直接授权登录，也可手动填写个人访问令牌；登录得到的访问令牌只保存在当前设备本地，用于向对应平台发起请求。</p>
            </div>
          </div>
          <div className="provider-grid" role="radiogroup" aria-label="选择 Git 平台">
            {GIT_PROVIDERS.map((p) => (
              <button
                key={p.id}
                type="button"
                role="radio"
                aria-checked={provider === p.id}
                className={cn('provider-card', provider === p.id && 'is-active')}
                onClick={() => switchProvider(p.id)}
                disabled={verifying || connecting}
              >
                <ProviderMark provider={p.id} size="md" />
                <span>
                  <strong>{p.name}</strong>
                  <small>{p.host}</small>
                </span>
                <span className="provider-radio">{provider === p.id && <Check size={13} />}</span>
              </button>
            ))}
          </div>

          {!account ? (
            <div className="token-entry">
              {provider === 'gitee' ? (
                <p className="oauth-unsupported">Gitee 暂不支持 OAuth 设备授权直接登录，请使用下方个人访问令牌登录。</p>
              ) : null}
              {oauthSupported && oauthStatus ? (
                <div className="oauth-entry">
                  <div className="oauth-head">
                    <div>
                      <strong><LogIn size={15} /> 直接登录授权</strong>
                      <p>
                        {provider === 'github'
                          ? oauthCustomActive
                            ? '通过本设备自定义的 GitHub App 授权；可访问范围由该 App 的细粒度权限与安装时选择的仓库决定。'
                            : '通过内置 GitHub App 细粒度授权，只申请 Contents 读写、Repository creation 读写与 Metadata 只读；仅能访问安装时选中的仓库。'
                          : '通过 GitLab 官方页面授权本设备；当前申请 api 权限（可访问账号可见的项目），权限范围较宽，建议仅在个人或受信账号使用。'}
                      </p>
                    </div>
                    <Button
                      variant="secondary"
                      icon={<LogIn size={16} />}
                      loading={oauthBusy}
                      disabled={!oauthAvailable || oauthBusy || verifying || oauthFlow?.status === 'waiting'}
                      onClick={() => void handleOAuthStart()}
                    >
                      {oauthFlow?.status === 'waiting' ? '等待授权确认…' : `使用 ${providerInfo.name} 授权登录`}
                    </Button>
                  </div>
                  {oauthInstallUrl ? (
                    <div className="oauth-install-guide">
                      <span>
                        首次使用请先
                        <a
                          href={oauthInstallUrl}
                          target="_blank"
                          rel="noreferrer noopener"
                          onClick={(event) => handleOpenExternalLink(event, oauthInstallUrl)}
                        >
                          安装 LanStock Sync GitHub App <ExternalLink size={12} />
                        </a>
                      </span>
                      <span>安装时只选择需要同步（或允许 LanStock 创建同步仓库）的仓库。</span>
                    </div>
                  ) : null}
                  <details className="oauth-setup">
                    <summary>自定义 OAuth Client ID（可选）</summary>
                    {oauthCustomizable ? (
                      <>
                        <p>
                          发布版本已内置可直接登录的应用，无需填写 Client ID；只有需要使用自己的 OAuth 应用时才在此填写。
                          {provider === 'github'
                            ? ' 自定义 GitHub App 需启用 Device Flow，并按需授予 Contents 读写、Repository creation 读写（用于创建私有同步仓库）。'
                            : ' 自定义 GitLab OAuth Application 需启用 Device authorization grant（Confidential: No），并允许 api scope（GitLab 17.1+）。'}
                          {' '}Client ID 只保存在当前设备，不随同步上传；部署环境变量显式配置时优先于本机配置。
                        </p>
                        <div className="oauth-client-row">
                          <Input
                            id="oauth-client-id"
                            value={oauthClientIdInput}
                            onChange={(e) => setOAuthClientIdInput(e.target.value)}
                            placeholder={provider === 'github' ? 'GitHub App Client ID' : 'GitLab Application ID'}
                            autoComplete="off"
                            spellCheck={false}
                          />
                          <Button variant="secondary" size="sm" onClick={handleSaveOAuthClientId} disabled={!oauthClientIdInput.trim()}>
                            保存并启用
                          </Button>
                        </div>
                        <a
                          href={oauthHelpUrl}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="oauth-help-link"
                          onClick={(event) => handleOpenExternalLink(event, oauthHelpUrl)}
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
                  {oauthCustomActive ? (
                    <div className="oauth-local-note">
                      <span><ShieldCheck size={14} /> 使用本设备保存的 OAuth Client ID：<code>{runtimeClientId}</code></span>
                      <button type="button" className="copy-inline" onClick={handleRemoveOAuthClientId}>移除配置</button>
                    </div>
                  ) : null}
                  {oauthError && !oauthFlow ? (
                    <InlineAlert tone="danger" icon={<AlertTriangle size={16} />} title="直接登录授权未完成" className="wizard-error">
                      <span>{oauthError}</span>
                    </InlineAlert>
                  ) : null}
                  {oauthFlow ? (
                    <div className={`oauth-flow ${oauthFlow.status === 'waiting' ? 'is-waiting' : 'is-failed'}`} role="status" aria-live="polite">
                      {oauthFlow.status === 'waiting' ? (
                        <>
                          <div className="oauth-flow-head">
                            <div>
                              <strong>在系统浏览器中完成 {providerInfo.name} 授权</strong>
                              <p>
                                {mobileOAuthClient
                                  ? `手机端不会自动打开浏览器。请先复制下方一次性代码，再点击“打开授权页面”，在 ${providerInfo.name} 授权页面中输入并确认；完成后本页会自动登录。`
                                  : `复制下方一次性代码，在 ${providerInfo.name} 授权页面中输入并确认；完成后本页会自动登录。`}
                              </p>
                            </div>
                            <span className="oauth-timer"><Clock size={13} /> {formatCountdown(oauthRemaining)}</span>
                          </div>
                          <div className="oauth-code-row">
                            <code className="oauth-code-value" data-testid="oauth-user-code">{oauthFlow.userCode}</code>
                            <Button variant="secondary" size="sm" icon={<Copy size={14} />} onClick={() => void handleCopyOAuthCode()}>复制代码</Button>
                            <Button variant={mobileOAuthClient ? 'primary' : 'secondary'} size="sm" icon={<ExternalLink size={14} />} onClick={() => void handleOpenAuthPage()}>打开授权页面</Button>
                            <Button variant="ghost" size="sm" onClick={handleCancelOAuth}>取消</Button>
                          </div>
                          <p className="oauth-url">
                            授权页面：<a
                              href={oauthFlow.verificationUriComplete ?? oauthFlow.verificationUri}
                              target="_blank"
                              rel="noreferrer noopener"
                              onClick={(event) =>
                                handleOpenExternalLink(
                                  event,
                                  oauthFlow.verificationUriComplete ?? oauthFlow.verificationUri
                                )
                              }
                            >
                              {oauthFlow.verificationUriComplete ?? oauthFlow.verificationUri}
                            </a>
                          </p>
                          <div className="oauth-waiting">
                            <Loader2 size={14} className="spin" />
                            {mobileOAuthClient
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
                                : oauthError || '直接登录授权未完成，请重新发起或使用访问令牌登录。'}
                          </p>
                          <div className="oauth-code-row">
                            <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={() => void handleOAuthStart()} disabled={oauthBusy}>重新发起授权</Button>
                            <Button variant="ghost" size="sm" onClick={handleCancelOAuth}>关闭</Button>
                          </div>
                        </>
                      )}
                    </div>
                  ) : null}
                  <div className="oauth-divider"><span>或使用个人访问令牌</span></div>
                </div>
              ) : null}
              <div className="token-help">
                <div>
                  <strong><KeyRound size={15} /> 如何获取访问令牌？</strong>
                  <p>{providerInfo.tokenHint}</p>
                </div>
                <a
                  href={providerInfo.tokenUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  className={buttonClass('secondary', 'sm')}
                  onClick={(event) => handleOpenExternalLink(event, providerInfo.tokenUrl)}
                >
                  前往 {providerInfo.host} 创建 <ExternalLink size={13} />
                </a>
              </div>
              <div className="token-input-row">
                <Field label={`${providerInfo.name} 访问令牌`} htmlFor="sync-token" hint="令牌不会上传到 LanStock 的任何服务器，也不会写入同步仓库。">
                  <div className="token-input-wrap">
                    <Input
                      id="sync-token"
                      type={showToken ? 'text' : 'password'}
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      placeholder={provider === 'github' ? 'ghp_… 或 github_pat_…' : provider === 'gitee' ? '在 Gitee 设置中生成的私人令牌' : 'glpat-…'}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <button type="button" className="token-eye" onClick={() => setShowToken((v) => !v)} aria-label={showToken ? '隐藏令牌' : '显示令牌'}>
                      {showToken ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                </Field>
                <Button icon={<ArrowRight size={16} />} loading={verifying} onClick={() => void handleVerify()} disabled={!token.trim()}>
                  {verifying ? '验证中…' : '验证并登录'}
                </Button>
              </div>
            </div>
          ) : (
            <div className="account-card">
              <span className="account-avatar">
                {account.avatarUrl ? <img src={account.avatarUrl} alt="" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.style.display = 'none'; }} /> : null}
                {account.login.slice(0, 1).toUpperCase()}
              </span>
              <div className="account-main">
                <div><strong>{account.name || account.login}</strong><Badge tone="green" dot>已登录</Badge></div>
                <span>@{account.login} · {providerInfo.name}</span>
              </div>
              <Button
                variant="ghost"
                size="sm"
                icon={<RefreshCw size={14} />}
                onClick={() => {
                  setAccount(null);
                  setExistingRepo('');
                  setWizardError('');
                }}
              >
                切换账号
              </Button>
            </div>
          )}
        </section>

        <section className={cn('wizard-section', !account && 'is-locked')}>
          <div className="wizard-section-head">
            <span className="wizard-num">02</span>
            <div>
              <h3>创建或绑定数据交换私有仓库</h3>
              <p>LanStock 会在专用仓库中维护一个 <code>lanstock-sync.json</code> 文件，仅用于数据同步，不会改动仓库里的其他文件。</p>
            </div>
          </div>
          {!account ? (
            <div className="wizard-locked"><Lock size={16} /> 完成第一步登录后，即可继续创建或绑定仓库。</div>
          ) : (
            <div className="repo-bind-area">
              <div className="segmented-tabs" role="tablist" aria-label="仓库方式">
                <button type="button" role="tab" aria-selected={repoMode === 'create'} className={repoMode === 'create' ? 'is-active' : ''} onClick={() => setRepoMode('create')}>
                  <Plus size={15} /> 创建新仓库（推荐）
                </button>
                <button type="button" role="tab" aria-selected={repoMode === 'existing'} className={repoMode === 'existing' ? 'is-active' : ''} onClick={() => setRepoMode('existing')}>
                  <Link2 size={15} /> 绑定已有仓库
                </button>
              </div>
              {repoMode === 'create' ? (
                <div className="repo-mode-body">
                  <Field label="私有仓库名称" htmlFor="sync-repo-name" hint={`将创建在 ${account.login} 名下，可见性固定为 Private（私有），并自动初始化 README。`}>
                    <div className="repo-name-input">
                      <span>{account.login} /</span>
                      <Input id="sync-repo-name" value={repoName} onChange={(e) => setRepoName(e.target.value)} placeholder="lanstock-sync" maxLength={80} />
                    </div>
                  </Field>
                  <div className="repo-note">
                    <Info size={15} />
                    <span>建议使用默认名称 <code>lanstock-sync</code>。每个工作区使用一个专用仓库；创建需要对应令牌具备创建仓库的权限。</span>
                  </div>
                </div>
              ) : (
                <div className="repo-mode-body">
                  <Field label="已有仓库路径（owner/repo）" htmlFor="sync-existing-repo" hint="必须是你已有权限访问的私有仓库。另一台设备接入时也填写这个路径。">
                    <Input
                      id="sync-existing-repo"
                      value={existingRepo}
                      onChange={(e) => setExistingRepo(e.target.value)}
                      placeholder={`${account.login}/lanstock-sync`}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </Field>
                  <div className="repo-note">
                    <Info size={15} />
                    <span>如果该仓库里已经有 LanStock 同步数据，首次同步会提示输入原来的同步口令并合并两边数据；空仓库会直接开始新的同步。</span>
                  </div>
                </div>
              )}
            </div>
          )}
        </section>

        <section className={cn('wizard-section', !account && 'is-locked')}>
          <div className="wizard-section-head">
            <span className="wizard-num">03</span>
            <div>
              <h3>安全与同步口令</h3>
              <p>同步数据在离开设备前使用你的口令加密，仓库中只保存密文。Git 平台无法读取你的库存内容。</p>
            </div>
          </div>
          {!account ? (
            <div className="wizard-locked"><Lock size={16} /> 完成登录后即可设置同步口令。</div>
          ) : (
            <div className="security-setup">
              <div className="security-toggle-row">
                <div>
                  <strong><Lock size={15} /> 端到端加密（AES-256-GCM）</strong>
                  <small>强烈推荐。只有知道同步口令的设备才能解密并合并仓库里的库存数据。</small>
                </div>
                <Switch checked={encryption} onCheckedChange={setEncryption} label="端到端加密" />
              </div>
              {encryption ? (
                <div className="passphrase-grid">
                  <Field label="设置同步口令" htmlFor="sync-pass" hint="至少 8 位字符。所有同步设备必须使用完全相同的口令。">
                    <Input
                      id="sync-pass"
                      type="password"
                      value={passphrase}
                      onChange={(e) => setPassphrase(e.target.value)}
                      placeholder="例如一句只有你知道的长口令"
                      autoComplete="new-password"
                    />
                  </Field>
                  <Field label="再次输入同步口令" htmlFor="sync-pass2">
                    <Input
                      id="sync-pass2"
                      type="password"
                      value={passphrase2}
                      onChange={(e) => setPassphrase2(e.target.value)}
                      placeholder="再输入一次以防输错"
                      autoComplete="new-password"
                    />
                  </Field>
                </div>
              ) : (
                <InlineAlert tone="warning" icon={<AlertTriangle size={17} />} title="明文模式不安全">
                  关闭加密后，同步文件将以可读 JSON 保存在仓库中。任何能访问这个私有仓库的人都能看到库存与流水，不建议在真实工作区使用。
                </InlineAlert>
              )}
              <div className="passphrase-note">
                <KeyRound size={15} />
                <span>请妥善保存同步口令：它不会上传到任何服务器，遗失后无法从仓库恢复数据。新增设备时，在“绑定已有仓库”中输入同一口令即可。</span>
              </div>
            </div>
          )}
        </section>

        <div className="wizard-foot">
          <div className="wizard-foot-note">
            <ShieldCheck size={16} />
            <span>点击连接后，LanStock 会先在仓库中写入首个同步文件。第一次提交可能需要几秒钟。</span>
          </div>
          <Button
            size="lg"
            icon={connecting ? <Loader2 size={17} className="spin" /> : <Cloud size={17} />}
            loading={connecting}
            disabled={!account || verifying}
            onClick={() => void handleConnect()}
          >
            {connecting ? '正在创建仓库并首次同步…' : repoMode === 'create' ? '创建私有仓库并开始同步' : '绑定仓库并开始同步'}
          </Button>
        </div>
      </div>

      <aside className="sync-aside">
        <div className="sync-hero-card">
          <span className="sync-hero-glow" aria-hidden="true" />
          <div className="eyebrow light"><span className="eyebrow-dot" /> HOW IT WORKS</div>
          <h2>一台设备记录，<br />所有设备同步。</h2>
          <p>不需要公网 IP、NAS 或中心服务器。你的私有 Git 仓库就是安全的数据交换站。</p>
          <div className="sync-flow-mini">
            <div><Monitor size={18} /><span>电脑 A</span></div>
            <i><ArrowRight size={14} /></i>
            <div><Cloud size={18} /><span>私有仓库</span></div>
            <i><ArrowRight size={14} /></i>
            <div><Smartphone size={18} /><span>手机 B</span></div>
          </div>
        </div>
        <div className="card sync-explain-card">
          <h3><History size={18} /> 智能合并，而不是覆盖</h3>
          <ul>
            <li><strong>流水与单据只增不减</strong><span>多台设备离线各自入库、出库，重连后按唯一 ID 取并集，不会丢单。</span></li>
            <li><strong>物料信息按最新修改</strong><span>名称、库位、备注、规格参数、主图地址、图标偏好、库存成本与估值等全部文本信息随库存立即同步，并用混合逻辑时钟判断先后，避免旧覆盖新。</span></li>
            <li><strong>库存由流水重新计算</strong><span>同步后按合并的流水重放库存与移动加权成本，两端结果一致。</span></li>
            <li><strong>立创主图空闲同步</strong><span>主图图片不混入库存文本快照；空闲时自动从立创下载并缓存到本机，同时通过独立的图片资产文件在同步仓库或团队服务器间同步，不阻塞文本同步。</span></li>
            <li><strong>并发超卖自动校正</strong><span>极端情况下多台设备离线把同一批库存出超，合并时会生成可审计的“同步冲突校正”调整单。</span></li>
          </ul>
        </div>
        <div className="card sync-explain-card secure">
          <h3><Lock size={18} /> 你的数据，只属于你</h3>
          <ul className="plain-list">
            <li><CheckCircle2 size={15} /><span>库存保存在当前设备本地的 IndexedDB，不经过 LanStock 服务器。</span></li>
            <li><CheckCircle2 size={15} /><span>访问令牌（含 OAuth 授权所得）只保存在当前设备本地，只发送给对应的 Git 平台。</span></li>
            <li><CheckCircle2 size={15} /><span>端到端加密口令不会离开设备，仓库里只有 AES-256-GCM 密文。</span></li>
            <li><CheckCircle2 size={15} /><span>仓库必须为 Private；公开仓库会被拒绝绑定。</span></li>
          </ul>
        </div>
        <div className="sync-help-note">
          <Info size={15} />
          <span>电脑、手机与平板均可作为同步设备：可安装 Windows / Linux / Android 独立软件，或在浏览器中使用 Web/PWA；登录同一 Git 账号并绑定已有仓库即可同步。</span>
        </div>
      </aside>
    </div>
  );
}

function ConnectedSync() {
  const { syncConfig, syncLogs, devices, items, movements, operations, settings, refresh } = useApp();
  const { syncing, syncNow } = useSync();
  const toast = useToast();
  const confirm = useConfirm();
  const config = syncConfig as SyncConfig;
  const providerInfo = GIT_PROVIDERS.find((p) => p.id === config.provider)!;

  const [autoBusy, setAutoBusy] = useState(false);
  const [secOpen, setSecOpen] = useState(false);
  const [secEncryption, setSecEncryption] = useState(config.encryption);
  const [secPass, setSecPass] = useState('');
  const [secPass2, setSecPass2] = useState('');
  const [secError, setSecError] = useState('');
  const [secBusy, setSecBusy] = useState(false);

  const sortedDevices = useMemo(
    () =>
      devices.slice().sort((a, b) => {
        if (a.id === settings.deviceId) return -1;
        if (b.id === settings.deviceId) return 1;
        return b.lastSeenAt.localeCompare(a.lastSeenAt);
      }),
    [devices, settings.deviceId]
  );

  const isConnected = Boolean(config.token && config.repo);
  const activeItemCount = items.filter((i) => !i.deletedAt).length;
  const lastLogs: SyncLogEntry[] = syncLogs;

  const handleOpenExternalLink = (event: ReactMouseEvent<HTMLAnchorElement>, url: string) => {
    event.preventDefault();
    void openExternalPage(url).catch(() => {
      toast.error('无法打开系统浏览器', '请复制链接后在浏览器中手动打开');
    });
  };

  let statusTitle = '等待首次同步';
  let statusTone: 'success' | 'error' | 'syncing' | 'idle' = 'idle';
  if (syncing) {
    statusTitle = '正在与云端同步…';
    statusTone = 'syncing';
  } else if (config.lastStatus === 'error') {
    statusTitle = '上次同步失败';
    statusTone = 'error';
  } else if (config.lastStatus === 'success' && config.lastSyncAt) {
    statusTitle = '所有设备数据已同步';
    statusTone = 'success';
  }

  const errorHint = config.lastError
    ? /口令|解密|加密/.test(config.lastError)
      ? '请检查“安全设置”中的同步口令是否与其它设备一致，然后重试。'
      : /令牌|认证|权限|AUTH|FORBIDDEN|401|403/i.test(config.lastError)
        ? '当前授权可能已失效或权限不足，请断开同步后重新连接并更新访问令牌；如使用直接登录授权，请重新授权。'
        : '请检查当前设备的网络连接、仓库是否可访问，然后重试。'
    : '';

  const handleSync = async () => {
    await syncNow();
  };

  const handleCopyRepo = async () => {
    try {
      await navigator.clipboard.writeText(config.repoUrl);
      toast.success('仓库地址已复制', config.repoUrl);
    } catch {
      toast.error('复制失败', '无法访问剪贴板，请检查系统或应用权限。');
    }
  };

  const handleToggleAuto = async (checked: boolean) => {
    setAutoBusy(true);
    try {
      const next: SyncConfig = { ...config, autoSync: checked };
      await repo.saveSyncConfig(next);
      await refresh();
      toast.info(checked ? '已开启自动同步' : '已暂停自动同步', checked ? '之后每次数据变更后会延迟几秒自动同步，启动应用时也会自动拉取。' : '仍可随时点击“立即同步”手动同步。');
      if (checked) {
        const outcome = await syncNow(undefined, { quiet: true });
        if (outcome.ok) toast.success('自动同步已生效', outcome.summary ?? '已完成一次同步');
        else toast.error('自动同步尚未成功', outcome.error ?? '请检查网络或安全设置');
      }
    } catch (err) {
      toast.error('保存设置失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setAutoBusy(false);
    }
  };

  const handleDisconnect = async () => {
    const ok = await confirm({
      title: '断开多端同步？',
      description: '断开后，当前设备将删除本地保存的访问令牌、同步口令和同步记录，不再自动同步。本机库存数据与云端仓库中的同步文件都会保留；如需重连，需要重新验证令牌或重新授权，并输入同步口令。',
      confirmText: '确认断开同步',
      tone: 'danger'
    });
    if (!ok) return;
    try {
      // 与同步任务的配置/日志提交共用短互斥锁：要么先清空再取消旧任务，要么旧任务先提交完再清空，
      // 不会出现旧任务在断开后把配置/日志写回、或启动中的新同步读到半清理状态。
      await withSyncTargetBindingLock(async () => {
        await repo.saveSyncConfig(null);
        await repo.clearSyncLogs();
      });
      await refresh();
      toast.success('已断开多端同步', '本机数据已保留，可随时重新连接同一个仓库。');
    } catch (err) {
      toast.error('断开失败', err instanceof Error ? err.message : '请稍后重试');
    }
  };

  const openSecurity = () => {
    setSecEncryption(config.encryption);
    setSecPass('');
    setSecPass2('');
    setSecError('');
    setSecOpen(true);
  };

  const handleSaveSecurity = async () => {
    setSecError('');
    setSecBusy(true);
    try {
      // 以当前持久化配置为准：上一次写入成功但界面刷新失败、或其他标签页刚更新设置时，
      // 组件 props 可能仍是旧设置，不能据此判断“无变化”或用错旧口令解密。
      const latest = (await repo.getSyncConfig()) ?? config;
      const keepExisting = latest.encryption && latest.passphrase && secPass === '' && secPass2 === '';
      let newPass = '';
      if (secEncryption) {
        if (keepExisting) newPass = latest.passphrase;
        else {
          if (secPass.length < 8) {
            setSecError('新的同步口令至少需要 8 位字符');
            return;
          }
          if (secPass !== secPass2) {
            setSecError('两次输入的新同步口令不一致');
            return;
          }
          newPass = secPass;
        }
      }
      const changed = secEncryption !== latest.encryption || (secEncryption && newPass !== latest.passphrase);
      if (!changed) {
        toast.info('没有修改任何安全设置');
        setSecOpen(false);
        return;
      }
      // 优先用本机旧口令读取远端；若其他设备已改用新口令，则回退尝试刚输入的新口令。
      const decodeCandidates: string[] = [];
      if (latest.encryption && latest.passphrase) decodeCandidates.push(latest.passphrase);
      if (secEncryption && newPass && !decodeCandidates.includes(newPass)) decodeCandidates.push(newPass);
      const decodePassphrase = decodeCandidates[0] ?? (secEncryption ? newPass : latest.passphrase);
      const outcome = await syncNow(
        {
          encryption: secEncryption,
          passphrase: newPass,
          decodePassphrase,
          ...(decodeCandidates.length > 0 ? { decodePassphrases: decodeCandidates } : {})
        },
        { quiet: true }
      );
      if (outcome.ok) {
        toast.success('安全设置已更新', secEncryption ? '仓库中的同步文件已使用新的设置重新写入；其他设备也需要使用相同的同步口令。' : '加密已关闭，新的同步文件将以明文写入仓库。');
        setSecOpen(false);
      } else {
        setSecError(outcome.error ?? '更新安全设置失败，请确认当前口令可解密远端数据');
      }
    } finally {
      setSecBusy(false);
    }
  };

  if (!isConnected) return <SetupWizard />;

  return (
    <div className="sync-connected">
      <PageHeader
        eyebrow="MULTI-DEVICE SYNC"
        title="多端同步"
        description="本机与 Git 私有仓库保持双向同步：拉取其它设备的变更、合并流水并推送本机修改。"
        actions={
          <Button icon={<RefreshCw size={16} className={syncing ? 'spin' : ''} />} loading={syncing} onClick={() => void handleSync()}>
            {syncing ? '正在同步…' : '立即同步'}
          </Button>
        }
      />

      {config.lastStatus === 'error' && config.lastError && !syncing && (
        <InlineAlert
          tone="danger"
          icon={<AlertTriangle size={19} />}
          title="上次同步失败"
          actions={
            <>
              <Button variant="secondary" size="sm" icon={<Settings2 size={14} />} onClick={openSecurity}>
                安全设置
              </Button>
              <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={() => void handleSync()}>
                重试同步
              </Button>
            </>
          }
        >
          {config.lastError} {errorHint}
        </InlineAlert>
      )}

      <div className={cn('card connected-hero', `status-${statusTone}`)}>
        <div className="connected-identity">
          <ProviderMark provider={config.provider} size="lg" />
          <div className="connected-repo">
            <div className="connected-repo-badges">
              <Badge tone="green" dot>已连接</Badge>
              <Badge tone="outline">{providerInfo.name}</Badge>
              <Badge tone={config.encryption ? 'green' : 'amber'}>
                {config.encryption ? <><Lock size={12} /> 端到端加密</> : <><AlertTriangle size={12} /> 明文模式</>}
              </Badge>
            </div>
            <h2>{config.owner} / {config.repo}</h2>
            <div className="connected-repo-sub">
              <span>分支 <code>{config.branch || 'main'}</code></span>
              <span>账号 <strong>@{config.accountLogin}</strong></span>
              <a
                href={config.repoUrl}
                target="_blank"
                rel="noreferrer noopener"
                onClick={(event) => handleOpenExternalLink(event, config.repoUrl)}
              >
                在 {providerInfo.host} 打开 <ExternalLink size={13} />
              </a>
              <button type="button" className="copy-inline" onClick={() => void handleCopyRepo()}>
                <Copy size={13} /> 复制地址
              </button>
            </div>
          </div>
        </div>

        <div className="connected-status">
          <div className="sync-status-orb">
            {syncing ? <Loader2 size={26} className="spin" /> : statusTone === 'error' ? <AlertTriangle size={26} /> : statusTone === 'success' ? <CheckCircle2 size={26} /> : <Cloud size={26} />}
          </div>
          <div className="sync-status-copy">
            <strong>{statusTitle}</strong>
            <span>{config.lastSyncAt ? `最近同步：${relativeTime(config.lastSyncAt)} · ${formatDateTime(config.lastSyncAt)}` : '尚未完成首次同步'}</span>
            <p>{config.lastMessage || (syncing ? '正在读取云端并合并双方数据…' : '点击“立即同步”开始第一次同步。')}</p>
          </div>
        </div>

        <div className="connected-controls">
          <div className="auto-sync-toggle">
            <div>
              <strong>自动同步</strong>
              <small>{config.autoSync ? '数据变化后自动合并（约 8 秒延迟）' : '已暂停，仅在手动点击时同步'}</small>
            </div>
            <Switch checked={config.autoSync} onCheckedChange={(v) => void handleToggleAuto(v)} disabled={autoBusy || syncing} label="自动同步" />
          </div>
          <div className="connected-control-buttons">
            <Button variant="secondary" icon={<Settings2 size={15} />} onClick={openSecurity} disabled={syncing}>
              安全设置
            </Button>
            <Button variant="danger-soft" icon={<Trash2 size={15} />} onClick={() => void handleDisconnect()} disabled={syncing}>
              断开同步
            </Button>
          </div>
        </div>
      </div>

      <div className="sync-stat-row">
        <div className="card sync-stat"><span>本机在库物料</span><strong>{formatNumber(activeItemCount)}<small> 条</small></strong></div>
        <div className="card sync-stat"><span>本机流水</span><strong>{formatNumber(movements.length)}<small> 条</small></strong></div>
        <div className="card sync-stat"><span>本机单据</span><strong>{formatNumber(operations.length)}<small> 张</small></strong></div>
        <div className="card sync-stat"><span>已发现同步设备</span><strong>{formatNumber(devices.length)}<small> 台</small></strong></div>
      </div>

      <div className="sync-grid">
        <div className="card sync-devices-card">
          <SectionHeading
            title="同步设备"
            description="每台设备在同步时更新自己的心跳时间。设备名称可在“设置”中修改。"
            actions={<Badge tone="neutral">{devices.length} 台</Badge>}
          />
          <div className="device-list">
            {sortedDevices.map((device) => {
              const isCurrent = device.id === settings.deviceId;
              const mobile = /手机|iPhone|Android|iPad|Mobile/i.test(device.name);
              return (
                <div key={device.id} className={cn('device-row', isCurrent && 'is-current')}>
                  <span className="device-icon">{mobile ? <Smartphone size={19} /> : <Monitor size={19} />}</span>
                  <div className="device-main">
                    <strong>
                      {isCurrent ? settings.deviceName : device.name}
                      {isCurrent && <Badge tone="green">本机</Badge>}
                    </strong>
                    <span>设备标识 · {device.id.slice(0, 8)}…</span>
                  </div>
                  <div className="device-seen" title={formatDateTime(device.lastSeenAt)}>
                    <Clock size={14} />
                    <span>{isCurrent ? '当前在线' : relativeTime(device.lastSeenAt)}</span>
                  </div>
                </div>
              );
            })}
            {sortedDevices.length <= 1 && (
              <div className="device-empty-hint">
                <Smartphone size={17} />
                <span>还没有其他设备加入。在手机、平板或另一台电脑上打开 LanStock（或安装 Windows / Linux / Android 独立软件），绑定同一仓库并输入相同口令，完成一次同步后就会出现在这里。</span>
              </div>
            )}
          </div>
          <div className="device-add-hint">
            <Info size={15} />
            <div>
              <strong>如何添加一台新设备？</strong>
              <span>在新设备打开 LanStock（或安装 Windows / Linux / Android 独立软件）→ 多端同步 → 使用同一 Git 账号授权登录或验证访问令牌 → 选择“绑定已有仓库”并填写 <code>{config.owner}/{config.repo}</code> → 输入相同同步口令 → 首次同步拉取全部数据。</span>
            </div>
          </div>
        </div>

        <div className="card sync-logs-card">
          <SectionHeading
            title="同步记录"
            description="最近 30 次同步结果（仅保存在本机）"
            actions={<Badge tone="neutral"><History size={12} /> {lastLogs.length} 条</Badge>}
          />
          {lastLogs.length === 0 ? (
            <div className="mini-empty">还没有同步记录。点击“立即同步”或等待自动同步后，这里会记录每次同步的结果。</div>
          ) : (
            <div className="sync-log-list">
              {lastLogs.map((log) => (
                <div key={log.id} className={cn('sync-log-row', `is-${log.status}`)}>
                  <span className="sync-log-icon">
                    {log.status === 'success' ? <CheckCircle2 size={17} /> : <AlertTriangle size={17} />}
                  </span>
                  <div className="sync-log-main">
                    <div>
                      <strong>{log.direction}</strong>
                      {log.stats && (
                        <>
                          {log.stats.itemsAdded > 0 && <Badge tone="green">+{log.stats.itemsAdded} 物料</Badge>}
                          {log.stats.itemsUpdated > 0 && <Badge tone="blue">{log.stats.itemsUpdated} 更新</Badge>}
                          {log.stats.movementsAdded > 0 && <Badge tone="outline">{log.stats.movementsAdded} 流水</Badge>}
                          {log.stats.operationsAdded > 0 && <Badge tone="outline">{log.stats.operationsAdded} 单据</Badge>}
                        </>
                      )}
                    </div>
                    <p>{log.message}</p>
                    <span>{formatDateTime(log.at)} · {relativeTime(log.at)}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="sync-info-grid">
        <div className="card sync-info-tile">
          <span className="sync-info-icon"><ShieldCheck size={20} /></span>
          <h3>流水并集，不丢操作</h3>
          <p>每笔入库、出库、盘点与撤销都是追加式记录。多台设备即使同时离线操作，再次同步时也会把流水合并，再由流水重新计算库存与成本。</p>
        </div>
        <div className="card sync-info-tile">
          <span className="sync-info-icon amber"><AlertTriangle size={20} /></span>
          <h3>并发超卖会自动校正</h3>
          <p>如果多台设备离线把同一批库存出超，合并后系统会追加一张“同步冲突校正”调整单补足差额并保留说明，库存不会变成负数。</p>
        </div>
        <div className="card sync-info-tile">
          <span className="sync-info-icon blue"><Lock size={20} /></span>
          <h3>仓库里只有密文</h3>
          <p>启用端到端加密时，仓库中只有 <code>{'lanstock-sync.json'}</code>，内容为 AES-256-GCM 密文；令牌与同步口令都不会进入仓库。</p>
        </div>
      </div>

      <Modal
        open={secOpen}
        onOpenChange={(open) => {
          if (!secBusy) setSecOpen(open);
        }}
        size="md"
        eyebrow="同步安全"
        title="安全与同步口令"
        description="修改加密方式或口令后会立即同步一次，以便用新设置重新加密远端文件。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setSecOpen(false)} disabled={secBusy}>
              取消
            </Button>
            <Button loading={secBusy} icon={<ShieldCheck size={16} />} onClick={() => void handleSaveSecurity()}>
              保存并同步
            </Button>
          </>
        }
      >
        <div className="security-modal">
          {secError && (
            <InlineAlert tone="danger" icon={<AlertTriangle size={17} />} title="安全设置未能更新">
              {secError}
            </InlineAlert>
          )}
          <div className="security-toggle-row">
            <div>
              <strong><Lock size={15} /> 端到端加密（AES-256-GCM）</strong>
              <small>{config.encryption ? '当前已启用，仓库中保存的是密文。' : '当前为明文模式，任何能访问仓库的人都能读取同步数据。'}</small>
            </div>
            <Switch checked={secEncryption} onCheckedChange={setSecEncryption} disabled={secBusy} label="端到端加密" />
          </div>
          {secEncryption ? (
            <div className="passphrase-grid">
              <Field
                label="新同步口令"
                htmlFor="sec-pass"
                hint={config.encryption && config.passphrase ? '留空表示继续使用当前口令。至少 8 位。' : '至少 8 位字符，所有设备必须一致。'}
              >
                <Input id="sec-pass" type="password" value={secPass} onChange={(e) => setSecPass(e.target.value)} placeholder={config.encryption ? '留空表示不修改' : '输入至少 8 位的口令'} autoComplete="new-password" />
              </Field>
              <Field label="确认新同步口令" htmlFor="sec-pass2">
                <Input id="sec-pass2" type="password" value={secPass2} onChange={(e) => setSecPass2(e.target.value)} placeholder="再输入一次" autoComplete="new-password" />
              </Field>
            </div>
          ) : (
            <InlineAlert tone="warning" icon={<AlertTriangle size={17} />} title="关闭加密会降低安全性">
              本次保存后，新的同步文件将以明文写入仓库。其它设备若仍使用旧口令，需要重新绑定并关闭加密后才能继续同步。
            </InlineAlert>
          )}
          <div className="security-modal-note">
            <KeyRound size={15} />
            <span>
              口令只保存在当前设备本地。修改口令时，当前设备会用旧口令读取远端数据，再用新口令重新加密；<strong>其它设备必须同时改为新口令</strong>才能继续同步。若忘记口令，只能新建一个同步仓库重新开始。
            </span>
          </div>
        </div>
      </Modal>
    </div>
  );
}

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
