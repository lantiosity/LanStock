import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpFromLine,
  ClipboardPaste,
  Info,
  Keyboard,
  PackageSearch,
  QrCode,
  RefreshCw,
  ScanLine,
  Sparkles,
  X
} from 'lucide-react';
import type { Item } from '@/types';
import { useApp } from '@/context/AppContext';
import { useToast } from '@/context/ToastContext';
import { PageHeader, InlineAlert } from '@/components/ui/Misc';
import { Button, buttonClass } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Textarea } from '@/components/ui/Field';
import { ItemGlyph } from '@/components/ui/ItemGlyph';
import { QrScanner } from '@/components/inbound/QrScanner';
import { InventoryItemPicker } from '@/components/inventory/ItemPicker';
import { parseQrPayload, extractScanHint } from '@/lib/parsers/qr';
import { findStockCandidates } from '@/lib/inventory';
import { findItemByIdentity } from '@/lib/sync/aliases';
import { formatNumber, formatUnitPrice } from '@/lib/format';

const SAMPLE_OUTBOUND_CODE = '{pc:C8734,pm:STM32F103C8T6,qty:2,pdi:DEMO-OUT-0001}';

type ScanResult =
  | { kind: 'choose'; candidates: Item[]; qrQty: number | null; raw: string; code: string; mpn: string }
  | { kind: 'notfound'; message: string; raw: string; code: string; mpn: string };

export default function ScanOutbound() {
  const { items, itemAliases } = useApp();
  const toast = useToast();
  const navigate = useNavigate();
  const [scanning, setScanning] = useState(false);
  const [gunInput, setGunInput] = useState('');
  const [result, setResult] = useState<ScanResult | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const activeItems = items.filter((i) => !i.deletedAt);

  useEffect(() => {
    if (result) setTimeout(() => resultRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
  }, [result]);

  const goQuick = (item: Item, qrQty: number | null) => {
    const qty = qrQty && qrQty > 0 ? Math.min(qrQty, Math.max(1, item.stock)) : 1;
    navigate(`/outbound/quick?item=${encodeURIComponent(item.id)}&qty=${qty}`);
  };

  const showCandidates = (candidates: Item[], qrQty: number | null, raw: string, code: string, mpn: string) => {
    if (candidates.length === 0) {
      const label = code || mpn || '这个物料';
      setResult({
        kind: 'notfound',
        raw,
        code,
        mpn,
        message: `库存中没有找到 ${label} 的可出库条目（可能尚未入库、库存为 0 或已归档）。`
      });
      return;
    }
    if (candidates.length === 1) {
      goQuick(candidates[0], qrQty);
      return;
    }
    setResult({ kind: 'choose', candidates, qrQty, raw, code, mpn });
  };

  const handleDecoded = (text: string, _source: 'camera' | 'image' | 'gun') => {
    const raw = text.trim();
    if (!raw) return;
    setScanning(false);
    const parsed = parseQrPayload(raw);

    if (parsed.kind === 'item-label') {
      // 标签可能在物料离线归并前打印；按持久化历史 ID 映射定位当前主条目。
      const item = findItemByIdentity(items, parsed.itemId, itemAliases);
      if (!item) {
        setResult({ kind: 'notfound', raw, code: '', mpn: '', message: '没有找到这个 LanStock 标签对应的物料条目，可能来自其他设备或已被删除。' });
        return;
      }
      if (item.deletedAt) {
        setResult({ kind: 'notfound', raw, code: item.lcscCode, mpn: item.mpn, message: `物料 ${item.mpn} 已归档，不能出库。请先在库存中恢复该物料。` });
        return;
      }
      if (item.stock <= 0) {
        setResult({ kind: 'notfound', raw, code: item.lcscCode, mpn: item.mpn, message: `物料 ${item.mpn} 当前库存为 0，无法出库。` });
        return;
      }
      goQuick(item, null);
      return;
    }

    if (parsed.kind === 'package') {
      const candidates = findStockCandidates(items, { lcscCode: parsed.lcscCode, mpn: parsed.mpn });
      showCandidates(candidates, parsed.qty, raw, parsed.lcscCode, parsed.mpn);
      return;
    }

    if (parsed.kind === 'product-code' || parsed.kind === 'product-url') {
      const candidates = parsed.lcscCode ? findStockCandidates(items, { lcscCode: parsed.lcscCode }) : [];
      showCandidates(candidates, null, raw, parsed.lcscCode, '');
      return;
    }

    const hints = extractScanHint(raw);
    const candidates = hints.lcscCode || hints.mpn ? findStockCandidates(items, { lcscCode: hints.lcscCode, mpn: hints.mpn }) : [];
    if (candidates.length > 0) {
      showCandidates(candidates, hints.qty, raw, hints.lcscCode, hints.mpn);
    } else {
      setResult({
        kind: 'notfound',
        raw,
        code: hints.lcscCode,
        mpn: hints.mpn,
        message: hints.mpn
          ? `库存中没有找到型号 ${hints.mpn} 的可出库条目（可能尚未入库、库存为 0 或已归档）。`
          : parsed.hint || '无法识别这个二维码，也没有在库存中找到对应物料。'
      });
    }
  };

  const handleGunSubmit = () => {
    const text = gunInput.trim();
    if (!text) {
      toast.info('请输入或扫描二维码内容');
      return;
    }
    handleDecoded(text, 'gun');
    setGunInput('');
  };

  return (
    <div className="scan-outbound-page">
      <PageHeader
        backTo="/outbound"
        backLabel="返回出库工作台"
        eyebrow="SCAN OUTBOUND"
        title="扫码出库"
        description="扫描 LanStock 物料标签可直达出库；扫描立创包装码或输入 C 编号会按物料寻找有库存的条目，数量不超过该条目可用库存。"
        actions={
          <Link to="/outbound/quick" className={buttonClass('secondary', 'md')}>
            <ArrowUpFromLine size={16} />
            <span className="btn-label">直接手动出库</span>
          </Link>
        }
      />

      <div className="scan-layout scan-outbound-layout">
        <div className="scan-left">
          <div className="card scan-camera-card">
            <div className="scan-card-head">
              <div>
                <h2><ScanLine size={19} /> 摄像头 / 图片扫码</h2>
                <p>对准物料标签或立创包装上的二维码；识别成功后自动停止摄像头并进入下一步。</p>
              </div>
              <Badge tone={scanning ? 'green' : 'neutral'} dot>{scanning ? '摄像头运行中' : '等待扫码'}</Badge>
            </div>
            <QrScanner active={scanning} onActiveChange={setScanning} onDetected={(text, source) => handleDecoded(text, source)} />
          </div>

          <div className="card scan-gun-card">
            <div className="scan-card-head">
              <div>
                <h2><Keyboard size={19} /> 扫码枪 / 粘贴内容</h2>
                <p>USB 扫码枪扫描后回车提交；也可以粘贴 LanStock 标签、立创包装码、C 编号或物料型号。</p>
              </div>
            </div>
            <div className="scan-gun-row">
              <div className="scan-gun-input">
                <ClipboardPaste size={16} />
                <Textarea
                  rows={2}
                  value={gunInput}
                  onChange={(e) => setGunInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      handleGunSubmit();
                    }
                  }}
                  placeholder="扫一下，或粘贴：lanstock://item/… / {pc:C8734,pm:…,qty:…} / C8734 / STM32F103C8T6"
                  aria-label="扫码枪或粘贴条码内容"
                  spellCheck={false}
                />
              </div>
              <div className="scan-gun-actions">
                <Button icon={<ArrowUpFromLine size={16} />} onClick={handleGunSubmit} disabled={!gunInput.trim()}>
                  识别并出库
                </Button>
                <Button variant="secondary" icon={<Sparkles size={15} />} onClick={() => setGunInput(SAMPLE_OUTBOUND_CODE)}>
                  填入示例包装码
                </Button>
              </div>
            </div>
          </div>

          <div className="card scan-gun-card">
            <div className="scan-card-head">
              <div>
                <h2><PackageSearch size={19} /> 没有条码？直接选择库存物料</h2>
                <p>通过搜索选择任意有库存的条目，同样可以进入出库表单并预填数量。</p>
              </div>
            </div>
            <InventoryItemPicker
              items={activeItems}
              value={null}
              onChange={(id) => {
                const item = items.find((i) => i.id === id);
                if (item) goQuick(item, null);
              }}
              placeholder="搜索并选择库存物料，继续出库…"
              block
              modalTitle="选择要出库的库存物料"
            />
          </div>
        </div>

        <div className="scan-right" ref={resultRef}>
          {result?.kind === 'choose' && (
            <div className="card scan-result-card">
              <div className="pending-head">
                <div>
                  <span className="eyebrow">发现多个库存批次</span>
                  <h2>选择要扣减的条目</h2>
                </div>
                <Badge tone="blue">{result.candidates.length} 个批次</Badge>
              </div>
              <div className="raw-code-box">
                <span>扫码内容</span>
                <code>{result.raw}</code>
              </div>
              <p className="scan-result-tip">
                这个物料分布在多个库位 / 批次。请选择要扣减的条目
                {result.qrQty ? `；二维码数量为 ${formatNumber(result.qrQty)} 件，预填数量不会超过所选条目的库存。` : '，进入后将默认预填 1 件，可在出库页修改。'}
              </p>
              <div className="candidate-list">
                {result.candidates.map((item) => (
                  <button key={item.id} type="button" className="candidate-row" onClick={() => goQuick(item, result.qrQty)}>
                    <ItemGlyph category={item.category} imageUrl={item.imageUrl} iconMode={item.iconMode} size="md" />
                    <span className="candidate-main">
                      <strong>{item.mpn}</strong>
                      <small>{item.lcscCode || '无编号'} · {item.brand || '未知品牌'} · {item.pkg || '未填封装'}</small>
                    </span>
                    <span className="candidate-loc">
                      <Badge tone="outline">{item.location}</Badge>
                      {item.batch && <small className="mono">{item.batch}</small>}
                    </span>
                    <span className="candidate-stock">
                      <strong>{formatNumber(item.stock)}<small> 件</small></strong>
                      <small>{formatUnitPrice(item.unitCost)}</small>
                    </span>
                    <ArrowRight size={17} className="candidate-arrow" />
                  </button>
                ))}
              </div>
              <div className="scan-result-actions">
                <Button variant="secondary" icon={<X size={15} />} onClick={() => setResult(null)}>取消</Button>
                <Button variant="primary" icon={<RefreshCw size={15} />} onClick={() => { setResult(null); setScanning(true); }}>继续扫码</Button>
              </div>
            </div>
          )}

          {result?.kind === 'notfound' && (
            <div className="card scan-result-card">
              <div className="pending-head">
                <div>
                  <span className="eyebrow">无法出库</span>
                  <h2>没有找到可用的库存条目</h2>
                </div>
                <Badge tone="red">未匹配</Badge>
              </div>
              <InlineAlert tone="warning" icon={<AlertTriangle size={18} />} title="未找到可出库库存">
                {result.message}
              </InlineAlert>
              <div className="raw-code-box">
                <span>扫码内容</span>
                <code>{result.raw}</code>
              </div>
              <div className="notfound-actions">
                {result.code && (
                  <Link to={`/inbound/lcsc?q=${encodeURIComponent(result.code)}`} className={buttonClass('primary', 'md')}>
                    <Sparkles size={16} /> <span className="btn-label">去立创搜索并入库</span>
                  </Link>
                )}
                {!result.code && result.mpn && (
                  <Link to={`/inbound/lcsc?q=${encodeURIComponent(result.mpn)}`} className={buttonClass('primary', 'md')}>
                    <Sparkles size={16} /> <span className="btn-label">去立创搜索并入库</span>
                  </Link>
                )}
                <Link to="/inbound/manual" className={buttonClass('secondary', 'md')}>
                  <ArrowRight size={16} /> <span className="btn-label">手动录入物料</span>
                </Link>
                <Button
                  variant="secondary"
                  icon={<RefreshCw size={15} />}
                  onClick={() => {
                    setResult(null);
                    setScanning(true);
                  }}
                >
                  继续扫码
                </Button>
              </div>
            </div>
          )}

          {!result && (
            <div className="card scan-guide-card">
              <div className="scan-guide-icon"><QrCode size={28} /></div>
              <h2>扫一扫，库存就出库</h2>
              <p>识别二维码后，这里会显示匹配的库存条目；若同一物料有多个库位或批次，由你决定扣减哪一个。</p>
              <ol className="scan-guide-steps">
                <li><span>1</span><div><strong>LanStock 物料标签</strong><small>直接定位到该条目，并进入出库表单确认数量与用途。</small></div></li>
                <li><span>2</span><div><strong>立创包装二维码</strong><small>按包装上的立创编号或型号查找有库存的条目，预填包装数量。</small></div></li>
                <li><span>3</span><div><strong>纯 C 编号或型号</strong><small>也可以直接粘贴纯文本，系统会按编号优先、再按型号匹配库存。</small></div></li>
              </ol>
              <div className="scan-guide-tip"><Info size={15} /> 还没有打印物料标签？在库存详情或库存列表勾选物料后即可批量打印。</div>
              <Link to="/inventory" className="text-link">
                去库存页打印标签 <ArrowRight size={14} />
              </Link>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
