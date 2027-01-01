import styles from './sync-center.module.css';
import { useCallback, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Cloud,
  ExternalLink,
  Eye,
  EyeOff,
  Info,
  KeyRound,
  Link2,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  ShieldCheck
} from 'lucide-react';
import type { GitAccount, GitOAuthProviderId, GitProviderId, GitRepoInfo } from '@shared/contracts';
import type { SyncConfig } from '@/types';
import { repo } from '@/db/repository';
import { gitClient, GIT_PROVIDERS } from '@/lib/sync/client';
import { gitSyncSessionKey, releaseConflictingGitBinding, withSyncTargetBindingLock } from '@/lib/sync/engine';
import { openExternalPage } from '@/lib/external-browser';
import { useApp } from '@/context/AppContext';
import { useSync } from '@/context/SyncContext';
import { useToast } from '@/context/ToastContext';
import { InlineAlert, Switch } from '@/components/ui/Misc';
import { Button, buttonClass } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Field, Input } from '@/components/ui/Field';
import { cn } from '@/lib/cn';
import { OAuthLoginPanel } from './OAuthLoginPanel';
import { ProviderMark } from './ProviderMark';
import { SetupAside } from './SetupAside';
import { useOAuthAuthorization, type OAuthAuthenticateResult } from './useOAuthAuthorization';

/** 首次连接向导：平台登录（含 OAuth 面板）、仓库绑定与安全设置。 */
export function SetupWizard() {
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
  const providerRef = useRef(provider);
  providerRef.current = provider;
  const authAttemptRef = useRef(0);

  const authenticateToken = useCallback(
    async (providerId: GitProviderId, rawToken: string, viaOAuth: boolean): Promise<OAuthAuthenticateResult> => {
      if (providerRef.current !== providerId) {
        return { ok: false, message: '登录平台已切换，请重新发起授权登录' };
      }
      const attemptId = ++authAttemptRef.current;
      const info = GIT_PROVIDERS.find((p) => p.id === providerId)!;
      setVerifying(true);
      if (!viaOAuth) setWizardError('');
      try {
        const acc = await gitClient.verify(providerId, rawToken);
        if (authAttemptRef.current !== attemptId || providerRef.current !== providerId) {
          return { ok: false, message: '登录平台已切换，请重新发起授权登录' };
        }
        setToken(rawToken);
        setAccount(acc);
        setExistingRepo(`${acc.login}/lanstock-sync`);
        toast.success(`已登录 ${info.name}`, viaOAuth ? `授权成功，账号：${acc.login}` : `账号：${acc.login}`);
        return { ok: true };
      } catch (err) {
        if (authAttemptRef.current !== attemptId || providerRef.current !== providerId) {
          return { ok: false, message: '登录平台已切换，请重新发起授权登录' };
        }
        setAccount(null);
        const message = err instanceof Error ? err.message : '访问令牌验证失败，请检查令牌与网络';
        if (!viaOAuth) setWizardError(message);
        return { ok: false, message };
      } finally {
        if (authAttemptRef.current === attemptId) setVerifying(false);
      }
    },
    [toast]
  );

  const authenticateViaOAuth = useCallback(
    (providerId: GitOAuthProviderId, rawToken: string) => authenticateToken(providerId, rawToken, true),
    [authenticateToken]
  );
  const oauth = useOAuthAuthorization({
    provider,
    onAuthenticate: authenticateViaOAuth,
    onStart: () => setWizardError('')
  });
  const providerInfo = GIT_PROVIDERS.find((p) => p.id === provider)!;

  const switchProvider = (next: GitProviderId) => {
    if (oauth.oauthBusy || verifying || connecting) return;
    providerRef.current = next;
    authAttemptRef.current += 1;
    setVerifying(false);
    setProvider(next);
    setAccount(null);
    setToken('');
    setWizardError('');
    setExistingRepo('');
    setShowToken(false);
    oauth.reset();
  };

  const handleVerify = async () => {
    setWizardError('');
    const t = token.trim();
    if (!t) {
      setWizardError('请先填写访问令牌');
      return;
    }
    oauth.clearGrant();
    const result = await authenticateToken(provider, t, false);
    // 手工令牌验证成功后清除上一次未完成的 OAuth 流程，切换账号时不再显示旧授权面板。
    if (result.ok) oauth.reset();
  };

  const handleOpenExternalLink = (event: ReactMouseEvent<HTMLAnchorElement>, url: string) => {
    event.preventDefault();
    void openExternalPage(url).catch(() => {
      toast.error('无法打开系统浏览器', '请复制链接后在浏览器中手动打开');
    });
  };

  const handleConnect = async () => {
    setWizardError('');
    if (!account || account.provider !== provider) {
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
      const grant = oauth.grant && oauth.grant.provider === provider ? oauth.grant : null;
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
    <div className={styles['sync-setup-grid']}>
      <div className={cn('card', styles['sync-wizard'])}>
        <div className={styles['wizard-head']}>
          <div>
            <span className="eyebrow">GET STARTED</span>
            <h2>连接你的 Git 私有仓库</h2>
            <p>只需一次设置。之后每台设备连接同一个仓库，就能通过同一套口令安全合并库存流水。</p>
          </div>
          <Badge tone="green"><Lock size={13} /> 端到端加密</Badge>
        </div>

        <div className={styles['wizard-steps']}>
          <span className={cn(styles['wizard-step-pill'], 'is-active')}><i>1</i> 选择平台并登录</span>
          <span className={styles['wizard-step-line']} />
          <span className={cn(styles['wizard-step-pill'], account && 'is-active')}><i>2</i> 绑定私有仓库</span>
          <span className={styles['wizard-step-line']} />
          <span className={cn(styles['wizard-step-pill'], account && 'is-soft')}><i>3</i> 安全设置</span>
        </div>

        {wizardError && (
          <InlineAlert tone="danger" icon={<AlertTriangle size={18} />} title="请检查以下问题" className={styles['wizard-error']}>
            {wizardError}
            {wizardError.includes('同名仓库已存在') && (
              <div className={styles['wizard-error-hint']}>
                可以切换到第二步的“绑定已有仓库”，填写相同路径后继续；也可以更换一个仓库名称。
              </div>
            )}
          </InlineAlert>
        )}

        <section className={styles['wizard-section']}>
          <div className={styles['wizard-section-head']}>
            <span className={styles['wizard-num']}>01</span>
            <div>
              <h3>选择 Git 平台并登录</h3>
              <p>LanStock 不运营中心服务器，仓库创建在你的 Git 账号下。GitHub / GitLab 可直接授权登录，也可手动填写个人访问令牌；登录得到的访问令牌只保存在当前设备本地，用于向对应平台发起请求。</p>
            </div>
          </div>
          <div className={styles['provider-grid']} role="radiogroup" aria-label="选择 Git 平台">
            {GIT_PROVIDERS.map((p) => (
              <button
                key={p.id}
                type="button"
                role="radio"
                aria-checked={provider === p.id}
                className={cn(styles['provider-card'], provider === p.id && 'is-active')}
                onClick={() => switchProvider(p.id)}
                disabled={verifying || connecting || oauth.oauthBusy}
              >
                <ProviderMark provider={p.id} size="md" />
                <span>
                  <strong>{p.name}</strong>
                  <small>{p.host}</small>
                </span>
                <span className={styles['provider-radio']}>{provider === p.id && <Check size={13} />}</span>
              </button>
            ))}
          </div>

          {!account ? (
            <div className={styles['token-entry']}>
              {provider === 'gitee' ? (
                <p className={styles['oauth-unsupported']}>Gitee 暂不支持 OAuth 设备授权直接登录，请使用下方个人访问令牌登录。</p>
              ) : null}
              <OAuthLoginPanel
                provider={provider}
                providerInfo={providerInfo}
                verifying={verifying}
                oauth={oauth}
                onOpenExternalLink={handleOpenExternalLink}
              />
              <div className={styles['token-help']}>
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
              <div className={styles['token-input-row']}>
                <Field label={`${providerInfo.name} 访问令牌`} htmlFor="sync-token" hint="令牌不会上传到 LanStock 的任何服务器，也不会写入同步仓库。">
                  <div className={styles['token-input-wrap']}>
                    <Input
                      id="sync-token"
                      type={showToken ? 'text' : 'password'}
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      placeholder={provider === 'github' ? 'ghp_… 或 github_pat_…' : provider === 'gitee' ? '在 Gitee 设置中生成的私人令牌' : 'glpat-…'}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <button type="button" className={styles['token-eye']} onClick={() => setShowToken((v) => !v)} aria-label={showToken ? '隐藏令牌' : '显示令牌'}>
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
            <div className={cn(styles['account-card'], 'account-card')}>
              <span className={styles['account-avatar']}>
                {account.avatarUrl ? <img src={account.avatarUrl} alt="" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.style.display = 'none'; }} /> : null}
                {account.login.slice(0, 1).toUpperCase()}
              </span>
              <div className={styles['account-main']}>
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

        <section className={cn(styles['wizard-section'], !account && 'is-locked')}>
          <div className={styles['wizard-section-head']}>
            <span className={styles['wizard-num']}>02</span>
            <div>
              <h3>创建或绑定数据交换私有仓库</h3>
              <p>LanStock 会在专用仓库中维护一个 <code>lanstock-sync.json</code> 文件，仅用于数据同步，不会改动仓库里的其他文件。</p>
            </div>
          </div>
          {!account ? (
            <div className={styles['wizard-locked']}><Lock size={16} /> 完成第一步登录后，即可继续创建或绑定仓库。</div>
          ) : (
            <div className={styles['repo-bind-area']}>
              <div className="segmented-tabs" role="tablist" aria-label="仓库方式">
                <button type="button" role="tab" aria-selected={repoMode === 'create'} className={repoMode === 'create' ? 'is-active' : ''} onClick={() => setRepoMode('create')}>
                  <Plus size={15} /> 创建新仓库（推荐）
                </button>
                <button type="button" role="tab" aria-selected={repoMode === 'existing'} className={repoMode === 'existing' ? 'is-active' : ''} onClick={() => setRepoMode('existing')}>
                  <Link2 size={15} /> 绑定已有仓库
                </button>
              </div>
              {repoMode === 'create' ? (
                <div className={styles['repo-mode-body']}>
                  <Field label="私有仓库名称" htmlFor="sync-repo-name" hint={`将创建在 ${account.login} 名下，可见性固定为 Private（私有），并自动初始化 README。`}>
                    <div className={styles['repo-name-input']}>
                      <span>{account.login} /</span>
                      <Input id="sync-repo-name" value={repoName} onChange={(e) => setRepoName(e.target.value)} placeholder="lanstock-sync" maxLength={80} />
                    </div>
                  </Field>
                  <div className={styles['repo-note']}>
                    <Info size={15} />
                    <span>建议使用默认名称 <code>lanstock-sync</code>。每个工作区使用一个专用仓库；创建需要对应令牌具备创建仓库的权限。</span>
                  </div>
                </div>
              ) : (
                <div className={styles['repo-mode-body']}>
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
                  <div className={styles['repo-note']}>
                    <Info size={15} />
                    <span>如果该仓库里已经有 LanStock 同步数据，首次同步会提示输入原来的同步口令并合并两边数据；空仓库会直接开始新的同步。</span>
                  </div>
                </div>
              )}
            </div>
          )}
        </section>

        <section className={cn(styles['wizard-section'], !account && 'is-locked')}>
          <div className={styles['wizard-section-head']}>
            <span className={styles['wizard-num']}>03</span>
            <div>
              <h3>安全与同步口令</h3>
              <p>同步数据在离开设备前使用你的口令加密，仓库中只保存密文。Git 平台无法读取你的库存内容。</p>
            </div>
          </div>
          {!account ? (
            <div className={styles['wizard-locked']}><Lock size={16} /> 完成登录后即可设置同步口令。</div>
          ) : (
            <div className={styles['security-setup']}>
              <div className={styles['security-toggle-row']}>
                <div>
                  <strong><Lock size={15} /> 端到端加密（AES-256-GCM）</strong>
                  <small>强烈推荐。只有知道同步口令的设备才能解密并合并仓库里的库存数据。</small>
                </div>
                <Switch checked={encryption} onCheckedChange={setEncryption} label="端到端加密" />
              </div>
              {encryption ? (
                <div className={styles['passphrase-grid']}>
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
              <div className={styles['passphrase-note']}>
                <KeyRound size={15} />
                <span>请妥善保存同步口令：它不会上传到任何服务器，遗失后无法从仓库恢复数据。新增设备时，在“绑定已有仓库”中输入同一口令即可。</span>
              </div>
            </div>
          )}
        </section>

        <div className={styles['wizard-foot']}>
          <div className={styles['wizard-foot-note']}>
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

      <SetupAside />
    </div>
  );
}
