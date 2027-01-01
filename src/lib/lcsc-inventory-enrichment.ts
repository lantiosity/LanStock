import type { Item } from '@/types';
import type {
  CostBasisUpdate,
  InventoryRepository,
  MetadataBatchPatch,
  MetadataBatchUpdate
} from '@/db/repository';
import { isLegacyCoarseCategory } from './category';
import { lcscItemIdFromUrl, lookupLcscPrice, priceForQuantity } from './lcsc';
import {
  applyLcscMetadata,
  lookupLcscEnrichmentProduct,
  lookupLcscMetadata,
  lookupLcscPrices,
  type LcscDetailLookup,
  type LcscLookup
} from './lcsc-enrichment';
import { normCode, roundCost } from './normalize';
import { stableStringify } from './sync/merge';

export type InventoryLcscEnrichmentProgress = {
  phase: 'metadata' | 'price';
  /** 当前阶段的去重编号进度 */
  done: number;
  total: number;
  metadataDone: number;
  metadataTotal: number;
  priceDone: number;
  priceTotal: number;
  waitSeconds?: number;
};

export type InventoryLcscEnrichmentResult = {
  metadataCandidates: number;
  metadataUpdated: number;
  metadataMissing: number;
  priceCandidates: number;
  priceUpdated: number;
  priceMissing: number;
  priceSkippedExisting: number;
  stopped: boolean;
  /**
   * 本次调用中真正已尝试处理（资料查询与价格查询等所有适用阶段都已被执行）的条目 ID。
   * 被 shouldStop 中断而未轮到的条目不会出现在这里，调用方应保留它们以便稍后重试。
   */
  attemptedItemIds: string[];
};

export type InventoryLcscEnrichmentOptions = {
  repository: Pick<InventoryRepository, 'updateItemMetadataBatch' | 'applyCostBasisUpdates'>;
  items: Item[];
  /** 是否为库存单价为 0 的条目尝试导入立创阶梯价；默认 false。 */
  importPrice?: boolean;
  actor?: string;
  concurrency?: number;
  shouldStop?: () => boolean;
  onProgress?: (progress: InventoryLcscEnrichmentProgress) => void;
  detailLookup?: LcscDetailLookup;
  priceLookup?: LcscLookup;
  priceConcurrency?: number;
  priceCooldownMs?: number;
  priceMaxBlockedRounds?: number;
  priceSleep?: (ms: number) => Promise<void>;
  priceNow?: () => number;
  priceNote?: string;
};

export type LcscEnrichmentSummary = {
  codeItems: number;
  toComplete: number;
  zeroPrice: number;
  nonzeroPrice: number;
};

function isEnrichableItem(item: Item): boolean {
  return !item.deletedAt && !item.isDemo && normCode(item.lcscCode) !== '';
}

/** 列出物料当前缺失的立创资料字段。 */
export function missingLcscFields(
  item: Pick<
    Item,
    | 'imageUrl'
    | 'params'
    | 'category'
    | 'brand'
    | 'pkg'
    | 'description'
    | 'datasheetUrl'
    | 'productUrl'
    | 'supplier'
  >
): string[] {
  const missing: string[] = [];
  if (!item.imageUrl?.trim()) missing.push('主图');
  if (!item.params || Object.keys(item.params).length === 0) missing.push('参数');
  if (!item.category?.trim() || isLegacyCoarseCategory(item.category)) missing.push('分类');
  if (!item.brand?.trim()) missing.push('品牌');
  if (!item.pkg?.trim()) missing.push('封装');
  if (!item.description?.trim()) missing.push('描述');
  if (!item.datasheetUrl?.trim()) missing.push('数据手册');
  if (!item.productUrl?.trim()) missing.push('商品链接');
  if (!item.supplier?.trim()) missing.push('供应商');
  return missing;
}

/** 找到需要补全立创资料的库存条目（跳过归档、演示数据与无有效 C 编号的条目）。 */
export function findLcscEnrichmentCandidates(items: Item[]): Item[] {
  return items.filter((item) => isEnrichableItem(item) && missingLcscFields(item).length > 0);
}

/** 主动补全确认框 / 后台任务所需的数量统计。 */
export function summarizeLcscEnrichment(items: Item[]): LcscEnrichmentSummary {
  const codeItems = items.filter(isEnrichableItem);
  let zeroPrice = 0;
  let nonzeroPrice = 0;
  for (const item of codeItems) {
    if (item.unitCost === 0) zeroPrice += 1;
    else nonzeroPrice += 1;
  }
  return {
    codeItems: codeItems.length,
    toComplete: codeItems.filter((item) => missingLcscFields(item).length > 0).length,
    zeroPrice,
    nonzeroPrice
  };
}

function metadataPatchFor(item: Item, product: Parameters<typeof applyLcscMetadata>[1]): MetadataBatchPatch {
  const merged = applyLcscMetadata(item, product);
  const patch: MetadataBatchPatch = {};
  if (merged.imageUrl && merged.imageUrl !== item.imageUrl) patch.imageUrl = merged.imageUrl;
  if (stableStringify(merged.params) !== stableStringify(item.params)) patch.params = merged.params;
  if (merged.category && merged.category !== item.category) patch.category = merged.category;
  if (merged.brand && merged.brand !== item.brand) patch.brand = merged.brand;
  if (merged.pkg && merged.pkg !== item.pkg) patch.pkg = merged.pkg;
  if (merged.description && merged.description !== item.description) patch.description = merged.description;
  if (merged.datasheetUrl && merged.datasheetUrl !== item.datasheetUrl) patch.datasheetUrl = merged.datasheetUrl;
  if (merged.productUrl && merged.productUrl !== item.productUrl) patch.productUrl = merged.productUrl;
  if (merged.supplier && merged.supplier !== item.supplier) patch.supplier = merged.supplier;
  return patch;
}

function metadataBaseFor(item: Item): Partial<MetadataBatchPatch> {
  return {
    imageUrl: item.imageUrl,
    params: item.params,
    category: item.category,
    brand: item.brand,
    pkg: item.pkg,
    description: item.description,
    datasheetUrl: item.datasheetUrl,
    productUrl: item.productUrl,
    supplier: item.supplier,
    notes: item.notes
  };
}

/**
 * 后台 / 主动补全库存物料的立创信息（主图、参数、类目、品牌、封装、描述、链接）。
 * 仅在开启 importPrice 时，为原本库存单价为 0 的条目按当前库存数量匹配立创阶梯价；
 * 已有非 0 单价（包括查询期间被修改为非 0）的条目绝不导入或覆盖价格。
 * 成本变化以零数量调整流水记录，不用库存操作修改既有成本，且可通过流水撤销。
 */
export async function enrichInventoryLcscInfo(
  options: InventoryLcscEnrichmentOptions
): Promise<InventoryLcscEnrichmentResult> {
  const { repository, items } = options;
  const codeItems = items.filter(isEnrichableItem);
  const metadataCandidates = codeItems.filter((item) => missingLcscFields(item).length > 0);
  const uniqueMetadataCodes = new Set(metadataCandidates.map((item) => normCode(item.lcscCode))).size;
  const priceCandidates = options.importPrice ? codeItems.filter((item) => item.unitCost === 0) : [];
  const priceSkippedExisting = options.importPrice
    ? codeItems.filter((item) => item.unitCost !== 0).length
    : 0;
  let metadataDone = 0;
  let metadataTotal = uniqueMetadataCodes;
  let priceDone = 0;
  let priceTotal = 0;
  let metadataUpdated = 0;
  let metadataMissing = 0;
  let priceUpdated = 0;
  let priceMissing = 0;
  /** 价格阶段限流冷却截止时间，确保并发编号的进度回调不会覆盖等待提示。 */
  let waitUntil = 0;
  const priceNow = options.priceNow ?? (() => Date.now());
  let stopped = Boolean(options.shouldStop?.());
  /**
   * 记录真正发起的查询（而不是简单按“调用未 stopped”推断），
   * 这样在并发查询中途被 shouldStop 打断时，也能准确区分已处理与未轮到的条目。
   */
  const attemptedMetadataKeys = new Set<string>();
  const attemptedPriceCodes = new Set<string>();
  const baseDetailLookup: LcscDetailLookup = options.detailLookup ?? lookupLcscEnrichmentProduct;
  const trackedDetailLookup: LcscDetailLookup = async (target) => {
    const code = normCode(target.lcscCode);
    const key = code
      ? `code:${code}`
      : lcscItemIdFromUrl(target.productUrl || '')
        ? `item:${lcscItemIdFromUrl(target.productUrl || '')}`
        : '';
    const result = await baseDetailLookup(target);
    // 仅在请求真正返回后记录，等待中被抢占/未完成的条目不标记为已尝试。
    if (key) attemptedMetadataKeys.add(key);
    return result;
  };
  const basePriceLookup: LcscLookup = options.priceLookup ?? lookupLcscPrice;
  const trackedPriceLookup: LcscLookup = async (code) => {
    const normalized = normCode(code);
    const result = await basePriceLookup(code);
    if (normalized) attemptedPriceCodes.add(normalized);
    return result;
  };

  const emit = (phase: 'metadata' | 'price', waitSeconds?: number) => {
    options.onProgress?.({
      phase,
      done: phase === 'metadata' ? metadataDone : priceDone,
      total: phase === 'metadata' ? metadataTotal : priceTotal,
      metadataDone,
      metadataTotal,
      priceDone,
      priceTotal,
      ...(waitSeconds !== undefined ? { waitSeconds } : {})
    });
  };

  const shouldStop = (): boolean => Boolean(options.shouldStop?.());

  if (metadataCandidates.length > 0) {
    emit('metadata');
    if (shouldStop()) {
      stopped = true;
      metadataMissing = metadataCandidates.length;
    } else {
      const fetched = await lookupLcscMetadata(
        metadataCandidates.map((item) => ({ lcscCode: item.lcscCode, productUrl: item.productUrl })),
        {
          detailLookup: trackedDetailLookup,
          concurrency: options.concurrency ?? 6,
          shouldStop,
          onProgress: (done, total) => {
            metadataDone = done;
            metadataTotal = total;
            emit('metadata');
          }
        }
      );
      metadataTotal = fetched.total || metadataTotal;
      metadataMissing = metadataCandidates.filter((_, index) => !fetched.products[index]).length;
      const updates: MetadataBatchUpdate[] = [];
      metadataCandidates.forEach((item, index) => {
        const product = fetched.products[index];
        if (!product) return;
        const patch = metadataPatchFor(item, product);
        if (Object.keys(patch).length > 0) {
          updates.push({
            itemId: item.id,
            patch,
            expectedLcscCode: item.lcscCode,
            base: metadataBaseFor(item)
          });
        }
      });
      if (updates.length > 0) {
        const res = await repository.updateItemMetadataBatch(updates);
        metadataUpdated = res.updated;
      }
      if (shouldStop()) stopped = true;
    }
  }

  if (options.importPrice && priceCandidates.length > 0 && !stopped) {
    const itemsByCode = new Map<string, Item[]>();
    for (const item of priceCandidates) {
      const code = normCode(item.lcscCode);
      const list = itemsByCode.get(code);
      if (list) list.push(item);
      else itemsByCode.set(code, [item]);
    }
    const codes = Array.from(itemsByCode.keys());
    priceTotal = codes.length;
    priceDone = 0;
    emit('price');
    const priceResult = await lookupLcscPrices(codes, {
      lookup: trackedPriceLookup,
      concurrency: options.priceConcurrency ?? 4,
      shouldStop,
      cooldownMs: options.priceCooldownMs,
      maxBlockedRounds: options.priceMaxBlockedRounds,
      sleep: options.priceSleep,
      now: options.priceNow,
      onProgress: (done, total) => {
        priceDone = done;
        priceTotal = total;
        const remaining = waitUntil - priceNow();
        emit('price', remaining > 0 ? Math.max(1, Math.ceil(remaining / 1000)) : undefined);
      },
      onWait: (info) => {
        waitUntil = priceNow() + info.waitMs;
        emit('price', Math.max(1, Math.ceil(info.waitMs / 1000)));
      }
    });
    if (priceResult.products.size > 0) {
      const updates: CostBasisUpdate[] = [];
      for (const [code, codeItemsList] of itemsByCode) {
        const product = priceResult.products.get(code);
        if (!product) {
          priceMissing += codeItemsList.length;
          continue;
        }
        for (const item of codeItemsList) {
          const price = priceForQuantity(product, Math.max(1, Math.floor(item.stock)));
          if (Number.isFinite(price) && price > 0) {
            updates.push({
              itemId: item.id,
              unitCost: roundCost(price),
              expectedLcscCode: item.lcscCode,
              pricing: { price: product.price, priceTiers: product.priceTiers }
            });
          } else {
            priceMissing += 1;
          }
        }
      }
      if (updates.length > 0) {
        const res = await repository.applyCostBasisUpdates(updates, {
          actor: options.actor || '我',
          note: options.priceNote || '立创信息补全 · 仅补全零价格条目'
        });
        priceUpdated = res.updated;
        priceMissing += res.skipped;
      }
    } else {
      priceMissing += priceCandidates.length;
    }
    if (priceResult.stopped || shouldStop()) stopped = true;
  }

  const attemptedItemIds: string[] = [];
  for (const item of codeItems) {
    const code = normCode(item.lcscCode);
    const needsMetadata = missingLcscFields(item).length > 0;
    const needsPrice = Boolean(options.importPrice) && item.unitCost === 0;
    if (!needsMetadata && !needsPrice) continue;
    let attempted = true;
    if (needsMetadata) attempted = attempted && attemptedMetadataKeys.has(`code:${code}`);
    if (needsPrice) attempted = attempted && attemptedPriceCodes.has(code);
    if (attempted) attemptedItemIds.push(item.id);
  }

  return {
    metadataCandidates: metadataCandidates.length,
    metadataUpdated,
    metadataMissing,
    priceCandidates: priceCandidates.length,
    priceUpdated,
    priceMissing,
    priceSkippedExisting,
    stopped,
    attemptedItemIds
  };
}
