import { Link } from 'react-router-dom';
import {
  ArrowRight,
  BookOpen,
  CheckCircle2,
  CloudCog,
  Code2,
  Cpu,
  DatabaseBackup,
  HardDrive,
  Info,
  Layers,
  Lock,
  Monitor,
  PackageSearch,
  Palette,
  ScanLine,
  Server,
  ShieldCheck,
  Sparkles
} from 'lucide-react';
import { APP_VERSION } from '@shared/version';
import { useApp } from '@/context/AppContext';
import { useTheme } from '@/context/ThemeContext';
import { getThemeModeOption, getThemePalette } from '@/lib/theme';
import { PageHeader, SectionHeading } from '@/components/ui/Misc';
import { Badge } from '@/components/ui/Badge';
import { buttonClass } from '@/components/ui/Button';
import { BrandMark } from '@/components/layout/Logo';

const RUNTIME_TARGET = import.meta.env.VITE_TARGET ?? 'web';

function runtimeLabel(): { name: string; detail: string } {
  if (RUNTIME_TARGET === 'android') {
    return { name: 'Android 独立应用', detail: 'Capacitor 9 · Android WebView' };
  }
  if (RUNTIME_TARGET === 'electron') {
    const platform = typeof navigator !== 'undefined' ? navigator.platform : '';
    const os = /Mac/i.test(platform) ? 'macOS' : /Win/i.test(platform) ? 'Windows' : /Linux/i.test(platform) ? 'Linux' : '桌面系统';
    return { name: '桌面独立应用', detail: `Electron · ${os}` };
  }
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/Android/i.test(ua)) return { name: 'Web / PWA', detail: 'Android 浏览器' };
  if (/iPhone|iPad|iPod/i.test(ua)) return { name: 'Web / PWA', detail: 'iOS / iPadOS 浏览器' };
  return { name: 'Web / PWA', detail: '桌面浏览器' };
}

const VALUES = [
  {
    icon: ShieldCheck,
    title: '本地优先',
    desc: '库存、流水与工作区默认保存在当前设备的 IndexedDB，不依赖中心服务器，也能离线使用。'
  },
  {
    icon: Layers,
    title: '多格式库存导入',
    desc: '常规 CSV / Excel / JSON 之外，兼容多表库存备份与展平衍生格式，把已有库存顺利迁移进来。'
  },
  {
    icon: ScanLine,
    title: '完整入库与出库链路',
    desc: '从订单导入、扫码入库、BOM 缺料分析到批量出库，每一步都有可追溯的流水与撤销冲正。'
  },
  {
    icon: CloudCog,
    title: '多端同步与团队协作',
    desc: '用私有 Git 仓库在设备间端到端加密同步，或连接团队服务器让成员共享同一套库存。'
  }
];

const FEATURES = [
  { icon: PackageSearch, title: '库存管理', desc: '按物料 × 库位 × 批次管理，支持分类筛选、安全库存预警、移动加权成本与标签打印。' },
  { icon: ScanLine, title: '入库工作台', desc: '立创 / 嘉立创订单导入、包装二维码扫码、立创商城选料与手动录入，自动补全物料资料。' },
  { icon: Cpu, title: 'BOM 配料出库', desc: '按生产套数计算需求，缺料分析、FIFO 分配、手动改选与允许部分出库，一次完成。' },
  { icon: HardDrive, title: '流水与审计', desc: '单据级时间线，记录每次入库、出库、调整与冲正；支持筛选、导出与撤销。' },
  { icon: DatabaseBackup, title: '数据中心', desc: '多格式库存导入导出、列映射预览、完整备份恢复与模板下载。' },
  { icon: Server, title: '团队服务器', desc: '把库存集中保存在自己部署的 LanStock 服务器，成员共享同一份实时库存。' }
];

const STACK = [
  { icon: Code2, title: '界面与前端', items: ['React 19', 'TypeScript', 'Vite', 'React Router', 'Radix UI', 'lucide-react'] },
  { icon: Layers, title: '本地数据与解析', items: ['Dexie / IndexedDB', 'ExcelJS', 'Papa Parse', 'QRCode'] },
  { icon: Monitor, title: '多端运行', items: ['Electron 桌面端', 'Capacitor Android', 'Web / PWA', 'Workbox'] },
  { icon: Server, title: '服务与集成', items: ['Node.js', 'Express', 'GitHub / GitLab / Gitee', '立创商城资料'] }
];

export default function About() {
  const { settings, syncConfig, serverStorage } = useApp();
  const { preference, resolvedMode, systemPrefersDark } = useTheme();
  const palette = getThemePalette(preference.palette);
  const runtime = runtimeLabel();
  const modeLabel =
    preference.mode === 'system'
      ? `跟随系统（当前${systemPrefersDark ? '深色' : '浅色'}）`
      : getThemeModeOption(preference.mode).name;
  const connected = Boolean(syncConfig?.token && syncConfig?.repo);
  const serverMode = Boolean(serverStorage?.enabled);
  const storageLabel = serverMode
    ? `团队服务器${serverStorage?.serverName ? ` · ${serverStorage.serverName}` : ''}`
    : connected
      ? `本地优先 · 已连接 ${syncConfig?.provider} 同步`
      : '本地优先 · 仅保存在当前设备';

  return (
    <div className="about-page">
      <PageHeader
        eyebrow="ABOUT LANSTOCK"
        title="关于 LanStock"
        description="一套本地优先、多端同步的电子元器件库存工作台，把入库、库存、出库、流水与多端协作放进同一套清晰的工作流。"
        actions={
          <>
            <Link to="/" className={buttonClass('primary', 'md')}>
              返回工作台 <ArrowRight size={16} />
            </Link>
            <Link to="/settings" className={buttonClass('secondary', 'md')}>
              <Palette size={16} /> 外观与设置
            </Link>
          </>
        }
      />

      <section className="card about-hero">
        <div className="about-hero-main">
          <div className="about-hero-brand">
            <BrandMark size={72} />
            <div>
              <span className="eyebrow">LOCAL-FIRST INVENTORY</span>
              <h2>LanStock</h2>
              <p>把每一颗元件，放在看得见的地方。</p>
            </div>
          </div>
          <p className="about-hero-desc">
            LanStock 面向电子工程师、硬件团队与小型实验室：以本地优先的方式管理电子元器件库存，把立创 / 嘉立创订单、包装二维码、BOM 配料、多端同步与团队协作连接成可追溯的完整流程。
          </p>
          <div className="about-hero-tags">
            <Badge tone="green"><Sparkles size={13} /> v{APP_VERSION}</Badge>
            <Badge tone="blue">本地优先</Badge>
            <Badge tone="purple">端到端加密同步</Badge>
            <Badge tone="amber">多端独立软件</Badge>
          </div>
        </div>
        <div className="about-hero-visual" aria-hidden="true">
          <div className="about-float-card float-one">
            <span className="about-float-icon"><PackageSearch size={18} /></span>
            <span><strong>本地优先</strong><small>数据由你掌控</small></span>
          </div>
          <div className="about-float-card float-two">
            <span className="about-float-icon"><Lock size={18} /></span>
            <span><strong>安全同步</strong><small>加密后写入私有仓库</small></span>
          </div>
          <div className="about-float-card float-three">
            <span className="about-float-icon"><CloudCog size={18} /></span>
            <span><strong>多端协作</strong><small>Windows · Linux · Android · Web</small></span>
          </div>
          <div className="about-visual-orbit"><BrandMark size={78} /></div>
        </div>
      </section>

      <div className="about-grid">
        <div className="about-main">
          <section className="card about-section">
            <SectionHeading
              title="为什么选择 LanStock"
              description="为真实的硬件研发与小批量生产场景而设计，既好用，也经得起追溯。"
            />
            <div className="about-value-grid">
              {VALUES.map((value) => {
                const Icon = value.icon;
                return (
                  <article key={value.title} className="about-value-item">
                    <span className="about-value-icon"><Icon size={20} /></span>
                    <div>
                      <h3>{value.title}</h3>
                      <p>{value.desc}</p>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>

          <section className="card about-section">
            <SectionHeading title="核心能力" description="覆盖从采购入库到生产领料的日常库存工作。" />
            <div className="about-feature-grid">
              {FEATURES.map((feature) => {
                const Icon = feature.icon;
                return (
                  <article key={feature.title} className="about-feature-item">
                    <span className="about-feature-icon"><Icon size={18} /></span>
                    <h3>{feature.title}</h3>
                    <p>{feature.desc}</p>
                  </article>
                );
              })}
            </div>
          </section>

          <section className="card about-section">
            <SectionHeading title="技术栈" description="跨平台共用同一套界面、数据模型与核心逻辑。" />
            <div className="about-stack-grid">
              {STACK.map((group) => {
                const Icon = group.icon;
                return (
                  <article key={group.title} className="about-stack-group">
                    <h3><Icon size={16} /> {group.title}</h3>
                    <div className="about-stack-tags">
                      {group.items.map((item) => <span key={item}>{item}</span>)}
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        </div>

        <aside className="about-aside">
          <section className="card about-section about-info-card">
            <h3 className="about-card-title"><Info size={17} /> 应用信息</h3>
            <dl className="about-info-list">
              <div>
                <dt>应用版本</dt>
                <dd><code>v{APP_VERSION}</code></dd>
              </div>
              <div>
                <dt>运行形态</dt>
                <dd data-testid="about-runtime">{runtime.name}<small>{runtime.detail}</small></dd>
              </div>
              <div>
                <dt>当前主题</dt>
                <dd data-testid="about-theme">{palette.name}<small>{modeLabel}</small></dd>
              </div>
              <div>
                <dt>工作区</dt>
                <dd>{settings.workspaceName}</dd>
              </div>
              <div>
                <dt>数据存储</dt>
                <dd>{storageLabel}</dd>
              </div>
            </dl>
            <Link to="/settings" className="about-inline-link">
              <Palette size={14} /> 调整外观与主题 <ArrowRight size={14} />
            </Link>
          </section>

          <section className="card about-section about-privacy-card">
            <h3 className="about-card-title"><ShieldCheck size={17} /> 数据与隐私</h3>
            <ul className="about-check-list">
              <li><CheckCircle2 size={15} /><span>默认本地优先：库存、流水与设置保存在当前设备，不会自动上传到任何服务器。</span></li>
              <li><CheckCircle2 size={15} /><span>主题偏好只保存在当前设备，不随同步与备份上传。</span></li>
              <li><CheckCircle2 size={15} /><span>访问令牌与同步口令只保存在本机；启用端到端加密后，Git 仓库中只有密文。</span></li>
              <li><CheckCircle2 size={15} /><span>完整备份不包含同步令牌与口令；恢复前请妥善保管备份文件。</span></li>
            </ul>
          </section>

          <section className="card about-section about-link-card">
            <h3 className="about-card-title"><BookOpen size={17} /> 快速入口</h3>
            <Link to="/settings" className="about-link-row">
              <span className="about-link-icon"><Palette size={17} /></span>
              <span><strong>外观与设置</strong><small>主题配色、深色模式与工作区默认值</small></span>
              <ArrowRight size={15} />
            </Link>
            <Link to="/data" className="about-link-row">
              <span className="about-link-icon"><DatabaseBackup size={17} /></span>
              <span><strong>数据中心</strong><small>导入导出与完整备份恢复</small></span>
              <ArrowRight size={15} />
            </Link>
            <Link to="/sync" className="about-link-row">
              <span className="about-link-icon"><CloudCog size={17} /></span>
              <span><strong>多端同步</strong><small>在设备之间加密同步库存</small></span>
              <ArrowRight size={15} />
            </Link>
          </section>

          <div className="about-footnote">
            <span>LanStock · v{APP_VERSION}</span>
            <span>为电子工程师与小团队打造</span>
          </div>
        </aside>
      </div>
    </div>
  );
}
