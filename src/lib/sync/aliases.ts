import { hasControlChars } from '@shared/control-chars';

/**
 * 物料归并后的历史 ID → 当前主条目 ID 映射。
 * 映射随同步快照与完整备份保存，旧标签和旧设备快照都能据此定位到主条目。
 */
export type ItemAliasMap = Record<string, string>;

const MAX_ALIAS_ENTRIES = 20000;
const MAX_ALIAS_ID_LENGTH = 200;

function validAliasId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ALIAS_ID_LENGTH &&
    !hasControlChars(value, { includeDel: true })
  );
}

/** 将不可信映射规范化为普通对象；忽略空值、自映射与非法条目。 */
export function normalizeAliasMap(value: unknown): ItemAliasMap {
  const out: ItemAliasMap = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  let count = 0;
  for (const [from, to] of Object.entries(value as Record<string, unknown>)) {
    if (!validAliasId(from) || !validAliasId(to) || from === to) continue;
    Object.defineProperty(out, from, { value: to, enumerable: true, writable: true, configurable: true });
    count += 1;
    if (count >= MAX_ALIAS_ENTRIES) break;
  }
  return out;
}

/** 解析别名链；遇到环或过长链时停在最后一个有效 ID，绝不无限循环。 */
export function resolveAliasId(id: string, aliases: ItemAliasMap | undefined): string {
  if (!aliases) return id;
  let current = id;
  const visited = new Set<string>([current]);
  for (let steps = 0; steps < MAX_ALIAS_ENTRIES; steps++) {
    const next = Object.hasOwn(aliases, current) ? aliases[current] : undefined;
    if (!next || next === current || visited.has(next)) break;
    current = next;
    visited.add(current);
  }
  return current;
}

/** 按当前 ID 或历史 ID 查找物料（旧标签、旧链接与旧书签使用）。 */
export function findItemByIdentity<T extends { id: string }>(
  items: T[],
  id: string,
  aliases: ItemAliasMap | undefined
): T | undefined {
  const direct = items.find((item) => item.id === id);
  if (direct) return direct;
  const resolved = resolveAliasId(id, aliases);
  if (resolved === id) return undefined;
  return items.find((item) => item.id === resolved) ?? items.find((item) => item.id === id);
}

/** 将别名表压缩成最终目标，并丢弃自映射与悬空到不存在目标的环。 */
export function compactAliasMap(aliases: Iterable<[string, string]>): ItemAliasMap {
  const raw: ItemAliasMap = {};
  for (const [from, to] of aliases) {
    if (validAliasId(from) && validAliasId(to) && from !== to) {
      Object.defineProperty(raw, from, { value: to, enumerable: true, writable: true, configurable: true });
    }
  }
  const out: ItemAliasMap = {};
  for (const from of Object.keys(raw).sort()) {
    const resolved = resolveAliasId(from, raw);
    if (resolved !== from) {
      Object.defineProperty(out, from, { value: resolved, enumerable: true, writable: true, configurable: true });
    }
  }
  return out;
}
