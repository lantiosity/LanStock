/**
 * 导入完成后的立创价格后台补全队列（内存、应用级）。
 *
 * 库存导入会先落库并立即返回；随后把需要补价的库存条目 ID 放入本队列，
 * 由全局宿主 `LcscInfoSyncHost` 在后台逐批查询并写入成本调整流水。
 * 队列不依赖数据中心的组件生命周期，因此切换页面不会丢失已导入库存；
 * 若整个页面刷新，库存已经保存在 IndexedDB，应用启动后的后台补全任务会继续处理零单价条目。
 */

type Listener = () => void;

const pending = new Set<string>();
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

/** 将库存条目加入后台补价队列；返回新增的条目数量。 */
export function enqueueLcscPriceBackfill(itemIds: Iterable<string>): number {
  let added = 0;
  for (const id of itemIds) {
    const clean = String(id ?? '').trim();
    if (!clean || pending.has(clean)) continue;
    pending.add(clean);
    added += 1;
  }
  if (added > 0) emit();
  return added;
}

/** 取出当前所有待补价条目 ID（取出后队列清空，失败时可再放回）。 */
export function takePendingLcscPriceBackfillIds(): string[] {
  const ids = Array.from(pending);
  pending.clear();
  if (ids.length > 0) emit();
  return ids;
}

/** 把因前台任务抢占或暂时锁占用而未完成的条目放回队列（自动去重）。 */
export function requeueLcscPriceBackfillIds(itemIds: Iterable<string>): void {
  enqueueLcscPriceBackfill(itemIds);
}

export function getPendingLcscPriceBackfillCount(): number {
  return pending.size;
}

export function subscribeLcscPriceBackfill(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 仅测试使用：清空队列与订阅者。 */
export function resetLcscPriceBackfillForTests(): void {
  pending.clear();
  listeners.clear();
}
