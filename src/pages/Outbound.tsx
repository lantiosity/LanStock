import { Link } from 'react-router-dom';
import {
  ArrowRight,
  ArrowUpFromLine,
  CheckCircle2,
  ClipboardList,
  FileSpreadsheet,
  ListChecks,
  MousePointerClick,
  ScanLine,
  ShieldCheck
} from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { PageHeader, SectionHeading } from '@/components/ui/Misc';
import { Badge } from '@/components/ui/Badge';
import { buttonClass } from '@/components/ui/Button';
import { METHOD_LABELS } from '@/lib/constants';
import { formatDateTime, formatNumber, relativeTime } from '@/lib/format';
import { buildOperationViews } from '@/lib/selectors';

const METHODS = [
  {
    to: '/outbound/quick',
    tone: 'forest',
    tag: '单笔 · 快速',
    icon: MousePointerClick,
    title: '手动出库',
    subtitle: '选物料、填数量，一步完成',
    description: '按型号、立创编号或库位搜索库存条目，选择要扣减的批次、填写数量与项目用途。自动校验库存是否充足。',
    points: ['支持按比例快捷填写数量', '多批次时可手动指定扣减批次', '自动写入成本与项目流水'],
    cta: '立即手动出库'
  },
  {
    to: '/outbound/scan',
    tone: 'amber',
    tag: '实物 · 扫码即走',
    icon: ScanLine,
    title: '扫码出库',
    subtitle: '扫物料标签或包装码快速领料',
    description: '扫描 LanStock 打印的物料标签、立创包装二维码，或手动粘贴 C 编号，自动找到对应库存并预填出库数量。',
    points: ['LanStock 标签直达出库表单', '立创包装码按物料自动匹配库存', '多个批次时由你选择要扣减的条目'],
    cta: '打开扫码出库'
  },
  {
    to: '/outbound/bom',
    tone: 'blue',
    tag: '项目 · 最常用',
    icon: ListChecks,
    title: 'BOM 配料出库',
    subtitle: '上传 BOM，自动匹配与缺料分析',
    description: '支持立创 EDA、Altium、KiCad 等 BOM。按“每套用量 × 计划套数”计算需求，FIFO 跨批次分配库存，生成缺料清单。',
    points: ['自动聚合相同物料并识别位号', '缺料时默认拦截，可按需部分出库', '未匹配的行可手动指定库存物料'],
    cta: '开始 BOM 配料'
  },
  {
    to: '/outbound/bulk',
    tone: 'plum',
    tag: '批量 · 清单领料',
    icon: FileSpreadsheet,
    title: '批量出库',
    subtitle: '上传领料清单，整批扣减库存',
    description: '用 CSV / Excel 或粘贴表格一次出库多种物料，每行按立创编号或型号自动匹配；适合备料、教学套件与批量领用。',
    points: ['支持“立创编号 + 型号 + 数量”清单', '粘贴表格即可解析，无需模板', '缺料、无匹配一目了然'],
    cta: '打开批量出库'
  }
] as const;

export default function OutboundHub() {
  const { movements, operations } = useApp();
  const recent = buildOperationViews(operations, movements)
    .filter((v) => v.operation.kind === 'outbound')
    .slice(0, 4);

  return (
    <div className="outbound-hub">
      <PageHeader
        eyebrow="OUTBOUND"
        title="出库工作台"
        description="从单颗领用到整板 BOM 配料，选择最顺手的出库方式。每次出库都会写入可追溯、可撤销的库存流水。"
        actions={
          <Link to="/history?kind=outbound" className={buttonClass('secondary', 'md')}>
            <ClipboardList size={16} />
            <span className="btn-label">查看出库流水</span>
          </Link>
        }
      />

      <div className="method-grid method-grid-outbound">
        {METHODS.map((method, index) => {
          const Icon = method.icon;
          const toneBadge = method.tone === 'amber' ? 'amber' : method.tone === 'blue' ? 'blue' : method.tone === 'plum' ? 'purple' : 'green';
          return (
            <Link key={method.to} to={method.to} className={`method-card method-${method.tone} method-compact`}>
              <div className="method-top">
                <span className="method-number">0{index + 1}</span>
                <Badge tone={toneBadge}>{method.tag}</Badge>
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
            title="最近出库"
            description="最新 4 笔已完成的出库单"
            actions={<Link to="/history?kind=outbound" className="text-link">全部流水 <ArrowRight size={14} /></Link>}
          />
          {recent.length === 0 ? (
            <div className="mini-empty">
              还没有出库记录。完成第一笔出库后，这里会显示最近的领料与项目配料单。
            </div>
          ) : (
            <div className="inbound-recent-list">
              {recent.map((view) => (
                <Link key={view.operation.id} to={`/history?focus=${encodeURIComponent(view.operation.id)}`} className="inbound-recent-row">
                  <span className="inbound-recent-icon outbound"><ArrowUpFromLine size={17} /></span>
                  <div className="inbound-recent-main">
                    <strong>{view.operation.title}</strong>
                    <span>{METHOD_LABELS[view.operation.method]} · {view.operation.actor} · {formatDateTime(view.operation.createdAt)}</span>
                  </div>
                  <div className="inbound-recent-right">
                    <strong>−{formatNumber(view.totalOut)}</strong>
                    <span>{view.reversed ? '已冲正' : relativeTime(view.operation.createdAt)}</span>
                  </div>
                </Link>
              ))}
            </div>
          )}
        </div>

        <div className="card inbound-guide-card">
          <SectionHeading title="出库小贴士" description="库存扣得准，账才对得上" />
          <ol className="guide-steps">
            <li>
              <span className="guide-num">1</span>
              <div><strong>同一物料多批次：先进先出</strong><p>BOM 与批量出库按批次入库时间自动 FIFO 扣减；手动与扫码出库可在库存详情里选择要扣减的具体批次。</p></div>
            </li>
            <li>
              <span className="guide-num">2</span>
              <div><strong>缺料不会悄悄少扣</strong><p>默认情况下只要有一行缺料就不会写入任何库存；只有明确开启“允许部分出库”，才会只扣有货部分并记录缺口。</p></div>
            </li>
            <li>
              <span className="guide-num">3</span>
              <div><strong>出库成本自动记账</strong><p>每条出库流水按扣减时的移动加权平均成本记录金额，并可在流水中整单撤销、原批次返还。</p></div>
            </li>
          </ol>
          <div className="inbound-guide-note">
            <ShieldCheck size={17} />
            <span>出库不会删除物料与历史记录，所有变动都通过库存流水表达。</span>
          </div>
        </div>
      </div>
    </div>
  );
}
