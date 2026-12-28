/** 简单的异步互斥队列：保证所有库存写操作与同步合并顺序执行。 */
export class AsyncMutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}

/** 进程内共享的数据写锁（库存写操作与同步引擎共用）。 */
export const dataWriteMutex = new AsyncMutex();
