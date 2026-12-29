import type { ApiErrorBody, LcscProduct, LcscProductResponse, LcscSearchResponse } from '@shared/contracts';
import { inferCategory } from './normalize';
import { normalizeCategory } from './category';

export class LcscClientError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = 'LcscClientError';
    this.code = code;
    this.status = status;
  }
}

async function getJson<T>(url: string, timeoutMs: number): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const aborted = err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new LcscClientError(
      aborted ? 'LCSC_TIMEOUT' : 'LCSC_NETWORK',
      aborted ? '立创查询超时，请稍后重试' : '无法连接 LanStock 本地服务或立创数据源，请检查网络后重试；Web / 桌面版请确认服务已启动。',
      0
    );
  }
  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    // ignore
  }
  if (!res.ok) {
    const apiErr = (payload as ApiErrorBody | null)?.error;
    throw new LcscClientError(apiErr?.code || 'LCSC_UPSTREAM', apiErr?.message || `立创查询失败（HTTP ${res.status}）`, res.status);
  }
  return payload as T;
}

/** 搜索立创商城（由本地服务端代理并解析公开搜索页，带 5 分钟缓存）。 */
export async function searchLcsc(keyword: string, page = 1): Promise<LcscSearchResponse> {
  const q = keyword.trim();
  if (!q) throw new LcscClientError('BAD_REQUEST', '请输入型号、立创编号或关键词', 400);
  const params = new URLSearchParams({ q, page: String(Math.max(1, Math.floor(page))) });
  const res = await getJson<LcscSearchResponse>(`/api/lcsc/search?${params.toString()}`, 25_000);
  if (!res || !Array.isArray(res.items)) throw new LcscClientError('LCSC_UPSTREAM', '立创搜索返回了无法识别的数据格式', 502);
  return res;
}

/** 精确查询立创编号，未找到返回 null。 */
export async function lookupLcsc(
  code: string,
  options: { timeoutMs?: number } = {}
): Promise<LcscProduct | null> {
  const clean = code.trim().toUpperCase();
  if (!/^C\d{3,}$/.test(clean)) return null;
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 25_000;
  const res = await getJson<LcscProductResponse>(`/api/lcsc/product/${encodeURIComponent(clean)}`, timeoutMs);
  return res.item ?? null;
}

/**
 * 快速查询立创人民币阶梯价：走 query/product 专用价格接口（按“个”换算数量档位）。
 * 未找到返回 null；接口异常时由服务端回退旧搜索接口，客户端继续处理限流冷却。
 */
export async function lookupLcscPrice(
  code: string,
  options: { timeoutMs?: number } = {}
): Promise<LcscProduct | null> {
  const clean = code.trim().toUpperCase();
  if (!/^C\d{3,}$/.test(clean)) return null;
  return lookupLcscMetadataPath(
    `/api/lcsc/price/${encodeURIComponent(clean)}`,
    options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 15_000
  );
}

/** 从立创商品链接中提取 item.szlcsc.com 的数字商品 ID。 */
export function lcscItemIdFromUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.hostname !== 'item.szlcsc.com') return '';
    const match = /^\/(\d{1,20})\.html$/.exec(url.pathname);
    return match?.[1] ?? '';
  } catch {
    return '';
  }
}

async function lookupLcscMetadataPath(
  path: string,
  timeoutMs: number
): Promise<LcscProduct | null> {
  try {
    const res = await getJson<LcscProductResponse>(path, timeoutMs);
    return res.item ?? null;
  } catch (err) {
    // 查无此编号/商品时返回 null，交由调用方决定是否回退到其他数据源。
    if (err instanceof LcscClientError && err.status === 404) return null;
    throw err;
  }
}

/**
 * 通过移动端商品详情接口获取主图与完整规格参数（不含人民币阶梯价）。
 * 比搜索接口更适合批量补全，且不受搜索接口突发限流影响。
 */
export async function lookupLcscDetail(
  code: string,
  options: { timeoutMs?: number } = {}
): Promise<LcscProduct | null> {
  const clean = code.trim().toUpperCase();
  if (!/^C\d{3,}$/.test(clean)) return null;
  return lookupLcscMetadataPath(
    `/api/lcsc/detail/${encodeURIComponent(clean)}`,
    options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 15_000
  );
}

/** 按立创数字商品 ID 获取主图与完整规格参数。 */
export async function lookupLcscItem(
  id: string,
  options: { timeoutMs?: number } = {}
): Promise<LcscProduct | null> {
  const clean = id.trim();
  if (!/^\d{1,20}$/.test(clean)) return null;
  return lookupLcscMetadataPath(
    `/api/lcsc/item/${encodeURIComponent(clean)}`,
    options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 15_000
  );
}

/** 按数量匹配立创阶梯价（用于入库单价默认值）。 */
export function priceForQuantity(product: Pick<LcscProduct, 'price' | 'priceTiers'>, qty: number): number {
  const tiers = product.priceTiers ?? [];
  if (tiers.length === 0) return product.price || 0;
  let price = tiers[0].price;
  for (const tier of tiers) {
    if (qty >= tier.start) price = tier.price;
  }
  return price;
}

/**
 * 返回立创商城的原始类目名称（catalogName），作为元件分类标签。
 * 仅当上游缺少类目字段时，才根据描述 / 型号 / 封装回退到本地推断。
 */
export function lcscCategoryOf(product: Pick<LcscProduct, 'category' | 'description' | 'mpn' | 'pkg'>): string {
  const catalog = normalizeCategory(product.category);
  if (catalog) return catalog;
  return inferCategory({
    description: product.description,
    mpn: product.mpn,
    pkg: product.pkg
  });
}
