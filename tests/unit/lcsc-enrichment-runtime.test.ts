import { afterEach, describe, expect, it } from 'vitest';
import {
  beginLcscEnrichment,
  getCurrentLcscEnrichmentMode,
  preemptForForeground,
  resetLcscEnrichmentRuntimeForTests
} from '@/lib/lcsc-enrichment-runtime';

afterEach(() => {
  resetLcscEnrichmentRuntimeForTests();
});

describe('立创信息补全任务互斥与前台抢占', () => {
  it('同一时间只允许一个任务，结束后才可重新获取', () => {
    const first = beginLcscEnrichment('background')!;
    expect(first).not.toBeNull();
    expect(getCurrentLcscEnrichmentMode()).toBe('background');
    expect(beginLcscEnrichment('background')).toBeNull();
    expect(beginLcscEnrichment('active')).toBeNull();
    expect(beginLcscEnrichment('import')).toBeNull();
    expect(first.shouldStop()).toBe(false);

    first.cancel();
    expect(first.shouldStop()).toBe(true);
    expect(getCurrentLcscEnrichmentMode()).toBe('background');
    first.finish();
    expect(getCurrentLcscEnrichmentMode()).toBeNull();

    const second = beginLcscEnrichment('active')!;
    expect(second.id).toBeGreaterThan(first.id);
    expect(second.shouldStop()).toBe(false);
    // 旧句柄重复调用 finish / cancel 不会影响新任务。
    first.finish();
    first.cancel();
    expect(getCurrentLcscEnrichmentMode()).toBe('active');
    expect(second.shouldStop()).toBe(false);
    second.finish();
    second.finish();
    expect(getCurrentLcscEnrichmentMode()).toBeNull();
  });

  it('主动补全取消后台任务并等待其让出执行权', async () => {
    const background = beginLcscEnrichment('background')!;
    let settled = false;
    const pending = preemptForForeground('active').then((value) => {
      settled = true;
      return value;
    });
    await Promise.resolve();
    expect(background.shouldStop()).toBe(true);
    expect(settled).toBe(false);
    expect(getCurrentLcscEnrichmentMode()).toBe('background');
    // 后台任务尚未 finish 前不能直接取得新执行权。
    expect(beginLcscEnrichment('active')).toBeNull();

    background.finish();
    await expect(pending).resolves.toBe(true);
    expect(settled).toBe(true);
    expect(getCurrentLcscEnrichmentMode()).toBeNull();
  });

  it('主动补全不会打断同为前台的主动补全，数据导入可打断主动补全', async () => {
    const active = beginLcscEnrichment('active')!;
    await expect(preemptForForeground('active')).resolves.toBe(false);
    expect(active.shouldStop()).toBe(false);
    expect(getCurrentLcscEnrichmentMode()).toBe('active');

    const pendingImport = preemptForForeground('import');
    await Promise.resolve();
    expect(active.shouldStop()).toBe(true);
    active.finish();
    await expect(pendingImport).resolves.toBe(true);
    expect(getCurrentLcscEnrichmentMode()).toBeNull();
  });

  it('数据导入不能打断正在进行的导入，且仅在任务 finish 后完成抢占', async () => {
    const importing = beginLcscEnrichment('import')!;
    await expect(preemptForForeground('active')).resolves.toBe(false);
    await expect(preemptForForeground('import')).resolves.toBe(false);
    expect(importing.shouldStop()).toBe(false);
    importing.finish();
    expect(getCurrentLcscEnrichmentMode()).toBeNull();
    await expect(preemptForForeground('import')).resolves.toBe(true);
  });
});
