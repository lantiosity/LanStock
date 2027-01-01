import type { LcscProduct } from '@shared/contracts';
import { mergeCategory, normalizeCategory } from './category';
import {
  lcscCategoryOf,
  lcscItemIdFromUrl,
  lookupLcsc,
  lookupLcscDetail,
  lookupLcscItem,
  lookupLcscPrice,
  priceForQuantity
} from './lcsc';
import { cleanLine, cleanText, normCode, roundCost } from './normalize';
import type { ParsedInventoryRow } from './parsers/inventory-import';

export type LcscLookup = (code: string) => Promise<LcscProduct | null>;

export type LcscDetailLookup = (target: {
  lcscCode?: string;
  productUrl?: string;
}) => Promise<LcscProduct | null>;

export type LcscEnrichment = {
  lcscCode: string;
  imageUrl: string;
  params: Record<string, string>;
  category: string;
  brand: string;
  pkg: string;
  description: string;
  datasheetUrl: string;
  productUrl: string;
  supplier: string;
};

export type LcscMetadataTarget = {
  lcscCode?: string;
  imageUrl?: string;
  params?: Record<string, string>;
  category?: string;
  brand?: string;
  pkg?: string;
  description?: string;
  datasheetUrl?: string;
  productUrl?: string;
  supplier?: string;
};

export type LcscBatchLookupResult = {
  /** 以规范化后的立创编号为键。 */
  products: Map<string, LcscProduct>;
  notFound: string[];
  failed: string[];
  total: number;
};

export type LcscBatchOptions = {
  /** 仅测试或复用缓存时注入。 */
  lookup?: LcscLookup;
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
  timeoutMs?: number;
  /** 连续失败达到阈值后跳过剩余编号，避免离线时长时间等待；默认 5。 */
  failureLimit?: number;
};

export type LcscPriceLookupOptions = {
  lookup?: LcscLookup;
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
  /** 立创价格接口（回退搜索接口时）触发限流后的等待时长；默认 55 秒。 */
  cooldownMs?: number;
  /** 连续限流轮次超过该值后放弃剩余价格查询；默认 8。 */
  maxBlockedRounds?: number;
  shouldStop?: () => boolean;
  onWait?: (info: { waitMs: number; done: number; total: number }) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export type LcscPriceLookupResult = {
  products: Map<string, LcscProduct>;
  notFound: string[];
  failed: string[];
  total: number;
  /** 用户跳过或接口持续限流导致提前结束。 */
  stopped: boolean;
};

export type InventoryEnrichmentStats = {
  priceRequested: boolean;
  requestedCodes: number;
  foundCodes: number;
  notFoundCodes: number;
  failedCodes: number;
  /** 至少成功从立创返回资料的行数（含重复编号的每一行）。 */
  enrichedRows: number;
  /** 按立创阶梯价写入单价的行数。 */
  priceRows: number;
  /** 未采用立创价格、保留原单价的行数（未查到、被跳过或已有非 0 单价）。 */
  priceMissingRows: number;
};

export type InventoryEnrichmentOptions = {
  importPrice?: boolean;
  /** 旧版按编号查询的内置数据源（也用于价格）；提供时优先于移动端详情接口。 */
  lookup?: LcscLookup;
  /** 主图 / 完整参数查询（生产默认走立创移动端商品详情接口）。 */
  detailLookup?: LcscDetailLookup;
  /** 价格阶梯查询（生产默认走 query/product 快速价格接口，异常时服务端回退搜索接口）。 */
  priceLookup?: LcscLookup;
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
  onPriceProgress?: (done: number, total: number) => void;
  onPriceWait?: (info: { waitMs: number; done: number; total: number }) => void;
  shouldStopPrice?: () => boolean;
  priceConcurrency?: number;
  priceCooldownMs?: number;
  priceMaxBlockedRounds?: number;
  priceSleep?: (ms: number) => Promise<void>;
  priceNow?: () => number;
  /** 与 rows 对齐：匹配到的现有库存条目移动均价；非 0 时不导入立创价格。 */
  existingUnitCosts?: number[];
  timeoutMs?: number;
  failureLimit?: number;
};

function safeHttpUrl(value: unknown): string {
  const s = cleanLine(value).replace(/^[<"']+|[>"']+$/g, '');
  if (!s) return '';
  return /^https?:\/\//i.test(s) ? s.slice(0, 1000) : '';
}

function cleanParams(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== 'object') return out;
  let count = 0;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = cleanLine(k).slice(0, 60);
    const val = cleanLine(v).slice(0, 240);
    if (key && val) out[key] = val;
    if (++count >= 60) break;
  }
  return out;
}

function hasLcscPrice(product: LcscProduct | null | undefined): boolean {
  if (!product) return false;
  return (
    (Array.isArray(product.priceTiers) && product.priceTiers.length > 0) ||
    (Number.isFinite(product.price) && product.price > 0)
  );
}

function isRateLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const status = (error as { status?: unknown } | null)?.status;
  return (
    status === 429 ||
    /HTTP\s*(418|429)\b/i.test(message) ||
    /请求过于频繁|接口限流/.test(message)
  );
}

/** 从立创商品详情提取可落库的标准化资料。 */
export function lcscEnrichmentOf(product: LcscProduct): LcscEnrichment {
  const code = normCode(product.lcscCode);
  return {
    lcscCode: code,
    imageUrl: safeHttpUrl(product.imageUrl),
    params: cleanParams(product.params),
    category: lcscCategoryOf(product),
    brand: cleanLine(product.brand).slice(0, 80),
    pkg: cleanLine(product.pkg).slice(0, 80),
    description: cleanText(product.description).slice(0, 500),
    datasheetUrl: safeHttpUrl(product.datasheetUrl),
    productUrl: safeHttpUrl(product.productUrl),
    supplier: cleanLine(product.supplier) || (code ? '立创商城' : '')
  };
}

/**
 * 把立创资料合并到入库输入 / 导入行 / 草稿行。
 * - 主图：以立创主图为准；立创未返回主图时保留原值。
 * - 参数：立创参数补全缺项，已有参数优先（保留手工维护的值）。
 * - 分类：合并规则与仓储一致，立创细分类目可替换旧版粗分类。
 * - 品牌 / 封装 / 描述 / 链接：只补空值，不覆盖已有内容。
 */
export function applyLcscMetadata<T extends LcscMetadataTarget>(target: T, product: LcscProduct): T {
  const meta = lcscEnrichmentOf(product);
  const existingParams = cleanParams(target.params);
  const existingCategory = normalizeCategory(target.category);
  return {
    ...target,
    lcscCode: normCode(target.lcscCode) || meta.lcscCode,
    imageUrl: meta.imageUrl || safeHttpUrl(target.imageUrl),
    params: { ...meta.params, ...existingParams },
    category: mergeCategory(existingCategory, meta.category) || existingCategory,
    brand: cleanLine(target.brand) || meta.brand,
    pkg: cleanLine(target.pkg) || meta.pkg,
    description: cleanText(target.description) || meta.description,
    datasheetUrl: safeHttpUrl(target.datasheetUrl) || meta.datasheetUrl,
    productUrl: safeHttpUrl(target.productUrl) || meta.productUrl,
    supplier: cleanLine(target.supplier) || meta.supplier
  } as T;
}

/**
 * 主图 / 参数补全的默认查询：优先使用商品页链接对应的移动端详情接口，
 * 其次按编号查询移动端详情；仅在详情接口不可用时回退到搜索接口。
 * 搜索接口对批量查询有严格限流，因此仅作为兜底。
 */
export async function lookupLcscEnrichmentProduct(target: {
  lcscCode?: string;
  productUrl?: string;
}): Promise<LcscProduct | null> {
  const code = normCode(target.lcscCode);
  const itemId = lcscItemIdFromUrl(target.productUrl || '');
  let lastError: unknown = null;
  if (itemId) {
    try {
      const item = await lookupLcscItem(itemId);
      if (item) return item;
    } catch (err) {
      lastError = err;
    }
  }
  if (code) {
    try {
      const detail = await lookupLcscDetail(code);
      if (detail) return detail;
    } catch {
      // 详情接口失败后由搜索接口兜底；搜索无论返回还是抛错都不会再使用详情错误。
    }
    try {
      return await lookupLcsc(code);
    } catch (err) {
      lastError = err;
    }
  }
  if (lastError) throw lastError;
  return null;
}

/**
 * 按立创编号去重并批量拉取搜索接口商品信息。
 * 主图 / 参数批量补全优先使用 lookupLcscEnrichmentProduct；该函数保留给
 * 需要搜索接口阶梯价的场景与兼容旧调用。
 */
export async function lookupLcscBatch(
  codes: Iterable<string | null | undefined>,
  options: LcscBatchOptions = {}
): Promise<LcscBatchLookupResult> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of codes) {
    const code = normCode(raw);
    if (code && !seen.has(code)) {
      seen.add(code);
      unique.push(code);
    }
  }
  const total = unique.length;
  const products = new Map<string, LcscProduct>();
  const notFound: string[] = [];
  const failed: string[] = [];
  if (total === 0) return { products, notFound, failed, total };

  const concurrency = Math.min(8, Math.max(1, Math.floor(options.concurrency ?? 6)));
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 12_000;
  const lookup: LcscLookup = options.lookup ?? ((code) => lookupLcsc(code, { timeoutMs }));
  const failureLimit =
    options.failureLimit !== undefined ? Math.max(1, Math.floor(options.failureLimit)) : 5;
  let nextIndex = 0;
  let done = 0;
  let consecutiveFailures = 0;
  let circuitOpen = false;
  const report = () => options.onProgress?.(done, total);

  const worker = async () => {
    while (!circuitOpen) {
      const index = nextIndex++;
      if (index >= total) return;
      const code = unique[index];
      try {
        const product = await lookup(code);
        if (product) {
          products.set(code, product);
        } else {
          notFound.push(code);
        }
        consecutiveFailures = 0;
      } catch {
        failed.push(code);
        consecutiveFailures += 1;
        if (consecutiveFailures >= failureLimit) circuitOpen = true;
      } finally {
        done += 1;
        report();
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()));
  const remaining = unique.slice(Math.min(nextIndex, total));
  if (remaining.length > 0) {
    failed.push(...remaining);
    done += remaining.length;
    report();
  }
  return { products, notFound, failed, total };
}

type MetadataTask = {
  key: string;
  target: { lcscCode: string; productUrl: string };
};

async function lookupMetadataTasks(
  tasks: MetadataTask[],
  lookupDetail: LcscDetailLookup,
  options: {
    concurrency: number;
    onProgress?: (done: number, total: number) => void;
    failureLimit: number;
    shouldStop?: () => boolean;
  }
): Promise<{
  products: Map<string, LcscProduct>;
  notFound: Set<string>;
  failed: Set<string>;
  total: number;
}> {
  const products = new Map<string, LcscProduct>();
  const notFound = new Set<string>();
  const failed = new Set<string>();
  const total = tasks.length;
  if (total === 0) return { products, notFound, failed, total };
  const concurrency = Math.min(8, Math.max(1, Math.floor(options.concurrency)));
  let nextIndex = 0;
  let done = 0;
  let consecutiveFailures = 0;
  let circuitOpen = false;
  const report = () => options.onProgress?.(done, total);

  const worker = async () => {
    while (!circuitOpen && !options.shouldStop?.()) {
      const index = nextIndex++;
      if (index >= total) return;
      const task = tasks[index];
      try {
        const product = await lookupDetail(task.target);
        if (product) {
          products.set(task.key, product);
        } else {
          notFound.add(task.key);
        }
        consecutiveFailures = 0;
      } catch {
        failed.add(task.key);
        consecutiveFailures += 1;
        if (consecutiveFailures >= options.failureLimit) circuitOpen = true;
      } finally {
        done += 1;
        report();
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()));
  const remaining = tasks.slice(Math.min(nextIndex, total));
  if (remaining.length > 0) {
    for (const task of remaining) failed.add(task.key);
    done += remaining.length;
    report();
  }
  return { products, notFound, failed, total };
}

/**
 * 批量获取主图 / 参数资料，返回与输入一一对应的结果。
 * 默认优先使用移动端商品详情接口，搜索接口仅作为兜底。
 */
export async function lookupLcscMetadata(
  targets: Array<{ lcscCode?: string; productUrl?: string }>,
  options: {
    lookup?: LcscLookup;
    detailLookup?: LcscDetailLookup;
    concurrency?: number;
    onProgress?: (done: number, total: number) => void;
    failureLimit?: number;
    shouldStop?: () => boolean;
  } = {}
): Promise<{
  products: Array<LcscProduct | null>;
  total: number;
  found: number;
  notFound: number;
  failed: number;
}> {
  const legacyLookup = options.lookup;
  const detailLookup: LcscDetailLookup =
    options.detailLookup ??
    (legacyLookup
      ? (target) => {
          const code = normCode(target.lcscCode);
          return code ? legacyLookup(code) : Promise.resolve(null);
        }
      : lookupLcscEnrichmentProduct);
  const keys = targets.map((target) => {
    const code = normCode(target.lcscCode);
    if (code) return `code:${code}`;
    const itemId = lcscItemIdFromUrl(target.productUrl || '');
    return itemId ? `item:${itemId}` : '';
  });
  const taskMap = new Map<string, MetadataTask>();
  targets.forEach((target, index) => {
    const key = keys[index];
    if (key && !taskMap.has(key)) {
      taskMap.set(key, {
        key,
        target: { lcscCode: normCode(target.lcscCode), productUrl: target.productUrl || '' }
      });
    }
  });
  const metadata = await lookupMetadataTasks(Array.from(taskMap.values()), detailLookup, {
    concurrency: options.concurrency ?? 6,
    onProgress: options.onProgress,
    failureLimit: options.failureLimit ?? 8,
    shouldStop: options.shouldStop
  });
  return {
    products: keys.map((key) => (key ? metadata.products.get(key) ?? null : null)),
    total: metadata.total,
    found: metadata.products.size,
    notFound: metadata.notFound.size,
    failed: metadata.failed.size
  };
}

/**
 * 批量查询立创搜索接口以获取人民币阶梯价。
 *
 * 立创搜索接口在突发约 20 个编号后会返回 HTTP 418 限流（约 1 分钟后恢复）。
 * 此函数与主图/参数补全解耦：遇到限流时共享冷却等待，到时间自动重试当前编号；
 * 用户可主动跳过，持续限流超过阈值也会停止，避免无限等待。
 */
export async function lookupLcscPrices(
  codes: Iterable<string | null | undefined>,
  options: LcscPriceLookupOptions = {}
): Promise<LcscPriceLookupResult> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of codes) {
    const code = normCode(raw);
    if (code && !seen.has(code)) {
      seen.add(code);
      unique.push(code);
    }
  }
  const total = unique.length;
  const products = new Map<string, LcscProduct>();
  const notFound: string[] = [];
  const failed: string[] = [];
  if (total === 0) return { products, notFound, failed, total, stopped: false };

  const lookup = options.lookup ?? lookupLcscPrice;
  const concurrency = Math.min(8, Math.max(1, Math.floor(options.concurrency ?? 4)));
  const cooldownMs = Math.max(0, options.cooldownMs ?? 55_000);
  const maxBlockedRounds = Math.max(1, Math.floor(options.maxBlockedRounds ?? 8));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const now = options.now ?? Date.now;
  let nextIndex = 0;
  let done = 0;
  let stopped = false;
  let aborted = false;
  let blockedRounds = 0;
  let cooldownUntil = 0;
  let lastWaitNotifiedAt = -Infinity;
  const report = () => options.onProgress?.(done, total);

  const waitForCooldown = async (): Promise<boolean> => {
    for (;;) {
      if (aborted || options.shouldStop?.()) return false;
      const remaining = cooldownUntil - now();
      if (remaining <= 0) return true;
      await sleep(Math.min(remaining, 250));
    }
  };

  const lookupOne = async (
    code: string
  ): Promise<{ product?: LcscProduct | null; stopped?: boolean; error?: unknown }> => {
    for (;;) {
      if (options.shouldStop?.()) return { stopped: true };
      if (!(await waitForCooldown())) return { stopped: true };
      try {
        const product = await lookup(code);
        blockedRounds = 0;
        return { product };
      } catch (error) {
        if (!isRateLimitError(error)) return { error };
        const current = now();
        // 并发请求可能在同一轮冷却中同时收到 418：每轮冷却只计数一次，避免 4 路并发把阈值放大 4 倍。
        if (current >= cooldownUntil) {
          blockedRounds += 1;
          if (blockedRounds > maxBlockedRounds) {
            aborted = true;
            stopped = true;
            return { error, stopped: true };
          }
          cooldownUntil = current + cooldownMs;
          if (current - lastWaitNotifiedAt > 1000) {
            lastWaitNotifiedAt = current;
            options.onWait?.({
              waitMs: Math.max(0, cooldownUntil - current),
              done,
              total
            });
          }
        }
      }
    }
  };

  const worker = async () => {
    while (!stopped && !aborted && !options.shouldStop?.() && nextIndex < total) {
      const code = unique[nextIndex++];
      const res = await lookupOne(code);
      if (res.stopped) {
        stopped = true;
        if (!failed.includes(code)) failed.push(code);
        done += 1;
        report();
        return;
      }
      if (res.product) {
        products.set(code, res.product);
      } else if (res.product === null) {
        notFound.push(code);
      } else {
        failed.push(code);
      }
      done += 1;
      report();
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()));
  const remaining = unique.slice(Math.min(nextIndex, total));
  if (remaining.length > 0) {
    if (options.shouldStop?.()) stopped = true;
    failed.push(...remaining);
    done += remaining.length;
    report();
  }
  return { products, notFound, failed, total, stopped };
}

/**
 * 为库存导入行补全立创主图、参数、类目等资料；可选按导入数量匹配阶梯价写入 unitCost。
 * 未查到或查询失败的行保持原数据，保证整批导入不中断。
 */
export async function enrichInventoryRows(
  rows: ParsedInventoryRow[],
  options: InventoryEnrichmentOptions = {}
): Promise<{ rows: ParsedInventoryRow[]; stats: InventoryEnrichmentStats }> {
  const importPrice = Boolean(options.importPrice);
  const legacyLookup = options.lookup;
  const metadata = await lookupLcscMetadata(
    rows.map((row) => ({ lcscCode: row.lcscCode, productUrl: row.productUrl || '' })),
    {
      lookup: options.lookup,
      detailLookup: options.detailLookup,
      concurrency: options.concurrency ?? 6,
      onProgress: options.onProgress,
      failureLimit: options.failureLimit ?? 8
    }
  );
  const productsByRow = metadata.products;
  let enriched: ParsedInventoryRow[] = rows.map((row, index) => {
    const product = productsByRow[index];
    return product ? applyLcscMetadata(row, product) : row;
  });
  const enrichedRows = productsByRow.filter(Boolean).length;
  let priceRows = 0;
  let priceMissingRows = 0;

  if (importPrice) {
    const priceLookup = options.priceLookup ?? legacyLookup ?? lookupLcscPrice;
    const codesNeedingPrice: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < rows.length; i += 1) {
      const product = productsByRow[i];
      if (!product || hasLcscPrice(product)) continue;
      const existingCost = options.existingUnitCosts?.[i] ?? 0;
      // 已有非 0 单价（导入行原价或匹配到的现有库存成本）不导入立创价格。
      if (rows[i].unitCost > 0 || existingCost > 0) continue;
      const code = normCode(product.lcscCode) || normCode(rows[i].lcscCode);
      if (code && !seen.has(code)) {
        seen.add(code);
        codesNeedingPrice.push(code);
      }
    }
    let priceProducts = new Map<string, LcscProduct>();
    if (codesNeedingPrice.length > 0) {
      options.onPriceProgress?.(0, codesNeedingPrice.length);
      const priceResult = await lookupLcscPrices(codesNeedingPrice, {
        lookup: priceLookup,
        concurrency: options.priceConcurrency ?? 4,
        onProgress: options.onPriceProgress,
        cooldownMs: options.priceCooldownMs,
        maxBlockedRounds: options.priceMaxBlockedRounds,
        shouldStop: options.shouldStopPrice,
        onWait: options.onPriceWait,
        sleep: options.priceSleep,
        now: options.priceNow
      });
      priceProducts = priceResult.products;
    }
    enriched = enriched.map((row, index) => {
      const identifier = Boolean(normCode(row.lcscCode)) || Boolean(lcscItemIdFromUrl(row.productUrl || ''));
      if (!identifier) return row;
      const existingCost = options.existingUnitCosts?.[index] ?? 0;
      if (row.unitCost > 0 || existingCost > 0) {
        priceMissingRows += 1;
        return row;
      }
      const metaProduct = productsByRow[index];
      const directPrice = metaProduct && hasLcscPrice(metaProduct) ? metaProduct : null;
      const code = normCode(metaProduct?.lcscCode) || normCode(row.lcscCode);
      const priceProduct = directPrice ?? (code ? priceProducts.get(code) ?? null : null);
      if (priceProduct) {
        const price = priceForQuantity(priceProduct, Math.max(1, row.qty));
        if (Number.isFinite(price) && price > 0) {
          priceRows += 1;
          return { ...row, unitCost: roundCost(price) };
        }
      }
      priceMissingRows += 1;
      return row;
    });
  }

  return {
    rows: enriched,
    stats: {
      priceRequested: importPrice,
      requestedCodes: metadata.total,
      foundCodes: metadata.found,
      notFoundCodes: metadata.notFound,
      failedCodes: metadata.failed,
      enrichedRows,
      priceRows,
      priceMissingRows
    }
  };
}
