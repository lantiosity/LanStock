/**
 * 立创商城公开数据代理。
 *
 * 默认数据源（recommended）：
 *   搜索 / 完整资料：POST https://lceda.cn/api/eda/product/search
 *   表单参数 keyword / currPage / pageSize，返回库存、封装、规格书链接等；该接口突发约 20 次后限流。
 *   阶梯价快速通道：POST https://so.szlcsc.com/query/product
 *   返回 productVO（含人民币 productPriceList），批量并发查询快且目前未见同等限流；
 *   数量档位按包装单位计价口径，需要乘以 convesionRatio 换算为“个”。
 *   快速接口异常时价格查询会回退旧搜索接口。
 *
 * 兼容数据源（upstream: 'html'）：
 *   GET https://so.szlcsc.com/global.html?k={query}&page={page}
 *   页面内嵌 `<script id="__NEXT_DATA__">`，搜索页偶尔会 302 到登录中心；
 *   因此仅保留解析器与显式回退能力，默认不再使用。
 */
import type { LcscPriceTier, LcscProduct, LcscSearchResponse } from '../shared/contracts';

export const LCSC_SEARCH_URL = 'https://so.szlcsc.com/global.html';
export const LCEDA_SEARCH_URL = 'https://lceda.cn/api/eda/product/search';
export const LCSC_QUERY_PRODUCT_URL = 'https://so.szlcsc.com/query/product';
/** 规格书等附件的基址：上游返回的相对路径（/upload/public/pdf/...）以此拼接 */
export const LCSC_ATTACHMENT_BASE_URL = 'https://atta.szlcsc.com';
export const LCSC_SUPPLIER = '立创商城';

export const LCSC_CACHE_TTL_MS = 5 * 60 * 1000;
export const LCSC_CACHE_MAX_ENTRIES = 100;
/** 快速价格接口（query/product）缓存时长与容量，避免重复导入与后台补价重复回源。 */
export const LCSC_PRICE_CACHE_TTL_MS = 5 * 60 * 1000;
export const LCSC_PRICE_CACHE_MAX_ENTRIES = 1000;
export const LCSC_FETCH_TIMEOUT_MS = 15_000;
/** 商品详情（主图、参数等）变化较少，单独使用更长缓存。 */
export const LCSC_DETAIL_CACHE_TTL_MS = 30 * 60 * 1000;
export const LCSC_DETAIL_CACHE_MAX_ENTRIES = 500;
export const LCSC_IMAGE_HOST = 'alimg.szlcsc.com';
export const LCSC_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
/** 同源主图代理允许的位图类型白名单；SVG 可携带脚本，必须显式拒绝。 */
export const LCSC_IMAGE_ALLOWED_CONTENT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif'
] as const;
export type LcscImageContentType = (typeof LCSC_IMAGE_ALLOWED_CONTENT_TYPES)[number];
const LCSC_IMAGE_ALLOWED_TYPE_SET: ReadonlySet<string> = new Set(LCSC_IMAGE_ALLOWED_CONTENT_TYPES);
/** 主图代理允许跟随的最大重定向跳数（逐跳校验目标协议与主机）。 */
export const LCSC_IMAGE_MAX_REDIRECTS = 5;
const LCSC_IMAGE_REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const MOBILE_DETAIL_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
export const LCSC_DEFAULT_PAGE_SIZE = 30;
export const LCSC_MIN_PAGE = 1;
export const LCSC_MAX_PAGE = 50;
export const LCSC_MAX_QUERY_LENGTH = 80;

const DESKTOP_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const LCSC_CODE_RE = /^C\d{3,}$/i;
const ITEM_URL_BASE = 'https://item.szlcsc.com';

export type LcscErrorCode = 'LCSC_UPSTREAM' | 'BAD_REQUEST';

/** 立创代理统一错误：status / code 供路由直接映射到 HTTP 响应。 */
export class LcscError extends Error {
  readonly status: number;
  readonly code: LcscErrorCode;

  constructor(status: number, code: LcscErrorCode, message: string) {
    super(message);
    this.name = 'LcscError';
    this.status = status;
    this.code = code;
  }
}

/** 仅依赖最小 fetch 形状，便于测试注入。 */
export type LcscFetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface LcscServiceOptions {
  fetchImpl?: LcscFetchLike;
  /** 上游数据源：默认 lceda 公开商品接口；设为 html 时使用 so.szlcsc.com 搜索页解析。 */
  upstream?: 'lceda' | 'html';
  /** 单次上游请求超时，默认 15s */
  timeoutMs?: number;
  /** 解析结果缓存时长，默认 5 分钟 */
  cacheTtlMs?: number;
  /** 缓存最大条数（超出时淘汰最久未使用的），默认 100 */
  cacheMaxEntries?: number;
  /** 时钟注入，默认 Date.now */
  now?: () => number;
}

export interface LcscService {
  searchLcsc(query: string, page?: number): Promise<LcscSearchResponse>;
  getLcscProduct(code: string): Promise<LcscProduct | null>;
  /** 通过立创移动端商品接口获取主图与完整规格参数（不包含可靠的人民币阶梯价）。 */
  getLcscDetail(code: string): Promise<LcscProduct | null>;
  /** 通过立创移动端商品接口按商品 ID 获取主图与完整规格参数。 */
  getLcscItem(id: string): Promise<LcscProduct | null>;
  /** 快速价格查询（query/product 优先，异常时回退搜索接口），返回按“个”换算的阶梯价。 */
  getLcscPrice(code: string): Promise<LcscProduct | null>;
  clearCache(): void;
}

export type LcedaUpstream = 'lceda' | 'html';

/** parseLcscSearchData 的结果：响应中除 fetchedAt / source 外的部分。 */
export type LcscSearchData = Pick<LcscSearchResponse, 'items' | 'page' | 'pageSize' | 'total' | 'totalPages'>;

/* ------------------------------ 基础工具 ------------------------------ */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** Number() + 有限性兜底（NaN / Infinity / 非数字 -> fallback）。 */
function num(value: unknown, fallback = 0): number {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function finiteOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function positiveIntegerOrNull(value: unknown): number | null {
  const n = finiteOrNull(value);
  return n !== null && n >= 1 && Number.isInteger(n) ? n : null;
}

function nonNegativeIntegerOrNull(value: unknown): number | null {
  const n = finiteOrNull(value);
  return n !== null && n >= 0 && Number.isInteger(n) ? n : null;
}

/* ------------------------------ HTML 清理 ------------------------------ */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  middot: '·',
  times: '×',
  divide: '÷',
  deg: '°',
  plusmn: '±',
  micro: 'µ',
  omega: 'Ω',
  Omega: 'Ω',
  copy: '©',
  reg: '®',
  trade: '™',
  yen: '¥',
  euro: '€',
  pound: '£',
  permil: '‰',
  laquo: '«',
  raquo: '»',
  bull: '•',
  sup2: '²',
  sup3: '³',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  le: '≤',
  ge: '≥',
  ne: '≠',
  asymp: '≈',
  infin: '∞',
  radic: '√',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  mu: 'μ',
  pi: 'π',
  sigma: 'σ',
  phi: 'φ',
  lambda: 'λ',
  theta: 'θ'
};

/** 解码常见 HTML 命名实体与数字实体（&amp; &#38; &#x26; 等）。只解码一次。 */
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, body: string) => {
    if (body.startsWith('#')) {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const codePoint = Number.parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return match;
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** 去掉 HTML 标签、解码实体并压缩空白，得到适合展示的纯文本。 */
export function stripHtml(input: string): string {
  const withoutBlocks = input
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const withBlockSpaces = withoutBlocks.replace(
    /<\/?(?:br|p|div|li|ul|ol|dl|dt|dd|tr|td|th|table|thead|tbody|h[1-6]|section|article|header|footer|hr)\b[^>]*>/gi,
    ' '
  );
  const withoutTags = withBlockSpaces.replace(/<[^>]*>/g, '');
  return decodeHtmlEntities(withoutTags)
    .replace(/[\u00a0\u200b-\u200d\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 将任意参数值转成去 HTML 的字符串。 */
function paramValueToText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return stripHtml(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return stripHtml(JSON.stringify(value) ?? '');
  } catch {
    return '';
  }
}

/* ------------------------------ 数据映射 ------------------------------ */

/**
 * 把 pdf_property 分组里第一条带地址的记录解析成完整 URL。
 * linkAddress 优先，其次 fileUrl；相对路径拼到 https://atta.szlcsc.com。
 */
function resolveDatasheetUrl(raw: unknown): string {
  const url = text(raw).trim();
  if (!url) return '';
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('//')) return `https:${url}`;
  return `${LCSC_ATTACHMENT_BASE_URL}${url.startsWith('/') ? '' : '/'}${url}`;
}

function findDatasheetUrl(productVO: Record<string, unknown>): string {
  const groups = Array.isArray(productVO.fileTypeVOList) ? productVO.fileTypeVOList : [];
  const pdfGroup = groups
    .map((group) => asRecord(group))
    .find((group): group is Record<string, unknown> => group !== null && group.fileType === 'pdf_property');
  if (!pdfGroup) return '';
  const details = Array.isArray(pdfGroup.detailVOList) ? pdfGroup.detailVOList : [];
  for (const detail of details) {
    const record = asRecord(detail);
    if (!record) continue;
    const address = text(record.linkAddress).trim() || text(record.fileUrl).trim();
    if (address) return resolveDatasheetUrl(address);
  }
  return '';
}

function mapParams(raw: unknown): Record<string, string> {
  const params: Record<string, string> = {};
  const source = asRecord(raw);
  if (!source) return params;
  for (const [rawKey, rawValue] of Object.entries(source)) {
    const key = stripHtml(rawKey);
    if (!key) continue;
    params[key] = paramValueToText(rawValue);
  }
  return params;
}

function mapPriceTiers(productVO: Record<string, unknown>): LcscPriceTier[] {
  const rawList = Array.isArray(productVO.productPriceList) ? productVO.productPriceList : [];
  const tiers: LcscPriceTier[] = [];
  for (const raw of rawList) {
    const record = asRecord(raw);
    if (!record) continue;
    // 空字符串 / null 不得被 Number() 静默转换成 0 价格或 0 起订量。
    const start = finiteOrNull(record.startPurchasedNumber);
    const end =
      record.endPurchasedNumber === null || record.endPurchasedNumber === undefined || record.endPurchasedNumber === ''
        ? -1
        : finiteOrNull(record.endPurchasedNumber);
    const price = finiteOrNull(record.productPrice);
    if (start === null || start < 0 || end === null || price === null || price < 0) continue;
    tiers.push({ start, end, price });
  }
  tiers.sort((a, b) => a.start - b.start);
  return tiers;
}

/**
 * 将单条 productRecordList 记录映射为契约中的 LcscProduct。
 * 缺少 productVO / productCode 的脏记录返回 null（由解析函数过滤）。
 */
export function mapLcscRecord(record: unknown): LcscProduct | null {
  const rec = asRecord(record);
  if (!rec) return null;
  const productVO = asRecord(rec.productVO);
  if (!productVO) return null;

  const lcscCode = text(productVO.productCode).trim();
  if (!lcscCode) return null;

  const mpn = text(productVO.productModel).trim();
  const brand = stripHtml(text(productVO.productGradePlateName));
  const pkg = text(productVO.encapsulationModel).trim();
  const category = text(productVO.productType).trim();
  const description = stripHtml(text(productVO.productName));

  const stock = num(productVO.stockNumber, 0);
  const priceTiers = mapPriceTiers(productVO);
  const price = priceTiers.length > 0 ? priceTiers[0].price : 0;

  const minBuy = num(productVO.minBuyNumber, 0);
  const unit = text(productVO.productUnit).trim() || '个';
  const stockStatus = text(productVO.productStockStatus).trim() || (stock > 0 ? 'yes' : 'no');

  const productId = text(productVO.productId).trim();
  const productUrl = productId ? `${ITEM_URL_BASE}/${productId}.html` : '';
  const imageUrl =
    text(productVO.breviaryImageUrl).trim() || text(productVO.bigImageUrl).trim() || '';

  return {
    lcscCode,
    mpn,
    brand,
    pkg,
    category,
    description,
    stock,
    price,
    priceTiers,
    minBuy,
    moq: minBuy,
    unit,
    stockStatus,
    productUrl,
    imageUrl,
    datasheetUrl: findDatasheetUrl(productVO),
    params: mapParams(rec.paramLinkedMap),
    isMro: Boolean(rec.isMro),
    supplier: LCSC_SUPPLIER,
    minPackageQty: num(productVO.productMinEncapsulationNumber, 0),
    minPackageUnit: text(productVO.productMinEncapsulationUnit).trim()
  };
}

/**
 * 解析 NEXT_DATA（已 JSON.parse 的对象）中的搜索结构。
 * 缺少 soData.searchResult.productRecordList 时抛 502 LCSC_UPSTREAM。
 */
export function parseLcscSearchData(data: unknown, fallbackPage = 1): LcscSearchData {
  const root = asRecord(data);
  const props = asRecord(root?.props);
  const pageProps = asRecord(props?.pageProps);
  const soData = asRecord(pageProps?.soData);
  const searchResult = asRecord(soData?.searchResult);
  const records = searchResult?.productRecordList;

  if (!searchResult || !Array.isArray(records)) {
    throw new LcscError(502, 'LCSC_UPSTREAM', '立创商城搜索数据结构异常，请稍后重试');
  }

  const items: LcscProduct[] = [];
  for (const record of records) {
    const item = mapLcscRecord(record);
    if (item) items.push(item);
  }

  const pagination = asRecord(pageProps?.paginationInfo);

  // total：paginationInfo.total > searchResult.totalCount > 实际条数
  let total: number | null = null;
  for (const candidate of [pagination?.total, searchResult.totalCount]) {
    const n = finiteOrNull(candidate);
    if (n !== null) {
      total = Math.max(0, Math.trunc(n));
      break;
    }
  }
  if (total === null) total = items.length;

  // pageSize：paginationInfo.pageSize，否则默认 30
  const pageSize = positiveIntegerOrNull(pagination?.pageSize) ?? LCSC_DEFAULT_PAGE_SIZE;

  // totalPages：paginationInfo.countPage，否则按 total / pageSize 向上取整（至少 1）
  const totalPages =
    nonNegativeIntegerOrNull(pagination?.countPage) ?? Math.max(1, Math.ceil(total / pageSize));

  // page：站点回报的 currentPage，否则用调用方请求的页码
  const page = positiveIntegerOrNull(pagination?.currentPage) ?? positiveIntegerOrNull(fallbackPage) ?? 1;

  return { items, page, pageSize, total, totalPages };
}

/* ------------------------------ LCEDA 中国站公开搜索接口 ------------------------------ */

function takeFirstImage(raw: unknown): string {
  const value = text(raw).trim();
  if (!value) return '';
  const first = value
    .split('<$>')
    .map((part) => part.trim())
    .find(Boolean);
  return first ?? '';
}

function mapLcedaPriceTiers(raw: unknown): LcscPriceTier[] {
  const list = Array.isArray(raw) ? raw : [];
  const tiers: LcscPriceTier[] = [];
  for (const entry of list) {
    const record = asRecord(entry);
    if (!record) continue;
    const start = finiteOrNull(record.startNumber);
    const rawEnd = finiteOrNull(record.endNumber);
    const price = finiteOrNull(record.price);
    if (start === null || start < 0 || price === null || price < 0) continue;
    // 上游用 -5 / -100 等非正数表示“无上限”，这里统一归一化为 -1。
    const end = rawEnd !== null && rawEnd > 0 ? rawEnd : -1;
    tiers.push({ start, end, price });
  }
  tiers.sort((a, b) => a.start - b.start);
  return tiers;
}

/** 把 LCEDA 搜索结果中的单条商品记录映射为契约 LcscProduct。 */
export function mapLcedaRecord(raw: unknown): LcscProduct | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const lcscCode = text(rec.code).trim();
  if (!lcscCode) return null;

  const mpn = text(rec.model).trim();
  const brand = stripHtml(text(rec.brandName));
  const pkg = text(rec.standard).trim();
  const category = text(rec.catalogName).trim();
  const description = stripHtml(text(rec.name));
  const stock = Math.max(0, Math.trunc(num(rec.stockNumber, 0)));
  const priceTiers = mapLcedaPriceTiers(rec.priceList);
  const price = priceTiers.length > 0 ? priceTiers[0].price : 0;

  const splitRatio = positiveIntegerOrNull(rec.splitRatio) ?? 1;
  const firstTierStart = priceTiers.length > 0 && priceTiers[0].start > 0 ? Math.ceil(priceTiers[0].start) : 1;
  const moq = Math.max(1, splitRatio, firstTierStart);
  const unit = text(rec.stockUnit).trim() || '个';

  const productId = text(rec.id).trim();
  const productUrl = productId ? `${ITEM_URL_BASE}/${productId}.html` : '';
  const imageUrl = takeFirstImage(rec.image) || takeFirstImage(rec.productImageUrl);
  const datasheetUrl = resolveDatasheetUrl(rec.pdfFileUrl);

  return {
    lcscCode,
    mpn,
    brand,
    pkg,
    category,
    description,
    stock,
    price,
    priceTiers,
    minBuy: moq,
    moq,
    unit,
    stockStatus: stock > 0 ? 'yes' : 'no',
    productUrl,
    imageUrl,
    datasheetUrl,
    params: mapParams(rec.productParams),
    isMro: Boolean(rec.eciOrMro),
    supplier: LCSC_SUPPLIER,
    minPackageQty: Math.max(0, Math.trunc(num(rec.packageNumber, 0))),
    minPackageUnit: text(rec.packageUnit).trim()
  };
}

/** 解析 LCEDA 搜索接口返回的 JSON。 */
export function parseLcedaSearchData(data: unknown, fallbackPage = 1): LcscSearchData {
  const root = asRecord(data);
  if (!root) {
    throw new LcscError(502, 'LCSC_UPSTREAM', '立创商城返回了无法识别的数据，请稍后重试');
  }
  const code = root.code;
  const okFlag = root.ok;
  if ((code !== undefined && code !== null && Number(code) !== 200) || okFlag === false) {
    throw new LcscError(502, 'LCSC_UPSTREAM', '立创商城搜索服务暂时不可用，请稍后重试');
  }
  const result = asRecord(root.result);
  const list = result ? result.productList : undefined;
  if (!result || !Array.isArray(list)) {
    throw new LcscError(502, 'LCSC_UPSTREAM', '立创商城搜索结果结构异常，请稍后重试');
  }
  const items: LcscProduct[] = [];
  for (const record of list) {
    const item = mapLcedaRecord(record);
    if (item) items.push(item);
  }
  const rawTotal = Number(result.total);
  const total = Number.isFinite(rawTotal) && rawTotal >= 0 ? Math.trunc(rawTotal) : items.length;
  const pageSize = LCSC_DEFAULT_PAGE_SIZE;
  const totalPages = total === 0 ? 0 : Math.max(1, Math.ceil(total / pageSize));
  const page = positiveIntegerOrNull(fallbackPage) ?? 1;
  return { items, page, pageSize, total, totalPages };
}

/** 从商品详情页 __NEXT_DATA__ 中提取参数表（仅用于单个 C 编号补全）。 */
export function parseLcedaItemParams(data: unknown): Record<string, string> {
  const root = asRecord(data);
  const props = asRecord(root?.props);
  const pageProps = asRecord(props?.pageProps);
  const webData = asRecord(pageProps?.webData);
  const list = webData?.paramList;
  const params: Record<string, string> = {};
  if (!Array.isArray(list)) return params;
  let count = 0;
  for (const entry of list) {
    const record = asRecord(entry);
    if (!record) continue;
    const name = stripHtml(text(record.parameterName));
    const value = stripHtml(text(record.parameterDetailValue) || text(record.parameterValue));
    if (name && value) {
      params[name] = value;
      if (++count >= 80) break;
    }
  }
  return params;
}

/* ------------------------------ 页面抓取与解析 ------------------------------ */

// __NEXT_DATA__ 的 script 标签可能带 crossorigin 等额外属性，属性顺序也不固定。
const NEXT_DATA_SCRIPT_RE =
  /<script\b[^>]*\bid\s*=\s*["']?__NEXT_DATA__["']?[^>]*>([\s\S]*?)<\/script\s*>/i;

/** 从搜索页 HTML 中提取并 JSON.parse `__NEXT_DATA__`。 */
export function extractNextData(html: string): unknown {
  if (typeof html !== 'string' || html.length === 0) {
    throw new LcscError(502, 'LCSC_UPSTREAM', '立创商城返回了空页面，请稍后重试');
  }
  const match = NEXT_DATA_SCRIPT_RE.exec(html);
  if (!match) {
    throw new LcscError(502, 'LCSC_UPSTREAM', '立创商城页面结构异常，未能找到搜索数据');
  }
  const raw = match[1].trim();
  if (!raw) {
    throw new LcscError(502, 'LCSC_UPSTREAM', '立创商城页面缺少搜索数据，请稍后重试');
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new LcscError(502, 'LCSC_UPSTREAM', '立创商城搜索数据解析失败，请稍后重试');
  }
}

/** 校验并规范化搜索关键词：trim 后长度 1..80。 */
export function normalizeLcscQuery(query: unknown): string {
  if (typeof query !== 'string') {
    throw new LcscError(400, 'BAD_REQUEST', '搜索关键词 q 必须为字符串');
  }
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    throw new LcscError(400, 'BAD_REQUEST', '搜索关键词 q 不能为空');
  }
  if (trimmed.length > LCSC_MAX_QUERY_LENGTH) {
    throw new LcscError(400, 'BAD_REQUEST', `搜索关键词过长，最多 ${LCSC_MAX_QUERY_LENGTH} 个字符`);
  }
  return trimmed;
}

/** 校验页码：1..50 的整数，缺省为 1。 */
export function normalizeLcscPage(page: unknown): number {
  if (page === undefined || page === null) return 1;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < LCSC_MIN_PAGE || page > LCSC_MAX_PAGE) {
    throw new LcscError(400, 'BAD_REQUEST', `页码 page 需为 ${LCSC_MIN_PAGE}-${LCSC_MAX_PAGE} 的整数`);
  }
  return page;
}

function buildSearchUrl(query: string, page: number): string {
  const url = `${LCSC_SEARCH_URL}?k=${encodeURIComponent(query)}`;
  return page <= 1 ? url : `${url}&page=${page}`;
}

const defaultFetchImpl: LcscFetchLike = (url, init) => globalThis.fetch(url, init);

function timeoutError(): LcscError {
  return new LcscError(502, 'LCSC_UPSTREAM', '请求立创商城超时，请稍后重试');
}

async function fetchSearchHtml(
  query: string,
  page: number,
  fetchImpl: LcscFetchLike,
  timeoutMs: number
): Promise<string> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  // 同时用 AbortController（让真实 fetch 及时取消）与 Promise.race（保证注入的 fetch 超时也生效）。
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(timeoutError());
    }, timeoutMs);
  });

  const work = (async (): Promise<string> => {
    let response: Response;
    try {
      response = await fetchImpl(buildSearchUrl(query, page), {
        method: 'GET',
        headers: {
          'User-Agent': DESKTOP_USER_AGENT,
          'Accept-Language': 'zh-CN,zh;q=0.9',
          Accept: 'text/html'
        },
        redirect: 'follow',
        signal: controller.signal
      });
    } catch {
      if (controller.signal.aborted) throw timeoutError();
      throw new LcscError(502, 'LCSC_UPSTREAM', '无法连接立创商城，请检查网络后重试');
    }

    if (!response.ok) {
      throw new LcscError(
        502,
        'LCSC_UPSTREAM',
        `立创商城返回异常响应（HTTP ${response.status}），请稍后重试`
      );
    }

    try {
      const html = await response.text();
      if (typeof html !== 'string' || html.length === 0) {
        throw new LcscError(502, 'LCSC_UPSTREAM', '立创商城返回了空页面，请稍后重试');
      }
      return html;
    } catch (error) {
      if (error instanceof LcscError) throw error;
      if (controller.signal.aborted) throw timeoutError();
      throw new LcscError(502, 'LCSC_UPSTREAM', '读取立创商城响应失败，请稍后重试');
    }
  })();

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const LCEDA_HEADERS: Record<string, string> = {
  'User-Agent': DESKTOP_USER_AGENT,
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'Content-Type': 'application/x-www-form-urlencoded',
  Origin: 'https://lceda.cn',
  Referer: 'https://lceda.cn/'
};

function withTimeout<T>(
  timeoutMs: number,
  work: (signal: AbortSignal, abort: () => void) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(timeoutError());
    }, timeoutMs);
  });
  const run = (async () => {
    try {
      return await work(controller.signal, () => controller.abort());
    } catch (error) {
      if (error instanceof LcscError) throw error;
      if (controller.signal.aborted) throw timeoutError();
      throw error;
    }
  })();
  return Promise.race([run, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** 调用 LCEDA 公开商品搜索接口（表单 POST），返回已解析 JSON。 */
async function fetchLcedaSearchJson(
  query: string,
  page: number,
  fetchImpl: LcscFetchLike,
  timeoutMs: number
): Promise<unknown> {
  const body = new URLSearchParams({
    keyword: query,
    currPage: String(page),
    pageSize: String(LCSC_DEFAULT_PAGE_SIZE)
  }).toString();

  return withTimeout(timeoutMs, async (signal) => {
    let response: Response;
    try {
      response = await fetchImpl(LCEDA_SEARCH_URL, {
        method: 'POST',
        headers: LCEDA_HEADERS,
        body,
        redirect: 'follow',
        signal
      });
    } catch {
      if (signal.aborted) throw timeoutError();
      throw new LcscError(502, 'LCSC_UPSTREAM', '无法连接立创商城，请检查网络后重试');
    }
    if (!response.ok) {
      throw new LcscError(502, 'LCSC_UPSTREAM', `立创商城返回异常响应（HTTP ${response.status}），请稍后重试`);
    }
    try {
      const parsed = (await response.json()) as unknown;
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('empty json');
      }
      return parsed;
    } catch (error) {
      if (error instanceof LcscError) throw error;
      if (signal.aborted) throw timeoutError();
      throw new LcscError(502, 'LCSC_UPSTREAM', '立创商城搜索数据解析失败，请稍后重试');
    }
  });
}

/** 抓取单个商品详情页的参数表；仅允许 item.szlcsc.com，失败由调用方静默忽略。 */
async function fetchLcedaItemParams(
  productUrl: string,
  fetchImpl: LcscFetchLike,
  timeoutMs: number
): Promise<Record<string, string>> {
  let target: URL;
  try {
    target = new URL(productUrl);
  } catch {
    return {};
  }
  if (target.protocol !== 'https:' || target.hostname !== 'item.szlcsc.com') return {};
  const html = await withTimeout(timeoutMs, async (signal) => {
    const response = await fetchImpl(target.toString(), {
      method: 'GET',
      headers: {
        'User-Agent': DESKTOP_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'zh-CN,zh;q=0.9'
      },
      redirect: 'follow',
      signal
    });
    if (!response.ok) throw new LcscError(502, 'LCSC_UPSTREAM', '详情页暂时不可用');
    return response.text();
  });
  return parseLcedaItemParams(extractNextData(html));
}

/* ------------------------------ 立创移动端商品详情 ------------------------------ */

function mobileHeaders(): Record<string, string> {
  return {
    'User-Agent': MOBILE_DETAIL_USER_AGENT,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Referer: 'https://m.szlcsc.com/',
    Origin: 'https://m.szlcsc.com'
  };
}

/** 请求立创移动端公开 JSON 接口（商品 ID 解析与商品详情）。 */
async function fetchMobileJson(
  url: string,
  fetchImpl: LcscFetchLike,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  return withTimeout(timeoutMs, async (signal) => {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: mobileHeaders(),
        redirect: 'follow',
        signal
      });
    } catch {
      if (signal.aborted) throw timeoutError();
      throw new LcscError(502, 'LCSC_UPSTREAM', '无法连接立创商城，请检查网络后重试');
    }
    if (!response.ok) {
      throw new LcscError(502, 'LCSC_UPSTREAM', `立创商城返回异常响应（HTTP ${response.status}），请稍后重试`);
    }
    try {
      const parsed = (await response.json()) as unknown;
      if (!parsed || typeof parsed !== 'object') throw new Error('empty json');
      return parsed as Record<string, unknown>;
    } catch (error) {
      if (error instanceof LcscError) throw error;
      if (signal.aborted) throw timeoutError();
      throw new LcscError(502, 'LCSC_UPSTREAM', '立创商城返回了无法识别的数据，请稍后重试');
    }
  });
}

/** 调用立创搜索页的 query/product 接口，返回原始 JSON（productVO 内含人民币阶梯价）。 */
async function fetchQueryProductJson(
  code: string,
  fetchImpl: LcscFetchLike,
  timeoutMs: number
): Promise<unknown> {
  return withTimeout(timeoutMs, async (signal) => {
    let response: Response;
    try {
      response = await fetchImpl(LCSC_QUERY_PRODUCT_URL, {
        method: 'POST',
        headers: {
          'User-Agent': DESKTOP_USER_AGENT,
          Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          'Content-Type': 'application/json',
          Origin: 'https://so.szlcsc.com',
          Referer: `https://so.szlcsc.com/global.html?k=${encodeURIComponent(code)}`
        },
        body: JSON.stringify({
          currentPage: 1,
          pageSize: 10,
          keyword: code,
          sortNumber: 0,
          spotFilter: 1,
          discountFilter: 1,
          hasDataFile: false
        }),
        redirect: 'follow',
        signal
      });
    } catch {
      if (signal.aborted) throw timeoutError();
      throw new LcscError(502, 'LCSC_UPSTREAM', '无法连接立创商城，请检查网络后重试');
    }
    if (!response.ok) {
      throw new LcscError(502, 'LCSC_UPSTREAM', `立创商城返回异常响应（HTTP ${response.status}），请稍后重试`);
    }
    try {
      return await response.json();
    } catch {
      if (signal.aborted) throw timeoutError();
      throw new LcscError(502, 'LCSC_UPSTREAM', '立创商城返回了无法识别的数据，请稍后重试');
    }
  });
}

function mobileParams(result: Record<string, unknown>): Record<string, string> {
  const raw = result.param ?? result.paramList;
  if (Array.isArray(raw)) {
    const params: Record<string, string> = {};
    let count = 0;
    for (const entry of raw) {
      const record = asRecord(entry);
      if (!record) continue;
      const name = stripHtml(text(record.parameterName ?? record.paramName));
      const value = stripHtml(
        text(record.parameterDetailValue) || text(record.parameterValue) || text(record.paramValue)
      );
      if (name && value) {
        params[name] = value;
        if (++count >= 80) break;
      }
    }
    return params;
  }
  return mapParams(raw);
}

/**
 * 将移动端商品详情（完整响应或 result 对象）映射为 LcscProduct。
 * 该接口提供主图与完整规格参数，但匿名请求不返回人民币阶梯价，
 * 因此 price=0、priceTiers=[]；阶梯价由搜索接口单独补充。
 */
export function mapMobileLcscProduct(data: unknown, fallbackId = ''): LcscProduct | null {
  const outer = asRecord(data);
  if (!outer) return null;
  const wrappedResult = asRecord(outer.result);
  let result: Record<string, unknown>;
  if (wrappedResult) {
    if (num(outer.code, 0) !== 200 || outer.ok === false) return null;
    result = wrappedResult;
  } else if ('result' in outer || typeof outer.code === 'number') {
    // 业务错误响应（如 402 未找到）或缺少 result 对象，不作为商品详情。
    return null;
  } else {
    result = outer;
  }
  const code = text(result.code).trim();
  if (!code) return null;
  const productId = text(result.id).trim() || fallbackId;
  const minBuy = Math.max(1, Math.trunc(num(result.minBuyNumber, 1)));
  const stock = Math.max(0, Math.trunc(num(result.stockNumber ?? result.totalStockNumber, 0)));
  const pdfUrl = text(result.pdfUrl).trim();
  // 列表图标无需加载百 KB 级原图；立创同时提供与搜索接口一致的 middle 主图。
  const imageUrl = takeFirstImage(result.image).replace(
    '/upload/public/product/source/',
    '/upload/public/product/middle/'
  );
  return {
    lcscCode: code,
    mpn: text(result.model).trim(),
    brand: stripHtml(text(result.brandName)),
    pkg: text(result.encapsulationModel).trim() || text(result.standard).trim(),
    category: text(result.catalogName).trim(),
    description: stripHtml(text(result.name)),
    stock,
    price: 0,
    priceTiers: [],
    minBuy,
    moq: minBuy,
    unit: text(result.stockUnit).trim() || '个',
    stockStatus: text(result.productStockStatus).trim() || (stock > 0 ? 'yes' : 'no'),
    productUrl: productId ? `${ITEM_URL_BASE}/${productId}.html` : '',
    imageUrl,
    datasheetUrl: resolveDatasheetUrl(pdfUrl),
    params: mobileParams(result),
    isMro: Boolean(result.isMro ?? result.isMroProduct),
    supplier: LCSC_SUPPLIER,
    minPackageQty: Math.max(0, Math.trunc(num(result.productMinEncapsulationNumber ?? result.packageNumber, 0))),
    minPackageUnit: text(result.packageUnit).trim()
  };
}

function mobileProductIdFromPayload(payload: Record<string, unknown>): string | null {
  if (num(payload.code, 0) !== 200 || payload.ok === false) return null;
  const id = text(payload.result).trim();
  return /^\d{1,20}$/.test(id) ? id : null;
}

function mobileProductFromPayload(payload: Record<string, unknown>, fallbackId = ''): LcscProduct | null {
  if (num(payload.code, 0) !== 200 || payload.ok === false) return null;
  return mapMobileLcscProduct(payload, fallbackId);
}

/* ------------------------------ 立创 query/product 快速价格 ------------------------------ */

/**
 * 把 query/product 返回的 productVO 映射为 LcscProduct。
 * productPriceList 的起止数量以包装单位表示，需要乘以 convesionRatio 换算成“个”；
 * productPrice 本身已经是元/个，无需换算。
 */
export function mapQueryProduct(raw: unknown, expectedCode = ''): LcscProduct | null {
  const vo = asRecord(raw);
  if (!vo) return null;
  const lcscCode = text(vo.productCode).trim().toUpperCase();
  if (!lcscCode) return null;
  if (expectedCode && lcscCode !== expectedCode.trim().toUpperCase()) return null;

  const ratioCandidate = num(vo.convesionRatio, 0) > 0 ? num(vo.convesionRatio, 1) : num(vo.theRatio, 1);
  const ratio = ratioCandidate > 0 ? ratioCandidate : 1;
  const rawTiers = Array.isArray(vo.productPriceList) ? vo.productPriceList : [];
  const priceTiers: LcscPriceTier[] = [];
  for (const rawTier of rawTiers) {
    const tier = asRecord(rawTier);
    if (!tier) continue;
    const startUnits = finiteOrNull(tier.startPurchasedNumber ?? tier.spNumber);
    const endUnits = finiteOrNull(tier.endPurchasedNumber ?? tier.epNumber);
    const price = finiteOrNull(tier.productPrice ?? tier.thePrice);
    if (startUnits === null || startUnits < 0 || price === null || price < 0) continue;
    priceTiers.push({
      start: startUnits * ratio,
      end: endUnits !== null && endUnits > 0 ? endUnits * ratio : -1,
      price
    });
  }
  priceTiers.sort((a, b) => a.start - b.start);

  const stock = Math.max(0, Math.trunc(num(vo.stockNumber, num(vo.validStockNumber, 0))));
  const minPackages = Math.max(1, Math.trunc(num(vo.minBuyNumber, 1)));
  const minBuy = Math.max(1, Math.ceil(minPackages * ratio));
  const moq = Math.max(minBuy, priceTiers[0] ? Math.ceil(priceTiers[0].start) : 1);
  const productId = text(vo.productId).trim();
  const rawImage =
    text(vo.bigImageUrl).trim() || takeFirstImage(text(vo.luceneBreviaryImageUrls)) || takeFirstImage(text(vo.breviaryImageUrl));
  const imageUrl = rawImage.replace('/upload/public/product/source/', '/upload/public/product/middle/');
  const stockStatusRaw = text(vo.hasStockNow).trim() || text(vo.productStockStatus).trim();

  return {
    lcscCode,
    mpn: text(vo.productModel).trim(),
    brand: stripHtml(text(vo.productGradePlateName)),
    pkg: text(vo.encapsulationModel).trim(),
    category: text(vo.productType).trim(),
    description: stripHtml(text(vo.remark) || text(vo.productName)),
    stock,
    price: priceTiers[0]?.price ?? 0,
    priceTiers,
    minBuy,
    moq,
    unit: text(vo.productUnit).trim() || '个',
    stockStatus: stockStatusRaw || (stock > 0 ? 'yes' : 'no'),
    productUrl: productId ? `${ITEM_URL_BASE}/${productId}.html` : '',
    imageUrl,
    datasheetUrl: findDatasheetUrl(vo),
    params: {},
    isMro: Boolean(vo.isMro ?? vo.eciOrMro ?? vo.mro),
    supplier: LCSC_SUPPLIER,
    minPackageQty: Math.max(0, Math.trunc(num(vo.productMinEncapsulationNumber, 0))),
    minPackageUnit: text(vo.productMinEncapsulationUnit).trim()
  };
}

/** 解析 query/product 搜索响应：仅返回 productCode 完全匹配的记录，未找到返回 null。 */
export function parseQueryProductResponse(data: unknown, expectedCode = ''): LcscProduct | null {
  const root = asRecord(data);
  if (!root) {
    throw new LcscError(502, 'LCSC_UPSTREAM', '立创商城价格接口返回了无法识别的数据，请稍后重试');
  }
  const code = root.code;
  if (code !== undefined && code !== null && Number(code) !== 200) {
    throw new LcscError(502, 'LCSC_UPSTREAM', '立创商城价格接口暂时不可用，请稍后重试');
  }
  const result = asRecord(root.result);
  if (!result) {
    if ('productCode' in root && 'productPriceList' in root) return mapQueryProduct(root, expectedCode);
    return null;
  }
  const searchResult = asRecord(result.searchResult);
  if (!searchResult || !Array.isArray(searchResult.productRecordList)) return null;
  for (const record of searchResult.productRecordList) {
    const vo = asRecord(asRecord(record)?.productVO);
    if (!vo) continue;
    const product = mapQueryProduct(vo, expectedCode);
    if (product) return product;
  }
  return null;
}

/** 解析并规范化 Content-Type：忽略大小写与参数（如 charset），只接受位图白名单。 */
export function normalizeImageContentType(raw: unknown): LcscImageContentType | null {
  if (typeof raw !== 'string') return null;
  const essence = (raw.split(';', 1)[0] ?? '').trim().toLowerCase();
  return LCSC_IMAGE_ALLOWED_TYPE_SET.has(essence) ? (essence as LcscImageContentType) : null;
}

/** 主图代理允许的上游地址：HTTPS、精确主机、无内嵌凭据、仅默认 443 端口。 */
function isAllowedLcscImageUrl(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    url.hostname === LCSC_IMAGE_HOST &&
    (!url.port || url.port === '443') &&
    url.username === '' &&
    url.password === ''
  );
}

function parseInitialImageUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new LcscError(400, 'BAD_REQUEST', '图片地址格式不正确');
  }
  if (!isAllowedLcscImageUrl(url)) {
    throw new LcscError(400, 'BAD_REQUEST', '仅支持立创商城 https://alimg.szlcsc.com 主图地址');
  }
  url.hash = '';
  return url;
}

function imageUpstreamError(message: string): LcscError {
  return new LcscError(502, 'LCSC_UPSTREAM', message);
}

/**
 * 读取最终位图响应：流式累计字节，超过 LCSC_IMAGE_MAX_BYTES 立即取消 reader 并中止上游连接。
 * 不依赖 Content-Length（仅作提前拒绝），因此缺少该头时也不会把超大响应整体缓冲进内存。
 */
async function readLcscImageBytes(
  response: Response,
  signal: AbortSignal,
  abort: () => void
): Promise<{ bytes: Uint8Array; contentType: LcscImageContentType }> {
  const contentType = normalizeImageContentType(response.headers.get('content-type'));
  if (!contentType) {
    void response.body?.cancel().catch(() => undefined);
    throw imageUpstreamError('立创商城主图返回了无法识别的格式');
  }
  const contentLengthRaw = response.headers.get('content-length');
  if (contentLengthRaw !== null && contentLengthRaw.trim() !== '') {
    const contentLength = Number(contentLengthRaw);
    if (Number.isFinite(contentLength) && contentLength > LCSC_IMAGE_MAX_BYTES) {
      void response.body?.cancel().catch(() => undefined);
      abort();
      throw imageUpstreamError('立创商城主图超过缓存大小限制');
    }
  }
  if (!response.body) {
    throw imageUpstreamError('立创商城主图为空');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > LCSC_IMAGE_MAX_BYTES) {
        // 立即中止上游连接并取消读取器，避免继续接收剩余数据。
        abort();
        await reader.cancel().catch(() => undefined);
        throw imageUpstreamError('立创商城主图超过缓存大小限制');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof LcscError) throw error;
    if (signal.aborted) throw timeoutError();
    throw imageUpstreamError('读取立创商城主图失败，请稍后重试');
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 读取器已释放或流已终止时忽略。
    }
  }
  if (total === 0) {
    throw imageUpstreamError('立创商城主图为空');
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, contentType };
}

/**
 * 同源代理立创商城主图，供客户端在空闲时下载并缓存。
 * - 仅允许 https://alimg.szlcsc.com 主图地址，且只接受位图白名单（拒绝 SVG 等可执行内容）；
 * - 手动处理重定向并逐跳校验目标，拒绝跨主机、降级到 HTTP、内嵌凭据、循环与超过 5 跳；
 * - 流式读取并累计字节，超过 LCSC_IMAGE_MAX_BYTES 立即取消 reader 并中止请求；
 * - 错误信息只包含中文提示与 HTTP 状态码，不回显上游 URL / 查询串。
 */
export async function fetchLcscImage(
  urlInput: unknown,
  options: LcscServiceOptions = {}
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const initial = parseInitialImageUrl(text(urlInput).trim());
  const timeoutMs = options.timeoutMs ?? LCSC_FETCH_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? defaultFetchImpl;
  return withTimeout(timeoutMs, async (signal, abort) => {
    let current = initial;
    const visited = new Set<string>([current.toString()]);
    let redirects = 0;
    for (;;) {
      let response: Response;
      try {
        response = await fetchImpl(current.toString(), {
          method: 'GET',
          headers: {
            'User-Agent': DESKTOP_USER_AGENT,
            Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5',
            Referer: 'https://www.szlcsc.com/'
          },
          redirect: 'manual',
          signal
        });
      } catch {
        if (signal.aborted) throw timeoutError();
        throw new LcscError(502, 'LCSC_UPSTREAM', '无法连接立创商城图片服务，请检查网络后重试');
      }
      if (LCSC_IMAGE_REDIRECT_STATUSES.has(response.status)) {
        void response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        if (!location) {
          throw imageUpstreamError('立创商城主图重定向缺少目标地址');
        }
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw imageUpstreamError('立创商城主图重定向地址无效');
        }
        if (!isAllowedLcscImageUrl(next)) {
          throw imageUpstreamError('立创商城主图重定向到了不受信任的地址');
        }
        next.hash = '';
        if (visited.has(next.toString())) {
          throw imageUpstreamError('立创商城主图重定向存在循环');
        }
        if (redirects >= LCSC_IMAGE_MAX_REDIRECTS) {
          throw imageUpstreamError('立创商城主图重定向次数过多');
        }
        redirects += 1;
        visited.add(next.toString());
        current = next;
        continue;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new LcscError(502, 'LCSC_UPSTREAM', `立创商城主图暂时不可用（HTTP ${response.status}）`);
      }
      return readLcscImageBytes(response, signal, abort);
    }
  });
}

/* ------------------------------ 缓存与服务 ------------------------------ */

type CacheEntry = { value: LcscSearchResponse; expiresAt: number };
type CacheStore = {
  entries: Map<string, CacheEntry>;
  inflight: Map<string, Promise<LcscSearchResponse>>;
  paramEntries: Map<string, Record<string, string>>;
  idEntries: Map<string, { value: string; expiresAt: number }>;
  detailEntries: Map<string, { value: LcscProduct; expiresAt: number }>;
  detailInflight: Map<string, Promise<LcscProduct | null>>;
  priceEntries: Map<string, { value: LcscProduct | null; expiresAt: number }>;
  priceInflight: Map<string, Promise<LcscProduct | null>>;
};

function createStore(): CacheStore {
  return {
    entries: new Map(),
    inflight: new Map(),
    paramEntries: new Map(),
    idEntries: new Map(),
    detailEntries: new Map(),
    detailInflight: new Map(),
    priceEntries: new Map(),
    priceInflight: new Map()
  };
}

function readCache(store: CacheStore, key: string, now: number): LcscSearchResponse | null {
  const entry = store.entries.get(key);
  if (!entry) return null;
  if (now >= entry.expiresAt) {
    store.entries.delete(key);
    return null;
  }
  // 命中后移到末尾，Map 的插入顺序即最近使用顺序。
  store.entries.delete(key);
  store.entries.set(key, entry);
  return entry.value;
}

function writeCache(
  store: CacheStore,
  key: string,
  value: LcscSearchResponse,
  expiresAt: number,
  maxEntries: number
): void {
  store.entries.delete(key);
  store.entries.set(key, { value, expiresAt });
  while (store.entries.size > maxEntries) {
    const oldest = store.entries.keys().next();
    if (oldest.done) break;
    store.entries.delete(oldest.value);
  }
}

async function searchWithStore(
  store: CacheStore,
  queryInput: unknown,
  pageInput: unknown,
  options: LcscServiceOptions
): Promise<LcscSearchResponse> {
  const query = normalizeLcscQuery(queryInput);
  const page = normalizeLcscPage(pageInput);

  const now = options.now ?? Date.now;
  const ttlMs = Math.max(0, options.cacheTtlMs ?? LCSC_CACHE_TTL_MS);
  const maxEntries = Math.max(1, Math.floor(options.cacheMaxEntries ?? LCSC_CACHE_MAX_ENTRIES));
  const timeoutMs = options.timeoutMs ?? LCSC_FETCH_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? defaultFetchImpl;

  const key = `${page}\u0000${query}`;

  const cached = readCache(store, key, now());
  if (cached) return cached;

  const pending = store.inflight.get(key);
  if (pending) return pending;

  const upstream: LcedaUpstream = options.upstream ?? 'lceda';
  const task = (async (): Promise<LcscSearchResponse> => {
    const parsed =
      upstream === 'html'
        ? parseLcscSearchData(extractNextData(await fetchSearchHtml(query, page, fetchImpl, timeoutMs)), page)
        : parseLcedaSearchData(await fetchLcedaSearchJson(query, page, fetchImpl, timeoutMs), page);
    return {
      items: parsed.items,
      page: parsed.page,
      pageSize: parsed.pageSize,
      total: parsed.total,
      totalPages: parsed.totalPages,
      fetchedAt: new Date(now()).toISOString(),
      source: LCSC_SUPPLIER
    };
  })();

  store.inflight.set(key, task);
  try {
    const response = await task;
    writeCache(store, key, response, now() + ttlMs, maxEntries);
    return response;
  } finally {
    if (store.inflight.get(key) === task) store.inflight.delete(key);
  }
}

function assertLcscCode(codeInput: unknown): string {
  const code = typeof codeInput === 'string' ? codeInput.trim() : '';
  if (!LCSC_CODE_RE.test(code)) {
    throw new LcscError(400, 'BAD_REQUEST', '立创编号格式不正确，应为 C 开头加至少 3 位数字（如 C8734）');
  }
  return code;
}

async function getProductWith(
  search: (query: string, page: number) => Promise<LcscSearchResponse>,
  codeInput: unknown
): Promise<LcscProduct | null> {
  const code = assertLcscCode(codeInput);
  const response = await search(code, 1);
  const target = code.toLowerCase();
  return response.items.find((item) => item.lcscCode.toLowerCase() === target) ?? null;
}

async function enrichLcedaProduct(
  product: LcscProduct,
  store: CacheStore,
  options: LcscServiceOptions
): Promise<LcscProduct> {
  const cached = store.paramEntries.get(product.lcscCode);
  if (cached) return { ...product, params: { ...product.params, ...cached } };
  if (!product.productUrl) return product;
  try {
    const params = await fetchLcedaItemParams(
      product.productUrl,
      options.fetchImpl ?? defaultFetchImpl,
      options.timeoutMs ?? LCSC_FETCH_TIMEOUT_MS
    );
    if (Object.keys(params).length > 0) {
      store.paramEntries.set(product.lcscCode, params);
      if (store.paramEntries.size > 200) {
        const oldest = store.paramEntries.keys().next();
        if (!oldest.done) store.paramEntries.delete(oldest.value);
      }
      return { ...product, params: { ...product.params, ...params } };
    }
  } catch {
    // 参数补全只是锦上添花，详情页失败不影响查询结果
  }
  return product;
}

function assertMobileProductId(raw: unknown): string {
  const id = text(raw).trim();
  if (!/^\d{1,20}$/.test(id)) {
    throw new LcscError(400, 'BAD_REQUEST', '立创商品 ID 格式不正确');
  }
  return id;
}

async function resolveMobileProductId(
  codeInput: unknown,
  store: CacheStore,
  options: LcscServiceOptions
): Promise<string | null> {
  const code = assertLcscCode(codeInput).toUpperCase();
  const now = (options.now ?? Date.now)();
  const cached = store.idEntries.get(code);
  if (cached && now < cached.expiresAt) {
    store.idEntries.delete(code);
    store.idEntries.set(code, cached);
    return cached.value;
  }
  if (cached) store.idEntries.delete(code);

  const payload = await fetchMobileJson(
    `${ITEM_URL_BASE}/phone/product/id/by/code?productCode=${encodeURIComponent(code)}`,
    options.fetchImpl ?? defaultFetchImpl,
    options.timeoutMs ?? LCSC_FETCH_TIMEOUT_MS
  );
  const id = mobileProductIdFromPayload(payload);
  if (!id) return null;
  const ttlMs = Math.max(0, options.cacheTtlMs ?? LCSC_DETAIL_CACHE_TTL_MS);
  store.idEntries.set(code, { value: id, expiresAt: (options.now ?? Date.now)() + ttlMs });
  while (store.idEntries.size > 1000) {
    const oldest = store.idEntries.keys().next();
    if (oldest.done) break;
    store.idEntries.delete(oldest.value);
  }
  return id;
}

async function fetchMobileProductById(
  idInput: unknown,
  store: CacheStore,
  options: LcscServiceOptions
): Promise<LcscProduct | null> {
  const id = assertMobileProductId(idInput);
  const nowFn = options.now ?? Date.now;
  const now = nowFn();
  const cached = store.detailEntries.get(id);
  if (cached && now < cached.expiresAt) {
    store.detailEntries.delete(id);
    store.detailEntries.set(id, cached);
    return cached.value;
  }
  if (cached) store.detailEntries.delete(id);

  const pending = store.detailInflight.get(id);
  if (pending) return pending;

  const task = (async (): Promise<LcscProduct | null> => {
    const payload = await fetchMobileJson(
      `${ITEM_URL_BASE}/phone/p/${encodeURIComponent(id)}`,
      options.fetchImpl ?? defaultFetchImpl,
      options.timeoutMs ?? LCSC_FETCH_TIMEOUT_MS
    );
    const product = mobileProductFromPayload(payload, id);
    if (!product) return null;
    const ttlMs = Math.max(0, options.cacheTtlMs ?? LCSC_DETAIL_CACHE_TTL_MS);
    const maxEntries = Math.max(
      1,
      Math.floor(options.cacheMaxEntries ?? LCSC_DETAIL_CACHE_MAX_ENTRIES)
    );
    store.detailEntries.set(id, { value: product, expiresAt: nowFn() + ttlMs });
    while (store.detailEntries.size > maxEntries) {
      const oldest = store.detailEntries.keys().next();
      if (oldest.done) break;
      store.detailEntries.delete(oldest.value);
    }
    return product;
  })();
  store.detailInflight.set(id, task);
  try {
    return await task;
  } finally {
    if (store.detailInflight.get(id) === task) store.detailInflight.delete(id);
  }
}

async function fetchMobileProductByCode(
  codeInput: unknown,
  store: CacheStore,
  options: LcscServiceOptions
): Promise<LcscProduct | null> {
  const id = await resolveMobileProductId(codeInput, store, options);
  if (!id) return null;
  return fetchMobileProductById(id, store, options);
}

async function fetchPriceByCode(
  codeInput: unknown,
  store: CacheStore,
  options: LcscServiceOptions
): Promise<LcscProduct | null> {
  const code = assertLcscCode(codeInput).toUpperCase();
  const nowFn = options.now ?? Date.now;
  const cached = store.priceEntries.get(code);
  if (cached) {
    if (nowFn() < cached.expiresAt) {
      store.priceEntries.delete(code);
      store.priceEntries.set(code, cached);
      return cached.value;
    }
    store.priceEntries.delete(code);
  }
  const pending = store.priceInflight.get(code);
  if (pending) return pending;

  const task = (async (): Promise<LcscProduct | null> => {
    let product: LcscProduct | null;
    try {
      const payload = await fetchQueryProductJson(
        code,
        options.fetchImpl ?? defaultFetchImpl,
        options.timeoutMs ?? LCSC_FETCH_TIMEOUT_MS
      );
      product = parseQueryProductResponse(payload, code);
    } catch (primaryError) {
      // query/product 异常时回退旧搜索接口；旧接口限流时由客户端冷却机制处理。
      try {
        const fallback = await searchWithStore(store, code, 1, options);
        product = fallback.items.find((item) => item.lcscCode.toUpperCase() === code) ?? null;
      } catch (fallbackError) {
        const primaryRateLimited =
          primaryError instanceof Error && /HTTP\s*(418|429)\b/i.test(primaryError.message);
        const fallbackRateLimited =
          fallbackError instanceof Error && /HTTP\s*(418|429)\b/i.test(fallbackError.message);
        if (primaryRateLimited && !fallbackRateLimited) throw primaryError;
        throw fallbackError;
      }
    }
    const ttlMs = Math.max(0, options.cacheTtlMs ?? LCSC_PRICE_CACHE_TTL_MS);
    const maxEntries = Math.max(1, Math.floor(options.cacheMaxEntries ?? LCSC_PRICE_CACHE_MAX_ENTRIES));
    store.priceEntries.delete(code);
    store.priceEntries.set(code, { value: product, expiresAt: nowFn() + ttlMs });
    while (store.priceEntries.size > maxEntries) {
      const oldest = store.priceEntries.keys().next();
      if (oldest.done) break;
      store.priceEntries.delete(oldest.value);
    }
    return product;
  })();
  store.priceInflight.set(code, task);
  try {
    return await task;
  } finally {
    if (store.priceInflight.get(code) === task) store.priceInflight.delete(code);
  }
}

/** 创建一个带独立缓存的立创服务实例（应用与测试均可注入 fetch）。 */
export function createLcscService(options: LcscServiceOptions = {}): LcscService {
  const store = createStore();
  const upstream = options.upstream ?? 'lceda';
  return {
    searchLcsc: (query, page = 1) => searchWithStore(store, query, page, options),
    getLcscProduct: async (code) => {
      const product = await getProductWith((query, page) => searchWithStore(store, query, page, options), code);
      if (!product || upstream === 'html') return product;
      return enrichLcedaProduct(product, store, options);
    },
    getLcscDetail: (code) => fetchMobileProductByCode(code, store, options),
    getLcscItem: (id) => fetchMobileProductById(id, store, options),
    getLcscPrice: (code) => fetchPriceByCode(code, store, options),
    clearCache: () => {
      store.entries.clear();
      store.inflight.clear();
      store.paramEntries.clear();
      store.idEntries.clear();
      store.detailEntries.clear();
      store.detailInflight.clear();
      store.priceEntries.clear();
      store.priceInflight.clear();
    }
  };
}

/* ------------------------------ 模块级默认实例 ------------------------------ */

const sharedStore = createStore();

/**
 * 搜索立创商城。响应缓存 5 分钟（最多 100 条，LRU 淘汰），同一 key 的并发请求共用一次上游抓取。
 * 可通过 options 注入 fetchImpl / timeoutMs / cacheTtlMs / cacheMaxEntries / now；clearLcscCache() 清空缓存。
 */
export function searchLcsc(
  query: string,
  page = 1,
  options: LcscServiceOptions = {}
): Promise<LcscSearchResponse> {
  return searchWithStore(sharedStore, query, page, options);
}

/**
 * 按立创编号查询单个商品：校验 /^C\d{3,}$/i 后搜索第一页并精确匹配编号（忽略大小写）。
 * 找不到返回 null；编号格式非法抛 400 BAD_REQUEST。
 */
export function getLcscProduct(code: string, options: LcscServiceOptions = {}): Promise<LcscProduct | null> {
  const upstream = options.upstream ?? 'lceda';
  return getProductWith((query, page) => searchWithStore(sharedStore, query, page, options), code).then((product) => {
    if (!product || upstream === 'html') return product;
    return enrichLcedaProduct(product, sharedStore, options);
  });
}

/** 通过立创移动端商品接口按编号查询主图与完整规格参数（不含人民币阶梯价）。 */
export function getLcscDetail(code: string, options: LcscServiceOptions = {}): Promise<LcscProduct | null> {
  return fetchMobileProductByCode(code, sharedStore, options);
}

/** 通过立创移动端商品接口按商品 ID 查询主图与完整规格参数。 */
export function getLcscItem(id: string, options: LcscServiceOptions = {}): Promise<LcscProduct | null> {
  return fetchMobileProductById(id, sharedStore, options);
}

/** 通过 query/product 快速查询人民币阶梯价（按“个”换算），异常时回退旧搜索接口。 */
export function getLcscPrice(code: string, options: LcscServiceOptions = {}): Promise<LcscProduct | null> {
  return fetchPriceByCode(code, sharedStore, options);
}

/** 清空模块级默认实例的缓存与进行中的请求记录（主要供测试使用）。 */
export function clearLcscCache(): void {
  sharedStore.entries.clear();
  sharedStore.inflight.clear();
  sharedStore.paramEntries.clear();
  sharedStore.idEntries.clear();
  sharedStore.detailEntries.clear();
  sharedStore.detailInflight.clear();
  sharedStore.priceEntries.clear();
  sharedStore.priceInflight.clear();
}
