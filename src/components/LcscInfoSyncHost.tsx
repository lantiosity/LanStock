import { useEffect, useRef, useState } from 'react';
import { repo } from '@/db/repository';
import { useApp } from '@/context/AppContext';
import { useSync } from '@/context/SyncContext';
import { enrichInventoryLcscInfo, missingLcscFields } from '@/lib/lcsc-inventory-enrichment';
import { beginLcscEnrichment } from '@/lib/lcsc-enrichment-runtime';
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

/**
 * 后台立创信息补全：
 * - 应用就绪且主同步空闲后，处理尚未尝试过的真实库存物料（跳过演示数据与归档）；
 * - 自动补全缺失的主图、参数、类目、品牌、封装、描述与链接；
 * - 对库存单价为 0 的条目，在后台按库存数量匹配立创阶梯价并写入成本调整流水；
 *   已有非 0 单价的条目由补全服务严格跳过；
 * - 与主动补全 / 数据导入共用执行权：前台任务开始时会取消后台队列并等待其让出。
 */
export function LcscInfoSyncHost() {
  const { ready, items } = useApp();
  const { syncing } = useSync();
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const attemptedRef = useRef(new Set<string>());
  const runningRef = useRef(false);
  const mountedRef = useRef(true);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
