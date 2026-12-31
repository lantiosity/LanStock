import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  CloudCog,
  DatabaseBackup,
  HardDrive,
  Info,
  Lock,
  Palette,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserRound
} from 'lucide-react';
import { repo } from '@/db/repository';
import { seedDemoData } from '@/db/demo';
import { useApp } from '@/context/AppContext';
import { useConfirm } from '@/context/ConfirmContext';
import { useToast } from '@/context/ToastContext';
import { APP_VERSION } from '@shared/version';
import { PageHeader, InlineAlert } from '@/components/ui/Misc';
import { Button } from '@/components/ui/Button';
import { Field, Input } from '@/components/ui/Field';
import { ThemeSettingsCard } from '@/components/settings/ThemeSettingsCard';
import { UpdateSettingsCard } from '@/components/settings/UpdateSettingsCard';
import { DataCapacityCard } from '@/components/DataCapacityCard';
import { cn } from '@/lib/cn';
import { formatDateTime, formatNumber } from '@/lib/format';
import { inventoryTotals } from '@/lib/selectors';

type SettingsSection = 'overview' | 'appearance' | 'workspace' | 'data' | 'update';

function settingsSection(pathname: string): SettingsSection {
  const segment = pathname.replace(/^\/settings\/?/, '').split('/')[0];
  if (segment === 'appearance' || segment === 'workspace' || segment === 'data' || segment === 'update') {
    return segment;
  }
  return 'overview';
}

type SettingsNavItem = {
  to: string;
  title: string;
  description: string;
  meta?: string;
  icon: ReactNode;
  tone: 'green' | 'blue' | 'amber' | 'purple';
};

function SettingsGroup({ title, items }: { title: string; items: SettingsNavItem[] }) {
  return (
    <section className="settings-group">
      <h2 className="settings-group-title">{title}</h2>
      <div className="settings-nav-list">
        {items.map((item) => (
          <Link key={item.to} to={item.to} className="card settings-nav-card">
            <span className={cn('settings-nav-icon', item.tone)}>{item.icon}</span>
            <span className="settings-nav-copy">
              <strong>{item.title}</strong>
              <small>{item.description}</small>
              {item.meta && <em>{item.meta}</em>}
            </span>
            <ChevronRight size={18} aria-hidden="true" />
          </Link>
        ))}
      </div>
    </section>
  );
}

export default function Settings() {
  const {
    settings,
    items,
    movements,
    operations,
    syncConfig,
    serverStorage,
    refresh
  } = useApp();
  const toast = useToast();
  const confirm = useConfirm();
  const location = useLocation();
  const section = settingsSection(location.pathname);
  const [workspaceName, setWorkspaceName] = useState(settings.workspaceName);
  const [actorName, setActorName] = useState(settings.actorName);
  const [deviceName, setDeviceName] = useState(settings.deviceName);
  const [defaultLocation, setDefaultLocation] = useState(settings.defaultLocation);
  const [defaultSupplier, setDefaultSupplier] = useState(settings.defaultSupplier);
  const [defaultMinStock, setDefaultMinStock] = useState(String(settings.defaultMinStock));
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [clearingDemo, setClearingDemo] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);
  // 组件挂载时捕获一次“上次启动”时间，避免每次重渲染都随 Date.now() 变化。
  const [launchedAt] = useState(() => Date.now());

  const totals = useMemo(() => inventoryTotals(items), [items]);
  const demoItems = useMemo(() => items.filter((i) => i.isDemo), [items]);
  const demoMovements = useMemo(() => movements.filter((m) => m.isDemo), [movements]);
  const demoOperations = useMemo(() => operations.filter((o) => o.isDemo), [operations]);
  const demoCount = demoItems.length;
  const hasDemo = demoCount > 0 || demoMovements.length > 0 || demoOperations.length > 0;
  const connected = Boolean(syncConfig?.token && syncConfig?.repo);
  const serverMode = Boolean(serverStorage?.enabled);

  const dirty =
    workspaceName !== settings.workspaceName ||
    actorName !== settings.actorName ||
    deviceName !== settings.deviceName ||
    defaultLocation !== settings.defaultLocation ||
    defaultSupplier !== settings.defaultSupplier ||
    defaultMinStock !== String(settings.defaultMinStock);

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    setFormError('');
    const minStock = Number(defaultMinStock);
    if (!workspaceName.trim()) {
      setFormError('工作区名称不能为空');
      return;
    }
    if (!actorName.trim()) {
      setFormError('操作人名称不能为空');
      return;
    }
    if (!deviceName.trim()) {
      setFormError('设备名称不能为空');
      return;
    }
    if (!defaultLocation.trim()) {
      setFormError('默认库位不能为空');
      return;
    }
    if (!Number.isFinite(minStock) || minStock < 0 || !Number.isInteger(minStock)) {
      setFormError('默认安全库存必须为非负整数');
      return;
    }
    setSaving(true);
    try {
      const next = await repo.updateSettings({
        workspaceName: workspaceName.trim(),
        actorName: actorName.trim(),
        deviceName: deviceName.trim(),
        defaultLocation: defaultLocation.trim(),
        defaultSupplier: defaultSupplier.trim(),
        defaultMinStock: minStock
      });
      await refresh();
      setWorkspaceName(next.workspaceName);
      setActorName(next.actorName);
      setDeviceName(next.deviceName);
      setDefaultLocation(next.defaultLocation);
      setDefaultSupplier(next.defaultSupplier);
      setDefaultMinStock(String(next.defaultMinStock));
      toast.success('设置已保存', '新的默认值会用于之后的入库与出库操作。');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '保存失败，请稍后重试');
    } finally {
      setSaving(false);
    }
  };

  const handleSeed = async () => {
    if (serverMode) {
      toast.warning('团队服务器模式下不可载入演示数据', '请先退出团队服务器模式，避免将演示记录写入共享库存。');
      return;
    }
    setSeeding(true);
    try {
      const res = await seedDemoData(repo);
      await refresh();
      if (res.seeded) toast.success('演示数据已载入', `已生成 ${res.items} 个库存条目、${res.operations} 张示例单据。`);
      else toast.info('已经存在演示数据', '可以一键清除后再重新载入。');
    } catch (err) {
      toast.error('载入演示数据失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setSeeding(false);
    }
  };

  const handleClearDemo = async () => {
    if (serverMode) {
      toast.warning('团队服务器模式下不可在本机清除演示数据', '请先在本地模式清除演示数据，再连接团队服务器。');
      return;
    }
    const ok = await confirm({
      title: '清除全部演示数据？',
      description: '将删除所有带演示标记的库存条目、流水和单据，你自己录入的真实数据不会受影响。',
      confirmText: '清除演示数据',
      tone: 'danger'
    });
    if (!ok) return;
    setClearingDemo(true);
    try {
      const res = await repo.clearDemoData();
      await refresh();
      toast.success('演示数据已清除', `已移除 ${res.items} 个条目、${res.movements} 条流水、${res.operations} 张单据。`);
    } catch (err) {
      toast.error('清除失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setClearingDemo(false);
    }
  };

  const handleClearAll = async () => {
    if (serverMode) {
      toast.warning('已启用团队服务器存储，不能直接清空本机', '库存由团队服务器管理；如需重新载入本机缓存，请前往「团队服务器」页。');
      return;
    }
    if (connected) {
      toast.warning('已连接多端同步，不能直接清空本机', '请先在多端同步页断开连接，或仅清除演示数据。');
      return;
    }
    const ok = await confirm({
      title: '清空本机的全部库存数据？',
      description: '将永久删除当前设备上的所有物料条目、库存流水与单据（工作区设置保留）。此操作无法撤销，建议先在“数据中心”导出完整备份。',
      confirmText: '确认清空全部数据',
      tone: 'danger'
    });
    if (!ok) return;
    setClearingAll(true);
    try {
      await repo.clearAllInventory();
      await refresh();
      toast.success('本机库存数据已清空', '工作区设置与同步配置已保留。');
    } catch (err) {
      toast.error('清空失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setClearingAll(false);
    }
  };

  const overviewGroups: Array<{ title: string; items: SettingsNavItem[] }> = [
    {
      title: '个性化',
      items: [
        {
          to: '/settings/appearance',
          title: '外观与主题',
          description: '配色风格、浅色 / 深色与跟随系统',
          meta: '修改立即生效并保存在本机',
          icon: <Palette size={20} />,
          tone: 'green'
        }
      ]
    },
    {
      title: '工作区与数据',
      items: [
        {
          to: '/settings/workspace',
          title: '工作区与身份',
          description: '工作区名称、操作人、设备名称与入库默认值',
          meta: `当前工作区：${settings.workspaceName}`,
          icon: <UserRound size={20} />,
          tone: 'blue'
        },
        {
          to: '/settings/data',
          title: '演示数据与本机数据',
          description: '载入 / 清除演示数据，清空本机库存与流水',
          meta: `${formatNumber(totals.skuCount)} 条在库${hasDemo ? ` · ${formatNumber(demoCount)} 条演示` : ''}`,
          icon: <Sparkles size={20} />,
          tone: 'amber'
        }
      ]
    },
    {
      title: '软件',
      items: [
        {
          to: '/settings/update',
          title: '软件更新',
          description: '检查更新、自动下载、校验与安装',
          meta: `当前版本 v${APP_VERSION}`,
          icon: <RefreshCw size={20} />,
          tone: 'blue'
        },
        {
          to: '/about',
          title: '关于 LanStock',
          description: '版本信息、技术栈与数据隐私说明',
          meta: `v${APP_VERSION}`,
          icon: <Info size={20} />,
          tone: 'purple'
        }
      ]
    },
    {
      title: '相关功能',
      items: [
        {
          to: '/sync',
          title: '多端同步',
          description: 'Git 私有仓库端到端加密同步',
          meta: connected ? `${syncConfig?.provider} · ${syncConfig?.owner}/${syncConfig?.repo}` : '未连接',
          icon: <CloudCog size={20} />,
          tone: 'blue'
        },
        {
          to: '/storage',
          title: '团队服务器',
          description: '集中保存库存，团队成员共享',
          meta: serverMode ? `已连接 · ${serverStorage?.serverName || '团队库存服务器'}` : '未连接',
          icon: <Server size={20} />,
          tone: 'green'
        },
        {
          to: '/data',
          title: '数据中心',
          description: 'CSV / Excel / JSON 导入导出与完整备份',
          meta: '导入、导出与备份',
          icon: <DatabaseBackup size={20} />,
          tone: 'amber'
        },
        {
          to: '/history',
          title: '出入库流水',
          description: '查看流水、筛选与撤销冲正',
          meta: '查看与撤销',
          icon: <HardDrive size={20} />,
          tone: 'purple'
        }
      ]
    }
  ];

  let content: ReactNode;
  if (section === 'appearance') {
    content = (
      <>
        <PageHeader
          backTo="/settings"
          backLabel="返回设置"
          eyebrow="SETTINGS · APPEARANCE"
          title="外观与主题"
          description="选择配色风格与显示模式；修改立即生效并保存在当前设备，不会同步或影响库存数据。"
        />
        <ThemeSettingsCard embedded />
      </>
    );
  } else if (section === 'workspace') {
    content = (
      <>
        <PageHeader
          backTo="/settings"
          backLabel="返回设置"
          eyebrow="SETTINGS · WORKSPACE"
          title="工作区与身份"
          description="工作区名称显示在侧栏与导出信息中；操作人、设备名称与默认值仅保存在当前设备。"
        />
        <form className="card settings-card" onSubmit={handleSave} noValidate>
          {formError && (
            <InlineAlert tone="danger" icon={<AlertTriangle size={17} />} title="无法保存设置">
              {formError}
            </InlineAlert>
          )}
          <div className="form-grid two">
            <Field label="工作区名称" required htmlFor="set-workspace" hint="例如：我的元件库 / 硬件实验室 / 项目 A 仓库">
              <Input id="set-workspace" value={workspaceName} onChange={(e) => { setWorkspaceName(e.target.value); setFormError(''); }} maxLength={40} />
            </Field>
            <Field label="操作人名称" required htmlFor="set-actor" hint="默认自动获取当前系统用户名，可修改；记录在单据与流水上">
              <Input id="set-actor" value={actorName} onChange={(e) => { setActorName(e.target.value); setFormError(''); }} maxLength={30} />
            </Field>
            <Field label="本机设备名称" required htmlFor="set-device" hint="默认自动获取当前设备名，可修改；作为同步仓库提交身份并在多端同步中区分不同设备">
              <Input id="set-device" value={deviceName} onChange={(e) => { setDeviceName(e.target.value); setFormError(''); }} maxLength={40} />
            </Field>
            <Field label="默认库位" required htmlFor="set-location" hint="入库表单的默认库位；已有物料不会被改写">
              <Input id="set-location" value={defaultLocation} onChange={(e) => { setDefaultLocation(e.target.value); setFormError(''); }} maxLength={40} />
            </Field>
            <Field label="默认供应商" htmlFor="set-supplier" hint="手动入库时的默认供应商名称">
              <Input id="set-supplier" value={defaultSupplier} onChange={(e) => setDefaultSupplier(e.target.value)} maxLength={60} />
            </Field>
            <Field label="默认安全库存" htmlFor="set-mins" hint="新建物料时的默认补货提醒阈值；0 表示不提醒">
              <Input
                id="set-mins"
                type="number"
                min={0}
                step={1}
                inputMode="numeric"
                value={defaultMinStock}
                onChange={(e) => { setDefaultMinStock(e.target.value); setFormError(''); }}
              />
            </Field>
          </div>
          <div className="settings-save-row">
            <span className="settings-saved-hint">
              {dirty ? '有尚未保存的修改' : <><CheckCircle2 size={14} /> 当前修改已保存</>}
            </span>
            <Button type="submit" icon={<Save size={16} />} loading={saving} disabled={!dirty || saving}>
              保存设置
            </Button>
          </div>
        </form>
      </>
    );
  } else if (section === 'data') {
    content = (
      <>
        <PageHeader
          backTo="/settings"
          backLabel="返回设置"
          eyebrow="SETTINGS · DATA"
          title="演示数据与本机数据"
          description="管理演示工作区与当前设备的库存数据。团队服务器模式下，本地演示与清空操作会停用。"
        />
        <div className="settings-stack">
          <div className="card settings-card">
            <div className="settings-data-summary">
              <div><span>在库物料</span><strong>{formatNumber(totals.skuCount)}<small> 条</small></strong></div>
              <div><span>库存总量</span><strong>{formatNumber(totals.totalUnits)}<small> 件</small></strong></div>
              <div><span>演示条目</span><strong>{formatNumber(demoCount)}<small> 条</small></strong></div>
              <div><span>已归档</span><strong>{formatNumber(totals.archivedCount)}<small> 条</small></strong></div>
            </div>
            <div className="settings-action-row">
              <div>
                <strong>载入演示数据</strong>
                <span>
                  {serverMode
                    ? '团队服务器模式下不可载入演示数据，避免把演示记录写入共享库存。'
                    : '创建一套包含订单入库、扫码入库、BOM 出库、批量出库与盘点的示例工作区，方便体验全部功能。'}
                </span>
              </div>
              <Button variant="secondary" icon={<Sparkles size={15} />} loading={seeding} disabled={hasDemo || seeding || serverMode} onClick={() => void handleSeed()}>
                {hasDemo ? '已载入演示数据' : '载入演示数据'}
              </Button>
            </div>
            <div className="settings-action-row">
              <div>
                <strong>清除演示数据</strong>
                <span>
                  {serverMode
                    ? '团队服务器模式下不可在本机清除演示数据。'
                    : hasDemo
                      ? `当前有 ${demoCount} 个演示条目、${demoMovements.length} 条演示流水、${demoOperations.length} 张演示单据。`
                      : '当前工作区没有演示数据。'}
                </span>
              </div>
              <Button variant="secondary" icon={<Trash2 size={15} />} loading={clearingDemo} disabled={!hasDemo || clearingDemo || serverMode} onClick={() => void handleClearDemo()}>
                清除演示数据
              </Button>
            </div>
            <div className="settings-action-row danger-row">
              <div>
                <strong><AlertTriangle size={15} /> 清空本机库存与流水</strong>
                <span>
                  {serverMode
                    ? '团队服务器模式下库存由服务器保存，不能从本机清空；请到「团队服务器」页同步或重新载入本机缓存。'
                    : `删除当前设备上的全部物料、流水与单据，保留工作区设置。此操作不可撤销，请先到数据中心导出备份。${connected ? ' 当前已连接 Git 多端同步，为避免清空后又被云端合并回来，请先断开同步。' : ''}`}
                </span>
              </div>
              <Button variant="danger-soft" icon={<Trash2 size={15} />} loading={clearingAll} disabled={connected || serverMode || clearingAll || items.length + movements.length + operations.length === 0} onClick={() => void handleClearAll()}>
                清空本机数据
              </Button>
            </div>
          </div>

          <div className="card settings-note-card">
            <h3><ShieldCheck size={18} /> 数据存在哪里？</h3>
            {serverMode ? (
              <ul>
                <li><CheckCircle2 size={15} /><span>库存、流水与单据保存在团队服务器上，当前设备只保留本地缓存与尚未同步的修改。</span></li>
                <li><CheckCircle2 size={15} /><span>清除浏览器站点数据、删除桌面用户数据目录或清除 Android 应用数据不会影响服务器上的库存；重新连接团队服务器即可恢复。</span></li>
                <li><CheckCircle2 size={15} /><span>团队服务器地址与访问令牌只保存在当前设备本地；服务器模式不启用端到端加密，请保护服务器与传输通道。</span></li>
                <li><CheckCircle2 size={15} /><span>工作区名称、操作人、设备名称与默认值仍按设备保存在本地；团队成员共享同一套库存。</span></li>
              </ul>
            ) : (
              <ul>
                <li><CheckCircle2 size={15} /><span>库存、流水与设置保存在当前设备本地的 IndexedDB（Web/PWA 为浏览器站点存储，桌面与 Android 为应用存储），不会自动上传到任何服务器。</span></li>
                <li><CheckCircle2 size={15} /><span>清除浏览器站点数据、删除桌面用户数据目录或清除 Android 应用数据会丢失本地库存，请定期在“数据中心”导出完整备份；也可以改用团队服务器集中保存。</span></li>
                <li><CheckCircle2 size={15} /><span>访问令牌（含 OAuth 授权所得）与同步口令只保存在当前设备本地；启用端到端加密后，Git 仓库中只有密文。</span></li>
                <li><CheckCircle2 size={15} /><span>Git 多端同步采用追加式流水并集，不依赖中心服务器，也不会上传同步令牌。</span></li>
              </ul>
            )}
          </div>

          <DataCapacityCard />
        </div>
      </>
    );
  } else if (section === 'update') {
    content = (
      <>
        <PageHeader
          backTo="/settings"
          backLabel="返回设置"
          eyebrow="SETTINGS · SOFTWARE UPDATE"
          title="软件更新"
          description="选择 Alpha / RC / Release 更新渠道并自动检查 GitHub 公开仓库的新版本；下载前对 GitHub 官方与镜像测速并优先使用最快来源，失败时自动切换，安装前校验 SHA-256 并再次确认。"
        />
        <UpdateSettingsCard embedded />
      </>
    );
  } else {
    content = (
      <>
        <PageHeader
          eyebrow="SETTINGS"
          title="设置"
          description="按分类管理外观与主题、工作区与数据、软件更新及相关功能入口。"
        />
        <div className="settings-hub">
          {overviewGroups.map((group) => (
            <SettingsGroup key={group.title} title={group.title} items={group.items} />
          ))}
        </div>
      </>
    );
  }

  return (
    <div className="settings-page">
      {content}
      <div className="settings-session-note settings-note-foot">
        <Lock size={14} />
        <span>上次启动：{formatDateTime(launchedAt)} · 仅用于本地会话</span>
      </div>
    </div>
  );
}
