import { afterEach, describe, expect, it } from 'vitest';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import { STORAGE_KEYS } from '@/lib/constants';
import type { InboundInput } from '@/types';
import type { ParsedInventoryRow } from '@/lib/parsers/inventory-import';

let seq = 0;
const openDbs: LanStockDB[] = [];

function setup(): InventoryRepository {
  const db = createDb(`lanstock-test-${Date.now()}-${++seq}`);
  openDbs.push(db);
  return createRepository(db, new AsyncMutex());
}

function setupWithIdentity(
  resolveSystemIdentity: () => Promise<{ deviceName?: string; username?: string }>
): InventoryRepository {
  const db = createDb(`lanstock-test-${Date.now()}-${++seq}`);
  openDbs.push(db);
  return createRepository(db, new AsyncMutex(), { resolveSystemIdentity });
}

afterEach(async () => {
  while (openDbs.length) {
    const db = openDbs.pop()!;
    db.close();
    await db.delete();
  }
});

const baseInput = (over: Partial<InboundInput> = {}): InboundInput => ({
  lcscCode: 'C8734',
  mpn: 'STM32F103C8T6',
  brand: 'ST(意法半导体)',
  pkg: 'LQFP-48',
  description: '主流增强型 ARM Cortex-M3 MCU 64KB Flash',
  category: '集成电路',
  location: 'A-01',
  qty: 10,
  unitCost: 10,
  minStock: 5,
  ...over
});

const importRow = (over: Partial<ParsedInventoryRow> = {}): ParsedInventoryRow => ({
  rowNo: 2,
  lcscCode: 'C25804',
  mpn: 'CL10B104KB8NNNC',
  brand: '三星',
  pkg: '0603',
  category: '电容',
  description: '100nF 50V X7R',
  qty: 100,
  unitCost: 0.01,
  location: 'A-01',
  batch: 'B1',
  minStock: 20,
  supplier: '立创商城',
  moq: 4000,
  datasheetUrl: '',
  productUrl: '',
  notes: '',
  ...over
});

describe('仓储：初始化与入库', () => {
  it('首次初始化生成本机设置，入库新建条目并计算加权成本，重复 pdi 被阻止', async () => {
    const repo = setup();
    const settings = await repo.init();
    expect(settings.deviceId).toBeTruthy();
    expect(settings.defaultLocation).toBe('默认库位');
    expect(await repo.db.devices.count()).toBe(1);

    const first = await repo.inbound([baseInput({ sourceKey: 'pdi:PACK-001', datasheetUrl: 'https://example.com/a.pdf' })], {
      method: 'scan',
      actor: '测试员',
      ref: 'SO20260101001',
      createdAt: '2026-01-01T10:00:00.000Z'
    });
    expect(first.operation?.kind).toBe('inbound');
    expect(first.operation?.method).toBe('scan');
    expect(first.results).toHaveLength(1);
    expect(first.results[0]).toMatchObject({ created: true, stockBefore: 0, stockAfter: 10 });
    const item = first.results[0].item;
    expect(item).toMatchObject({
      stock: 10,
      unitCost: 10,
      location: 'A-01',
      batch: '',
      minStock: 5,
      category: '集成电路',
      supplier: '立创商城',
      datasheetUrl: 'https://example.com/a.pdf'
    });
    const movements = await repo.db.movements.toArray();
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({ type: 'in', delta: 10, source: 'scan', sourceKey: 'pdi:PACK-001', unitCost: 10 });

    const dup = await repo.inbound([baseInput({ sourceKey: 'pdi:PACK-001' })], { method: 'scan', actor: '测试员' });
    expect(dup.operation).toBeNull();
    expect(dup.results).toHaveLength(0);
    expect(dup.skipped[0]).toMatchObject({ reason: 'duplicate' });
    expect((await repo.db.items.toArray())[0].stock).toBe(10);

    // 再次入库同料号/库位/批次（无新元数据）：数量与均价更新，但元数据 LWW 不变
    const second = await repo.inbound([baseInput({ qty: 10, unitCost: 20, minStock: 0, category: '', description: '', brand: '', pkg: '' })], {
      method: 'order',
      actor: '测试员',
      createdAt: '2026-01-02T10:00:00.000Z'
    });
    const merged = second.results[0].item;
    expect(second.results[0].created).toBe(false);
    expect(merged.id).toBe(item.id);
    expect(merged.stock).toBe(20);
    expect(merged.unitCost).toBeCloseTo(15, 6);
    expect(merged.lww).toBe(item.lww);
    expect(merged.brand).toBe('ST(意法半导体)');
    expect(await repo.db.items.count()).toBe(1);

    // 不同库位生成独立库存条目
    const third = await repo.inbound([baseInput({ location: 'B-02', qty: 5, unitCost: 12 })], { method: 'manual', actor: '测试员' });
    expect(third.results[0].created).toBe(true);
    expect(await repo.db.items.count()).toBe(2);
  });

  it('无效入库输入进入 skipped；撤销入库后释放 pdi 并允许重新扫码', async () => {
    const repo = setup();
    await repo.init();
    const res = await repo.inbound(
      [
        baseInput({ qty: 0 }),
        baseInput({ lcscCode: '', mpn: '' }),
        baseInput({ sourceKey: 'pdi:X', qty: 10, unitCost: 10 })
      ],
      { method: 'scan', actor: '我', createdAt: '2026-02-01T00:00:00.000Z' }
    );
    expect(res.results).toHaveLength(1);
    expect(res.skipped.map((s) => s.reason)).toEqual(['invalid', 'invalid']);
    const op = res.operation!;
    const itemId = res.results[0].item.id;

    const undo = await repo.undoOperation(op.id, { actor: '我', createdAt: '2026-02-01T01:00:00.000Z' });
    expect(undo.operation.kind).toBe('reversal');
    expect(undo.operation.reversesOperationId).toBe(op.id);
    expect(undo.reverseMovements[0]).toMatchObject({ delta: -10, isReversal: true, reversesOperationId: op.id });
    const afterUndo = await repo.db.items.get(itemId);
    expect(afterUndo?.stock).toBe(0);
    // 清零后保留最后一次均价
    expect(afterUndo?.unitCost).toBe(10);

    await expect(repo.undoOperation(op.id, { actor: '我' })).rejects.toThrow(/已撤销/);
    const again = await repo.inbound([baseInput({ sourceKey: 'pdi:X', qty: 10, unitCost: 12 })], { method: 'scan', actor: '我' });
    expect(again.results).toHaveLength(1);
    expect(again.results[0].item.stock).toBe(10);
    expect(again.results[0].item.unitCost).toBe(12);
  });

  it('撤销入库时若库存已被消耗则拒绝并保持数据不变', async () => {
    const repo = setup();
    await repo.init();
    const inb = await repo.inbound([baseInput({ qty: 10 })], { method: 'manual', actor: '我' });
    const opId = inb.operation!.id;
    const itemId = inb.results[0].item.id;
    await repo.outbound([{ id: 'line', preferredItemId: itemId, qty: 6 }], { method: 'quick', actor: '我' });
    await expect(repo.undoOperation(opId, { actor: '我' })).rejects.toThrow(/库存不足/);
    expect((await repo.db.items.get(itemId))?.stock).toBe(4);
    expect(await repo.db.operations.count()).toBe(2);
  });
});

describe('仓储：默认设备名与操作人名称自动探测', () => {
  it('首次初始化使用清理后的系统设备名与用户名，并同步设备记录', async () => {
    const repo = setupWithIdentity(async () => ({
      deviceName: '  DESKTOP-ABC\t\u0000  ',
      username: '  alice\t007  '
    }));
    const settings = await repo.init();
    expect(settings.actorName).toBe('alice 007');
    expect(settings.deviceName).toBe('DESKTOP-ABC');
    expect((await repo.db.devices.get(settings.deviceId))?.name).toBe('DESKTOP-ABC');
    expect((await repo.db.meta.get(STORAGE_KEYS.identityDefaultsVersion))?.value).toBe(1);
  });

  it('自动获取的名称遵守设置长度上限；无法获取时回退到通用默认值', async () => {
    const capped = await setupWithIdentity(async () => ({
      deviceName: 'D'.repeat(60),
      username: 'u'.repeat(45)
    })).init();
    expect(capped.deviceName).toHaveLength(40);
    expect(capped.actorName).toHaveLength(30);

    const fallback = await setupWithIdentity(async () => ({ deviceName: '', username: '' })).init();
    expect(fallback.actorName).toBe('我');
    expect(fallback.deviceName).toBeTruthy();
  });

  it('旧版自动默认值迁移为新探测值，混合或完整的手动自定义均保留', async () => {
    const legacy = {
      workspaceName: '我的元件库',
      actorName: '我',
      deviceId: 'legacy-device',
      deviceName: 'Windows 电脑',
      defaultLocation: '默认库位',
      defaultSupplier: '立创商城',
      defaultMinStock: 10,
      onboardingDismissed: false
    };
    const migrated = setupWithIdentity(async () => ({ deviceName: 'DESKTOP-ABC', username: 'alice' }));
    await migrated.db.meta.put({ key: STORAGE_KEYS.settings, value: legacy });
    const settings = await migrated.init();
    expect(settings).toMatchObject({
      workspaceName: '我的元件库',
      deviceId: 'legacy-device',
      actorName: 'alice',
      deviceName: 'DESKTOP-ABC'
    });
    expect((await migrated.db.devices.get('legacy-device'))?.name).toBe('DESKTOP-ABC');
    expect((await migrated.db.meta.get(STORAGE_KEYS.identityDefaultsVersion))?.value).toBe(1);

    const mixed = setupWithIdentity(async () => ({ deviceName: 'DESKTOP-ABC', username: 'alice' }));
    await mixed.db.meta.put({
      key: STORAGE_KEYS.settings,
      value: { ...legacy, actorName: '张三', deviceName: 'Windows 电脑' }
    });
    expect(await mixed.init()).toMatchObject({ actorName: '张三', deviceName: 'DESKTOP-ABC' });

    const custom = setupWithIdentity(async () => ({ deviceName: 'DESKTOP-ABC', username: 'alice' }));
    await custom.db.meta.put({
      key: STORAGE_KEYS.settings,
      value: { ...legacy, actorName: '张三', deviceName: '我的工作站' }
    });
    expect(await custom.init()).toMatchObject({ actorName: '张三', deviceName: '我的工作站' });
  });

  it('迁移完成后主动改回旧默认名称也不会再次被自动覆盖', async () => {
    let resolved = 0;
    const repo = setupWithIdentity(async () => {
      resolved++;
      return { deviceName: 'DESKTOP-ABC', username: 'alice' };
    });
    expect(await repo.init()).toMatchObject({ actorName: 'alice', deviceName: 'DESKTOP-ABC' });
    await repo.updateSettings({ actorName: '我', deviceName: 'Windows 电脑' });
    expect(await repo.init()).toMatchObject({ actorName: '我', deviceName: 'Windows 电脑' });
    expect(resolved).toBe(1);
  });
});

describe('仓储：出库与撤销', () => {
  async function seedLots(repo: InventoryRepository) {
    await repo.init();
    await repo.inbound([baseInput({ location: 'A-01', batch: 'LOT-1', qty: 10, unitCost: 10 })], {
      method: 'order',
      actor: '我',
      createdAt: '2026-01-01T00:00:00.000Z'
    });
    await repo.inbound([baseInput({ location: 'A-02', batch: 'LOT-2', qty: 5, unitCost: 20 })], {
      method: 'order',
      actor: '我',
      createdAt: '2026-01-02T00:00:00.000Z'
    });
  }

  it('缺料时默认拒绝；允许部分出库后按 FIFO 扣减并生成正确成本流水', async () => {
    const repo = setup();
    await seedLots(repo);
    const reqs = [{ id: 'bom-1', lcscCode: 'C8734', qty: 17, label: 'U1, U2' }];
    await expect(repo.outbound(reqs, { method: 'bom', actor: '我', project: '主控板', allowPartial: false })).rejects.toThrow(/缺料/);
    expect((await repo.db.movements.count())).toBe(2);

    const res = await repo.outbound(reqs, { method: 'bom', actor: '我', project: '主控板', note: '试产', allowPartial: true });
    expect(res.operation.kind).toBe('outbound');
    expect(res.operation.method).toBe('bom');
    expect(res.operation.project).toBe('主控板');
    expect(res.totalCost).toBeCloseTo(10 * 10 + 5 * 20, 6);
    expect(res.lines[0]).toMatchObject({ fulfilled: 15, shortage: 2, status: 'partial' });
    const items = (await repo.db.items.toArray()).sort((a, b) => a.location.localeCompare(b.location));
    expect(items.map((i) => i.stock)).toEqual([0, 0]);
    const outs = (await repo.db.movements.toArray()).filter((m) => m.type === 'out');
    expect(outs).toHaveLength(2);
    expect(outs.map((m) => -m.delta).sort((a, b) => a - b)).toEqual([5, 10]);

    const undo = await repo.undoOperation(res.operation.id, { actor: '我' });
    expect(undo.operation.kind).toBe('reversal');
    expect(undo.reverseMovements.every((m) => m.isReversal && m.delta > 0)).toBe(true);
    const restored = (await repo.db.items.toArray()).sort((a, b) => a.location.localeCompare(b.location));
    expect(restored.map((i) => i.stock)).toEqual([10, 5]);
    expect(restored[0].unitCost).toBeCloseTo(10, 6);
    expect(restored[1].unitCost).toBeCloseTo(20, 6);
    await expect(repo.undoOperation(res.operation.id, { actor: '我' })).rejects.toThrow(/已撤销/);
    await expect(repo.undoOperation(undo.operation.id, { actor: '我' })).rejects.toThrow(/冲正单/);
  });

  it('单批次出库与无库存错误', async () => {
    const repo = setup();
    await seedLots(repo);
    const items = await repo.db.items.toArray();
    const lot1 = items.find((i) => i.batch === 'LOT-1')!;
    const res = await repo.outbound([{ id: 's', preferredItemId: lot1.id, qty: 3 }], { method: 'quick', actor: '我', note: '手工领用' });
    expect(res.lines[0].allocations).toEqual([expect.objectContaining({ itemId: lot1.id, qty: 3 })]);
    expect((await repo.db.items.get(lot1.id))?.stock).toBe(7);
    await expect(repo.outbound([{ id: 's', preferredItemId: lot1.id, qty: 99 }], { method: 'quick', actor: '我' })).rejects.toThrow(/缺料/);
  });
});

describe('仓储：盘点、编辑、归档与导入', () => {
  it('盘点调整写入差额并支持撤销；消耗后撤销盘盈会因库存不足失败', async () => {
    const repo = setup();
    await repo.init();
    const inb = await repo.inbound([baseInput({ qty: 10 })], { method: 'manual', actor: '我' });
    const itemId = inb.results[0].item.id;
    await expect(repo.adjustStock(itemId, 10, { actor: '我' })).rejects.toThrow(/一致/);

    const down = await repo.adjustStock(itemId, 4, { actor: '我', note: '盘亏' });
    expect(down.delta).toBe(-6);
    expect(down.operation.kind).toBe('adjust');
    expect(down.item.stock).toBe(4);
    const undoDown = await repo.undoOperation(down.operation.id, { actor: '我' });
    expect(undoDown.operation.kind).toBe('reversal');
    expect((await repo.db.items.get(itemId))?.stock).toBe(10);

    const up = await repo.adjustStock(itemId, 20, { actor: '我', note: '盘盈' });
    expect(up.delta).toBe(10);
    await repo.outbound([{ id: 'o', preferredItemId: itemId, qty: 15 }], { method: 'quick', actor: '我' });
    await expect(repo.undoOperation(up.operation.id, { actor: '我' })).rejects.toThrow(/库存不足/);
    expect((await repo.db.items.get(itemId))?.stock).toBe(5);
  });

  it('编辑条目更新 HLC 与元数据；重复条目、带库存归档被拒绝；恢复归档条目', async () => {
    const repo = setup();
    await repo.init();
    const a = await repo.inbound([baseInput({ location: 'A-01', qty: 5, batch: '' })], { method: 'manual', actor: '我' });
    const b = await repo.inbound([baseInput({ location: 'A-02', qty: 0 })], { method: 'manual', actor: '我' });
    // 上面 qty=0 会被 skipped，改为正常入库
    expect(b.results).toHaveLength(0);
    const b2 = await repo.inbound([baseInput({ location: 'A-02', qty: 4 })], { method: 'manual', actor: '我' });
    const itemA = a.results[0].item;
    const itemB = b2.results[0].item;

    const updated = await repo.updateItem(itemA.id, { notes: '仅用于样机', params: { 内核: 'Cortex-M3' }, minStock: 8 });
    expect(updated.notes).toBe('仅用于样机');
    expect(updated.minStock).toBe(8);
    expect(updated.lww > itemA.lww).toBe(true);
    await expect(repo.updateItem(itemB.id, { location: 'A-01' })).rejects.toThrow(/已存在相同物料/);
    await expect(repo.updateItem(itemA.id, { mpn: '', lcscCode: '' })).rejects.toThrow(/至少填写一项/);
    await expect(repo.updateItem(itemA.id, { datasheetUrl: 'javascript:alert(1)' })).rejects.toThrow(/http/);
    await expect(repo.archiveItem(itemA.id)).rejects.toThrow(/仍有库存/);

    await repo.outbound([{ id: 'x', preferredItemId: itemB.id, qty: 4 }], { method: 'quick', actor: '我' });
    const archived = await repo.archiveItem(itemB.id);
    expect(archived.deletedAt).toBeTruthy();
    const restored = await repo.restoreItem(itemB.id);
    expect(restored.deletedAt).toBeNull();
    await expect(repo.updateItem(itemB.id, { location: 'A-01' })).rejects.toThrow(/已存在相同物料/);
  });

  it('三种导入模式：合并入库、盘点覆盖、仅更新信息', async () => {
    const repo = setup();
    await repo.init();
    const merge = await repo.importRows(
      [
        importRow({ rowNo: 2 }),
        importRow({ rowNo: 3, lcscCode: '', mpn: 'META-ONLY-1', qty: 0, unitCost: 0.5, category: '电阻', batch: '' })
      ],
      'merge',
      { actor: '导入员', sourceFile: 'stock.csv' }
    );
    expect(merge).toMatchObject({ created: 2, updated: 0, adjusted: 1 });
    expect(merge.operation?.method).toBe('import');
    expect(merge.operation?.sourceFile).toBe('stock.csv');
    const metaOnly = await repo.db.items.toArray().then((list) => list.find((i) => i.mpn === 'META-ONLY-1')!);
    expect(metaOnly.stock).toBe(0);
    expect(metaOnly.unitCost).toBe(0.5);
    expect(await repo.db.movements.count()).toBe(1);

    const stocktake = await repo.importRows(
      [
        importRow({ rowNo: 2, qty: 80, notes: '盘点备注' }),
        importRow({ rowNo: 3, lcscCode: 'C11111', mpn: 'NEW-FROM-COUNT', qty: 6, unitCost: 2, batch: 'COUNT', minStock: 1 })
      ],
      'stocktake',
      { actor: '盘点员', sourceFile: 'count.csv' }
    );
    expect(stocktake).toMatchObject({ created: 1, updated: 1, adjusted: 2 });
    expect(stocktake.operation?.kind).toBe('adjust');
    const cap = (await repo.db.items.toArray()).find((i) => i.lcscCode === 'C25804')!;
    expect(cap.stock).toBe(80);
    expect(cap.notes).toBe('盘点备注');
    const newItem = (await repo.db.items.toArray()).find((i) => i.lcscCode === 'C11111')!;
    expect(newItem.stock).toBe(6);
    expect(newItem.unitCost).toBe(2);

    // 撤销盘点导入：恢复为盘点前数量，新增条目库存归零
    await repo.undoOperation(stocktake.operation!.id, { actor: '盘点员' });
    const afterUndo = await repo.db.items.toArray();
    expect(afterUndo.find((i) => i.lcscCode === 'C25804')!.stock).toBe(100);
    expect(afterUndo.find((i) => i.lcscCode === 'C11111')!.stock).toBe(0);

    const metadata = await repo.importRows(
      [importRow({ qty: 9999, brand: '更新后的品牌', minStock: 0, notes: '仅改信息' })],
      'metadata',
      { actor: '维护员' }
    );
    expect(metadata.created).toBe(0);
    expect(metadata.updated).toBe(1);
    expect(metadata.operation).toBeNull();
    const capAfter = (await repo.db.items.toArray()).find((i) => i.lcscCode === 'C25804')!;
    expect(capAfter.stock).toBe(100);
    expect(capAfter.brand).toBe('更新后的品牌');
    expect(capAfter.notes).toBe('仅改信息');
    expect(capAfter.minStock).toBe(20);
  });

  it('清空演示数据只删除带 isDemo 标记的记录', async () => {
    const repo = setup();
    await repo.init();
    await repo.inbound([baseInput({ qty: 10 })], { method: 'manual', actor: '我' });
    await repo.inbound([baseInput({ lcscCode: 'C25804', mpn: 'CL10B104KB8NNNC', location: 'D-01', qty: 100 })], {
      method: 'manual',
      actor: '我',
      isDemo: true
    });
    expect(await repo.db.items.count()).toBe(2);
    const cleared = await repo.clearDemoData();
    expect(cleared).toMatchObject({ items: 1, movements: 1, operations: 1 });
    const left = await repo.db.items.toArray();
    expect(left).toHaveLength(1);
    expect(left[0].lcscCode).toBe('C8734');
  });

  it('分类合并优先保留立创细分类目，并支持最长 60 字的类目名称', async () => {
    const repo = setup();
    await repo.init();
    const first = await repo.inbound([baseInput({ lcscCode: 'C7593', mpn: 'NE555DR', category: '集成电路' })], {
      method: 'lcsc',
      actor: '测试员'
    });
    expect(first.results[0].item.category).toBe('集成电路');

    // 立创类目替换旧版粗分类。
    const second = await repo.inbound([baseInput({ lcscCode: 'C7593', mpn: 'NE555DR', category: '555定时器/计时器', qty: 1 })], {
      method: 'lcsc',
      actor: '测试员'
    });
    expect(second.results[0].created).toBe(false);
    expect(second.results[0].item.category).toBe('555定时器/计时器');

    // 后续粗分类入库不会覆盖已经保存的立创细分类目。
    const third = await repo.inbound([baseInput({ lcscCode: 'C7593', mpn: 'NE555DR', category: '电源', qty: 1 })], {
      method: 'order',
      actor: '测试员'
    });
    expect(third.results[0].item.category).toBe('555定时器/计时器');

    // 元数据导入同样用细分类目替换粗分类，并忽略反向的粗分类覆盖。
    await repo.inbound([baseInput({ lcscCode: 'C20628883', mpn: 'AMS1117-3.3', category: '电源' })], {
      method: 'lcsc',
      actor: '测试员'
    });
    await repo.importRows(
      [importRow({ lcscCode: 'C20628883', mpn: 'AMS1117-3.3', category: '线性稳压器(LDO)', qty: 0, location: 'A-01', batch: '', unitCost: 0 })],
      'metadata',
      { actor: '测试员' }
    );
    let regulator = (await repo.db.items.toArray()).find((i) => i.mpn === 'AMS1117-3.3')!;
    expect(regulator.category).toBe('线性稳压器(LDO)');
    await repo.importRows(
      [importRow({ lcscCode: 'C20628883', mpn: 'AMS1117-3.3', category: '电源', qty: 0, location: 'A-01', batch: '', unitCost: 0 })],
      'metadata',
      { actor: '测试员' }
    );
    regulator = (await repo.db.items.toArray()).find((i) => i.mpn === 'AMS1117-3.3')!;
    expect(regulator.category).toBe('线性稳压器(LDO)');

    // 超长类目统一截断到 60 字，常见立创类目完整保留。
    const longCategory = '超长立创类目'.repeat(12);
    await repo.importRows(
      [importRow({ lcscCode: 'C99999', mpn: 'LONG-CATEGORY', category: longCategory, qty: 0, location: 'A-01', batch: '', unitCost: 0 })],
      'metadata',
      { actor: '测试员' }
    );
    const longItem = (await repo.db.items.toArray()).find((i) => i.mpn === 'LONG-CATEGORY')!;
    expect(longItem.category).toHaveLength(60);
    expect(longItem.category).toBe(longCategory.slice(0, 60));
  });

  it('入库、库存导入都会保存立创主图与参数，已有条目补充缺省参数并更新主图', async () => {
    const repo = setup();
    await repo.init();
    const first = await repo.inbound(
      [
        baseInput({
          imageUrl: 'https://alimg.szlcsc.com/old.jpg',
          params: { 手工参数: '保留' },
          category: '集成电路'
        })
      ],
      { method: 'manual', actor: '测试员' }
    );
    const firstItem = first.results[0].item;
    expect(firstItem.imageUrl).toBe('https://alimg.szlcsc.com/old.jpg');
    expect(firstItem.params).toEqual({ 手工参数: '保留' });

    const second = await repo.inbound(
      [
        baseInput({
          imageUrl: 'https://alimg.szlcsc.com/new.jpg',
          params: { 工作电压: '4.5V~16V', 手工参数: '不应覆盖' },
          category: '单片机(MCU/MPU/SOC)',
          qty: 1
        })
      ],
      { method: 'order', actor: '测试员' }
    );
    expect(second.results[0].item).toMatchObject({
      imageUrl: 'https://alimg.szlcsc.com/new.jpg',
      category: '单片机(MCU/MPU/SOC)'
    });
    expect(second.results[0].item.params).toEqual({ 手工参数: '保留', 工作电压: '4.5V~16V' });

    const imported = await repo.importRows(
      [
        importRow({
          lcscCode: 'C271848',
          mpn: 'NEW-MAIN-IMAGE',
          batch: 'IMP',
          imageUrl: 'https://alimg.szlcsc.com/imported.jpg',
          params: { 阻值: '10kΩ', 精度: '±1%' },
          category: '贴片电阻'
        })
      ],
      'merge',
      { actor: '测试员' }
    );
    expect(imported.created).toBe(1);
    const newItem = (await repo.db.items.toArray()).find((i) => i.mpn === 'NEW-MAIN-IMAGE')!;
    expect(newItem).toMatchObject({
      imageUrl: 'https://alimg.szlcsc.com/imported.jpg',
      category: '贴片电阻',
      params: { 阻值: '10kΩ', 精度: '±1%' }
    });
  });

  it('盘点与仅更新信息导入同样写入立创主图和参数，并保留已有参数值', async () => {
    const repo = setup();
    await repo.init();
    await repo.inbound([baseInput({ qty: 10, batch: '' })], { method: 'manual', actor: '测试员' });

    await repo.importRows(
      [
        importRow({
          lcscCode: 'C8734',
          mpn: 'STM32F103C8T6',
          qty: 20,
          batch: '',
          imageUrl: 'https://alimg.szlcsc.com/count.jpg',
          params: { 工作电压: '4.5V~16V' },
          category: '单片机(MCU/MPU/SOC)'
        })
      ],
      'stocktake',
      { actor: '测试员' }
    );
    let item = (await repo.db.items.toArray()).find((i) => i.lcscCode === 'C8734')!;
    expect(item).toMatchObject({
      stock: 20,
      imageUrl: 'https://alimg.szlcsc.com/count.jpg',
      category: '单片机(MCU/MPU/SOC)',
      params: { 工作电压: '4.5V~16V' }
    });

    await repo.importRows(
      [
        importRow({
          lcscCode: 'C8734',
          mpn: 'STM32F103C8T6',
          qty: 9999,
          batch: '',
          imageUrl: 'https://alimg.szlcsc.com/meta.jpg',
          params: { 工作电压: '不应覆盖', CPU最大主频: '72MHz' },
          category: '单片机(MCU/MPU/SOC)'
        }),
        importRow({
          rowNo: 3,
          lcscCode: 'C271849',
          mpn: 'META-NEW-PART',
          qty: 0,
          imageUrl: 'https://alimg.szlcsc.com/meta-new.jpg',
          params: { 容值: '100nF' },
          batch: 'META'
        })
      ],
      'metadata',
      { actor: '测试员' }
    );
    item = (await repo.db.items.toArray()).find((i) => i.lcscCode === 'C8734')!;
    expect(item).toMatchObject({
      stock: 20,
      imageUrl: 'https://alimg.szlcsc.com/meta.jpg',
      params: { 工作电压: '4.5V~16V', CPU最大主频: '72MHz' }
    });
    const metaNew = (await repo.db.items.toArray()).find((i) => i.mpn === 'META-NEW-PART')!;
    expect(metaNew).toMatchObject({
      imageUrl: 'https://alimg.szlcsc.com/meta-new.jpg',
      params: { 容值: '100nF' },
      stock: 0
    });
  });

  it('可手动切换物料图标偏好且后续入库不会覆盖', async () => {
    const repo = setup();
    await repo.init();
    const res = await repo.inbound(
      [baseInput({ imageUrl: 'https://alimg.szlcsc.com/main.jpg' })],
      { method: 'manual', actor: '测试员' }
    );
    const id = res.results[0].item.id;
    expect(res.results[0].item.iconMode).toBeUndefined();

    const builtin = await repo.updateItem(id, { iconMode: 'builtin' });
    expect(builtin.iconMode).toBe('builtin');
    await repo.inbound([baseInput({ qty: 2 })], { method: 'manual', actor: '测试员' });
    let item = (await repo.db.items.toArray()).find((i) => i.id === id)!;
    expect(item.iconMode).toBe('builtin');

    const auto = await repo.updateItem(id, { iconMode: 'auto' });
    expect(auto.iconMode).toBe('auto');
    item = (await repo.db.items.toArray()).find((i) => i.id === id)!;
    expect(item.iconMode).toBe('auto');
  });
});
