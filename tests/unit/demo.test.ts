import { describe, expect, it } from 'vitest';
import { createDb } from '@/db/db';
import { createRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import { seedDemoData } from '@/db/demo';
import { itemStockState } from '@/lib/inventory';

describe('演示数据', () => {
  it('可载入完整演示场景且库存不为负，可重复调用并一键清除', async () => {
    const db = createDb(`lanstock-demo-test-${Date.now()}`);
    const repo = createRepository(db, new AsyncMutex());
    try {
      await repo.init();
      const seed = await seedDemoData(repo);
      expect(seed.seeded).toBe(true);
      expect(seed.items).toBeGreaterThanOrEqual(10);
      expect(seed.operations).toBeGreaterThanOrEqual(6);
      const all = await repo.loadAll();
      expect(all.items.every((i) => i.stock >= 0)).toBe(true);
      expect(all.movements.every((m) => !Number.isNaN(new Date(m.createdAt).getTime()))).toBe(true);
      const low = all.items.filter((i) => !i.deletedAt && itemStockState(i) === 'low');
      expect(low.length).toBeGreaterThanOrEqual(2);
      expect(all.items.some((i) => i.stock === 0)).toBe(false);
      // 同名订单批次自动合并到既有条目
      const stm = all.items.find((i) => i.lcscCode === 'C8734')!;
      expect(stm.stock).toBe(6);
      expect(stm.unitCost).toBeCloseTo(8.9, 5);

      const again = await seedDemoData(repo);
      expect(again.seeded).toBe(false);
      expect(await repo.db.items.count()).toBe(all.items.length);

      const cleared = await repo.clearDemoData();
      expect(cleared.items).toBe(all.items.length);
      expect(await repo.db.items.count()).toBe(0);
      expect(await repo.db.movements.count()).toBe(0);
      expect(await repo.db.operations.count()).toBe(0);
    } finally {
      db.close();
      await db.delete();
    }
  });
});
