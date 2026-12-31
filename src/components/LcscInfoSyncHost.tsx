import { useEffect, useRef, useState } from 'react';
import { repo } from '@/db/repository';
import { useApp } from '@/context/AppContext';
import { useSync } from '@/context/SyncContext';
import { useServerStorage } from '@/context/ServerStorageContext';
import { useToast } from '@/context/ToastContext';
import { enrichInventoryLcscInfo, missingLcscFields } from '@/lib/lcsc-inventory-enrichment';
import { beginLcscEnrichment, type LcscEnrichmentRunHandle } from '@/lib/lcsc-enrichment-runtime';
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
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** 导入后价格补全任务失败/被抢占后的重试间隔。 */
const PRICE_WORKER_ERROR_RETRY_MS = 30_000;

/**
 * 后台立创信息补全：
 * - 导入完成后台补价队列：库存导入已先保存到本地，本宿主在后台逐批查询零单价条目并写入成本调整流水；
 *   队列位于全局模块中，不随数据页面卸载；切换页面后继续执行，刷新后启动时的常规后台任务仍会补全零单价条目。
 * - 应用就绪且主同步（Git 多端同步 / 团队服务器同步）空闲后，处理尚未尝试过的真实库存物料（跳过演示与归档）；
 * - 自动补全缺失的主图、参数、类目、品牌、封装、描述与链接；对零单价条目补全立创阶梯价；
 * - 与主动补全 / 数据导入共用执行权：前台任务开始时会取消后台队列并等待其让出；
 *   若后台任务被抢占，未完成的条目会重新入队并在前台任务完成后继续尝试；
 * - 仅把 `attemptedItemIds` 中真正处理过的条目标记为本次会话已尝试，被中断时未轮到的条目保留待重试。
 */
export function LcscInfoSyncHost() {
  const { ready, items, settings } = useApp();
  const { syncing } = useSync();
  const { syncing: serverSyncing } = useServerStorage();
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
  const syncBlocked = syncing || serverSyncing;
  const syncBlockedRef = useRef(syncBlocked);
  syncBlockedRef.current = syncBlocked;
  const activeHandleRef = useRef<LcscEnrichmentRunHandle | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const priceRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const priceRetryNotBeforeRef = useRef(0);
  const [retryTick, setRetryTick] = useState(0);
  const [backfillWake, setBackfillWake] = useState(0);

  const scheduleIdleRetry = (ms: number) => {
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      if (mountedRef.current) setRetryTick((tick) => tick + 1);
    }, ms);
  };

  const schedulePriceRetry = (ms: number) => {
    if (priceRetryTimerRef.current) clearTimeout(priceRetryTimerRef.current);
    priceRetryNotBeforeRef.current = Date.now() + ms;
    priceRetryTimerRef.current = setTimeout(() => {
      priceRetryTimerRef.current = null;
      priceRetryNotBeforeRef.current = 0;
      if (mountedRef.current) setBackfillWake((tick) => tick + 1);
    }, ms);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      if (priceRetryTimerRef.current) {
        clearTimeout(priceRetryTimerRef.current);
        priceRetryTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    return subscribeLcscPriceBackfill(() => setBackfillWake((tick) => tick + 1));
  }, []);

  // Git 多端同步或团队服务器同步开始时，取消正在进行的后台补全任务（未完成条目会保留/重新入队）。
  useEffect(() => {
    if (!syncBlocked) return;
    activeHandleRef.current?.cancel();
  }, [syncBlocked]);

  // 导入完成后台补价队列：立即获得全局后台执行权，可被主动补全 / 新导入抢占并自动重试。
  useEffect(() => {
    if (!ready || syncBlocked || priceWorkerRunningRef.current) return;
    if (Date.now() < priceRetryNotBeforeRef.current) return;
    if (getPendingLcscPriceBackfillCount() === 0) return;
    void (async () => {
      priceWorkerRunningRef.current = true;
      let retryScheduled = false;
      try {
        while (mountedRef.current && !syncBlockedRef.current && getPendingLcscPriceBackfillCount() > 0) {
          const handle = beginLcscEnrichment('background');
          if (!handle) {
            await sleep(600);
            continue;
          }
          activeHandleRef.current = handle;
          const ids = takePendingLcscPriceBackfillIds();
          let stopped = false;
          let failed = false;
          let requeueIds: string[] = ids;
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
              const attempted = new Set(result.attemptedItemIds);
              for (const id of attempted) attemptedRef.current.add(id);
              stopped = result.stopped;
              // 只把真正尝试过的条目标记为已处理，被抢占/同步打断而未轮到的条目重新入队。
              requeueIds = targets.filter((item) => !attempted.has(item.id)).map((item) => item.id);
              if (!result.stopped) {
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
            } else {
              requeueIds = [];
            }
          } catch (err) {
            failed = true;
            requeueIds = ids;
            toastRef.current.error(
              '立创价格后台补全失败',
              err instanceof Error ? err.message : '库存已保存，可稍后在库存页手动补全。'
            );
          } finally {
            if ((stopped || failed) && requeueIds.length > 0) {
              requeueLcscPriceBackfillIds(requeueIds);
            }
            if (activeHandleRef.current === handle) activeHandleRef.current = null;
            handle.finish();
          }
          if (failed) {
            retryScheduled = true;
            if (!syncBlockedRef.current) schedulePriceRetry(PRICE_WORKER_ERROR_RETRY_MS);
            return;
          }
          if (stopped) {
            if (syncBlockedRef.current) return;
            await sleep(800);
          }
        }
      } finally {
        priceWorkerRunningRef.current = false;
        if (
          mountedRef.current &&
          !retryScheduled &&
          !syncBlockedRef.current &&
          getPendingLcscPriceBackfillCount() > 0
        ) {
          setBackfillWake((tick) => tick + 1);
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, syncing, serverSyncing, backfillWake]);

  // 常规空闲补全：处理导入之外的历史零单价 / 缺少立创资料的条目。
  useEffect(() => {
    if (!ready || syncBlocked) return;
    let cancelled = false;

    const cancelIdle = scheduleIdle(() => {
      void (async () => {
        if (cancelled || runningRef.current || syncBlockedRef.current) return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          scheduleIdleRetry(15_000);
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
          scheduleIdleRetry(12_000);
          return;
        }
        runningRef.current = true;
        activeHandleRef.current = handle;
        let retryDelayMs: number | null = null;
        try {
          const result = await enrichInventoryLcscInfo({
            repository: repo,
            items: pending,
            importPrice: true,
            actor: '后台补全',
            shouldStop: handle.shouldStop,
            priceNote: '后台立创信息补全 · 仅补全零价格条目'
          });
          // 只标记本次真正处理过的条目；被 shouldStop 中断而未轮到的条目本次会话仍可重试。
          for (const id of result.attemptedItemIds) attemptedRef.current.add(id);
          if (result.stopped) retryDelayMs = 5_000;
        } catch {
          // 后台补全失败不影响正常使用；未完成条目不标记为已尝试，稍后按退避重试。
          retryDelayMs = 60_000;
        } finally {
          if (activeHandleRef.current === handle) activeHandleRef.current = null;
          runningRef.current = false;
          handle.finish();
          if (retryDelayMs !== null && mountedRef.current && !syncBlockedRef.current) {
            scheduleIdleRetry(retryDelayMs);
          }
        }
      })();
    }, 2500);
    return () => {
      cancelled = true;
      cancelIdle();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, syncing, serverSyncing, items, retryTick]);

  return null;
}
