export type LcscEnrichmentRunMode = 'background' | 'active' | 'import';

export type LcscEnrichmentRunHandle = {
  id: number;
  mode: LcscEnrichmentRunMode;
  shouldStop: () => boolean;
  cancel: () => void;
  finish: () => void;
};

type Running = {
  id: number;
  mode: LcscEnrichmentRunMode;
  cancelled: boolean;
  finished: Promise<void>;
  resolveFinished: () => void;
};

let current: Running | null = null;
let sequence = 0;

/**
 * 获取立创信息补全的全局执行权（后台空闲补全、库存页主动补全、导入补全互斥）。
 * 已有任务运行时返回 null，避免多个队列重复拉取或并发写同一批物料。
 */
export function beginLcscEnrichment(mode: LcscEnrichmentRunMode): LcscEnrichmentRunHandle | null {
  if (current) return null;
  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const run: Running = {
    id: ++sequence,
    mode,
    cancelled: false,
    finished,
    resolveFinished
  };
  current = run;
  return {
    id: run.id,
    mode: run.mode,
    shouldStop: () => run.cancelled || current !== run,
    cancel: () => {
      if (current === run) run.cancelled = true;
    },
    finish: () => {
      if (current !== run) return;
      current = null;
      run.resolveFinished();
    }
  };
}

/**
 * 前台任务（主动补全 / 数据导入）开始前：取消后台空闲补全并等待其让出执行权；
 * 数据导入也可以打断正在进行的主动补全。若已有同为前台的任务，则返回 false。
 */
export async function preemptForForeground(target: 'active' | 'import'): Promise<boolean> {
  const run = current;
  if (!run) return true;
  if (run.mode === 'background' || (target === 'import' && run.mode === 'active')) {
    run.cancelled = true;
    await run.finished;
    return true;
  }
  return false;
}

export function getCurrentLcscEnrichmentMode(): LcscEnrichmentRunMode | null {
  return current?.mode ?? null;
}

/** 仅测试使用：强制结束悬空任务，避免用例之间互相阻塞。 */
export function resetLcscEnrichmentRuntimeForTests(): void {
  if (!current) return;
  const run = current;
  current = null;
  run.resolveFinished();
}
