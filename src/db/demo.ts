import type { InboundInput, OutboundRequirement } from '@/types';
import type { InventoryRepository } from './repository';
import { getReversedOperationIds } from '@/lib/inventory';

/**
 * 载入可一键清除的演示数据（所有记录带 isDemo 标记）。
 * 场景：一家小型硬件实验室最近一个月的采购、扫码入库、项目领料与盘点。
 */
export async function seedDemoData(
  repo: InventoryRepository
): Promise<{ seeded: boolean; items: number; movements: number; operations: number }> {
  const storageConfig = await repo.getServerStorageConfig();
  if (storageConfig?.enabled) {
    throw new Error('团队服务器模式下不能载入演示数据，请先退出团队服务器模式');
  }
  const existing = await repo.db.items.toArray();
  if (existing.some((i) => i.isDemo)) {
    return { seeded: false, items: existing.filter((i) => i.isDemo).length, movements: 0, operations: 0 };
  }
  const now = Date.now();
  const day = 86_400_000;
  const ago = (days: number, hour = 10, minute = 0) => {
    const d = new Date(now - days * day);
    d.setHours(hour, minute, 0, 0);
    if (d.getTime() > now) d.setTime(now - 20 * 60_000);
    return d.toISOString();
  };
  const actor = '我';
  const base = { actor, isDemo: true } as const;

  // 1) 30 天前：导入立创订单，建立主要阻容与主控库存
  const orderInputs: InboundInput[] = [
    {
      lcscCode: 'C8734', mpn: 'STM32F103C8T6', brand: 'ST(意法半导体)', pkg: 'LQFP-48(7x7)',
      category: '单片机(MCU/MPU/SOC)', description: '主流增强型 ARM Cortex-M3 MCU，64KB Flash，72MHz',
      params: { CPU内核: 'ARM Cortex-M3', CPU最大主频: '72MHz', 程序存储容量: '64KB', CPU位数: '32 Bit' },
      productUrl: 'https://item.szlcsc.com/9243.html', supplier: '立创商城',
      location: 'A-01', batch: 'SO20261128001', qty: 22, unitCost: 8.9, minStock: 10, moq: 1
    },
    {
      lcscCode: 'C25804', mpn: '0603WAF1002T5E', brand: 'UNI-ROYAL(厚声)', pkg: '0603',
      category: '贴片电阻', description: '厚膜电阻 10kΩ ±1% 100mW',
      params: { 阻值: '10kΩ', 精度: '±1%', 功率: '100mW', 封装: '0603' },
      productUrl: 'https://item.szlcsc.com/26547.html', supplier: '立创商城',
      location: 'A-01', batch: 'SO20261128001', qty: 6800, unitCost: 0.0043, minStock: 1000, moq: 100
    },
    {
      lcscCode: 'C1591', mpn: 'CL10B104KB8NNNC', brand: 'SAMSUNG(三星)', pkg: '0603',
      category: '贴片电容(MLCC)', description: '100nF ±10% 50V X7R 贴片电容',
      params: { 容值: '100nF', 精度: '±10%', 额定电压: '50V', 温度系数: 'X7R' },
      productUrl: 'https://item.szlcsc.com/1943.html', supplier: '立创商城',
      location: 'A-02', batch: 'SO20261128001', qty: 3200, unitCost: 0.0193, minStock: 500, moq: 100
    },
    {
      lcscCode: 'C7420318', mpn: '1N4148W', brand: 'R+O(宏嘉诚)', pkg: 'SOD-123',
      category: '开关二极管', description: '开关二极管 100V 150mA',
      params: { 反向耐压: '100V', 整流电流: '150mA', 正向压降: '1.25V@150mA' },
      productUrl: 'https://item.szlcsc.com/8397140.html', supplier: '立创商城',
      location: 'C-01', batch: 'SO20261128001', qty: 1500, unitCost: 0.0277, minStock: 300, moq: 50
    }
  ];
  await repo.inbound(orderInputs, {
    ...base,
    method: 'order',
    title: '订单入库 · SO20261128001',
    ref: 'SO20261128001',
    sourceFile: '立创商城订单_SO20261128001.xlsx',
    note: '演示数据：导入立创订单明细，按发货运费前单价估算成本',
    createdAt: ago(30, 10, 12)
  });

  // 2) 25 天前：立创商城搜索后采购入库
  const lcscInputs: InboundInput[] = [
    {
      lcscCode: 'C7593', mpn: 'NE555DR', brand: 'TI(德州仪器)', pkg: 'SOIC-8',
      category: '555定时器/计时器', description: '精密定时器 NE555，4.5V~16V',
      params: { 工作电压: '4.5V~16V', 输出电流: '200mA', 工作温度: '0℃~+70℃' },
      productUrl: 'https://item.szlcsc.com/8070.html', supplier: '立创商城',
      location: 'B-01', batch: 'LCSC-1120', qty: 200, unitCost: 0.38, minStock: 50, moq: 5
    },
    {
      lcscCode: 'C20628883', mpn: 'AMS1117-3.3', brand: 'FOSAN(富捷/富信)', pkg: 'SOT-89-3L',
      category: '线性稳压器(LDO)', description: '3.3V 1A 15V 低压差线性稳压器',
      params: { 输出电压: '3.3V', 输出电流: '1A', 输入电压: '15V', 压差: '1.1V@1A' },
      productUrl: 'https://item.szlcsc.com/22043131.html', supplier: '立创商城',
      location: 'B-02', batch: 'LCSC-1120', qty: 400, unitCost: 0.1214, minStock: 50, moq: 10
    },
    {
      lcscCode: 'C7420365', mpn: 'SS34', brand: 'R+O(宏嘉诚)', pkg: 'SMA(DO-214AC)',
      category: '肖特基二极管', description: '肖特基二极管 40V 3A',
      params: { 反向耐压: '40V', 正向电流: '3A', 正向压降: '550mV@3A' },
      productUrl: 'https://item.szlcsc.com/8397187.html', supplier: '立创商城',
      location: 'A-03', batch: 'LCSC-1120', qty: 500, unitCost: 0.1074, minStock: 100, moq: 20
    },
    {
      lcscCode: 'C53207138', mpn: 'TYPEC-16P', brand: 'BXCONN(宝讯)', pkg: 'SMD',
      category: 'USB连接器', description: 'Type-C 母座 16Pin 卧贴',
      params: { 触点数量: '16P', 安装方式: '卧贴', 额定电流: '3A', 插拔寿命: '1万次' },
      supplier: '立创商城', location: 'A-04', batch: 'LCSC-1120', qty: 300, unitCost: 0.1967, minStock: 50, moq: 10
    }
  ];
  await repo.inbound(lcscInputs, {
    ...base,
    method: 'lcsc',
    title: '立创商城采购入库 · 4 项',
    ref: 'LCSC-1120',
    note: '演示数据：来自立创商城搜索结果',
    createdAt: ago(25, 14, 20)
  });

  // 3) 18 天前：扫码入库（立创包装二维码）
  const scanInput1: InboundInput = {
    lcscCode: 'C2913202', mpn: 'ESP32-S3-WROOM-1-N16R8', brand: 'ESPRESSIF(乐鑫)', pkg: 'SMD, 25.5x18mm',
    category: 'WiFi模块', description: 'Wi-Fi + BLE 5 MCU 模组，16MB Flash + 8MB PSRAM',
    params: { 核心芯片: 'ESP32-S3R8', 天线形式: '板载 PCB 天线', 工作电压: '3V~3.6V', Flash: '16MB' },
    supplier: '立创商城', location: 'B-03', batch: 'SO20261203008', qty: 20, unitCost: 21.8,
    minStock: 5, moq: 1, sourceKey: 'pdi:DEMO-ESP32-0001'
  };
  await repo.inbound([scanInput1], {
    ...base,
    method: 'scan',
    title: '包装扫码入库 · SO20261203008',
    ref: 'SO20261203008',
    note: '演示数据：扫描立创小包标签 {on,pc,pm,qty,pdi}',
    createdAt: ago(18, 9, 40)
  });
  const scanInput2: InboundInput[] = [
    {
      lcscCode: 'C2682774', mpn: 'X32258MSB4SI', brand: 'YXC(扬兴晶振)', pkg: 'SMD3225-4P',
      category: '无源晶振', description: '8MHz ±10ppm 20pF 贴片无源晶振',
      params: { 频率: '8MHz', 常温频差: '±10ppm', 负载电容: '20pF', 封装: 'SMD3225-4P' },
      supplier: '立创商城', location: 'B-04', batch: 'SO20261203009', qty: 180, unitCost: 0.5441,
      minStock: 30, moq: 5, sourceKey: 'pdi:DEMO-XTAL-0002'
    },
    {
      lcscCode: 'C7420321', mpn: '2N7002', brand: 'R+O(宏嘉诚)', pkg: 'SOT-23',
      category: '场效应管(MOSFET)', description: 'N 沟道 MOSFET 60V 115mA',
      params: { 漏源电压: '60V', 连续漏极电流: '115mA', 导通电阻: '900mΩ@10V' },
      supplier: '立创商城', location: 'C-02', batch: 'SO20261203009', qty: 900, unitCost: 0.0619,
      minStock: 200, moq: 50, sourceKey: 'pdi:DEMO-MOS-0003'
    }
  ];
  await repo.inbound(scanInput2, {
    ...base,
    method: 'scan',
    title: '包装扫码入库 · 2 个包装',
    ref: 'SO20261203009',
    note: '演示数据：扫描立创小包标签',
    createdAt: ago(18, 9, 52)
  });

  // 4) 7 天前：BOM 配料出库（16 套环境采集节点）
  const bomReqs: OutboundRequirement[] = [
    { id: 'bom-1', lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 16, label: 'U1 ×16', note: 'U1' },
    { id: 'bom-2', lcscCode: 'C25804', mpn: '0603WAF1002T5E', qty: 960, label: 'R1-R60 等 ×16', note: 'R1-R60 等' },
    { id: 'bom-3', lcscCode: 'C1591', mpn: 'CL10B104KB8NNNC', qty: 640, label: 'C1-C40 等 ×16', note: 'C1-C40 等' },
    { id: 'bom-4', lcscCode: 'C7593', mpn: 'NE555DR', qty: 64, label: 'U2,U3 ×16', note: 'U2,U3' },
    { id: 'bom-5', lcscCode: 'C20628883', mpn: 'AMS1117-3.3', qty: 96, label: 'U4-U9 ×16', note: 'U4-U9' },
    { id: 'bom-6', lcscCode: 'C7420365', mpn: 'SS34', qty: 128, label: 'D1-D8 ×16', note: 'D1-D8' },
    { id: 'bom-7', lcscCode: 'C2913202', mpn: 'ESP32-S3-WROOM-1-N16R8', qty: 16, label: 'U10 ×16', note: 'U10' },
    { id: 'bom-8', lcscCode: 'C53207138', mpn: 'TYPEC-16P', qty: 32, label: 'J1,J2 ×16', note: 'J1,J2' },
    { id: 'bom-9', lcscCode: 'C2682774', mpn: 'X32258MSB4SI', qty: 32, label: 'Y1,Y2 ×16', note: 'Y1,Y2' },
    { id: 'bom-10', lcscCode: 'C7420321', mpn: '2N7002', qty: 160, label: 'Q1-Q10 ×16', note: 'Q1-Q10' }
  ];
  await repo.outbound(bomReqs, {
    ...base,
    method: 'bom',
    project: '环境采集节点 V3',
    title: 'BOM 出库 · 环境采集节点 V3',
    ref: '环境采集节点 V3',
    sourceFile: '环境采集节点_V3_BOM.csv',
    note: '演示数据：生产 16 套，按 FIFO 自动分配批次',
    allowPartial: false,
    createdAt: ago(7, 15, 30)
  });

  // 5) 4 天前：批量出库（第二批试产备料）
  await repo.outbound(
    [
      { id: 'bulk-1', lcscCode: 'C25804', qty: 4900, label: '阻容备料' },
      { id: 'bulk-2', lcscCode: 'C1591', qty: 1800, label: '阻容备料' }
    ],
    {
      ...base,
      method: 'bulk',
      project: '第二批试产备料',
      title: '批量出库 · 第二批试产备料',
      ref: 'BATCH-02',
      sourceFile: '第二批试产备料.csv',
      note: '演示数据：批量领料清单',
      createdAt: ago(4, 11, 5)
    }
  );

  // 6) 2 天前：盘点调整（C1591 盘亏 60 只）
  const itemsForAdjust = (await repo.loadAll()).items;
  const cap = itemsForAdjust.find((i) => i.lcscCode === 'C1591' && i.isDemo && i.batch === 'SO20261128001');
  if (cap) {
    await repo.adjustStock(cap.id, cap.stock - 60, {
      ...base,
      title: '库存盘点 · CL10B104KB8NNNC',
      note: '演示数据：月度盘点发现散料损耗 60 只',
      createdAt: ago(2, 17, 45)
    });
  }

  // 7) 今天：演示当日动态（保证“今日入库/出库”非零）
  const recent = new Date(now - 55 * 60_000).toISOString();
  await repo.inbound(
    [
      {
        lcscCode: 'C1591', mpn: 'CL10B104KB8NNNC', brand: 'SAMSUNG(三星)', pkg: '0603',
        category: '贴片电容(MLCC)', description: '100nF ±10% 50V X7R 贴片电容',
        supplier: '立创商城', location: 'A-02', batch: 'SO20261228001', qty: 500, unitCost: 0.0193,
        moq: 100, productUrl: 'https://item.szlcsc.com/1943.html', sourceKey: 'pdi:DEMO-TODAY-0001'
      }
    ],
    {
      ...base,
      method: 'scan',
      title: '包装扫码入库 · SO20261228001',
      ref: 'SO20261228001',
      note: '演示数据：今日到货的立创小包',
      createdAt: recent
    }
  );
  const mid = new Date(now - 35 * 60_000).toISOString();
  await repo.inbound(
    [
      {
        lcscCode: 'C7420321', mpn: '2N7002', brand: 'R+O(宏嘉诚)', pkg: 'SOT-23',
        category: '场效应管(MOSFET)', description: 'N 沟道 MOSFET 60V 115mA',
        supplier: '立创商城', location: 'C-02', batch: 'LCSC-1228', qty: 100, unitCost: 0.0619,
        moq: 50, productUrl: 'https://item.szlcsc.com/8397143.html'
      }
    ],
    {
      ...base,
      method: 'manual',
      title: '手动入库 · 散料补库',
      ref: 'LCSC-1228',
      note: '演示数据：手动补充 100 只 2N7002',
      createdAt: mid
    }
  );
  const latest = new Date(now - 12 * 60_000).toISOString();
  const itemsNow = (await repo.loadAll()).items;
  // 演示出库只能指定演示物料，避免选中同料号的真实库存条目。
  const diode = itemsNow.find((i) => i.isDemo && i.lcscCode === 'C7420318' && i.stock > 0);
  if (diode) {
    await repo.outbound([{ id: 'today-1', preferredItemId: diode.id, qty: 100, label: '教学套件 A', note: '教学套件 A 配套' }], {
      ...base,
      method: 'quick',
      project: '教学套件 A',
      title: '手动出库 · 教学套件 A',
      note: '演示数据：教学套件配套领料',
      createdAt: latest
    });
  }
  await repo.updateSettings({ onboardingDismissed: true });
  const all = await repo.loadAll();
  const reversed = getReversedOperationIds(all.operations);
  return {
    seeded: true,
    items: all.items.filter((i) => i.isDemo).length,
    movements: all.movements.filter((m) => m.isDemo).length,
    operations: all.operations.filter((o) => o.isDemo && !reversed.has(o.id)).length
  };
}
