import type { InboundInput } from '@/types';
import type { ParsedInventoryRow } from '@/lib/parsers/inventory-import';
import type { RepositoryCore } from './core';
import { inboundInTransaction } from './stock';
import { stocktakeRows } from './stocktake';
import { upsertItemsMetadata, upsertItemsMetadataInTransaction } from './metadata-import';
import { parseIsoOrNow, safeNonNegInt } from './shared';
import type { ImportMode, ImportOptions, ImportSummary } from './types';

/* 表格导入编排：盘点、资料与合并入库/建档共用同一入口。 */
export async function importRows(core: RepositoryCore, rows: ParsedInventoryRow[], mode: ImportMode, opts: ImportOptions): Promise<ImportSummary> {
  if (mode === 'stocktake') {
    const res = await stocktakeRows(core, rows, opts);
    return {
      ...res,
      metadataOperation: null,
      skipped: res.skipped ?? 0,
      messages: res.messages ?? []
    };
  }
  if (mode === 'metadata') {
    const meta = await upsertItemsMetadata(core, rows, opts);
    const { operation: metadataOperation, ...counts } = meta;
    return {
      operation: null,
      metadataOperation: metadataOperation ?? null,
      ...counts,
      adjusted: 0,
      skipped: 0,
      messages: []
    };
  }
  const settings = await core.getSettings();
  const stockRows = rows.filter((r) => r.qty > 0);
  const metaRows = rows.filter((r) => r.qty === 0);
  if (stockRows.length === 0 && metaRows.length === 0) {
    return {
      operation: null,
      metadataOperation: null,
      created: 0,
      updated: 0,
      adjusted: 0,
      unchanged: 0,
      skipped: 0,
      messages: []
    };
  }
  const inputs: InboundInput[] = stockRows.map((r) => ({
    lcscCode: r.lcscCode,
    mpn: r.mpn || r.lcscCode,
    brand: r.brand,
    pkg: r.pkg,
    category: r.category,
    description: r.description,
    params: r.params,
    datasheetUrl: r.datasheetUrl,
    productUrl: r.productUrl,
    imageUrl: r.imageUrl,
    supplier: r.supplier,
    location: r.location,
    batch: r.batch,
    qty: r.qty,
    unitCost: r.unitCost,
    minStock: r.minStock > 0 ? r.minStock : safeNonNegInt(settings.defaultMinStock, 0),
    moq: r.moq,
    notes: r.notes
  }));
  // 合并模式：入库（qty>0）与建档/补全（qty===0）必须在同一个 Dexie 事务内完成，
  // 任一阶段失败时整体回滚，避免“已入库但档案/成本只写了一半”的部分写入。
  const result = await core.runExclusive(async () => {
    const clock = await core.loadClock();
    const { iso: nowIso, ms: nowMs } = parseIsoOrNow(opts.createdAt);
    return core.db.transaction('rw', core.db.items, core.db.movements, core.db.operations, core.db.meta, async () => {
      const summary: ImportSummary = {
        operation: null,
        metadataOperation: null,
        created: 0,
        updated: 0,
        adjusted: 0,
        unchanged: 0,
        skipped: 0,
        messages: []
      };
      if (stockRows.length > 0) {
        const res = await inboundInTransaction(core, clock, nowIso, nowMs, inputs, {
          method: 'import',
          actor: opts.actor,
          title: `数据导入 · 合并入库${opts.sourceFile ? ' · ' + opts.sourceFile : ''}`,
          ref: opts.sourceFile || '',
          note: opts.note || '从表格合并入库',
          sourceFile: opts.sourceFile,
          createdAt: opts.createdAt,
          isDemo: opts.isDemo
        });
        summary.operation = res.operation;
        summary.created = res.results.filter((r) => r.created).length;
        summary.updated = res.results.filter((r) => !r.created).length;
        summary.adjusted = res.results.length;
        summary.skipped += res.skipped.length;
        for (const s of res.skipped) summary.messages.push(s.message);
      }
      if (metaRows.length > 0) {
        const meta = await upsertItemsMetadataInTransaction(
          core,
          clock,
          nowIso,
          nowMs,
          metaRows,
          opts,
          settings.defaultMinStock
        );
        summary.created += meta.created;
        summary.updated += meta.updated;
        summary.unchanged += meta.unchanged;
        if (meta.operation) summary.metadataOperation = meta.operation;
      }
      return summary;
    });
  });
  if (result.created > 0 || result.updated > 0 || result.adjusted > 0) core.emitChange();
  return result;
}
