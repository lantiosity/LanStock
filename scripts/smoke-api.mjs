#!/usr/bin/env node
/**
 * LanStock API 冒烟脚本（不会读取、打印任何访问令牌）：
 *   node scripts/smoke-api.mjs
 *
 * 默认行为：在本地随机端口启动后端（优先使用构建产物 dist-server/index.mjs，
 * 不存在时通过 tsx 直接加载 server/index.ts），依次检查：
 *   1. GET /api/health
 *   2. GET /api/lcsc/search?q=...&page=1（真实上游）
 *   3. GET /api/lcsc/product/:code（真实上游）
 *   4. 如果 dist/index.html 存在，再确认静态首页与缓存头
 *
 * 可选环境变量：
 *   LANSTOCK_BASE_URL     已有服务的地址（如 http://127.0.0.1:8787）；设置后不再本地启动服务
 *   LANSTOCK_SMOKE_QUERY  立创搜索关键词（默认 STM32F103C8T6）
 *   LANSTOCK_SMOKE_CODE   立创商品编号（默认 C8734）
 */
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appVersion = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const query = process.env.LANSTOCK_SMOKE_QUERY || 'STM32F103C8T6';
const code = process.env.LANSTOCK_SMOKE_CODE || 'C8734';

let server = null;
let baseUrl = (process.env.LANSTOCK_BASE_URL || '').replace(/\/+$/, '');
let source = 'LANSTOCK_BASE_URL';

if (!baseUrl) {
  // tsup 在 "type": "module" 的工程里默认输出 index.js；同时兼容显式输出 index.mjs 的情况。
  const builtEntry = [path.join(root, 'dist-server', 'index.mjs'), path.join(root, 'dist-server', 'index.js')].find(
    (candidate) => existsSync(candidate)
  );
  let startServer;
  if (builtEntry) {
    const mod = await import(pathToFileURL(builtEntry).href);
    startServer = mod.startServer;
    source = `dist-server/${path.basename(builtEntry)}`;
  } else {
    const { tsImport } = await import('tsx/esm/api');
    const mod = await tsImport('../server/index.ts', import.meta.url);
    startServer = mod.startServer;
    source = 'server/index.ts（经 tsx 直接加载）';
  }
  server = startServer({ port: 0, host: '127.0.0.1', staticDir: path.join(root, 'dist'), log: () => {} });
  if (!server.listening) await once(server, 'listening');
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}

const failures = [];
function check(condition, message) {
  if (!condition) failures.push(message);
}

async function getJson(pathname) {
  const res = await fetch(baseUrl + pathname, { headers: { Accept: 'application/json' }, redirect: 'manual' });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

try {
  console.log(`LanStock API 冒烟检查 -> ${baseUrl}（服务来源：${source}）`);

  // 1) 健康检查
  const health = await getJson('/api/health');
  console.log(
    `[health] status=${health.status} ok=${health.body?.ok} version=${health.body?.version} time=${health.body?.time}`
  );
  check(
    health.status === 200 && health.body?.ok === true && health.body?.version === appVersion,
    '健康检查未返回预期结果'
  );

  // 2) 立创搜索（真实上游）
  const startedAt = Date.now();
  const search = await getJson(`/api/lcsc/search?q=${encodeURIComponent(query)}&page=1`);
  const elapsed = Date.now() - startedAt;
  const items = Array.isArray(search.body?.items) ? search.body.items : [];
  console.log(
    `[search] q=${query} status=${search.status} items=${items.length} total=${search.body?.total} page=${search.body?.page} pageSize=${search.body?.pageSize} totalPages=${search.body?.totalPages} fetchedAt=${search.body?.fetchedAt} (${elapsed}ms)`
  );
  for (const item of items.slice(0, 3)) {
    console.log(
      `  - ${item.lcscCode} | ${item.mpn} | ${item.brand} | ${item.pkg} | ¥${item.price} | 库存 ${item.stock}${item.isMro ? ' | MRO' : ''}`
    );
  }
  if (search.status !== 200) {
    console.log(`  error: ${search.body?.error?.code} ${search.body?.error?.message}`);
  }
  check(search.status === 200 && items.length > 0, '立创搜索未返回结果');

  // 3) 立创商品查询（按编号）
  const product = await getJson(`/api/lcsc/product/${encodeURIComponent(code)}`);
  const item = product.body?.item;
  console.log(
    `[product] code=${code} status=${product.status} item=${
      item ? `${item.lcscCode} | ${item.mpn} | ${item.brand} | ¥${item.price} | 库存 ${item.stock}` : JSON.stringify(product.body)
    }`
  );
  if (product.status === 200 && item) {
    console.log(`  datasheet: ${item.datasheetUrl || '(无)'}`);
    console.log(
      `  params: ${Object.keys(item.params || {}).length} 项；阶梯价 ${item.priceTiers?.length ?? 0} 档；minPackage=${item.minPackageQty}${item.minPackageUnit}`
    );
  }
  check(
    product.status === 200 && item && String(item.lcscCode).toUpperCase() === code.toUpperCase(),
    '立创商品查询未返回精确匹配的编号'
  );

  // 4) 如果本地有前端构建产物，顺带确认静态首页可访问
  if (existsSync(path.join(root, 'dist', 'index.html'))) {
    const res = await fetch(baseUrl + '/', { headers: { Accept: 'text/html' }, redirect: 'manual' });
    const text = await res.text();
    console.log(
      `[static] GET / status=${res.status} cache-control=${res.headers.get('cache-control')} bytes=${text.length}`
    );
    check(res.status === 200 && text.includes('<div id="root"'), '静态首页未按预期返回');
  } else {
    console.log('[static] 未发现 dist/index.html（尚未构建前端），跳过静态首页检查');
  }
} catch (error) {
  failures.push(`冒烟检查抛出异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  if (server) {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }
}

if (failures.length > 0) {
  console.error(`冒烟检查失败（${failures.length} 项）：`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exitCode = 1;
} else {
  console.log('冒烟检查全部通过');
}
