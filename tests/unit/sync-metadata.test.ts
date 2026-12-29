import { describe, expect, it } from 'vitest';
import type { Item, Movement, SyncData } from '@/types';
import { computeDataSignature } from '@/lib/sync/signature';
import { mergeSyncData } from '@/lib/sync/merge';

function makeItem(over: Partial<Item> = {}): Item {
  return {
    id: 'item-1',
    lcscCode: 'C7593',
    mpn: 'NE555DR',
    brand: 'TI(德州仪器)',
    pkg: 'SOIC-8',
    category: '555定时器/计时器',
    description: '精密定时器',
    params: { 工作电压: '4.5V~16V', 输出电流: '200mA' },
    datasheetUrl: 'https://datasheet.example/ne555.pdf',
    productUrl: 'https://item.szlcsc.com/8070.html',
    imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/ne555.jpg',
    iconMode: 'auto',
    supplier: '立创商城',
    location: 'A-01',
    batch: 'B1',
    stock: 10,
    minStock: 2,
    unitCost: 2,
    moq: 1,
    notes: '首批备注',
    createdAt: '2026-12-29T01:00:00.000Z',
    updatedAt: '2026-12-29T02:00:00.000Z',
    deletedAt: null,
    lww: '000000000000002',
    ...over
  };
}

function makeMovement(over: Partial<Movement> = {}): Movement {
  return {
    id: 'mv-1',
    operationId: 'op-1',
    itemId: 'item-1',
    itemLabel: 'NE555DR · C7593',
    itemMeta: { mpn: 'NE555DR', lcscCode: 'C7593', pkg: 'SOIC-8', location: 'A-01', batch: 'B1' },
    type: 'in',
    delta: 10,
    unitCost: 2,
    project: '',
    createdAt: '2026-12-29T02:00:00.000Z',
    actor: '测试',
    note: '',
    source: 'manual',
    ...over
  };
}

describe('同步签名覆盖全部文本与库存价值字段', () => {
  const base = makeItem();
  const signature = computeDataSignature([base], [makeMovement()], []);

  it.each<[string, Partial<Item>]>([
    ['规格参数', { params: { 工作电压: '4.5V~16V', 输出电流: '500mA' } }],
    ['备注', { notes: '修改后的备注' }],
    ['主图地址', { imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/new.jpg' }],
    ['图标偏好', { iconMode: 'builtin' }],
    ['库存单价/估值', { unitCost: 3.5 }],
    ['库存数量', { stock: 12 }],
    ['描述', { description: '修改后的描述' }],
    ['品牌', { brand: '新品牌' }],
    ['分类', { category: '其他' }],
    ['数据手册', { datasheetUrl: 'https://datasheet.example/new.pdf' }]
  ])('仅修改%s也会改变自动同步签名', (_label, patch) => {
    const next = computeDataSignature([makeItem(patch)], [makeMovement()], []);
    expect(next).not.toBe(signature);
  });

  it('物料顺序不影响签名，新增流水会改变签名', () => {
    const other = makeItem({
      id: 'item-2',
      lcscCode: 'C8734',
      mpn: 'STM32F103C8T6',
      lww: '000000000000003'
    });
    const forward = computeDataSignature([base, other], [makeMovement()], []);
    const reverse = computeDataSignature([other, base], [makeMovement()], []);
    expect(reverse).toBe(forward);
    const withExtraMovement = computeDataSignature(
      [base, other],
      [makeMovement(), makeMovement({ id: 'mv-2', delta: 5, unitCost: 4 })],
      []
    );
    expect(withExtraMovement).not.toBe(forward);
  });
});

describe('同步合并保留全部文本并按流水重算库存价值', () => {
  it('参数、备注、主图地址、图标偏好与估值口径在两端一致', () => {
    const localItem = makeItem({
      lww: '000000000000010',
      params: { 工作电压: '4.5V~16V', 输出特性: '推挽输出' },
      notes: '本机较新备注',
      imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/new.jpg',
      iconMode: 'builtin',
      stock: 999,
      unitCost: 999
    });
    const remoteItem = makeItem({
      lww: '000000000000005',
      params: { 工作电压: '旧值' },
      notes: '远端较旧备注',
      imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/old.jpg',
      iconMode: 'auto',
      stock: 888,
      unitCost: 888
    });
    const localMovement = makeMovement({ id: 'mv-local', delta: 10, unitCost: 2 });
    const remoteMovement = makeMovement({
      id: 'mv-remote',
      operationId: 'op-remote',
      delta: 5,
      unitCost: 4,
      createdAt: '2026-12-29T02:05:00.000Z'
    });
    const local: SyncData = {
      schemaVersion: 1,
      generatedAt: '2026-12-29T03:00:00.000Z',
      items: [localItem],
      movements: [localMovement],
      operations: [],
      devices: []
    };
    const remote: SyncData = {
      ...local,
      generatedAt: '2026-12-29T02:30:00.000Z',
      items: [remoteItem],
      movements: [remoteMovement]
    };

    const { merged } = mergeSyncData(local, remote);
    expect(merged.items).toHaveLength(1);
    const item = merged.items[0];
    expect(item).toMatchObject({
      params: { 工作电压: '4.5V~16V', 输出特性: '推挽输出' },
      notes: '本机较新备注',
      imageUrl: 'https://alimg.szlcsc.com/upload/public/product/middle/new.jpg',
      iconMode: 'builtin',
      description: '精密定时器',
      datasheetUrl: 'https://datasheet.example/ne555.pdf',
      productUrl: 'https://item.szlcsc.com/8070.html'
    });
    expect(merged.movements).toHaveLength(2);
    expect(item.stock).toBe(15);
    expect(item.unitCost).toBeCloseTo(40 / 15, 6);
    // 库存价值 = 15 × 2.666667 ≈ 40 元，由两端流水并集推导，不依赖本机占位缓存值。
    expect(item.stock * item.unitCost).toBeCloseTo(40, 4);
  });
});
