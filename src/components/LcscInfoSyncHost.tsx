import { useEffect, useRef, useState } from 'react';
import { repo } from '@/db/repository';
import { useApp } from '@/context/AppContext';
import { useSync } from '@/context/SyncContext';
import { useToast } from '@/context/ToastContext';
import { enrichInventoryLcscInfo, missingLcscFields } from '@/lib/lcsc-inventory-enrichment';
import { beginLcscEnrichment } from '@/lib/lcsc-enrichment-runtime';
import {
  getPendingLcscPriceBackfillCount,
  requeueLcscPriceBackfillIds,
  subscribeLcscPriceBackfill,
  takePendingLcscPriceBackfillIds
} from '@/lib/lcsc-price-backfill';
import { normCode } from '@/lib/normalize';

type IdleWindow = Window & {
  requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

/**
 * 先保证 delayMs 的静默等待（避免与刚完成的导入 / 编辑抢占），
 * 再在浏览器空闲时执行；不支持 requestIdleCallback 的环境直接执行。
 */
function scheduleIdle(callback: () => void, delayMs: number): () => void {
  let cancelled = false;
  let idleId: number | null = null;
  const timer = setTimeout(() => {
    if (cancelled) return;
    const win = typeof window !== 'undefined' ? (window as IdleWindow) : null;
    if (win?.requestIdleCallback) {
      idleId = win.requestIdleCallback(
        () => {
          if (!cancelled) callback();
        },
        { timeout: 2000 }
      );
    } else {
      callback();
    }
  }, delayMs);
  return () => {
    cancelled = true;
    clearTimeout(timer);
    if (idleId !== null && typeof window !== 'undefined') {
      (window as IdleWindow).cancelIdleCallback?.(idleId);
    }
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 后台立创信息补全：
 * - 导入完成后台补价队列：库存导入已先保存到本地，本宿主在后台逐批查询零单价条目并写入成本调整流水；
 *   队列位于全局模块中，不随数据页面卸载；切换页面后继续执行，刷新后启动时的常规后台任务仍会补全零单价条目。
 * - 应用就绪且主同步空闲后，处理尚未尝试过的真实库存物料（跳过演示与归档）；
 * - 自动补全缺失的主图、参数、类目、品牌、封装、描述与链接；对零单价条目补全立创阶梯价；
 * - 与主动补全 / 数据导入共用执行权：前台任务开始时会取消后台队列并等待其让出；
 *   若后台任务被抢占，未完成的条目会重新入队并在前台任务完成后继续尝试。
 */
export function LcscInfoSyncHost() {
  const { ready, items, settings } = useApp();
  const { syncing } = useSync();
  const toast = useToast();
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const attemptedRef = useRef(new Set<string>());
  const runningRef = useRef(false);
  const priceWorkerRunningRef = useRef(false);
  const mountedRef = useRef(true);
  const [retryTick, setRetryTick] = useState(0);
  const [backfillWake, setBackfillWake] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    return subscribeLcscPriceBackfill(() => setBackfillWake((tick) => tick + 1));
  }, []);

  // 导入完成后台补价队列：立即获得全局后台执行权，可被主动补全 / 新导入抢占并自动重试。
  useEffect(() => {
    if (!ready || priceWorkerRunningRef.current) return;
    if (getPendingLcscPriceBackfillCount() === 0) return;
    void (async () => {
      priceWorkerRunningRef.current = true;
      try {
        while (mountedRef.current && getPendingLcscPriceBackfillCount() > 0) {
          const handle = beginLcscEnrichment('background');
          if (!handle) {
            await sleep(600);
            continue;
          }
          const ids = takePendingLcscPriceBackfillIds();
          let stopped = false;
          try {
            const all = (await repo.loadAll()).items;
            const targetIds = new Set(ids);
            const targets = all.filter(
              (item) =>
                targetIds.has(item.id) &&
                !item.deletedAt &&
                !item.isDemo &&
                normCode(item.lcscCode) !== '' &&
                item.unitCost === 0
            );
            if (targets.length > 0) {
              const result = await enrichInventoryLcscInfo({
                repository: repo,
                items: targets,
                importPrice: true,
                actor: settingsRef.current.actorName || '后台补全',
                shouldStop: handle.shouldStop,
                priceNote: '导入完成后台补全立创价格 · 仅补全零价格条目'
              });
              stopped = result.stopped;
              if (!result.stopped) {
                for (const item of targets) attemptedRef.current.add(item.id);
                if (result.priceUpdated > 0) {
                  const extra = [
                    result.priceMissing > 0 ? `另有 ${result.priceMissing} 个条目未获取到价格，已保留原价` : '',
                    result.priceSkippedExisting > 0
                      ? `${result.priceSkippedExisting} 个条目已有非 0 价格未改动`
                      : ''
                  ]
                    .filter(Boolean)
                    .join('；');
                  toastRef.current.success(
                    '立创价格后台补全完成',
                    `已为 ${result.priceUpdated} 个零价格条目写入立创阶梯价${extra ? `；${extra}` : ''}。`
                  );
                } else if (result.priceMissing > 0) {
                  toastRef.current.info(
                    '立创价格后台补全结束',
                    `${result.priceMissing} 个零价格条目未获取到立创价格，已保留原价；可在库存页稍后手动补全。`
                  );
                }
              }
            }
          } catch (err) {
            toastRef.current.error(
              '立创价格后台补全失败',
              err instanceof Error ? err.message : '库存已保存，可稍后在库存页手动补全。'
            );
          } finally {
            if (stopped) requeueLcscPriceBackfillIds(ids);
            handle.finish();
          }
          if (stopped) await sleep(800);
        }
      } finally {
        priceWorkerRunningRef.current = false;
        if (mountedRef.current && getPendingLcscPriceBackfillCount() > 0) {
          setBackfillWake((tick) => tick + 1);
        }
      }
    })();
  }, [ready, backfillWake]);

  // 常规空闲补全：处理导入之外的历史零单价 / 缺少立创资料的条目。
  useEffect(() => {
    if (!ready || syncing) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRetry = (ms: number) => {
      if (cancelled) return;
      retryTimer = setTimeout(() => {
        if (!cancelled && mountedRef.current) setRetryTick((tick) => tick + 1);
      }, ms);
    };

    const cancelIdle = scheduleIdle(() => {
      void (async () => {
        if (cancelled || runningRef.current) return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          scheduleRetry(15_000);
          return;
        }
        const pending = itemsRef.current.filter((item) => {
          if (item.deletedAt || item.isDemo || attemptedRef.current.has(item.id)) return false;
          if (!normCode(item.lcscCode)) return false;
          return missingLcscFields(item).length > 0 || item.unitCost === 0;
        });
        if (pending.length === 0) return;
        const handle = beginLcscEnrichment('background');
        if (!handle) {
          scheduleRetry(12_000);
          return;
        }
        runningRef.current = true;
        try {
          await enrichInventoryLcscInfo({
            repository: repo,
            items: pending,
            importPrice: true,
            actor: '后台补全',
            shouldStop: handle.shouldStop,
            priceNote: '后台立创信息补全 · 仅补全零价格条目'
          });
        } catch {
          // 后台补全失败不影响正常使用；本次会话不再重复尝试这些条目，下次启动可重试。
        } finally {
          for (const item of pending) attemptedRef.current.add(item.id);
          runningRef.current = false;
          handle.finish();
          if (mountedRef.current) setRetryTick((tick) => tick + 1);
        }
      })();
    }, 2500);
    return () => {
      cancelled = true;
      cancelIdle();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [ready, syncing, items, retryTick]);

  return null;
}
