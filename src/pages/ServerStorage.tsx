import styles from '@/pages/sync-center/sync-center.module.css';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  CloudDownload,
  DatabaseBackup,
  Eye,
  EyeOff,
  HardDrive,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  Server,
  ShieldCheck
} from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { useServerStorage } from '@/context/ServerStorageContext';
import { useConfirm } from '@/context/ConfirmContext';
import { useToast } from '@/context/ToastContext';
import { PageHeader, InlineAlert, SectionHeading } from '@/components/ui/Misc';
import { Button, buttonClass } from '@/components/ui/Button';
import { Field, Input } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Badge';
import { cn } from '@/lib/cn';
import { formatDateTime, formatNumber, relativeTime } from '@/lib/format';

function defaultServerUrl(): string {
  const target = import.meta.env.VITE_TARGET ?? 'web';
  if (target !== 'web' || typeof window === 'undefined') return '';
  const { protocol, origin } = window.location;
  return protocol === 'http:' || protocol === 'https:' ? origin : '';
}

function serverHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export default function ServerStorage() {
  const { serverStorage, syncConfig, items, movements, operations, devices, settings } = useApp();
  const { enabled, syncing, connect, disconnect, syncNow, reloadFromServer } = useServerStorage();
  const toast = useToast();
  const confirm = useConfirm();
  const isWeb = (import.meta.env.VITE_TARGET ?? 'web') === 'web';

  const [serverUrl, setServerUrl] = useState(() => serverStorage?.serverUrl ?? defaultServerUrl());
  const [token, setToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [formError, setFormError] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [busy, setBusy] = useState<'sync' | 'reload' | null>(null);

  const gitConnected = Boolean(syncConfig?.token && syncConfig?.repo);
  const activeItems = items.filter((item) => !item.deletedAt).length;
  const totalUnits = items.filter((item) => !item.deletedAt).reduce((sum, item) => sum + item.stock, 0);
  const statusTone =
    syncing || busy === 'sync'
      ? 'syncing'
      : serverStorage?.lastStatus === 'error'
        ? 'error'
        : serverStorage?.lastStatus === 'success'
          ? 'success'
          : 'idle';
  const statusTitle =
    syncing || busy === 'sync'
      ? '正在同步团队库存…'
      : serverStorage?.lastStatus === 'error'
        ? '无法连接团队服务器'
        : serverStorage?.lastStatus === 'success'
          ? '团队库存已同步'
          : '等待首次同步';
  const statusDescription =
    serverStorage?.lastStatus === 'error'
      ? serverStorage.lastError || '请检查服务器地址、访问令牌与网络后重试。'
      : '库存修改会自动保存到团队服务器；本地只保留一份缓存，清除本机数据后可随时从服务器重新载入。';

  const handleConnect = async (event: FormEvent) => {
    event.preventDefault();
    setFormError('');
    setConnecting(true);
    try {
      const result = await connect({ serverUrl, token });
      if (!result.ok) {
        setFormError(result.error ?? '连接团队服务器失败');
        return;
      }
      setToken('');
      toast.success('已启用团队服务器', '当前库存已与服务器同步，之后的修改会自动保存。');
    } finally {
      setConnecting(false);
    }
  };

  const handleSyncNow = async () => {
    setBusy('sync');
    try {
      const result = await syncNow({ quiet: false });
      if (result.ok) toast.success('同步完成', result.summary ?? '团队服务器已是最新');
      else toast.error('同步失败', result.error ?? '请稍后重试');
    } finally {
      setBusy(null);
    }
  };

  const handleReload = async () => {
    const ok = await confirm({
      title: '从团队服务器重新载入本机缓存？',
      description:
        '将丢弃当前设备上的本地缓存，并用团队服务器上的库存、流水与单据替换。服务器和其他设备的数据不受影响；当前设备上尚未同步的本地修改会丢失。',
      confirmText: '重新载入本机缓存',
      tone: 'danger'
    });
    if (!ok) return;
    setBusy('reload');
    try {
      const result = await reloadFromServer();
      if (result.ok) toast.success('已从服务器载入', '本机缓存已与团队服务器保持一致。');
      else toast.error('载入失败', result.error ?? '请稍后重试');
    } finally {
      setBusy(null);
    }
  };

  const handleDisconnect = async () => {
    const ok = await confirm({
      title: '退出团队服务器模式？',
      description:
        '将从此设备移除团队服务器地址与访问令牌，并恢复为本地模式。团队服务器上的库存不会被删除；当前设备缓存的数据会作为本地库存保留。',
      confirmText: '退出团队服务器',
      tone: 'danger'
    });
    if (!ok) return;
    await disconnect();
    toast.info('已退出团队服务器', '当前设备的库存缓存已作为本地数据保留。');
  };

  return (
    <div className="storage-page">
      <PageHeader
        eyebrow="TEAM SERVER"
        title="团队服务器"
        description="把库存集中保存在团队自己的 LanStock 服务器上，让成员共享同一套库存、流水与单据；即使本地数据被清除，也能从服务器完整恢复。"
        actions={
          <Link to="/settings" className={buttonClass('secondary', 'md')}>
            <span className="btn-label">工作区设置</span>
          </Link>
        }
      />

      {enabled && serverStorage ? (
        <>
      <section className={`card ${styles['connected-hero']} connected-hero storage-hero status-${statusTone}`}>
            <div className={styles['connected-identity']}>
              <div className="storage-avatar">
                <Server size={24} />
              </div>
          <div className={cn(styles['connected-repo'], 'connected-repo')}>
                <div className={styles['connected-repo-badges']}>
                  <Badge tone="green" dot>
                    已连接团队服务器
                  </Badge>
                  <Badge tone="blue">集中存储</Badge>
                  {syncing ? <Badge tone="amber">保存中</Badge> : null}
                </div>
                <h2>{serverStorage.serverName || '团队库存服务器'}</h2>
                <div className={styles['connected-repo-sub']}>
                  <span>
                    服务器：<code>{serverHost(serverStorage.serverUrl)}</code>
                  </span>
                  <span>
                    当前设备：<code>{settings.deviceName}</code>
                  </span>
                  <span>{devices.length} 台设备曾连接</span>
                </div>
              </div>
            </div>
            <div className={styles['connected-status']}>
              <span className={styles['sync-status-orb']}>
                {syncing || busy === 'sync' ? (
                  <Loader2 size={20} className="spin" />
                ) : serverStorage.lastStatus === 'error' ? (
                  <AlertTriangle size={20} />
                ) : (
                  <CheckCircle2 size={20} />
                )}
              </span>
            <div className={cn(styles['sync-status-copy'], 'sync-status-copy')}>
                <strong>{statusTitle}</strong>
                <span>
                  {serverStorage.lastSyncAt
                    ? `最近同步：${formatDateTime(serverStorage.lastSyncAt)}（${relativeTime(serverStorage.lastSyncAt)}）`
                    : '尚未完成同步'}
                </span>
                <p>{statusDescription}</p>
              </div>
            </div>
          <div className={cn(styles['connected-controls'], 'connected-controls')}>
              <div className={styles['auto-sync-toggle']}>
                <div>
                  <strong>自动保存已开启</strong>
                  <small>每次入库、出库、盘点与资料修改都会在后台保存到团队服务器。</small>
                </div>
              </div>
              <div className={styles['connected-control-buttons']}>
                <Button
                  variant="secondary"
                  icon={<RefreshCw size={15} />}
                  loading={busy === 'sync'}
                  disabled={syncing || busy !== null}
                  onClick={() => void handleSyncNow()}
                >
                  立即同步
                </Button>
                <Button
                  variant="secondary"
                  icon={<CloudDownload size={15} />}
                  loading={busy === 'reload'}
                  disabled={syncing || busy !== null}
                  onClick={() => void handleReload()}
                >
                  从服务器重新载入本机缓存
                </Button>
                <Button
                  variant="danger-soft"
                  icon={<LogOut size={15} />}
                  disabled={syncing || busy !== null}
                  onClick={() => void handleDisconnect()}
                >
                  退出团队服务器
                </Button>
              </div>
            </div>
          </section>

          <div className="storage-grid">
            <div className="storage-main">
              <div className="card storage-card">
                <div className="data-card-head">
                  <div>
                    <span className="eyebrow">HOW IT WORKS</span>
                    <h2>库存保存在服务器，本地只做缓存</h2>
                    <p>
                      团队服务器是库存的权威副本；当前设备上的 IndexedDB 只保存缓存与尚未同步的修改。
                      团队成员使用同一服务器地址和访问令牌，就能共享同一套库存。
                    </p>
                  </div>
                  <span className="settings-card-icon"><ShieldCheck size={21} /></span>
                </div>
                <ul className="storage-points">
                  <li>
                    <CheckCircle2 size={16} />
                    <div>
                      <strong>自动保存与合并</strong>
                      <span>每次修改都会自动同步到服务器；多人同时操作时按流水并集与物料最新修改合并，冲突自动重试。</span>
                    </div>
                  </li>
                  <li>
                    <CheckCircle2 size={16} />
                    <div>
                      <strong>本地数据清除后可恢复</strong>
                      <span>清除浏览器站点数据、删除桌面数据目录或清除 Android 应用数据不会影响服务器副本；重新输入服务器地址与令牌即可载入全部库存。</span>
                    </div>
                  </li>
                  <li>
                    <CheckCircle2 size={16} />
                    <div>
                      <strong>团队成员协同</strong>
                      <span>各设备每 20 秒以及窗口重新聚焦时自动拉取更新；也可以在任意设备点击「立即同步」。</span>
                    </div>
                  </li>
                  <li>
                    <CheckCircle2 size={16} />
                    <div>
                      <strong>设备偏好独立</strong>
                      <span>工作区名称、操作人、设备名称、默认库位与安全库存等设置仍保存在各自设备本地，不会写入团队库存。</span>
                    </div>
                  </li>
                </ul>
              </div>

              <div className="card storage-card">
                <div className="data-card-head">
                  <div>
                    <span className="eyebrow">LOCAL CACHE &amp; RECOVERY</span>
                    <h2>本地缓存与恢复</h2>
                    <p>
                      如果本机缓存异常、需要释放空间，或本机显示的数据与团队不一致，可以丢弃本地缓存并从服务器重新载入。
                    </p>
                  </div>
                  <span className="settings-card-icon amber"><HardDrive size={21} /></span>
                </div>
                <div className="storage-inline-actions">
                  <Button
                    variant="secondary"
                    icon={<CloudDownload size={15} />}
                    loading={busy === 'reload'}
                    disabled={syncing || busy !== null}
                    onClick={() => void handleReload()}
                  >
                    丢弃本机缓存并从服务器载入
                  </Button>
                  <Link to="/data" className={buttonClass('ghost', 'md')}>
                    前往数据中心导出备份
                    <ArrowRight size={15} />
                  </Link>
                </div>
                <div className="backup-note">
                  <DatabaseBackup size={14} />
                  <span>服务器模式禁用了本机清空、清除演示数据与备份恢复，避免误操作影响全队库存。如需完整备份，请使用「数据中心」导出。</span>
                </div>
              </div>
            </div>

            <aside className="storage-aside">
              <div className="card storage-summary-card">
                <SectionHeading title="团队库存概览" />
                <div className="storage-summary-grid">
                  <div><span>在库条目</span><strong>{formatNumber(activeItems)}<small> 条</small></strong></div>
                  <div><span>库存总量</span><strong>{formatNumber(totalUnits)}<small> 件</small></strong></div>
                  <div><span>流水</span><strong>{formatNumber(movements.length)}<small> 条</small></strong></div>
                  <div><span>单据</span><strong>{formatNumber(operations.length)}<small> 张</small></strong></div>
                </div>
                <p className="storage-summary-note">
                  这些数据来自团队服务器当前快照，可在任何一台连接该服务器的设备上查看。立创主图会在空闲时缓存并同步到团队成员设备。
                </p>
              </div>

              <div className="card storage-safety-card">
                <h3><ShieldCheck size={18} /> 安全与备份提示</h3>
                <ul>
                  <li>团队服务器模式以访问令牌保护接口，但不提供端到端加密；服务器管理员可读取存储目录中的库存数据。</li>
                  <li>远程或跨网络使用时请为服务器启用 HTTPS（反向代理 / VPN），不要将访问令牌提交到 Git 仓库或发给无关人员。</li>
                  <li>服务器上的库存与立创主图缓存保存在 <code>LANSTOCK_STORAGE_DIR</code>（默认 <code>./data</code>）中（主图位于其 <code>images/</code> 子目录），请纳入服务器备份计划。</li>
                  <li>访问令牌与服务器地址仅保存在当前设备本地；退出团队服务器会同时移除它们。</li>
                </ul>
                <div className="storage-warning">
                  <AlertTriangle size={15} />
                  <span>更换或丢失访问令牌后，需要在服务器重新设置 <code>LANSTOCK_STORAGE_TOKEN</code>，并在各设备重新连接。</span>
                </div>
              </div>

              <div className="storage-links-card">
                <Link to="/data" className="storage-help-link">
                  <DatabaseBackup size={16} />
                  <span><strong>导出完整备份</strong><small>保存当前团队库存到 JSON 文件</small></span>
                  <ArrowRight size={15} />
                </Link>
              </div>
            </aside>
          </div>
        </>
      ) : (
        <div className="settings-grid storage-setup-grid">
          <div className="settings-main">
            <form className="card settings-card storage-connect-card" onSubmit={handleConnect} noValidate>
              <div className="data-card-head">
                <div>
                  <span className="eyebrow">CONNECT</span>
                  <h2>连接团队服务器</h2>
                  <p>
                    输入管理员提供的服务器地址与团队访问令牌。连接后，当前设备上的库存会与服务器上的库存合并，并切换到团队服务器模式。
                  </p>
                </div>
                <span className="settings-card-icon"><Server size={21} /></span>
              </div>

              {formError && (
                <InlineAlert tone="danger" icon={<AlertTriangle size={18} />} title="无法连接团队服务器">
                  {formError}
                </InlineAlert>
              )}
              {gitConnected && (
                <InlineAlert
                  tone="warning"
                  icon={<AlertTriangle size={18} />}
                  title="当前已启用 Git 多端同步"
                  actions={
                    <Link to="/sync" className={buttonClass('secondary', 'sm')}>
                      前往多端同步
                    </Link>
                  }
                >
                  团队服务器与 Git 多端同步不能同时启用。请先在「多端同步」页断开 Git 连接，再回到这里连接团队服务器。
                </InlineAlert>
              )}

              <div className="storage-fields">
                <Field
                  label="团队服务器地址"
                  required
                  htmlFor="storage-server-url"
                  hint={
                    isWeb
                      ? 'Web 版由当前 LanStock 服务器提供页面与存储，自动使用当前站点地址'
                      : import.meta.env.VITE_TARGET === 'android'
                        ? 'Android 版请填写 HTTPS 团队服务器根地址'
                        : '只填写协议、主机与端口（例如 https://inventory.example.com），不要带路径'
                  }
                >
                  <Input
                    id="storage-server-url"
                    readOnly={isWeb}
                    value={serverUrl}
                    onChange={(event) => {
                      setServerUrl(event.target.value);
                      setFormError('');
                    }}
                    placeholder="https://inventory.example.com"
                    inputMode="url"
                    autoComplete="url"
                    spellCheck={false}
                  />
                </Field>
                <Field
                  label="团队访问令牌"
                  required
                  htmlFor="storage-token"
                  hint="管理员在服务器环境变量 LANSTOCK_STORAGE_TOKEN 中设置；令牌只保存在当前设备"
                >
                  <div className={styles['token-input-wrap']}>
                    <Input
                      id="storage-token"
                      type={showToken ? 'text' : 'password'}
                      value={token}
                      onChange={(event) => {
                        setToken(event.target.value);
                        setFormError('');
                      }}
                      placeholder="输入团队共享访问令牌"
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className={styles['token-eye']}
                      onClick={() => setShowToken((value) => !value)}
                      aria-label={showToken ? '隐藏令牌' : '显示令牌'}
                    >
                      {showToken ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                </Field>
              </div>

              <div className="storage-form-note">
                <KeyRound size={15} />
                <span>
                  访问令牌是团队共享密钥，建议使用至少 24 位随机字符。连接时不会上传或修改服务器上的管理员配置，只用于访问团队库存接口。
                </span>
              </div>

              <div className="settings-save-row">
                <span className="settings-saved-hint">
                  <ShieldCheck size={14} /> 库存、流水与单据将保存在你的团队服务器上
                </span>
                <Button
                  type="submit"
                  icon={<Server size={16} />}
                  loading={connecting || syncing}
                  disabled={connecting || syncing || !serverUrl.trim() || !token.trim()}
                >
                  连接并载入库存
                </Button>
              </div>
            </form>

            <div className="card settings-card storage-note-card">
              <div className="data-card-head">
                <div>
                  <span className="eyebrow">WHAT CHANGES</span>
                  <h2>切换到团队服务器后会发生什么？</h2>
                </div>
                <span className="settings-card-icon amber"><RefreshCw size={21} /></span>
              </div>
              <ul className="storage-points">
                <li>
                  <CheckCircle2 size={16} />
                  <div>
                    <strong>库存集中保存</strong>
                    <span>库存、流水、单据与设备列表保存在团队服务器，所有成员共享同一份库存。</span>
                  </div>
                </li>
                <li>
                  <CheckCircle2 size={16} />
                  <div>
                    <strong>首次连接自动合并</strong>
                    <span>当前设备已有的库存条目与流水会与服务器上的数据合并后保存，不会直接删除任何一方。</span>
                  </div>
                </li>
                <li>
                  <AlertTriangle size={16} />
                  <div>
                    <strong>本地保护操作停用</strong>
                    <span>启用后不能从本机清空库存、恢复备份或载入演示数据；这些操作会先作用于服务器副本，因此仅在本地模式下可用。</span>
                  </div>
                </li>
                <li>
                  <AlertTriangle size={16} />
                  <div>
                    <strong>演示数据需先清除</strong>
                    <span>如果当前工作区带有演示数据，请先在「设置」中清除，再连接团队服务器。</span>
                  </div>
                </li>
              </ul>
            </div>
          </div>

          <aside className="settings-aside">
            <div className="card storage-deploy-card">
              <h3><Server size={18} /> 管理员：启用服务器存储</h3>
              <p>
                在运行 LanStock 服务的机器或 Docker 环境中配置以下环境变量，然后重启服务。成员只需连接服务器地址并填写同一个访问令牌。
              </p>
              <pre className="storage-env"><code>{'LANSTOCK_STORAGE_TOKEN=生成一个共享访问令牌\nLANSTOCK_STORAGE_DIR=./data\nLANSTOCK_STORAGE_NAME=团队库存服务器'}</code></pre>
              <ul>
                <li>使用随机且足够长的令牌，不要使用示例值；不要把令牌提交到 Git。</li>
                <li>库存快照保存在 <code>LANSTOCK_STORAGE_DIR</code> 下的 <code>inventory.json</code>，请定期备份并限制目录访问权限。</li>
                <li>局域网 HTTP 可用于本机或可信内网；跨网络访问请为服务器配置 HTTPS 反向代理。</li>
                <li>一个服务器对应一个团队库存工作区；多个工作区请部署多个独立服务。</li>
              </ul>
              <div className="storage-deploy-foot">
                <KeyRound size={14} />
                <span>未设置 LANSTOCK_STORAGE_TOKEN 时，服务器存储默认关闭。</span>
              </div>
            </div>
            <div className="card settings-note-card">
              <h3><ShieldCheck size={18} /> 与 Git 多端同步的区别</h3>
              <ul>
                <li><CheckCircle2 size={15} /><span>团队服务器：服务器保存完整副本，适合内部团队共享；清除本地数据后重新连接即可恢复。</span></li>
                <li><CheckCircle2 size={15} /><span>Git 多端同步：数据加密后保存在自己的 Git 私有仓库，适合无服务器、跨网络或个人多设备场景。</span></li>
                <li><CheckCircle2 size={15} /><span>两种模式互斥；切换到团队服务器前，请先断开 Git 多端同步。</span></li>
              </ul>
            </div>
            <div className="card settings-note-card">
              <h3><Clock size={18} /> 同步与在线状态</h3>
              <ul>
                <li><CheckCircle2 size={15} /><span>修改会自动保存；服务器暂时不可用时，修改会保留在当前设备缓存中并自动重试。</span></li>
                <li><CheckCircle2 size={15} /><span>页面打开期间每 20 秒检查一次其他成员的更新，窗口重新聚焦时也会立即检查。</span></li>
                <li><CheckCircle2 size={15} /><span>团队成员应各自使用不同的「操作人名称」与「设备名称」，方便在流水与设备列表中区分。</span></li>
              </ul>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
