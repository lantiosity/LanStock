import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  enqueueLcscPriceBackfill,
  getPendingLcscPriceBackfillCount,
  requeueLcscPriceBackfillIds,
  resetLcscPriceBackfillForTests,
  subscribeLcscPriceBackfill,
  takePendingLcscPriceBackfillIds
} from '@/lib/lcsc-price-backfill';

afterEach(() => {
  resetLcscPriceBackfillForTests();
});

describe('导入后台补价队列', () => {
  it('入队去重并通知订阅者，取出后清空，可重新入队且不重复', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeLcscPriceBackfill(listener);

    expect(enqueueLcscPriceBackfill(['item-a', 'item-b', 'item-a', '', '   ', 'item-b'])).toBe(2);
    expect(getPendingLcscPriceBackfillCount()).toBe(2);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(enqueueLcscPriceBackfill(['item-b', 'item-c'])).toBe(1);
    expect(getPendingLcscPriceBackfillCount()).toBe(3);
    expect(listener).toHaveBeenCalledTimes(2);

    expect(takePendingLcscPriceBackfillIds()).toEqual(['item-a', 'item-b', 'item-c']);
    expect(getPendingLcscPriceBackfillCount()).toBe(0);
    expect(listener).toHaveBeenCalledTimes(3);
    expect(takePendingLcscPriceBackfillIds()).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(3);

    requeueLcscPriceBackfillIds(['item-b', 'item-d']);
    requeueLcscPriceBackfillIds(['item-d']);
    expect(getPendingLcscPriceBackfillCount()).toBe(2);
    expect(listener).toHaveBeenCalledTimes(4);

    unsubscribe();
    enqueueLcscPriceBackfill(['item-e']);
    expect(listener).toHaveBeenCalledTimes(4);
    expect(takePendingLcscPriceBackfillIds()).toEqual(['item-b', 'item-d', 'item-e']);
  });
});
