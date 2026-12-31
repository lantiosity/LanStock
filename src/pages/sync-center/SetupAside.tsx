import styles from './sync-center.module.css';
import { ArrowRight, CheckCircle2, Cloud, History, Info, Lock, Monitor, Smartphone } from 'lucide-react';
import { cn } from '@/lib/cn';

/** 未连接向导右侧的原理与安全说明，纯展示组件。 */
export function SetupAside() {
  return (
    <aside className={styles['sync-aside']}>
      <div className={styles['sync-hero-card']}>
        <span className={styles['sync-hero-glow']} aria-hidden="true" />
        <div className="eyebrow light"><span className="eyebrow-dot" /> HOW IT WORKS</div>
        <h2>一台设备记录，<br />所有设备同步。</h2>
        <p>不需要公网 IP、NAS 或中心服务器。你的私有 Git 仓库就是安全的数据交换站。</p>
        <div className={styles['sync-flow-mini']}>
          <div><Monitor size={18} /><span>电脑 A</span></div>
          <i><ArrowRight size={14} /></i>
          <div><Cloud size={18} /><span>私有仓库</span></div>
          <i><ArrowRight size={14} /></i>
          <div><Smartphone size={18} /><span>手机 B</span></div>
        </div>
      </div>
      <div className={cn('card', styles['sync-explain-card'])}>
        <h3><History size={18} /> 智能合并，而不是覆盖</h3>
        <ul>
          <li><strong>流水与单据只增不减</strong><span>多台设备离线各自入库、出库，重连后按唯一 ID 取并集，不会丢单。</span></li>
          <li><strong>物料信息按最新修改</strong><span>名称、库位、备注、规格参数、主图地址、图标偏好、库存成本与估值等全部文本信息随库存立即同步，并用混合逻辑时钟判断先后，避免旧覆盖新。</span></li>
          <li><strong>库存由流水重新计算</strong><span>同步后按合并的流水重放库存与移动加权成本，两端结果一致。</span></li>
          <li><strong>立创主图空闲同步</strong><span>主图图片不混入库存文本快照；空闲时自动从立创下载并缓存到本机，同时通过独立的图片资产文件在同步仓库或团队服务器间同步，不阻塞文本同步。</span></li>
          <li><strong>并发超卖自动校正</strong><span>极端情况下多台设备离线把同一批库存出超，合并时会生成可审计的“同步冲突校正”调整单。</span></li>
        </ul>
      </div>
      <div className={cn('card', styles['sync-explain-card'], 'secure')}>
        <h3><Lock size={18} /> 你的数据，只属于你</h3>
        <ul className={styles['plain-list']}>
          <li><CheckCircle2 size={15} /><span>库存保存在当前设备本地的 IndexedDB，不经过 LanStock 服务器。</span></li>
          <li><CheckCircle2 size={15} /><span>访问令牌（含 OAuth 授权所得）只保存在当前设备本地，只发送给对应的 Git 平台。</span></li>
          <li><CheckCircle2 size={15} /><span>端到端加密口令不会离开设备，仓库里只有 AES-256-GCM 密文。</span></li>
          <li><CheckCircle2 size={15} /><span>仓库必须为 Private；公开仓库会被拒绝绑定。</span></li>
        </ul>
      </div>
      <div className={styles['sync-help-note']}>
        <Info size={15} />
        <span>电脑、手机与平板均可作为同步设备：可安装 Windows / Linux / Android 独立软件，或在浏览器中使用 Web/PWA；登录同一 Git 账号并绑定已有仓库即可同步。</span>
      </div>
    </aside>
  );
}
