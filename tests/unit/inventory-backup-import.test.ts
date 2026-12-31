import { afterEach, describe, expect, it } from 'vitest';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import {
  applyInventoryMapping,
  filterRowsForImportMode,
  parseInventoryText,
  stocktakeQtyErrors,
  type ParsedInventoryRow
} from '@/lib/parsers/inventory-import';
import { replayStockCost } from '@/lib/sync/merge';
import type { InboundInput } from '@/types';

let seq = 0;
const openDbs: LanStockDB[] = [];

function setup(): InventoryRepository {
  const db = createDb(`lanstock-review-backup-${Date.now()}-${++seq}`);
  openDbs.push(db);
  return createRepository(db, new AsyncMutex());
}

afterEach(async () => {
  while (openDbs.length) {
    const db = openDbs.pop()!;
    db.close();
    await db.delete();
  }
});

const DEFAULTS = { defaultLocation: 'A-01', defaultSupplier: '立创商城', defaultMinStock: 10 };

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

type LooseRecord = Record<string, any>;
type LooseBackup = { items: LooseRecord[]; movements: LooseRecord[]; operations: LooseRecord[] };

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function seedExisting(repo: InventoryRepository) {
  await repo.init();
  const inbound = await repo.inbound([baseInput({ qty: 10, unitCost: 2 })], {
    method: 'manual',
    actor: '测试员',
    createdAt: '2026-12-01T00:00:00.000Z'
  });
  return inbound.results[0].item;
}

function rawBackup(repo: InventoryRepository): Promise<LooseBackup> {
  return repo.loadAll().then((all) => clone({ items: all.items, movements: all.movements, operations: all.operations }));
}

/* ------------------------------ R02：备份恢复严格校验与规范化 ------------------------------ */

describe('R02 备份恢复：先校验与规范化，再清空并写入', () => {
  it('缺少 updatedAt 的损坏备份被拒绝，现有库存、流水与单据保持不变且可正常加载', async () => {
    const repo = setup();
    const existing = await seedExisting(repo);
    const before = await repo.loadAll();

    // 报告复现场景：格式标识正确、有两条不同 ID 且带型号的物料，但都缺少 updatedAt。
    const damaged = {
      items: [
        {
          id: 'bad-1',
          mpn: 'BAD-1',
          stock: 3,
          unitCost: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
          lww: '0000000000001:000000:dev'
        },
        {
          id: 'bad-2',
          mpn: 'BAD-2',
          stock: 4,
          unitCost: 2,
          createdAt: '2026-01-01T00:00:00.000Z',
          lww: '0000000000001:000000:dev'
        }
      ],
      movements: [],
      operations: []
    };
    await expect(repo.restoreBackup(damaged)).rejects.toThrow(/updatedAt/);

    const after = await repo.loadAll();
    expect(after.items.map((i) => i.id)).toEqual([existing.id]);
    expect(after.items[0]).toMatchObject({ id: existing.id, stock: 10, unitCost: 2 });
    expect(after.movements.map((m) => m.id)).toEqual(before.movements.map((m) => m.id));
    expect(after.operations.map((o) => o.id)).toEqual(before.operations.map((o) => o.id));
    // 启动/刷新读取路径不再因排序崩溃
    await expect(repo.loadAll()).resolves.toBeTruthy();
  });

  it('写入前先检查数组与重复 ID；任何校验失败都不修改现有数据', async () => {
    const repo = setup();
    await seedExisting(repo);
    const before = await repo.loadAll();

    await expect(repo.restoreBackup({ items: null, movements: [], operations: [] })).rejects.toThrow(/items/);
    await expect(repo.restoreBackup({} as never)).rejects.toThrow(/items/);
    await expect(repo.restoreBackup({ items: [], movements: [], operations: [] })).resolves.toEqual({
      items: 0,
      movements: 0,
      operations: 0
    });

    // 上一步已清空；重新建立现有数据后再验证重复 ID 被拒绝且不影响现有库存。
    await seedExisting(repo);
    const current = await rawBackup(repo);
    const duplicated: LooseBackup = {
      items: [...current.items, { ...current.items[0] }],
      movements: current.movements,
      operations: current.operations
    };
    await expect(repo.restoreBackup(duplicated)).rejects.toThrow(/重复/);
    const all = await repo.loadAll();
    expect(all.items).toHaveLength(1);
    expect(all.items[0].stock).toBe(10);
    expect(before.items).toHaveLength(1);
  });

  it.each<[string, (backup: LooseBackup) => void]>([
    ['物料缺少 createdAt', (b) => { delete b.items[0].createdAt; }],
    ['物料 createdAt 不是字符串', (b) => { b.items[0].createdAt = 12345; }],
    ['物料缺少 lww', (b) => { delete b.items[0].lww; }],
    ['物料 lww 不是字符串', (b) => { b.items[0].lww = 99; }],
    ['物料 stock 不是数值', (b) => { b.items[0].stock = '10'; }],
    ['物料 unitCost 为负数', (b) => { b.items[0].unitCost = -1; }],
    ['物料 params 含非字符串值', (b) => { b.items[0].params = { 阻值: 10 }; }],
    ['流水缺少 createdAt', (b) => { delete b.movements[0].createdAt; }],
    ['流水 delta 不是数值', (b) => { b.movements[0].delta = '10'; }],
    ['流水缺少 itemId', (b) => { delete b.movements[0].itemId; }],
    ['流水 type 无效', (b) => { b.movements[0].type = 'bogus'; }],
    ['流水 source 无效', (b) => { b.movements[0].source = 'bogus'; }],
    ['单据缺少 createdAt', (b) => { delete b.operations[0].createdAt; }],
    ['单据 kind 无效', (b) => { b.operations[0].kind = 'bogus'; }],
    ['单据 method 无效', (b) => { b.operations[0].method = 'bogus'; }]
  ])('%s：恢复被拒绝且现有数据不变', async (_label, mutate) => {
    const repo = setup();
    const existing = await seedExisting(repo);
    const before = await repo.loadAll();
    const backup = await rawBackup(repo);
    mutate(backup);

    await expect(repo.restoreBackup(backup)).rejects.toThrow(/备份文件校验失败/);

    const after = await repo.loadAll();
    expect(after.items.map((i) => i.id)).toEqual([existing.id]);
    expect(after.items[0]).toMatchObject({ stock: 10, unitCost: 2, deletedAt: null });
    expect(after.movements).toHaveLength(before.movements.length);
    expect(after.operations).toHaveLength(before.operations.length);
  });

  it('清洗危险协议链接，并规范化 ID/时间/数值后恢复；恢复后库存按流水重放', async () => {
    const repo = setup();
    const existing = await seedExisting(repo);
    const backup = await rawBackup(repo);
    const baseItem = backup.items.find((i) => i.id === existing.id)!;
    baseItem.datasheetUrl = 'javascript:alert(1)';
    baseItem.productUrl = 'data:text/html,<script>alert(1)</script>';
    baseItem.imageUrl = 'https://img.example/ok.png';

    const normalizedItem: LooseRecord = {
      ...baseItem,
      id: '  norm-item  ',
      lcscCode: '',
      mpn: 'NORM-ITEM',
      stock: 5.6,
      unitCost: 0.12345678,
      createdAt: '2026-01-02T03:04:05+08:00',
      updatedAt: '2026-01-03T03:04:05+08:00',
      lww: ' 0000000000123:000001:dev ',
      datasheetUrl: 'javascript:void(0)',
      productUrl: 'ftp://files.example/a',
      imageUrl: 'data:image/png;base64,AAAA',
      params: { 阻值: '10kΩ' },
      deletedAt: null,
      isDemo: false
    };
    backup.items.push(normalizedItem);
    const baseMovement = backup.movements.find((movement) => movement.itemId === existing.id)!;
    backup.movements.push({
      ...baseMovement,
      id: 'norm-movement',
      itemId: 'norm-item',
      delta: 6,
      unitCost: 0.12345678
    });

    const result = await repo.restoreBackup(backup);
    expect(result).toEqual({ items: 2, movements: 2, operations: 1 });

    const all = await repo.loadAll();
    const restored = all.items.find((i) => i.id === 'norm-item')!;
    expect(restored).toMatchObject({
      stock: 6,
      unitCost: 0.123457,
      createdAt: '2026-01-01T19:04:05.000Z',
      updatedAt: '2026-01-02T19:04:05.000Z',
      lww: '0000000000123:000001:dev',
      datasheetUrl: '',
      productUrl: '',
      imageUrl: '',
      deletedAt: null
    });
    expect(restored.isDemo).toBeUndefined();
    expect(restored.params).toEqual({ 阻值: '10kΩ' });
    expect(restored.category).toBeTruthy();

    const oldItem = all.items.find((i) => i.id === existing.id)!;
    expect(oldItem.datasheetUrl).toBe('');
    expect(oldItem.productUrl).toBe('');
    expect(oldItem.imageUrl).toBe('https://img.example/ok.png');

    // 原流水仍引用原物料 ID，重放后库存/成本保持一致。
    const replay = replayStockCost(all.movements.filter((m) => m.itemId === existing.id));
    expect(replay).toEqual({ stock: 10, unitCost: 2, hasMovements: true });
    expect(oldItem).toMatchObject({ stock: 10, unitCost: 2 });
  });

  it('旧数据库中残留缺失时间字段的记录时 loadAll 仍可容错排序（不抛 localeCompare 错误）', async () => {
    const repo = setup();
    await repo.init();
    await repo.db.items.bulkPut([
      { id: 'legacy-bad', mpn: 'BAD', stock: 0, unitCost: 0 } as never,
      {
        id: 'legacy-good',
        mpn: 'GOOD',
        stock: 1,
        unitCost: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        lww: '0000000000001:000000:dev'
      } as never
    ]);
    await repo.db.movements.bulkPut([{ id: 'legacy-bad-mv', itemId: 'legacy-bad', delta: 0 } as never]);
    await repo.db.operations.bulkPut([{ id: 'legacy-bad-op' } as never]);

    const all = await repo.loadAll();
    expect(all.items.map((i) => i.id).sort()).toEqual(['legacy-bad', 'legacy-good']);
    expect(all.movements.map((m) => m.id)).toEqual(['legacy-bad-mv']);
    expect(all.operations.map((o) => o.id)).toEqual(['legacy-bad-op']);
  });
});

/* ------------------------------ R04：盘点导入缺数量不能当作 0 ------------------------------ */

describe('R04 盘点导入：区分缺列/空单元格与显式 0', () => {
  it('解析器标记 qtyProvided：空单元格与缺少数量列为 false，显式 0 为 true', () => {
    const table = parseInventoryText(['型号,品牌,库存数量', 'XYZ,品牌,10', 'NOQTY,品牌,', 'ZERO,品牌,0'].join('\n'));
    expect(table.mapping).toContain('qty');
    const parsed = applyInventoryMapping(table, table.mapping, DEFAULTS);
    expect(parsed.errors).toEqual([]);
    expect(parsed.warnings.join(' ')).toContain('未填写库存数量');
    const byMpn = new Map(parsed.rows.map((row) => [row.mpn, row]));
    expect(byMpn.get('XYZ')).toMatchObject({ qty: 10, qtyProvided: true });
    expect(byMpn.get('NOQTY')).toMatchObject({ qty: 0, qtyProvided: false });
    expect(byMpn.get('ZERO')).toMatchObject({ qty: 0, qtyProvided: true });

    const missingColumn = parseInventoryText('型号,品牌\nNOCOL,品牌');
    expect(missingColumn.mapping).not.toContain('qty');
    const parsedMissing = applyInventoryMapping(missingColumn, missingColumn.mapping, DEFAULTS);
    expect(parsedMissing.errors).toEqual([]);
    expect(parsedMissing.warnings.join(' ')).toContain('未填写库存数量');
    expect(parsedMissing.rows[0]).toMatchObject({ mpn: 'NOCOL', qty: 0, qtyProvided: false });
    expect(parsedMissing.rows[0].qtyProvided).not.toBe(true);
  });

  it('页面辅助函数：盘点覆盖模式为缺数量行生成明确错误并过滤，其它模式保留全部行', () => {
    const table = parseInventoryText(['型号,品牌,库存数量', 'XYZ,品牌,10', 'NOQTY,品牌,', 'ZERO,品牌,0'].join('\n'));
    const parsed = applyInventoryMapping(table, table.mapping, DEFAULTS);
    const errors = stocktakeQtyErrors(parsed.rows);
    expect(errors).toHaveLength(1);
    expect(errors[0].rowNo).toBe(3);
    expect(errors[0].message).toContain('库存数量');
    expect(errors[0].message).toContain('跳过');

    expect(filterRowsForImportMode(parsed.rows, 'stocktake').map((r) => r.mpn)).toEqual(['XYZ', 'ZERO']);
    expect(filterRowsForImportMode(parsed.rows, 'merge').map((r) => r.mpn)).toEqual(['XYZ', 'NOQTY', 'ZERO']);
    expect(filterRowsForImportMode(parsed.rows, 'metadata').map((r) => r.mpn)).toEqual(['XYZ', 'NOQTY', 'ZERO']);
  });

  it('仓储防御：盘点覆盖遇到缺少数量的行直接跳过并给出提示，不会把已有库存清 0', async () => {
    const repo = setup();
    await repo.init();
    const seeded = await repo.inbound([baseInput({ lcscCode: '', mpn: 'XYZ', location: 'A-01', batch: '', qty: 10, unitCost: 3 })], {
      method: 'manual',
      actor: '测试员',
      createdAt: '2026-12-01T00:00:00.000Z'
    });
    const itemId = seeded.results[0].item.id;
    const before = await repo.loadAll();

    const table = parseInventoryText('型号,库存数量,库位\nXYZ,,A-01');
    const parsed = applyInventoryMapping(table, table.mapping, DEFAULTS);
    expect(parsed.rows[0]).toMatchObject({ mpn: 'XYZ', qty: 0, qtyProvided: false });

    const summary = await repo.importRows(parsed.rows, 'stocktake', { actor: '盘点员', sourceFile: 'count.csv' });
    expect(summary).toMatchObject({ created: 0, updated: 0, adjusted: 0, skipped: 1 });
    expect(summary.operation).toBeNull();
    expect(summary.messages.join(' ')).toContain('未填写库存数量');

    const after = await repo.loadAll();
    expect((await repo.db.items.get(itemId))!.stock).toBe(10);
    expect(after.movements).toHaveLength(before.movements.length);
    expect(after.operations).toHaveLength(before.operations.length);

    // 直接调用 stocktakeRows 同样拒绝把空数量当作 0
    const direct: ParsedInventoryRow[] = [{ ...parsed.rows[0] }];
    const directResult = await repo.stocktakeRows(direct, { actor: '盘点员' });
    expect(directResult).toMatchObject({ created: 0, updated: 0, adjusted: 0, skipped: 1 });
    expect((await repo.db.items.get(itemId))!.stock).toBe(10);
  });

  it('盘点覆盖显式填写 0 仍然有效；混合数据只跳过缺数量行', async () => {
    const repo = setup();
    await repo.init();
    const seeded = await repo.inbound([baseInput({ lcscCode: '', mpn: 'XYZ', location: 'A-01', batch: '', qty: 10, unitCost: 3 })], {
      method: 'manual',
      actor: '测试员',
      createdAt: '2026-12-01T00:00:00.000Z'
    });
    const itemId = seeded.results[0].item.id;

    const mixed = parseInventoryText('型号,库存数量,库位\nXYZ,,A-01\nNEW,5,A-01');
    const mixedRows = applyInventoryMapping(mixed, mixed.mapping, DEFAULTS).rows;
    const summary = await repo.importRows(mixedRows, 'stocktake', { actor: '盘点员' });
    expect(summary).toMatchObject({ created: 1, adjusted: 1, skipped: 1 });
    expect(summary.operation).not.toBeNull();
    expect(summary.messages.join(' ')).toContain('第 2 行');
    expect((await repo.db.items.get(itemId))!.stock).toBe(10);
    const all = await repo.loadAll();
    const newItem = all.items.find((i) => i.mpn === 'NEW')!;
    expect(newItem).toMatchObject({ stock: 5, location: 'A-01' });
    expect(all.movements.filter((m) => m.itemId === itemId)).toHaveLength(1);
    expect(all.movements.filter((m) => m.itemId === newItem.id)).toEqual([
      expect.objectContaining({ delta: 5, type: 'in' })
    ]);

    // 显式 0：应把库存清零并写入调整流水
    const zeroTable = parseInventoryText('型号,库存数量,库位\nXYZ,0,A-01');
    const zeroRows = applyInventoryMapping(zeroTable, zeroTable.mapping, DEFAULTS).rows;
    expect(zeroRows[0].qtyProvided).toBe(true);
    const zeroSummary = await repo.importRows(zeroRows, 'stocktake', { actor: '盘点员' });
    expect(zeroSummary).toMatchObject({ adjusted: 1, skipped: 0 });
    expect((await repo.db.items.get(itemId))!.stock).toBe(0);
    const zeroMove = (await repo.db.movements.where('itemId').equals(itemId).toArray()).find((m) => m.delta === -10);
    expect(zeroMove).toMatchObject({ type: 'adjust', delta: -10 });
  });

  it('合并入库模式缺少数量时仍按既有语义只更新档案，不改变库存', async () => {
    const repo = setup();
    await repo.init();
    const seeded = await repo.inbound([baseInput({ lcscCode: '', mpn: 'XYZ', location: 'A-01', batch: '', qty: 10, unitCost: 3 })], {
      method: 'manual',
      actor: '测试员',
      createdAt: '2026-12-01T00:00:00.000Z'
    });
    const itemId = seeded.results[0].item.id;
    const before = await repo.loadAll();

    const table = parseInventoryText('型号,库存数量,库位,备注\nXYZ,,A-01,补备注');
    const rows = applyInventoryMapping(table, table.mapping, DEFAULTS).rows;
    const summary = await repo.importRows(rows, 'merge', { actor: '测试员' });
    expect(summary).toMatchObject({ created: 0, updated: 1, adjusted: 0, skipped: 0 });
    expect(summary.operation).toBeNull();
    const item = (await repo.db.items.get(itemId))!;
    expect(item.stock).toBe(10);
    expect(item.notes).toBe('补备注');
    expect((await repo.loadAll()).movements).toHaveLength(before.movements.length);
  });
});
