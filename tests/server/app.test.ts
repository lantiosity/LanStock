import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  APP_VERSION,
  CONTENT_SECURITY_POLICY,
  GIT_PUT_JSON_BODY_LIMIT,
  JSON_BODY_LIMIT,
  LCSC_IMAGE_CONTENT_SECURITY_POLICY,
  STORAGE_JSON_BODY_LIMIT,
  createApp,
  staticCacheControl,
  type CreateAppOptions,
  type LcscRouteService
} from '../../server/app';
import { LcscError, normalizeLcscPage, normalizeLcscQuery } from '../../server/lcsc';
import { GitServiceError, type GitFetchLike, type GitService } from '../../server/git';
import {
  collectLanIPv4Addresses,
  describeAccessUrls,
  isDirectExecution,
  normalizeHost,
  parsePort,
  startServer
} from '../../server/index';
import type {
  GitAccount,
  GitCreateRepoRequest,
  GitCreateRepoResponse,
  GitErrorCode,
  GitFileInfo,
  GitGetFileRequest,
  GitGetFileResponse,
  GitGetRepoRequest,
  GitGetRepoResponse,
  GitPutFilesRequest,
  GitPutFilesResponse,
  GitPutFileRequest,
  GitPutFileResponse,
  GitRepoInfo,
  GitVerifyRequest,
  GitVerifyResponse,
  HealthResponse,
  AppUpdateStatus,
  LcscProduct,
  LcscSearchResponse
} from '../../shared/contracts';

/* ------------------------------ 测试基础设施 ------------------------------ */

const openServers: Server[] = [];
const tempDirs: string[] = [];
const MISSING_STATIC_DIR = path.join(os.tmpdir(), 'lanstock-static-dir-that-does-not-exist');

async function startApp(options: CreateAppOptions = {}) {
  const app = createApp(options);
  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.once('error', reject);
  });
  openServers.push(server);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const request = (pathname: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}${pathname}`, { redirect: 'manual', ...init });
  return { app, server, baseUrl, request };
}

function makeStaticDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lanstock-static-'));
  tempDirs.push(dir);
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(dir, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    openServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
    )
  );
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function postJson(
  request: (pathname: string, init?: RequestInit) => Promise<Response>,
  pathname: string,
  body: unknown
): Promise<Response> {
  return request(pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

function expectSecurityHeaders(res: Response): void {
  expect(res.headers.get('x-powered-by'), 'x-powered-by 应被禁用').toBeNull();
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  expect(res.headers.get('x-frame-options')).toBe('DENY');
  expect(res.headers.get('permissions-policy')).toBe('camera=(self), microphone=(), geolocation=()');
}

/* ------------------------------ 样例数据 ------------------------------ */

const SAMPLE_PRODUCT: LcscProduct = {
  lcscCode: 'C8734',
  mpn: 'STM32F103C8T6',
  brand: 'ST(意法半导体)',
  pkg: 'LQFP-48(7x7)',
  category: '单片机(MCU/MPU/SOC)',
  description: '主流增强型ARM Cortex-M3 MCU',
  stock: 87,
  price: 8.9,
  priceTiers: [
    { start: 1, end: 9, price: 8.9 },
    { start: 10, end: -1, price: 7.69 }
  ],
  minBuy: 1,
  moq: 1,
  unit: '个',
  stockStatus: 'yes',
  productUrl: 'https://item.szlcsc.com/9243.html',
  imageUrl: 'https://img.example.com/a.jpg',
  datasheetUrl: 'https://atta.szlcsc.com/upload/public/pdf/source/demo.pdf',
  params: { CPU内核: 'ARM Cortex-M3' },
  isMro: false,
  supplier: '立创商城',
  minPackageQty: 250,
  minPackageUnit: '托盘'
};

function makeSearchResponse(overrides: Partial<LcscSearchResponse> = {}): LcscSearchResponse {
  return {
    items: [SAMPLE_PRODUCT],
    page: 1,
    pageSize: 30,
    total: 1,
    totalPages: 1,
    fetchedAt: '2026-12-28T00:00:00.000Z',
    source: '立创商城',
    ...overrides
  };
}

/** 带真实校验逻辑的立创路由桩（校验规则复用生产代码）。 */
function makeFakeLcsc() {
  const searchLcsc = vi.fn(async (query: string, page = 1): Promise<LcscSearchResponse> => {
    const normalizedQuery = normalizeLcscQuery(query);
    const normalizedPage = normalizeLcscPage(page);
    return makeSearchResponse({
      page: normalizedPage,
      items: [{ ...SAMPLE_PRODUCT, mpn: normalizedQuery === 'C8734' ? SAMPLE_PRODUCT.mpn : `${normalizedQuery}-MPN` }]
    });
  });
  const getLcscProduct = vi.fn(async (code: string): Promise<LcscProduct | null> => {
    const normalized = code.trim();
    if (!/^C\d{3,}$/i.test(normalized)) {
      throw new LcscError(400, 'BAD_REQUEST', '立创编号格式不正确，应为 C 开头加至少 3 位数字（如 C8734）');
    }
    return normalized.toUpperCase() === 'C8734' ? SAMPLE_PRODUCT : null;
  });
  const getLcscDetail = vi.fn(async (code: string): Promise<LcscProduct | null> => {
    const normalized = code.trim();
    if (!/^C\d{3,}$/i.test(normalized)) {
      throw new LcscError(400, 'BAD_REQUEST', '立创编号格式不正确，应为 C 开头加至少 3 位数字（如 C8734）');
    }
    return normalized.toUpperCase() === 'C8734' ? { ...SAMPLE_PRODUCT, price: 0, priceTiers: [] } : null;
  });
  const getLcscItem = vi.fn(async (id: string): Promise<LcscProduct | null> => {
    const normalized = id.trim();
    if (!/^\d{1,20}$/.test(normalized)) {
      throw new LcscError(400, 'BAD_REQUEST', '立创商品 ID 格式不正确');
    }
    return normalized === '9243' ? { ...SAMPLE_PRODUCT, price: 0, priceTiers: [] } : null;
  });
  const getLcscPrice = vi.fn(async (code: string): Promise<LcscProduct | null> => {
    const normalized = code.trim();
    if (!/^C\d{3,}$/i.test(normalized)) {
      throw new LcscError(400, 'BAD_REQUEST', '立创编号格式不正确，应为 C 开头加至少 3 位数字（如 C8734）');
    }
    return normalized.toUpperCase() === 'C8734' ? SAMPLE_PRODUCT : null;
  });
  const service: LcscRouteService = { searchLcsc, getLcscProduct, getLcscDetail, getLcscItem, getLcscPrice };
  return { service, searchLcsc, getLcscProduct, getLcscDetail, getLcscItem, getLcscPrice };
}

const ACCOUNT: GitAccount = {
  provider: 'github',
  login: 'octocat',
  name: 'The Octocat',
  avatarUrl: 'https://avatars.example.com/u/1',
  htmlUrl: 'https://github.com/octocat'
};

const REPO: GitRepoInfo = {
  provider: 'github',
  id: '123456',
  owner: 'octo-org',
  name: 'lanstock-data',
  fullName: 'octo-org/lanstock-data',
  branch: 'main',
  url: 'https://github.com/octo-org/lanstock-data',
  private: true,
  description: 'LanStock 同步仓库'
};

const GITLAB_REPO: GitRepoInfo = {
  provider: 'gitlab',
  id: '4242',
  owner: 'group/sub',
  name: 'lanstock-data',
  fullName: 'group/sub/lanstock-data',
  branch: 'main',
  url: 'https://gitlab.com/group/sub/lanstock-data',
  private: true,
  description: '同步仓库'
};

const FILE: GitFileInfo = {
  exists: true,
  content: '{"schemaVersion":1}',
  version: 'sha-1',
  revision: 'sha-1'
};

function makeFakeGit() {
  const verify = vi.fn(async (_request: GitVerifyRequest): Promise<GitVerifyResponse> => ({ account: ACCOUNT }));
  const createRepo = vi.fn(async (_request: GitCreateRepoRequest): Promise<GitCreateRepoResponse> => ({ repo: REPO }));
  const getRepo = vi.fn(async (_request: GitGetRepoRequest): Promise<GitGetRepoResponse> => ({ repo: GITLAB_REPO }));
  const getFile = vi.fn(async (_request: GitGetFileRequest): Promise<GitGetFileResponse> => ({ file: FILE }));
  const putFile = vi.fn(
    async (_request: GitPutFileRequest): Promise<GitPutFileResponse> => ({
      version: 'sha-2',
      revision: 'sha-2',
      commit: 'commit-2'
    })
  );
  const putFiles = vi.fn(
    async (request: GitPutFilesRequest): Promise<GitPutFilesResponse> => ({
      commit: 'commit-batch',
      created: request.files.map((file) => file.path),
      existing: []
    })
  );
  const service: GitService = { verify, createRepo, getRepo, getFile, putFile, putFiles };
  return { service, verify, createRepo, getRepo, getFile, putFile, putFiles };
}

/* ========================================================================== */
/* 健康检查、安全头与基础约定                                                     */
/* ========================================================================== */

describe('GET /api/health 与安全响应头', () => {
  it('返回 {ok:true, version, time(ISO)}，禁用 x-powered-by 并带安全头；API 不下发 CSP、不缓存', async () => {
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });
    const res = await request('/api/health');

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expectSecurityHeaders(res);
    expect(res.headers.get('content-security-policy')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('no-store');

    const body = (await res.json()) as HealthResponse;
    expect(body.ok).toBe(true);
    expect(body.version).toBe('0.2.0');
    expect(body.version).toBe(APP_VERSION);
    expect(body.time).toBe(new Date(body.time).toISOString());
    expect(Number.isNaN(Date.parse(body.time))).toBe(false);
    expect(Object.keys(body).sort()).toEqual(['ok', 'time', 'version']);
  });

  it('CSP 常量包含规范要求的全部指令，且不允许 unsafe-eval', () => {
    // 普通 API 默认 1MB；只有团队存储与 Git file/put 放宽到 25MB。
    expect(JSON_BODY_LIMIT).toBe('1mb');
    expect(STORAGE_JSON_BODY_LIMIT).toBe('25mb');
    expect(GIT_PUT_JSON_BODY_LIMIT).toBe('25mb');
    expect(LCSC_IMAGE_CONTENT_SECURITY_POLICY).toBe("default-src 'none'; sandbox");
    expect(CONTENT_SECURITY_POLICY).toBe(
      "default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; worker-src 'self' blob:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'"
    );
    expect(CONTENT_SECURITY_POLICY).not.toContain('unsafe-eval');
    expect(CONTENT_SECURITY_POLICY).not.toContain('*');
  });
});

/* ========================================================================== */
/* 立创路由                                                                     */
/* ========================================================================== */

describe('GET /api/lcsc/search', () => {
  it('转发 q 与默认页码 1，并原样返回搜索响应', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });

    const res = await request('/api/lcsc/search?q=C8734');

    expect(res.status).toBe(200);
    expect(fake.searchLcsc).toHaveBeenCalledTimes(1);
    expect(fake.searchLcsc).toHaveBeenCalledWith('C8734', 1);
    expect(await res.json()).toEqual(makeSearchResponse());
    expect(res.headers.get('content-security-policy')).toBeNull();
  });

  it('解析 page 查询参数并传给服务（page=2 / page=50 / 空 page 视为 1）', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });

    const second = await request('/api/lcsc/search?q=C8734&page=2');
    expect(second.status).toBe(200);
    expect(fake.searchLcsc).toHaveBeenNthCalledWith(1, 'C8734', 2);
    expect((await second.json()).page).toBe(2);

    const last = await request('/api/lcsc/search?q=C8734&page=50');
    expect(last.status).toBe(200);
    expect(fake.searchLcsc).toHaveBeenNthCalledWith(2, 'C8734', 50);

    const emptyPage = await request('/api/lcsc/search?q=C8734&page=');
    expect(emptyPage.status).toBe(200);
    expect(fake.searchLcsc).toHaveBeenNthCalledWith(3, 'C8734', 1);
  });

  it('中文 / 空格查询参数正确解码后传给服务', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });
    const res = await request(`/api/lcsc/search?q=${encodeURIComponent('10k 电阻 1%')}`);
    expect(res.status).toBe(200);
    expect(fake.searchLcsc).toHaveBeenCalledWith('10k 电阻 1%', 1);
    expect((await res.json()).items[0].mpn).toBe('10k 电阻 1%' + '-MPN');
  });

  it('缺少 / 空白 / 重复的 q 返回 400 BAD_REQUEST JSON，且不调用服务', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });

    for (const pathname of [
      '/api/lcsc/search',
      '/api/lcsc/search?q=',
      '/api/lcsc/search?q=%20%20',
      '/api/lcsc/search?q=C8734&q=STM32'
    ]) {
      const res = await request(pathname);
      expect(res.status, pathname).toBe(400);
      expect(res.headers.get('content-type')).toContain('application/json');
      const body = await res.json();
      expect(body.error.code).toBe('BAD_REQUEST');
      expect(body.error.message).toMatch(/[\u4e00-\u9fa5]/);
      expect(body.error.message).toContain('q');
      expect(Object.keys(body)).toEqual(['error']);
      expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
    }
    expect(fake.searchLcsc).not.toHaveBeenCalled();
  });

  it('非法 page（0 / 51 / 负数 / 小数 / 非数字 / 科学计数法 / 重复参数）返回 400 BAD_REQUEST，且不调用服务', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });

    for (const page of ['0', '51', '-1', '1.5', 'abc', '1e2', '2&page=3']) {
      const res = await request(`/api/lcsc/search?q=C8734&page=${page}`);
      expect(res.status, page).toBe(400);
      const body = await res.json();
      expect(body.error.code, page).toBe('BAD_REQUEST');
      expect(body.error.message, page).toMatch(/page/);
    }
    expect(fake.searchLcsc).not.toHaveBeenCalled();
  });

  it('超长查询词（>80）由服务校验为 400 BAD_REQUEST', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });
    const res = await request(`/api/lcsc/search?q=${'a'.repeat(81)}`);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('BAD_REQUEST');
    expect(fake.searchLcsc).toHaveBeenCalledTimes(1);
  });

  it('LcscError 按 status / code / message 映射（400 BAD_REQUEST 与 502 LCSC_UPSTREAM）', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });

    fake.searchLcsc.mockRejectedValueOnce(new LcscError(400, 'BAD_REQUEST', '搜索关键词过长'));
    const bad = await request('/api/lcsc/search?q=C8734');
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: { code: 'BAD_REQUEST', message: '搜索关键词过长' } });
    expect(bad.headers.get('content-security-policy')).toBeNull();
    expect(bad.headers.get('cache-control')).toBe('no-store');

    fake.searchLcsc.mockRejectedValueOnce(new LcscError(502, 'LCSC_UPSTREAM', '立创商城服务暂时不可用，请稍后重试'));
    const upstream = await request('/api/lcsc/search?q=C8734');
    expect(upstream.status).toBe(502);
    expect(upstream.headers.get('content-type')).toContain('application/json');
    expect(await upstream.json()).toEqual({
      error: { code: 'LCSC_UPSTREAM', message: '立创商城服务暂时不可用，请稍后重试' }
    });
    expect(upstream.headers.get('content-security-policy')).toBeNull();
  });

  it('未知异常返回 500 通用中文提示，不泄露原始错误信息 / 堆栈，日志也不含敏感细节', async () => {
    const fake = makeFakeLcsc();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });

    fake.searchLcsc.mockRejectedValueOnce(
      new Error('internal-secret-stack at db.ts:42?access_token=super-secret-token')
    );
    const res = await request('/api/lcsc/search?q=C8734');

    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json();
    expect(body).toEqual({ error: { code: 'INTERNAL_ERROR', message: '服务器内部错误，请稍后重试' } });
    const text = JSON.stringify(body);
    expect(text).not.toContain('internal-secret-stack');
    expect(text).not.toContain('db.ts');
    expect(text).not.toContain('super-secret-token');
    expect(text).not.toContain('at ');
    expect(text).not.toMatch(/stack/i);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = errorSpy.mock.calls.flat().map(String).join(' ');
    expect(logged).not.toContain('internal-secret-stack');
    expect(logged).not.toContain('super-secret-token');
    expect(logged).not.toContain('access_token');
  });

  it('抛出非 Error 值（字符串）同样得到 500 通用错误体', async () => {
    const fake = makeFakeLcsc();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });
    fake.searchLcsc.mockRejectedValueOnce('raw-secret-string');
    const res = await request('/api/lcsc/search?q=C8734');
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('raw-secret-string');
    expect(JSON.parse(text)).toEqual({ error: { code: 'INTERNAL_ERROR', message: '服务器内部错误，请稍后重试' } });
  });
});

describe('GET /api/lcsc/product/:code', () => {
  it('命中时返回 200 {item}，并把路径参数传给 getLcscProduct', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });

    const res = await request('/api/lcsc/product/C8734');

    expect(res.status).toBe(200);
    expect(fake.getLcscProduct).toHaveBeenCalledWith('C8734');
    expect(await res.json()).toEqual({ item: SAMPLE_PRODUCT });
    expect(res.headers.get('content-security-policy')).toBeNull();
  });

  it('编号合法但无匹配时返回 404，错误码 NOT_FOUND 且提示未找到该立创编号', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });

    const res = await request('/api/lcsc/product/C999999');

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: 'NOT_FOUND', message: '未找到该立创编号' } });
    expect(fake.getLcscProduct).toHaveBeenCalledWith('C999999');
  });

  it('编号格式非法时返回 400 BAD_REQUEST', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });

    for (const code of ['ABC', 'C12', 'X8734']) {
      const res = await request(`/api/lcsc/product/${code}`);
      expect(res.status, code).toBe(400);
      const body = await res.json();
      expect(body.error.code, code).toBe('BAD_REQUEST');
      expect(body.error.message, code).toContain('立创编号格式不正确');
    }
  });

  it('上游错误（502）按 LcscError 映射返回 JSON', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });
    fake.getLcscProduct.mockRejectedValueOnce(new LcscError(502, 'LCSC_UPSTREAM', '请求立创商城超时，请稍后重试'));

    const res = await request('/api/lcsc/product/C8734');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: { code: 'LCSC_UPSTREAM', message: '请求立创商城超时，请稍后重试' }
    });
  });
});

describe('GET /api/lcsc/price/:code', () => {
  it('命中时返回 200 {item}，并把路径参数传给 getLcscPrice', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });

    const res = await request('/api/lcsc/price/C8734');

    expect(res.status).toBe(200);
    expect(fake.getLcscPrice).toHaveBeenCalledWith('C8734');
    expect(await res.json()).toEqual({ item: SAMPLE_PRODUCT });
  });

  it('未找到返回 404，格式非法返回 400，上游错误映射 502', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });

    const missing = await request('/api/lcsc/price/C999999');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: 'NOT_FOUND', message: '未找到该立创编号' } });

    const invalid = await request('/api/lcsc/price/NOPE');
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error.code).toBe('BAD_REQUEST');

    fake.getLcscPrice.mockRejectedValueOnce(new LcscError(502, 'LCSC_UPSTREAM', '立创商城返回异常响应（HTTP 418）'));
    const failed = await request('/api/lcsc/price/C8734');
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({
      error: { code: 'LCSC_UPSTREAM', message: '立创商城返回异常响应（HTTP 418）' }
    });
  });
});

describe('GET /api/lcsc/detail/:code 与 /api/lcsc/item/:id', () => {
  it('移动端主图/参数详情接口返回 200 {item} 并透传路径参数', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });

    const detailRes = await request('/api/lcsc/detail/C8734');
    expect(detailRes.status).toBe(200);
    expect(fake.getLcscDetail).toHaveBeenCalledWith('C8734');
    expect(await detailRes.json()).toMatchObject({ item: { lcscCode: 'C8734', price: 0, priceTiers: [] } });

    const itemRes = await request('/api/lcsc/item/9243');
    expect(itemRes.status).toBe(200);
    expect(fake.getLcscItem).toHaveBeenCalledWith('9243');
    expect(await itemRes.json()).toMatchObject({ item: { lcscCode: 'C8734', price: 0, priceTiers: [] } });
  });

  it('未找到返回 404，格式非法返回 400', async () => {
    const fake = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fake.service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });

    const detailMissing = await request('/api/lcsc/detail/C999999');
    expect(detailMissing.status).toBe(404);
    expect(await detailMissing.json()).toEqual({ error: { code: 'NOT_FOUND', message: '未找到该立创编号' } });
    const detailInvalid = await request('/api/lcsc/detail/NOPE');
    expect(detailInvalid.status).toBe(400);
    expect((await detailInvalid.json()).error.code).toBe('BAD_REQUEST');

    const itemMissing = await request('/api/lcsc/item/999');
    expect(itemMissing.status).toBe(404);
    expect(await itemMissing.json()).toEqual({ error: { code: 'NOT_FOUND', message: '未找到该立创商品' } });
    const itemInvalid = await request('/api/lcsc/item/abc');
    expect(itemInvalid.status).toBe(400);
    expect((await itemInvalid.json()).error.code).toBe('BAD_REQUEST');
  });

  it('GET /api/lcsc/image 同源代理立创主图字节、拒绝非法地址并映射上游错误', async () => {
    const fetchImpl = vi.fn(async (url: string): Promise<Response> => {
      if (url.startsWith('https://alimg.szlcsc.com/')) {
        if (url.includes('missing.jpg')) return new Response('not found', { status: 404 });
        if (url.includes('badtype.jpg')) {
          return new Response('bad', { status: 200, headers: { 'Content-Type': 'text/html' } });
        }
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'Content-Type': 'image/png' }
        });
      }
      return new Response('not found', { status: 404 });
    });
    const { request } = await startApp({ fetchImpl, staticDir: MISSING_STATIC_DIR });
    const source = 'https://alimg.szlcsc.com/upload/public/product/middle/a.png';
    const res = await request(`/api/lcsc/image?url=${encodeURIComponent(source)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('content-security-policy')).toBe(LCSC_IMAGE_CONTENT_SECURITY_POLICY);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toContain('private');
    expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([1, 2, 3]);

    const invalid = await request(`/api/lcsc/image?url=${encodeURIComponent('https://evil.example.com/a.png')}`);
    expect(invalid.status).toBe(400);
    await expect(invalid.json()).resolves.toMatchObject({ error: { code: 'BAD_REQUEST' } });

    const missing = await request(
      `/api/lcsc/image?url=${encodeURIComponent('https://alimg.szlcsc.com/missing.jpg')}`
    );
    expect(missing.status).toBe(502);
    await expect(missing.json()).resolves.toMatchObject({ error: { code: 'LCSC_UPSTREAM' } });

    const badType = await request(
      `/api/lcsc/image?url=${encodeURIComponent('https://alimg.szlcsc.com/badtype.jpg')}`
    );
    expect(badType.status).toBe(502);
    await expect(badType.json()).resolves.toMatchObject({ error: { code: 'LCSC_UPSTREAM' } });
    // 错误响应同样带主图代理的独立 CSP，且不继承页面 CSP。
    expect(badType.headers.get('content-security-policy')).toBe(LCSC_IMAGE_CONTENT_SECURITY_POLICY);
  });
});

/* ========================================================================== */
/* Git 路由                                                                     */
/* ========================================================================== */

describe('POST /api/git/* 路由转发', () => {
  it('POST /api/git/verify -> git.verify({provider, token})，返回 {account}', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const res = await postJson(request, '/api/git/verify', { provider: 'github', token: 'ghp_route_test_token' });

    expect(res.status).toBe(200);
    expect(fakeGit.verify).toHaveBeenCalledTimes(1);
    expect(fakeGit.verify).toHaveBeenCalledWith({ provider: 'github', token: 'ghp_route_test_token' });
    expect(await res.json()).toEqual({ account: ACCOUNT });
    expect(res.headers.get('content-security-policy')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('POST /api/git/repo/create -> git.createRepo({provider, token, name, description})，返回 {repo}', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const res = await postJson(request, '/api/git/repo/create', {
      provider: 'github',
      token: 'ghp_route_test_token',
      name: 'lanstock-data',
      description: 'LanStock 同步仓库'
    });

    expect(res.status).toBe(200);
    expect(fakeGit.createRepo).toHaveBeenCalledWith({
      provider: 'github',
      token: 'ghp_route_test_token',
      name: 'lanstock-data',
      description: 'LanStock 同步仓库'
    });
    expect(await res.json()).toEqual({ repo: REPO });
  });

  it('POST /api/git/repo/create 省略 description 时以 undefined 透传，服务层兜底为空字符串', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });
    const res = await postJson(request, '/api/git/repo/create', { provider: 'gitee', token: 't', name: 'lanstock-data' });
    expect(res.status).toBe(200);
    const arg = fakeGit.createRepo.mock.calls[0][0];
    expect(arg).toMatchObject({ provider: 'gitee', token: 't', name: 'lanstock-data' });
    expect(arg.description).toBeUndefined();
  });

  it('POST /api/git/repo/get -> git.getRepo({provider, token, owner, repo, repoId})，返回 {repo}', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const withId = await postJson(request, '/api/git/repo/get', {
      provider: 'gitlab',
      token: 'glpat-route-test-token',
      owner: 'group/sub',
      repo: 'lanstock-data',
      repoId: '4242'
    });
    expect(withId.status).toBe(200);
    expect(fakeGit.getRepo).toHaveBeenNthCalledWith(1, {
      provider: 'gitlab',
      token: 'glpat-route-test-token',
      owner: 'group/sub',
      repo: 'lanstock-data',
      repoId: '4242'
    });
    expect(await withId.json()).toEqual({ repo: GITLAB_REPO });

    // 不带 repoId -> null；数字型 repoId 转字符串
    const withoutId = await postJson(request, '/api/git/repo/get', {
      provider: 'gitlab',
      token: 'glpat-route-test-token',
      owner: 'group/sub',
      repo: 'lanstock-data'
    });
    expect(withoutId.status).toBe(200);
    expect(fakeGit.getRepo.mock.calls[1][0]).toMatchObject({ repoId: null });

    const numericId = await postJson(request, '/api/git/repo/get', {
      provider: 'gitlab',
      token: 'glpat-route-test-token',
      owner: 'group/sub',
      repo: 'lanstock-data',
      repoId: 4242
    });
    expect(numericId.status).toBe(200);
    expect(fakeGit.getRepo.mock.calls[2][0]).toMatchObject({ repoId: '4242' });
  });

  it('POST /api/git/file/get -> git.getFile({provider, token, repo, path})，返回 {file}', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const res = await postJson(request, '/api/git/file/get', {
      provider: 'github',
      token: 'ghp_route_test_token',
      repo: REPO,
      path: 'lanstock/sync.json'
    });

    expect(res.status).toBe(200);
    expect(fakeGit.getFile).toHaveBeenCalledWith({
      provider: 'github',
      token: 'ghp_route_test_token',
      repo: REPO,
      path: 'lanstock/sync.json'
    });
    expect(await res.json()).toEqual({ file: FILE });
  });

  it('POST /api/git/file/put -> git.putFile({provider, token, repo, path, message, contentBase64, version, revision})，返回提交信息', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const res = await postJson(request, '/api/git/file/put', {
      provider: 'github',
      token: 'ghp_route_test_token',
      repo: REPO,
      path: 'lanstock/sync.json',
      message: 'sync: update',
      contentBase64: 'e30=',
      version: 'sha-1',
      revision: 'sha-1'
    });

    expect(res.status).toBe(200);
    expect(fakeGit.putFile).toHaveBeenCalledWith(
      {
        provider: 'github',
        token: 'ghp_route_test_token',
        repo: REPO,
        path: 'lanstock/sync.json',
        message: 'sync: update',
        contentBase64: 'e30=',
        version: 'sha-1',
        revision: 'sha-1'
      },
      { signal: expect.any(AbortSignal) }
    );
    expect(await res.json()).toEqual({ version: 'sha-2', revision: 'sha-2', commit: 'commit-2' });
  });

  it('POST /api/git/file/put 允许空字符串 contentBase64（新建空文件），version/revision 缺省为 undefined', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const res = await postJson(request, '/api/git/file/put', {
      provider: 'github',
      token: 't',
      repo: REPO,
      path: 'lanstock/empty.json',
      message: 'sync: empty file',
      contentBase64: ''
    });

    expect(res.status).toBe(200);
    const arg = fakeGit.putFile.mock.calls[0][0];
    expect(arg.contentBase64).toBe('');
    expect(arg.version).toBeUndefined();
    expect(arg.revision).toBeUndefined();
    expect(arg.repo).toEqual(REPO);
  });

  it('POST /api/git/file/put 透传设备提交身份 identity', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });
    const identity = { name: '车间测试电脑', email: 'lanstock+ws-01@lanstock.local' };
    const res = await postJson(request, '/api/git/file/put', {
      provider: 'github',
      token: 'ghp_route_test_token',
      repo: REPO,
      path: 'lanstock/sync.json',
      message: 'sync: update',
      contentBase64: 'e30=',
      version: 'sha-1',
      revision: 'sha-1',
      identity
    });
    expect(res.status).toBe(200);
    expect(fakeGit.putFile).toHaveBeenCalledWith(expect.objectContaining({ identity }), {
      signal: expect.any(AbortSignal)
    });
  });

  it('POST /api/git/files/put 透传多文件批量请求并返回创建/已存在列表', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });
    const identity = { name: '车间测试电脑', email: 'lanstock+ws-01@lanstock.local' };
    const files = [
      { path: 'lanstock-images/a.json', contentBase64: 'e30=' },
      { path: 'lanstock-images/b.json', contentBase64: 'e30=' }
    ];
    const res = await postJson(request, '/api/git/files/put', {
      provider: 'github',
      token: 'ghp_route_test_token',
      repo: REPO,
      message: 'sync: 立创主图 2 张',
      files,
      identity
    });
    expect(res.status).toBe(200);
    expect(fakeGit.putFiles).toHaveBeenCalledWith(
      {
        provider: 'github',
        token: 'ghp_route_test_token',
        repo: REPO,
        message: 'sync: 立创主图 2 张',
        files,
        identity
      },
      { signal: expect.any(AbortSignal) }
    );
    expect(await res.json()).toEqual({
      commit: 'commit-batch',
      created: ['lanstock-images/a.json', 'lanstock-images/b.json'],
      existing: []
    });
  });

  it('POST /api/git/files/put 缺少 files 时返回 400 且不调用服务', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });
    const res = await postJson(request, '/api/git/files/put', {
      provider: 'github',
      token: 'ghp_route_test_token',
      repo: REPO,
      message: 'sync'
    });
    expect(res.status).toBe(400);
    expect(fakeGit.putFiles).not.toHaveBeenCalled();
  });
});

describe('应用自动更新路由 /api/update/*', () => {
  function updateStatus(over: Partial<AppUpdateStatus> = {}): AppUpdateStatus {
    return {
      platform: 'windows',
      currentVersion: APP_VERSION,
      supported: true,
      installSupported: true,
      phase: 'idle',
      update: null,
      progress: 0,
      message: '',
      error: '',
      checkedAt: null,
      ...over
    };
  }

  it('GET /api/update/status 与 POST check/download/install 转发到更新控制器', async () => {
    const states = {
      status: updateStatus({ message: '初始状态' }),
      check: updateStatus({
        phase: 'available',
        update: {
          version: '0.3.0',
          tagName: 'v0.3.0',
          name: 'LanStock 0.3.0',
          notes: '更新说明',
          htmlUrl: 'https://github.com/lantiosity/LanStock/releases/tag/v0.3.0',
          publishedAt: '2026-12-31T00:00:00Z',
          prerelease: false,
          asset: {
            name: 'LanStock-0.3.0-windows-x64-portable.7z',
            url: 'https://github.com/lantiosity/LanStock/releases/download/v0.3.0/LanStock-0.3.0-windows-x64-portable.7z',
            size: 123,
            sha256: 'a'.repeat(64)
          }
        }
      }),
      download: updateStatus({ phase: 'downloading', progress: 12 }),
      install: updateStatus({ phase: 'installing', message: '正在重启并安装更新…' })
    };
    const updater = {
      getStatus: vi.fn(() => states.status),
      check: vi.fn(async () => states.check),
      download: vi.fn(async () => states.download),
      install: vi.fn(async () => states.install)
    };
    const { request } = await startApp({ updater, staticDir: MISSING_STATIC_DIR });

    const statusRes = await request('/api/update/status');
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual(states.status);
    expect(updater.getStatus).toHaveBeenCalledTimes(1);

    const checkRes = await request('/api/update/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'alpha' })
    });
    expect(checkRes.status).toBe(200);
    expect(await checkRes.json()).toEqual(states.check);
    expect(updater.check).toHaveBeenCalledTimes(1);
    expect(updater.check).toHaveBeenLastCalledWith('alpha');

    // 无效或缺失渠道时由控制器按当前版本选择默认渠道。
    const defaultCheckRes = await request('/api/update/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'gitee' })
    });
    expect(defaultCheckRes.status).toBe(200);
    expect(updater.check).toHaveBeenLastCalledWith(undefined);

    const downloadRes = await request('/api/update/download', { method: 'POST' });
    expect(downloadRes.status).toBe(200);
    expect(await downloadRes.json()).toEqual(states.download);
    expect(updater.download).toHaveBeenCalledTimes(1);

    const installRes = await request('/api/update/install', { method: 'POST' });
    expect(installRes.status).toBe(200);
    expect(await installRes.json()).toEqual(states.install);
    expect(updater.install).toHaveBeenCalledTimes(1);
  });

  it('未注入更新控制器（Web 服务）时 status 返回当前版本且不支持应用内安装', async () => {
    const { request } = await startApp({ staticDir: MISSING_STATIC_DIR });
    const res = await request('/api/update/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      platform: 'web',
      currentVersion: APP_VERSION,
      supported: false,
      installSupported: false,
      phase: 'idle'
    });
  });
});

describe('Git 路由的字段校验与错误映射', () => {
  it('请求体缺失 / 非 JSON Content-Type / 数组 / 空对象 -> 400 BAD_REQUEST JSON，不调用服务', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const noBody = await request('/api/git/verify', { method: 'POST' });
    expect(noBody.status).toBe(400);
    expect((await noBody.json()).error.code).toBe('BAD_REQUEST');

    const plainText = await request('/api/git/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'provider=github'
    });
    expect(plainText.status).toBe(400);
    expect((await plainText.json()).error.code).toBe('BAD_REQUEST');

    const arrayBody = await request('/api/git/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '[]'
    });
    expect(arrayBody.status).toBe(400);
    expect((await arrayBody.json()).error.code).toBe('BAD_REQUEST');

    const emptyObject = await postJson(request, '/api/git/verify', {});
    expect(emptyObject.status).toBe(400);
    const emptyBody = await emptyObject.json();
    expect(emptyBody.error.code).toBe('BAD_REQUEST');
    expect(emptyBody.error.message).toContain('provider');

    expect(fakeGit.verify).not.toHaveBeenCalled();
  });

  it('非法 JSON 请求体 -> 400 BAD_REQUEST（中文提示），不泄露解析器堆栈', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const res = await request('/api/git/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"provider": "github", "token": '
    });

    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json();
    expect(body).toEqual({ error: { code: 'BAD_REQUEST', message: '请求体不是有效的 JSON' } });
    expect(fakeGit.verify).not.toHaveBeenCalled();
  });

  it('provider / token 缺失或非法 -> 400 BAD_REQUEST', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const cases: Array<[Record<string, unknown>, string]> = [
      [{ token: 't' }, 'provider'],
      [{ provider: '', token: 't' }, 'provider'],
      [{ provider: 'bitbucket', token: 't' }, 'provider'],
      [{ provider: 'github' }, 'token'],
      [{ provider: 'github', token: '' }, 'token'],
      [{ provider: 'github', token: '   ' }, 'token'],
      [{ provider: 'github', token: 123 }, 'token']
    ];
    for (const [body, keyword] of cases) {
      const res = await postJson(request, '/api/git/verify', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      const json = await res.json();
      expect(json.error.code).toBe('BAD_REQUEST');
      expect(json.error.message).toContain(keyword);
    }
    expect(fakeGit.verify).not.toHaveBeenCalled();
  });

  it('repo/create：name 缺失 / 空白 / 非字符串，description 非字符串 -> 400 BAD_REQUEST', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const cases: Array<Record<string, unknown>> = [
      { provider: 'github', token: 't' },
      { provider: 'github', token: 't', name: '' },
      { provider: 'github', token: 't', name: '   ' },
      { provider: 'github', token: 't', name: 123 },
      { provider: 'github', token: 't', name: 'repo', description: 42 },
      { provider: 'github', token: 't', name: 'repo', description: { text: 'x' } }
    ];
    for (const body of cases) {
      const res = await postJson(request, '/api/git/repo/create', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).error.code).toBe('BAD_REQUEST');
    }
    expect(fakeGit.createRepo).not.toHaveBeenCalled();
  });

  it('repo/get：owner / repo 缺失，repoId 类型错误 -> 400 BAD_REQUEST', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const cases: Array<Record<string, unknown>> = [
      { provider: 'github', token: 't', repo: 'r' },
      { provider: 'github', token: 't', owner: 'o' },
      { provider: 'github', token: 't', owner: '', repo: 'r' },
      { provider: 'github', token: 't', owner: 'o', repo: 'r', repoId: { id: 1 } },
      { provider: 'github', token: 't', owner: 'o', repo: 'r', repoId: true }
    ];
    for (const body of cases) {
      const res = await postJson(request, '/api/git/repo/get', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).error.code).toBe('BAD_REQUEST');
    }
    expect(fakeGit.getRepo).not.toHaveBeenCalled();
  });

  it('file/get 与 file/put：repo / path / message / contentBase64 缺失或类型错误 -> 400 BAD_REQUEST', async () => {
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const badFileGet: Array<Record<string, unknown>> = [
      { provider: 'github', token: 't', path: 'a.json' },
      { provider: 'github', token: 't', repo: 'not-an-object', path: 'a.json' },
      { provider: 'github', token: 't', repo: [REPO], path: 'a.json' },
      { provider: 'github', token: 't', repo: REPO },
      { provider: 'github', token: 't', repo: REPO, path: '' },
      { provider: 'github', token: 't', repo: REPO, path: 123 }
    ];
    for (const body of badFileGet) {
      const res = await postJson(request, '/api/git/file/get', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).error.code).toBe('BAD_REQUEST');
    }

    const base = { provider: 'github', token: 't', repo: REPO, path: 'lanstock/sync.json', message: 'sync', contentBase64: 'e30=' };
    const badFilePut: Array<Record<string, unknown>> = [
      { ...base, repo: undefined },
      { ...base, path: undefined },
      { ...base, message: undefined },
      { ...base, message: '   ' },
      { ...base, contentBase64: undefined },
      { ...base, contentBase64: 123 },
      { ...base, contentBase64: null }
    ];
    for (const body of badFilePut) {
      const res = await postJson(request, '/api/git/file/put', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).error.code).toBe('BAD_REQUEST');
    }
    expect(fakeGit.getFile).not.toHaveBeenCalled();
    expect(fakeGit.putFile).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'AUTH', 'GitHub 身份验证失败，请检查访问令牌是否有效或已过期'],
    [403, 'FORBIDDEN', '没有权限执行该操作，请检查 GitHub 访问令牌的权限范围'],
    [404, 'NOT_FOUND', '未找到对应的 GitHub 仓库或文件'],
    [409, 'CONFLICT', '远程文件已发生变化或同名文件已存在，请先拉取最新数据后再重试'],
    [400, 'VALIDATION', 'GitHub 拒绝了本次请求，请检查填写内容后重试'],
    [429, 'RATE_LIMIT', 'GitHub 请求过于频繁，已触发限流，请稍后重试'],
    [502, 'UPSTREAM', 'GitHub 服务暂时不可用，请稍后重试'],
    [502, 'NETWORK', '无法连接 GitHub，请检查网络后重试'],
    [400, 'BAD_REQUEST', '缺少仓库信息 repo']
  ] as Array<[number, GitErrorCode, string]>)('GitServiceError(%i, %s) 按 status / code / message 原样映射为 JSON 错误', async (status, code, message) => {
    const fakeGit = makeFakeGit();
    fakeGit.verify.mockRejectedValueOnce(new GitServiceError(status, code, message));
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const res = await postJson(request, '/api/git/verify', { provider: 'github', token: 'ghp_route_test_token' });

    expect(res.status).toBe(status);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ error: { code, message } });
    expect(res.headers.get('content-security-policy')).toBeNull();
  });

  it('file/put 的 GitServiceError（CONFLICT 409）同样经统一错误中间件输出', async () => {
    const fakeGit = makeFakeGit();
    fakeGit.putFile.mockRejectedValueOnce(
      new GitServiceError(409, 'CONFLICT', '远程文件已发生变化或同名文件已存在，请先拉取最新数据后再重试')
    );
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });
    const res = await postJson(request, '/api/git/file/put', {
      provider: 'github',
      token: 't',
      repo: REPO,
      path: 'lanstock/sync.json',
      message: 'sync',
      contentBase64: 'e30='
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: { code: 'CONFLICT', message: '远程文件已发生变化或同名文件已存在，请先拉取最新数据后再重试' }
    });
  });

  it('Git 路由未知异常 -> 500 通用错误体，不泄露原始错误文本', async () => {
    const fakeGit = makeFakeGit();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeGit.createRepo.mockRejectedValueOnce(new Error('unexpected failure at C:\\secret\\path.ts:10 token=abc'));
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const res = await postJson(request, '/api/git/repo/create', { provider: 'github', token: 't', name: 'repo' });

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: { code: 'INTERNAL_ERROR', message: '服务器内部错误，请稍后重试' } });
    expect(text).not.toContain('secret');
    expect(text).not.toContain('token=abc');
    const logged = errorSpy.mock.calls.flat().map(String).join(' ');
    expect(logged).not.toContain('token=abc');
    expect(logged).not.toContain('secret');
  });
});

/* ========================================================================== */
/* API 404                                                                     */
/* ========================================================================== */

describe('API 404：未匹配的 /api 路径与不支持的方法均返回 JSON', () => {
  it.each([
    ['GET', '/api/unknown'],
    ['GET', '/api'],
    ['GET', '/api/'],
    ['POST', '/api/health'],
    ['DELETE', '/api/lcsc/search?q=C8734'],
    ['PUT', '/api/git/verify'],
    ['PATCH', '/api/git/file/put'],
    ['POST', '/api/lcsc/product/C8734']
  ])('%s %s -> 404 JSON {error:{code:NOT_FOUND}}', async (method, pathname) => {
    const fakeLcsc = makeFakeLcsc();
    const fakeGit = makeFakeGit();
    const { request } = await startApp({ lcsc: fakeLcsc.service, git: fakeGit.service, staticDir: MISSING_STATIC_DIR });

    const res = await request(pathname, { method });

    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('content-security-policy')).toBeNull();
    const body = await res.json();
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.message).toMatch(/[\u4e00-\u9fa5]/);
    expect(fakeLcsc.searchLcsc).not.toHaveBeenCalled();
    expect(fakeLcsc.getLcscProduct).not.toHaveBeenCalled();
    expect(fakeGit.verify).not.toHaveBeenCalled();
  });

  it('静态站点存在时 /api 下的未知路径也不会回退到 index.html', async () => {
    const staticDir = makeStaticDir({ 'index.html': '<html><body>LanStock SPA</body></html>' });
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: makeFakeGit().service, staticDir });

    const res = await request('/api/not-a-real-endpoint', { headers: { Accept: 'text/html' } });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.text()).not.toContain('LanStock SPA');
  });
});

/* ========================================================================== */
/* 生产静态托管                                                                 */
/* ========================================================================== */

const INDEX_HTML =
  '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"/><title>LanStock</title></head><body><div id="root">LanStock SPA Shell</div></body></html>';

function makeSiteDir(): string {
  return makeStaticDir({
    'index.html': INDEX_HTML,
    'assets/app-abc123.js': 'console.log("lanstock asset");',
    'assets/app-abc123.css': 'body{color:#153e35}',
    'assets/fonts/demo.woff2': 'font-bytes',
    'sw.js': 'self.addEventListener("fetch", () => {});',
    'registerSW.js': '// register service worker',
    'workbox-1a2b3c4d.js': '// workbox runtime',
    'manifest.webmanifest': '{"name":"LanStock","short_name":"LanStock"}',
    'favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>',
    'icons/icon-192.png': 'not-a-real-png-but-served'
  });
}

describe('生产静态托管（存在 index.html 时）', () => {
  it('GET /（Accept: text/html）返回 index.html：200、no-cache、CSP 与安全头', async () => {
    const staticDir = makeSiteDir();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: makeFakeGit().service, staticDir });

    const res = await request('/', { headers: { Accept: 'text/html' } });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
    expectSecurityHeaders(res);
    expect(await res.text()).toBe(INDEX_HTML);
  });

  it('SPA 深链接（/items/abc-123）在 Accept 含 text/html 时回退 index.html', async () => {
    const staticDir = makeSiteDir();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: makeFakeGit().service, staticDir });

    for (const pathname of ['/items/abc-123', '/settings/sync', '/a/b/c/', '/items/abc-123?tab=stock']) {
      const res = await request(pathname, {
        headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
      });
      expect(res.status, pathname).toBe(200);
      expect(res.headers.get('content-type'), pathname).toContain('text/html');
      expect(res.headers.get('cache-control'), pathname).toBe('no-cache');
      expect(res.headers.get('content-security-policy'), pathname).toBe(CONTENT_SECURITY_POLICY);
      expect(await res.text(), pathname).toBe(INDEX_HTML);
    }
  });

  it('非 HTML 请求（Accept: application/json 或默认 */*）不会回退，返回 404 JSON', async () => {
    const staticDir = makeSiteDir();
    const { baseUrl, request } = await startApp({ lcsc: makeFakeLcsc().service, git: makeFakeGit().service, staticDir });

    const jsonAccept = await request('/items/abc-123', { headers: { Accept: 'application/json' } });
    expect(jsonAccept.status).toBe(404);
    expect(jsonAccept.headers.get('content-type')).toContain('application/json');
    expect(await jsonAccept.text()).not.toContain('LanStock SPA Shell');

    // 原生 fetch 默认 Accept: */*
    const defaultAccept = await fetch(`${baseUrl}/items/abc-123`);
    expect(defaultAccept.status).toBe(404);
    expect(defaultAccept.headers.get('content-type')).toContain('application/json');
    expect(await defaultAccept.text()).not.toContain('LanStock SPA Shell');
  });

  it('带扩展名的缺失静态文件即使 Accept: text/html 也返回 404，不回落 index.html', async () => {
    const staticDir = makeSiteDir();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: makeFakeGit().service, staticDir });

    for (const pathname of ['/assets/missing-abc123.js', '/assets/missing.css', '/missing.js', '/sw-missing.js', '/icons/missing.png']) {
      const res = await request(pathname, { headers: { Accept: 'text/html' } });
      expect(res.status, pathname).toBe(404);
      const text = await res.text();
      expect(text, pathname).not.toContain('LanStock SPA Shell');
      expect(res.headers.get('content-type'), pathname).toContain('application/json');
    }
  });

  it('assets/* 长缓存（immutable）且同样带 CSP 与安全头', async () => {
    const staticDir = makeSiteDir();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: makeFakeGit().service, staticDir });

    const js = await request('/assets/app-abc123.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toContain('javascript');
    expect(js.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(js.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
    expectSecurityHeaders(js);
    expect(await js.text()).toBe('console.log("lanstock asset");');

    const css = await request('/assets/app-abc123.css');
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toContain('text/css');
    expect(css.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    const nested = await request('/assets/fonts/demo.woff2');
    expect(nested.status).toBe(200);
    expect(nested.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
  });

  it('index.html / sw.js / registerSW.js / workbox-*.js / manifest.webmanifest 均不缓存（no-cache）', async () => {
    const staticDir = makeSiteDir();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: makeFakeGit().service, staticDir });

    for (const pathname of ['/index.html', '/sw.js', '/registerSW.js', '/workbox-1a2b3c4d.js', '/manifest.webmanifest']) {
      const res = await request(pathname);
      expect(res.status, pathname).toBe(200);
      expect(res.headers.get('cache-control'), pathname).toBe('no-cache');
      expect(res.headers.get('content-security-policy'), pathname).toBe(CONTENT_SECURITY_POLICY);
      await res.text();
    }
  });

  it('其它公共静态资源（favicon / icons）返回 200 并短缓存', async () => {
    const staticDir = makeSiteDir();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: makeFakeGit().service, staticDir });

    const favicon = await request('/favicon.svg');
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(favicon.headers.get('content-type')).toContain('image/svg+xml');

    const icon = await request('/icons/icon-192.png');
    expect(icon.status).toBe(200);
    expect(icon.headers.get('cache-control')).toBe('public, max-age=3600');
    await icon.arrayBuffer();
  });

  it('HEAD 请求深链接返回 index.html 的响应头（无响应体）', async () => {
    const staticDir = makeSiteDir();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: makeFakeGit().service, staticDir });

    const res = await request('/items/abc-123', { method: 'HEAD', headers: { Accept: 'text/html' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(await res.text()).toBe('');
  });

  it('非 GET/HEAD 请求（POST /items/abc-123）不回退，返回 404 JSON', async () => {
    const staticDir = makeSiteDir();
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: makeFakeGit().service, staticDir });

    const res = await request('/items/abc-123', { method: 'POST', headers: { Accept: 'text/html' } });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect((await res.json()).error.code).toBe('NOT_FOUND');
  });

  it('静态站点存在时 API 仍然优先：/api/health 返回 JSON（无 CSP），/api/lcsc/search 正常工作', async () => {
    const staticDir = makeSiteDir();
    const fakeLcsc = makeFakeLcsc();
    const { request } = await startApp({ lcsc: fakeLcsc.service, git: makeFakeGit().service, staticDir });

    const health = await request('/api/health', { headers: { Accept: 'text/html' } });
    expect(health.status).toBe(200);
    expect(health.headers.get('content-type')).toContain('application/json');
    expect(health.headers.get('content-security-policy')).toBeNull();
    expect(health.headers.get('cache-control')).toBe('no-store');
    expect((await health.json()).ok).toBe(true);

    const search = await request('/api/lcsc/search?q=C8734', { headers: { Accept: 'text/html' } });
    expect(search.status).toBe(200);
    expect((await search.json()).items[0].lcscCode).toBe('C8734');
    expect(fakeLcsc.searchLcsc).toHaveBeenCalledWith('C8734', 1);
  });
});

describe('未构建 / 无 index.html 时不托管静态资源', () => {
  it('staticDir 不存在：/ 与深链接返回 404 JSON，/api/health 正常', async () => {
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: makeFakeGit().service, staticDir: MISSING_STATIC_DIR });

    for (const pathname of ['/', '/items/abc', '/assets/app.js']) {
      const res = await request(pathname, { headers: { Accept: 'text/html' } });
      expect(res.status, pathname).toBe(404);
      expect(res.headers.get('content-type'), pathname).toContain('application/json');
      expect((await res.json()).error.code).toBe('NOT_FOUND');
    }

    const health = await request('/api/health');
    expect(health.status).toBe(200);
    expect((await health.json()).ok).toBe(true);
  });

  it('staticDir 存在但缺少 index.html：不托管任何静态文件，全部 404', async () => {
    const dirWithAssetsOnly = makeStaticDir({ 'assets/app-abc123.js': 'console.log("orphan asset");' });
    const { request } = await startApp({ lcsc: makeFakeLcsc().service, git: makeFakeGit().service, staticDir: dirWithAssetsOnly });

    const root = await request('/', { headers: { Accept: 'text/html' } });
    expect(root.status).toBe(404);
    expect(root.headers.get('content-type')).toContain('application/json');

    const asset = await request('/assets/app-abc123.js');
    expect(asset.status).toBe(404);
    expect(asset.headers.get('content-type')).toContain('application/json');
    expect(asset.headers.get('cache-control')).toBeNull();
    expect(await asset.text()).not.toContain('orphan asset');
  });

  it('staticCacheControl 纯函数：assets 长缓存、入口与 SW / manifest 不缓存、其余短缓存', () => {
    expect(staticCacheControl('assets/app-abc123.js')).toBe('public, max-age=31536000, immutable');
    expect(staticCacheControl('assets/fonts/demo.woff2')).toBe('public, max-age=31536000, immutable');
    expect(staticCacheControl('assets\\app-abc123.js')).toBe('public, max-age=31536000, immutable');
    expect(staticCacheControl('index.html')).toBe('no-cache');
    expect(staticCacheControl('nested/index.html')).toBe('no-cache');
    expect(staticCacheControl('sw.js')).toBe('no-cache');
    expect(staticCacheControl('js/sw.js')).toBe('no-cache');
    expect(staticCacheControl('registerSW.js')).toBe('no-cache');
    expect(staticCacheControl('manifest.webmanifest')).toBe('no-cache');
    expect(staticCacheControl('sub/manifest.webmanifest')).toBe('no-cache');
    expect(staticCacheControl('manifest.json')).toBe('no-cache');
    expect(staticCacheControl('workbox-1a2b3c4d.js')).toBe('no-cache');
    expect(staticCacheControl('favicon.svg')).toBe('public, max-age=3600');
    expect(staticCacheControl('icons/icon-192.png')).toBe('public, max-age=3600');
    expect(staticCacheControl('robots.txt')).toBe('public, max-age=3600');
  });
});

/* ========================================================================== */
/* createApp({ fetchImpl }) 默认装配的端到端集成（不触网）                         */
/* ========================================================================== */

describe('createApp({ fetchImpl })：默认立创服务与 Git 服务的真实装配（注入 fetch，不访问网络）', () => {
  it('立创搜索 / 商品查询走真实解析与缓存，GitLab verify 走真实 Git 服务', async () => {
    const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl: GitFetchLike = async (url, init) => {
      fetchCalls.push({ url, init });
      if (url === 'https://lceda.cn/api/eda/product/search') {
        const params = new URLSearchParams(String(init?.body ?? ''));
        const keyword = params.get('keyword') ?? '';
        if (keyword === 'FAILME') return new Response('upstream exploded', { status: 500 });
        const list =
          keyword.toUpperCase() === 'C999999'
            ? []
            : [
                {
                  id: 9243,
                  name: '主流增强型ARM Cortex-M3 MCU，具有64 KB Flash、72 MHz CPU',
                  catalogName: '单片机(MCU/MPU/SOC)',
                  code: 'C8734',
                  brandName: 'ST(意法半导体)',
                  model: 'STM32F103C8T6',
                  stockNumber: '87',
                  stockUnit: '个',
                  standard: 'LQFP-48(7x7)',
                  splitRatio: 1,
                  image: 'https://alimg.szlcsc.com/a.jpg',
                  packageNumber: 250,
                  packageUnit: '托盘',
                  priceList: [
                    { startNumber: 1, endNumber: 9, price: 8.9 },
                    { startNumber: 10, endNumber: -1, price: 7.69 }
                  ],
                  pdfFileUrl: '/upload/public/pdf/source/a.pdf'
                }
              ];
        return new Response(JSON.stringify({ code: 200, ok: true, result: { total: keyword === 'C999999' ? 0 : 14, productList: list } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url === 'https://item.szlcsc.com/9243.html') {
        return new Response('<html><body>no detail</body></html>', { status: 404 });
      }
      if (url === 'https://gitlab.com/api/v4/user') {
        const headers = init?.headers as Record<string, string>;
        expect(headers['PRIVATE-TOKEN']).toBe('glpat-integration-token');
    expect(headers['User-Agent']).toBe('LanStock/0.2.0');
        return new Response(
          JSON.stringify({ username: 'gl-user', name: 'GL User', avatar_url: 'https://a.example/x.png', web_url: 'https://gitlab.com/gl-user' }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ message: 'unexpected upstream call' }), { status: 500 });
    };

    const { request } = await startApp({ fetchImpl, staticDir: MISSING_STATIC_DIR });

    // 1) 立创搜索：真实夹具 -> 解析映射
    const search = await request('/api/lcsc/search?q=C8734');
    expect(search.status).toBe(200);
    const searchBody = (await search.json()) as LcscSearchResponse;
    expect(searchBody.items).toHaveLength(1);
    expect(searchBody.items[0]).toMatchObject({
      lcscCode: 'C8734',
      mpn: 'STM32F103C8T6',
      brand: 'ST(意法半导体)',
      price: 8.9,
      stock: 87,
      supplier: '立创商城'
    });
    expect(searchBody.total).toBe(14);
    expect(searchBody.totalPages).toBe(1);
    expect(searchBody.source).toBe('立创商城');
    expect(searchBody.fetchedAt).toBe(new Date(searchBody.fetchedAt).toISOString());

    // 2) 商品查询：小写编号 -> 精确匹配（大写 C8734 与上面的搜索共享缓存）
    const productLower = await request('/api/lcsc/product/c8734');
    expect(productLower.status).toBe(200);
    expect((await productLower.json()).item.lcscCode).toBe('C8734');
    const callsAfterLower = fetchCalls.filter((call) => call.url === 'https://lceda.cn/api/eda/product/search').length;
    expect(callsAfterLower).toBe(2); // k=C8734 与 k=c8734 两个缓存 key

    const productUpper = await request('/api/lcsc/product/C8734');
    expect(productUpper.status).toBe(200);
    expect((await productUpper.json()).item.mpn).toBe('STM32F103C8T6');
    expect(fetchCalls.filter((call) => call.url === 'https://lceda.cn/api/eda/product/search').length).toBe(2);

    // 3) 不存在的合法编号 -> 404
    const missing = await request('/api/lcsc/product/C999999');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: 'NOT_FOUND', message: '未找到该立创编号' } });

    // 4) 上游 500 -> 502 LCSC_UPSTREAM
    const upstream = await request('/api/lcsc/search?q=FAILME');
    expect(upstream.status).toBe(502);
    const upstreamBody = await upstream.json();
    expect(upstreamBody.error.code).toBe('LCSC_UPSTREAM');
    expect(upstreamBody.error.message).toContain('HTTP 500');
    expect(upstreamBody.error.message).not.toContain('upstream exploded');

    // 5) GitLab verify：真实 Git 服务 + 注入 fetch
    const verify = await postJson(request, '/api/git/verify', { provider: 'gitlab', token: 'glpat-integration-token' });
    expect(verify.status).toBe(200);
    const verifyText = await verify.text();
    expect(verifyText).not.toContain('glpat-integration-token');
    expect(JSON.parse(verifyText)).toEqual({
      account: {
        provider: 'gitlab',
        login: 'gl-user',
        name: 'GL User',
        avatarUrl: 'https://a.example/x.png',
        htmlUrl: 'https://gitlab.com/gl-user'
      }
    });
    expect(fetchCalls.map((call) => call.url)).toContain('https://gitlab.com/api/v4/user');
  });

  it('Git 上游 401 经应用层映射为 401 AUTH，错误响应中不包含令牌', async () => {
    const token = 'glpat-super-secret-token-987654';
    const fetchImpl: GitFetchLike = async (url) => {
      if (url === 'https://gitlab.com/api/v4/user') {
        return new Response(
          JSON.stringify({ message: `401 Unauthorized: invalid token ${token} access_token=${token}` }),
          { status: 401, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };
    const { request } = await startApp({ fetchImpl, staticDir: MISSING_STATIC_DIR });

    const res = await postJson(request, '/api/git/verify', { provider: 'gitlab', token });
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain(token);
    const body = JSON.parse(text);
    expect(body.error.code).toBe('AUTH');
    expect(body.error.message).toContain('GitLab 身份验证失败');
    expect(body.error.message).toContain('***');
  });
});

/* ========================================================================== */
/* server/index.ts 工具函数与 startServer                                       */
/* ========================================================================== */

describe('server/index.ts：端口 / 主机 / 访问地址解析', () => {
  it('parsePort：缺省与非法值回落到 8787，合法值（含 0）原样使用', () => {
    expect(parsePort(undefined)).toBe(8787);
    expect(parsePort('')).toBe(8787);
    expect(parsePort('   ')).toBe(8787);
    expect(parsePort('abc')).toBe(8787);
    expect(parsePort('12.5')).toBe(8787);
    expect(parsePort('-1')).toBe(8787);
    expect(parsePort('65536')).toBe(8787);
    expect(parsePort('9000')).toBe(9000);
    expect(parsePort(' 8080 ')).toBe(8080);
    expect(parsePort('0')).toBe(0);
  });

  it('normalizeHost：缺省或空白回落到 0.0.0.0，否则原样 trim', () => {
    expect(normalizeHost(undefined)).toBe('0.0.0.0');
    expect(normalizeHost('')).toBe('0.0.0.0');
    expect(normalizeHost('   ')).toBe('0.0.0.0');
    expect(normalizeHost(' 127.0.0.1 ')).toBe('127.0.0.1');
    expect(normalizeHost('::')).toBe('::');
  });

  const iface = (address: string, family: string | number, internal: boolean) =>
    ({ address, family, internal, netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: null }) as unknown as os.NetworkInterfaceInfo;

  it('collectLanIPv4Addresses：只保留非回环 IPv4 并去重', () => {
    const interfaces = {
      lo: [iface('127.0.0.1', 'IPv4', true), iface('::1', 'IPv6', true)],
      eth0: [iface('192.168.1.5', 'IPv4', false), iface('fe80::1', 'IPv6', false), iface('10.0.0.8', 4, false)],
      wifi: [iface('192.168.1.5', 'IPv4', false), iface('169.254.10.20', 'IPv4', false)],
      docker0: [iface('172.17.0.1', 'IPv4', false)],
      ghost: null as unknown as os.NetworkInterfaceInfo[]
    } as unknown as NodeJS.Dict<os.NetworkInterfaceInfo[]>;

    expect(collectLanIPv4Addresses(interfaces)).toEqual(['192.168.1.5', '10.0.0.8', '169.254.10.20', '172.17.0.1']);
    expect(collectLanIPv4Addresses({})).toEqual([]);
  });

  it('describeAccessUrls：通配监听给出 localhost 与全部网卡 IPv4；回环监听只给 localhost；指定 IP 只给实际地址', () => {
    expect(describeAccessUrls(8787, '0.0.0.0', ['192.168.1.5', '10.0.0.8'])).toEqual({
      local: ['http://localhost:8787'],
      lan: ['http://192.168.1.5:8787', 'http://10.0.0.8:8787']
    });
    expect(describeAccessUrls(8787, '::', ['192.168.1.5'])).toEqual({
      local: ['http://localhost:8787'],
      lan: ['http://192.168.1.5:8787']
    });
    expect(describeAccessUrls(9000, '0.0.0.0', [])).toEqual({ local: ['http://localhost:9000'], lan: [] });
    expect(describeAccessUrls(8787, '127.0.0.1', ['192.168.1.5'])).toEqual({
      local: ['http://localhost:8787'],
      lan: []
    });
    expect(describeAccessUrls(8787, 'localhost', [])).toEqual({ local: ['http://localhost:8787'], lan: [] });
    expect(describeAccessUrls(8787, '192.168.1.5', ['192.168.1.5'])).toEqual({
      local: ['http://192.168.1.5:8787'],
      lan: []
    });
    expect(describeAccessUrls(8787, 'fe80::1', [])).toEqual({ local: ['http://[fe80::1]:8787'], lan: [] });
  });

  it('isDirectExecution：仅当 argv[1] 指向当前模块文件时为 true', () => {
    const selfPath = path.resolve('server/index.ts');
    const selfUrl = pathToFileURL(selfPath).href;
    expect(isDirectExecution(['node', selfPath], selfUrl)).toBe(true);
    expect(isDirectExecution(['node', path.resolve('server/app.ts')], selfUrl)).toBe(false);
    expect(isDirectExecution(['node'], selfUrl)).toBe(false);
    expect(isDirectExecution(['node', selfPath], 'not-a-valid-url')).toBe(false);
    // 当前测试进程的 argv[1] 是 vitest，不是 index.ts -> 导入 index.ts 不会触发监听
    expect(isDirectExecution()).toBe(false);
  });

  it('startServer：监听随机端口、打印 localhost 访问地址、/api/health 可访问，可正常关闭', async () => {
    const logs: string[] = [];
    const server = startServer({
      port: 0,
      host: '127.0.0.1',
      staticDir: MISSING_STATIC_DIR,
      log: (line) => logs.push(line)
    });
    openServers.push(server);
    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once('listening', () => resolve());
      server.once('error', reject);
    });

    const { port } = server.address() as AddressInfo;
    expect(port).toBeGreaterThan(0);

    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as HealthResponse;
    expect(body).toMatchObject({ ok: true, version: APP_VERSION });

    const joined = logs.join('\n');
    expect(joined).toContain('LanStock');
    expect(joined).toContain(`http://localhost:${port}`);
    // 只绑定了回环地址时不应打印局域网地址
    expect(joined).not.toContain('局域网访问');
    // 不打印任何令牌类敏感信息
    expect(joined).not.toMatch(/token|secret|password/i);

    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    expect(server.listening).toBe(false);
  });
});
