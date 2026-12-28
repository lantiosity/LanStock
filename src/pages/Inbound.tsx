import { Link } from 'react-router-dom';
import {
  ArrowDownToLine,
  ArrowRight,
  CheckCircle2,
  ClipboardList,
  FileSpreadsheet,
  PenLine,
  ScanLine,
  Search,
  ShieldCheck,
  Sparkles
} from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { PageHeader, SectionHeading } from '@/components/ui/Misc';
import { Badge } from '@/components/ui/Badge';
import { buttonClass } from '@/components/ui/Button';
import { ItemGlyph } from '@/components/ui/ItemGlyph';
import { METHOD_LABELS } from '@/lib/constants';
import { formatDateTime, formatNumber, relativeTime } from '@/lib/format';
import { buildOperationViews } from '@/lib/selectors';

const METHODS = [
  {
    to: '/inbound/order',
    key: 'order',
    icon: FileSpreadsheet,
    tone: 'forest',
    tag: '批量 · 推荐',
    title: '导入嘉立创 / 立创订单',
    subtitle: '把整张采购单一次性入库',
    description: '上传立创商城或嘉立创导出的 CSV / Excel 订单，或直接粘贴订单明细。自动识别表头、订单号与发货数量，按订单行防止重复入库。',
    points: ['兼容“商品编号 / 厂家型号 / 发货数量”等常见列', '重复导入同一订单时会标记并跳过', '支持上传前预览、修改数量与单价'],
    cta: '开始导入订单'
  },
  {
    to: '/inbound/scan',
    key: 'scan',
    icon: ScanLine,
    tone: 'amber',
    tag: '最快 · 到货即扫',
    title: '扫描立创元件包装码',
    subtitle: '扫一下，整包自动入库',
    description: '使用手机 / 电脑摄像头、二维码图片或 USB 扫码枪，读取立创小包标签 {on, pc, pm, qty, pdi}，自动带出型号、数量、订单号，并按 pdi 防重复。',
    points: ['支持立创包装标签与一维条码', 'pdi 唯一码去重，误扫可撤销后重扫', '自动匹配库内已有物料与批次'],
    cta: '打开扫码入库'
  },
  {
    to: '/inbound/lcsc',
    key: 'lcsc',
    icon: Search,
    tone: 'blue',
    tag: '实时 · 立创商城',
    title: '搜索立创商城并入库',
    subtitle: '查库存、看阶梯价，一键带入',
    description: '直接搜索立创商城的型号、C 编号或关键词，查看人民币阶梯价、实时库存、封装与关键参数，选择数量与库位后一键入库。',
    points: ['搜索数据来自立创商城公开页面', '展示人民币阶梯价与参数，自动带入物料', '无结果时可随时切换为手动录入'],
    cta: '搜索立创商城'
  },
  {
    to: '/inbound/manual',
    key: 'manual',
    icon: PenLine,
    tone: 'plum',
    tag: '灵活 · 散料 / 非立创',
    title: '手动录入物料信息',
    subtitle: '散料、样片、自购件都能管',
    description: '没有订单或包装码时，直接填写型号、立创编号、品牌、封装、数量、单价、库位与安全库存，建立完整可追踪的库存条目。',
    points: ['型号与立创编号至少填写一项', '可设置安全库存与最小起订量', '自动推断分类，可手动修改'],
    cta: '手动录入物料'
  }
] as const;

export default function InboundHub() {
  const { movements, operations } = useApp();
  const recent = buildOperationViews(operations, movements)
    .filter((v) => v.operation.kind === 'inbound')
    .slice(0, 4);

  return (
    <div className="inbound-hub">
      <PageHeader
        eyebrow="INBOUND"
        title="入库工作台"
        description="选择最适合当下场景的入库方式。每一次入库都会写入库存流水，可在“流水”中随时查看与撤销。"
        actions={
          <Link to="/history" className={buttonClass('secondary', 'md')}>
            <ClipboardList size={16} />
            <span className="btn-label">查看入库流水</span>
          </Link>
        }
      />

      <div className="method-grid">
        {METHODS.map((method, index) => {
          const Icon = method.icon;
          return (
            <Link key={method.key} to={method.to} className={`method-card method-${method.tone}`}>
              <div className="method-top">
                <span className="method-number">0{index + 1}</span>
                <Badge tone={method.tone === 'amber' ? 'amber' : method.tone === 'blue' ? 'blue' : method.tone === 'plum' ? 'purple' : 'green'}>
                  {method.tag}
                </Badge>
              </div>
              <span className="method-icon"><Icon size={24} /></span>
              <h2>{method.title}</h2>
              <p className="method-sub">{method.subtitle}</p>
              <p className="method-desc">{method.description}</p>
              <ul className="method-points">
                {method.points.map((point) => (
                  <li key={point}><CheckCircle2 size={15} />{point}</li>
                ))}
              </ul>
              <div className="method-cta">
                <span>{method.cta}</span>
                <span className="method-arrow"><ArrowRight size={17} /></span>
              </div>
            </Link>
          );
        })}
      </div>

      <div className="inbound-bottom-grid">
        <div className="card inbound-recent-card">
          <SectionHeading
            title="最近入库"
            description="最新 4 笔已完成的入库单"
            actions={<Link to="/history?kind=inbound" className="text-link">全部流水 <ArrowRight size={14} /></Link>}
          />
          {recent.length === 0 ? (
            <div className="mini-empty">
              还没有入库记录。选择上方的任意一种方式，完成第一笔入库后就会显示在这里。
            </div>
          ) : (
            <div className="inbound-recent-list">
              {recent.map((view) => (
                <Link key={view.operation.id} to={`/history?focus=${encodeURIComponent(view.operation.id)}`} className="inbound-recent-row">
                  <span className="inbound-recent-icon"><ArrowDownToLine size={17} /></span>
                  <div className="inbound-recent-main">
                    <strong>{view.operation.title}</strong>
                    <span>{METHOD_LABELS[view.operation.method]} · {view.operation.actor} · {formatDateTime(view.operation.createdAt)}</span>
                  </div>
                  <div className="inbound-recent-right">
                    <strong>+{formatNumber(view.totalIn)}</strong>
                    <span>{view.reversed ? '已冲正' : relativeTime(view.operation.createdAt)}</span>
                  </div>
                </Link>
              ))}
            </div>
          )}
        </div>

        <div className="card inbound-guide-card">
          <SectionHeading title="入库小贴士" description="让库存数据更干净、可追溯" />
          <ol className="guide-steps">
            <li>
              <span className="guide-num">1</span>
              <div><strong>先核对，再确认</strong><p>除了手动录入，其它方式都会先生成预览。数量、库位和单价确认无误后再写入库存。</p></div>
            </li>
            <li>
              <span className="guide-num">2</span>
              <div><strong>同一物料，不同批次分开管理</strong><p>系统按“物料 × 库位 × 批次”建立条目；相同编号、库位与批次会自动合并并重新计算加权均价。</p></div>
            </li>
            <li>
              <span className="guide-num">3</span>
              <div><strong>扫错了？撤销即可重来</strong><p>尚可扣回的入库单可以在流水中一键冲正，冲正后会释放 pdi 去重标识，允许重新扫码。</p></div>
            </li>
          </ol>
          <div className="inbound-guide-note">
            <ShieldCheck size={17} />
            <span>库存数据保存在当前设备本地；连接 Git 私有仓库后即可多端端到端加密同步。</span>
          </div>
        </div>
      </div>
    </div>
  );
}
