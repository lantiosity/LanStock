import { lazy } from 'react';
import { Link, Route, Routes } from 'react-router-dom';
import { Compass } from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { EmptyState } from '@/components/ui/Misc';
import { buttonClass } from '@/components/ui/Button';

const Dashboard = lazy(() => import('@/pages/Dashboard'));
const Inventory = lazy(() => import('@/pages/Inventory'));
const InboundHub = lazy(() => import('@/pages/Inbound'));
const OrderImport = lazy(() => import('@/pages/inbound/OrderImport'));
const ScanInbound = lazy(() => import('@/pages/inbound/ScanInbound'));
const LcscSearch = lazy(() => import('@/pages/inbound/LcscSearch'));
const ManualInbound = lazy(() => import('@/pages/inbound/ManualInbound'));
const OutboundHub = lazy(() => import('@/pages/Outbound'));
const QuickOutbound = lazy(() => import('@/pages/outbound/QuickOutbound'));
const ScanOutbound = lazy(() => import('@/pages/outbound/ScanOutbound'));
const BomOutbound = lazy(() => import('@/pages/outbound/BomOutbound'));
const BulkOutbound = lazy(() => import('@/pages/outbound/BulkOutbound'));
const History = lazy(() => import('@/pages/History'));
const DataCenter = lazy(() => import('@/pages/DataCenter'));
const SyncCenter = lazy(() => import('@/pages/SyncCenter'));
const ServerStorage = lazy(() => import('@/pages/ServerStorage'));
const Settings = lazy(() => import('@/pages/Settings'));
const About = lazy(() => import('@/pages/About'));

function NotFound() {
  return (
    <div className="card not-found-card">
      <EmptyState
        icon={<Compass size={34} />}
        title="这页好像不在元件库里"
        description="链接可能已经失效，或者页面被移动了。回到工作台，继续管理你的库存吧。"
        actions={
          <Link to="/" className={buttonClass('primary', 'md')}>
            返回工作台
          </Link>
        }
      />
    </div>
  );
}

export default function App() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<Dashboard />} />
        <Route path="inventory" element={<Inventory />} />
        <Route path="inbound" element={<InboundHub />} />
        <Route path="inbound/order" element={<OrderImport />} />
        <Route path="inbound/scan" element={<ScanInbound />} />
        <Route path="inbound/lcsc" element={<LcscSearch />} />
        <Route path="inbound/manual" element={<ManualInbound />} />
        <Route path="outbound" element={<OutboundHub />} />
        <Route path="outbound/quick" element={<QuickOutbound />} />
        <Route path="outbound/scan" element={<ScanOutbound />} />
        <Route path="outbound/bom" element={<BomOutbound />} />
        <Route path="outbound/bulk" element={<BulkOutbound />} />
        <Route path="history" element={<History />} />
        <Route path="data" element={<DataCenter />} />
        <Route path="sync" element={<SyncCenter />} />
        <Route path="storage" element={<ServerStorage />} />
        <Route path="settings/*" element={<Settings />} />
        <Route path="about" element={<About />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
