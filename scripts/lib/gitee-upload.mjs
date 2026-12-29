/**
 * Gitee Release 附件上传：使用 Node 原生 http/https 流式 multipart。
 *
 * 不使用内置 fetch 的原因：Node/undici 默认 headersTimeout 为 300 秒，长耗时上传会在
 * 收到 Gitee 响应头之前抛出笼统的 "fetch failed"。这里使用独立的空闲超时与总超时，
 * 并按分块流式发送，保留明确的中文错误信息；Authorization 只写入请求头，不拼接 URL。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// GitHub 托管 runner 到 Gitee 的持续上传吞吐可能低至约 20 KB/s，100 MiB 附件需预留约 90 分钟；
// 总超时设为 2 小时，避免大文件在即将完成时被误判超时，同时仍低于 Actions 作业 6 小时上限。
export const DEFAULT_UPLOAD_TOTAL_TIMEOUT_MS = 120 * 60 * 1000;
export const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

// GitHub 资产下载与 Gitee 既有附件核对：大文件（<100 MB）流式处理，不整包读入内存。
export const DEFAULT_DOWNLOAD_TOTAL_TIMEOUT_MS = 20 * 60 * 1000;
export const DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_GITHUB_SUMS_BYTES = 1024 * 1024;
const METADATA_ASSET_NAMES = new Set(['SHA256SUMS.txt', 'manifest.json']);
const GITHUB_DOWNLOAD_HEADERS = {
  Accept: 'application/octet-stream',
  'User-Agent': 'LanStock-Gitee-Release-Sync',
  'Accept-Encoding': 'identity'
};

/** 递归提取 Error/cause 中的可读信息（含 Node 网络错误码），用于日志与用户提示。 */
export function describeUploadError(error) {
  const parts = [];
  const seen = new Set();
  const walk = (value, depth) => {
    if (value == null || depth > 5) return;
    if (typeof value === 'string') {
      const text = value.trim();
      if (text) parts.push(text);
      return;
    }
    if (typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    const message = typeof value.message === 'string' ? value.message.trim() : '';
    if (message) parts.push(message);
    const code = typeof value.code === 'string' ? value.code.trim() : '';
    if (code && !message.includes(code)) parts.push(code);
    if (value.errno != null && !message.includes(String(value.errno))) parts.push(`errno=${value.errno}`);
    if (typeof value.syscall === 'string' && value.syscall.trim() && !message.includes(value.syscall)) {
      parts.push(value.syscall.trim());
    }
    if (value.cause) walk(value.cause, depth + 1);
  };
  walk(error, 0);
  return [...new Set(parts)].join('：') || '未知网络错误';
}

/** 以固定并发度执行异步任务；全部完成或被 Promise.all 中断。 */
export async function runWithConcurrency(items, limit, worker) {
  if (!Array.isArray(items)) throw new TypeError('items 必须为数组');
  const workerCount = Math.min(items.length, Math.max(1, Math.floor(Number(limit) || 1)));
  if (workerCount === 0) return;
  let nextIndex = 0;
  const runners = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) return;
      await worker(items[current], current);
    }
  });
  await Promise.all(runners);
}

function sanitizeFileName(fileName) {
  return String(fileName).replace(/[\r\n"\\]/g, '_');
}

function validatePositive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

/**
 * 以 multipart/form-data 上传单个文件到 Gitee 附件接口。
 *
 * @param {object} options
 * @param {string} options.url
 * @param {string} options.token
 * @param {string} options.filePath
 * @param {string} options.fileName
 * @param {number} [options.totalTimeoutMs]
 * @param {number} [options.idleTimeoutMs]
 * @param {(progress: { sent: number; total: number; percent: number }) => void} [options.onProgress]
 * @returns {Promise<{ status: number; body: string }>}
 */
export async function uploadMultipartFile(options) {
  const {
    url,
    token,
    filePath,
    fileName,
    totalTimeoutMs = DEFAULT_UPLOAD_TOTAL_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_UPLOAD_IDLE_TIMEOUT_MS,
    onProgress
  } = options;
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`不支持的附件上传地址协议：${parsed.protocol}`);
  }
  const stat = await fsp.stat(filePath);
  if (!stat.isFile()) throw new Error(`附件不是普通文件：${fileName}`);
  const totalTimeout = validatePositive(totalTimeoutMs, DEFAULT_UPLOAD_TOTAL_TIMEOUT_MS);
  const idleTimeout = validatePositive(idleTimeoutMs, DEFAULT_UPLOAD_IDLE_TIMEOUT_MS);
  const transport = parsed.protocol === 'https:' ? https : http;

  const boundary = `----LanStock${crypto.randomBytes(16).toString('hex')}`;
  const safeName = sanitizeFileName(fileName);
  const prefix = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    'utf8'
  );
  const suffix = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const contentLength = prefix.length + stat.size + suffix.length;

  return await new Promise((resolve, reject) => {
    let settled = false;
    let fileStream = null;
    let totalTimer = null;
    let lastReportAt = 0;

    const cleanup = () => {
      if (totalTimer) clearTimeout(totalTimer);
      totalTimer = null;
      if (fileStream) fileStream.destroy();
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const req = transport.request(
      parsed,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(contentLength),
          'User-Agent': 'LanStock-Gitee-Release-Sync'
        }
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        let overflow = false;
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > MAX_RESPONSE_BYTES) {
            overflow = true;
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          cleanup();
          if (overflow) {
            reject(new Error('Gitee 上传响应体过大，已中止解析'));
            return;
          }
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('aborted', () => fail(new Error('Gitee 响应在传输完成前中断')));
        res.on('error', (error) => fail(error));
      }
    );

    req.setTimeout(idleTimeout, () => {
      req.destroy(new Error(`上传连接超过 ${Math.max(1, Math.round(idleTimeout / 60_000))} 分钟无活动，已中止`));
    });
    req.on('error', (error) => fail(error));
    totalTimer = setTimeout(() => {
      req.destroy(new Error(`上传超过 ${Math.max(1, Math.round(totalTimeout / 60_000))} 分钟，已中止`));
    }, totalTimeout);
    totalTimer.unref?.();

    fileStream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    let sent = 0;
    const report = (force) => {
      if (typeof onProgress !== 'function') return;
      const now = Date.now();
      if (!force && now - lastReportAt < 500) return;
      lastReportAt = now;
      try {
        onProgress({ sent, total: stat.size, percent: stat.size > 0 ? (sent / stat.size) * 100 : 100 });
      } catch {
        // 进度回调异常不影响上传。
      }
    };
    fileStream.on('data', (chunk) => {
      sent += chunk.length;
      report(false);
    });
    fileStream.on('error', (error) => {
      req.destroy(error);
    });
    fileStream.on('end', () => {
      if (settled) return;
      report(true);
      req.end(suffix);
    });
    req.write(prefix);
    fileStream.pipe(req, { end: false });
  });
}

/* --------------------------- 摘要、文件与下载校验 --------------------------- */

/** 计算文件 SHA-256（流式读取，不整体载入内存）。 */
export async function hashFile(filePath) {
  return await new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 将 `sha256:<hex>` 或 64 位十六进制摘要规范化为小写 hex；无法识别时返回空字符串。 */
export function normalizeSha256(value) {
  if (typeof value !== 'string') return '';
  const match = /^(?:sha256:)?([0-9a-fA-F]{64})$/.exec(value.trim());
  return match ? match[1].toLowerCase() : '';
}

/**
 * 解析 SHA256SUMS.txt（兼容 `sha256sum` 与二进制模式 `*` 前缀，按路径 basename 归档）。
 * 同一文件名存在相互矛盾的摘要时丢弃该条目，避免采用任一不可信值。
 */
export function parseSha256Sums(text) {
  const result = new Map();
  const conflicted = new Set();
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const file = match[2].trim().replace(/\\/g, '/').split('/').filter(Boolean).pop();
    if (!file) continue;
    const digest = match[1].toLowerCase();
    const previous = result.get(file);
    if (previous && previous !== digest) {
      result.delete(file);
      conflicted.add(file);
      continue;
    }
    if (!previous && !conflicted.has(file)) result.set(file, digest);
  }
  return result;
}

/** 仅接受 https://github.com/ 下的资产下载地址，避免下载到非官方来源。 */
export function isGithubAssetUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname === 'github.com';
  } catch {
    return false;
  }
}

/** 本地发布目录中需要同步到 Gitee 的资产命名规则（与发布脚本产物保持一致）。 */
export function isReleaseAssetName(name) {
  if (METADATA_ASSET_NAMES.has(name)) return true;
  if (/^LanStock-.+-android-universal\.apk$/.test(name)) return true;
  // 完整包：Windows 新 7z / 旧 zip，Linux 新 tar.xz / 旧 tar.gz。
  if (/^LanStock-.+-windows-.+-portable\.(?:7z|zip)$/.test(name)) return true;
  if (/^LanStock-.+-linux-.+\.tar\.(?:xz|gz)$/.test(name)) return true;
  // OTA 增量包：Windows / Linux 均为 tar.xz，文件名携带实际 Electron 版本。
  if (/^LanStock-.+-(?:windows|linux)-.+-ota-electron[0-9A-Za-z.+-]+\.tar\.xz$/.test(name)) return true;
  return false;
}

/**
 * 收集本地发布目录内的文件（按文件名索引，先出现的为准）。
 * 旧版本脚本写入的 `gitee-assets/` 缓存目录会被整体忽略并记录，避免旧缓存被当作待上传来源。
 */
export async function collectReleaseFiles(releaseDir) {
  const files = new Map();
  const legacyCacheDirs = [];
  const duplicates = [];
  async function walk(current) {
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'gitee-assets') {
          legacyCacheDirs.push(full);
          continue;
        }
        await walk(full);
      } else if (entry.isFile()) {
        if (!files.has(entry.name)) files.set(entry.name, full);
        else duplicates.push(entry.name);
      }
    }
  }
  if (releaseDir) await walk(releaseDir);
  return { files, legacyCacheDirs, duplicates };
}

/**
 * 校验本地文件的大小与 SHA-256 是否与预期一致。
 * @returns {Promise<{ ok: boolean; actualSize: number; actualSha256: string; reason: string }>}
 */
export async function verifyFileAgainstExpected(filePath, expected = {}) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch (error) {
    return { ok: false, actualSize: 0, actualSha256: '', reason: `无法读取文件（${fileErrorCode(error)}）` };
  }
  if (!stat.isFile()) return { ok: false, actualSize: stat.size, actualSha256: '', reason: '不是普通文件' };
  const expectedSize = Number(expected.size);
  if (!Number.isFinite(expectedSize) || expectedSize <= 0) {
    return { ok: false, actualSize: stat.size, actualSha256: '', reason: '缺少可信的预期大小' };
  }
  if (stat.size !== expectedSize) {
    return {
      ok: false,
      actualSize: stat.size,
      actualSha256: '',
      reason: `大小不一致（期望 ${expectedSize} 字节，实际 ${stat.size} 字节）`
    };
  }
  const expectedSha256 = normalizeSha256(expected.sha256);
  if (!expectedSha256) {
    return { ok: false, actualSize: stat.size, actualSha256: '', reason: '缺少可信的 SHA-256 校验值' };
  }
  let actualSha256;
  try {
    actualSha256 = await hashFile(filePath);
  } catch (error) {
    return {
      ok: false,
      actualSize: stat.size,
      actualSha256: '',
      reason: `计算 SHA-256 失败（${fileErrorCode(error)}）`
    };
  }
  if (actualSha256 !== expectedSha256) {
    return { ok: false, actualSize: stat.size, actualSha256, reason: 'SHA-256 与预期不一致' };
  }
  return { ok: true, actualSize: stat.size, actualSha256, reason: '' };
}

/** 仅保留错误码，避免把本机绝对路径写入日志或错误信息。 */
function fileErrorCode(error) {
  const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
  return code || '读取失败';
}

/** 读取响应体（web ReadableStream），同时统计字节数与 SHA-256；超过 maxBytes 立即中止。 */
async function consumeResponseBody(response, { maxBytes = Infinity, onChunk, touch } = {}) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      if (typeof touch === 'function') touch();
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > maxBytes) throw new Error(`下载内容超过上限（${maxBytes} 字节）`);
      hash.update(value);
      if (typeof onChunk === 'function') await onChunk(value, size);
    }
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // 忽略取消失败的二次错误。
    }
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 忽略释放读锁失败。
    }
  }
  return { size, sha256: hash.digest('hex') };
}

async function fetchStreamWithTimeout({
  url,
  headers,
  fetchImpl = globalThis.fetch,
  totalTimeoutMs,
  idleTimeoutMs,
  label = '下载远端附件',
  consume
}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label}失败：下载地址无效`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`${label}失败：不支持的下载地址协议`);
  }
  if (typeof fetchImpl !== 'function') throw new Error(`${label}失败：当前环境不支持 fetch`);
  const controller = new AbortController();
  let timeoutMessage = '';
  let idleTimer = null;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timeoutMessage = `下载超过 ${Math.max(1, Math.round(idleTimeoutMs / 1000))} 秒无数据，已中止`;
      controller.abort(new Error(timeoutMessage));
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };
  const totalTimer = setTimeout(() => {
    timeoutMessage = `下载超过 ${Math.max(1, Math.round(totalTimeoutMs / 60_000))} 分钟，已中止`;
    controller.abort(new Error(timeoutMessage));
  }, totalTimeoutMs);
  totalTimer.unref?.();
  try {
    armIdle();
    const response = await fetchImpl(url, { headers, redirect: 'follow', signal: controller.signal });
    if (!response.ok || !response.body) throw new Error(`${label}失败（HTTP ${response.status}）`);
    return await consume(response, armIdle);
  } catch (error) {
    if (timeoutMessage) throw new Error(timeoutMessage, { cause: error });
    throw error;
  } finally {
    clearTimeout(totalTimer);
    if (idleTimer) clearTimeout(idleTimer);
  }
}

/**
 * 流式下载远端内容并返回字节数与 SHA-256（不整包读入内存、不落盘）。
 * 用于在不保留文件的情况下核对 Gitee 既有附件。
 */
export async function hashRemoteContent(options = {}) {
  const {
    url,
    headers = {},
    fetchImpl = globalThis.fetch,
    totalTimeoutMs = DEFAULT_DOWNLOAD_TOTAL_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS,
    maxBytes = Infinity,
    label = '下载远端附件'
  } = options;
  return await fetchStreamWithTimeout({
    url,
    headers,
    fetchImpl,
    totalTimeoutMs,
    idleTimeoutMs,
    label,
    consume: (response, armIdle) => consumeResponseBody(response, { maxBytes, touch: armIdle })
  });
}

/** 从 GitHub 官方地址读取小体积文本资产（如官方 SHA256SUMS.txt），并校验大小与已知摘要。 */
export async function fetchGithubTextAsset(options = {}) {
  const {
    url,
    expectedSize = 0,
    expectedSha256 = '',
    maxBytes = MAX_GITHUB_SUMS_BYTES,
    timeoutMs = 60_000,
    fetchImpl = globalThis.fetch,
    label = '下载 GitHub 资产'
  } = options;
  if (!isGithubAssetUrl(url)) throw new Error('GitHub 资产下载地址不受信任（仅允许 https://github.com/）');
  const expectedSizeNumber = Number(expectedSize);
  const hasExpectedSize = Number.isFinite(expectedSizeNumber) && expectedSizeNumber > 0;
  const sizeLimit = hasExpectedSize ? Math.min(maxBytes, expectedSizeNumber) : maxBytes;
  const chunks = [];
  const result = await fetchStreamWithTimeout({
    url,
    headers: GITHUB_DOWNLOAD_HEADERS,
    fetchImpl,
    totalTimeoutMs: timeoutMs,
    idleTimeoutMs: timeoutMs,
    label,
    consume: (response, armIdle) =>
      consumeResponseBody(response, {
        maxBytes: sizeLimit,
        touch: armIdle,
        onChunk: (chunk) => {
          chunks.push(Buffer.from(chunk));
        }
      })
  });
  if (hasExpectedSize && result.size !== expectedSizeNumber) {
    throw new Error(`下载的 GitHub 资产大小不一致（期望 ${expectedSizeNumber} 字节，实际 ${result.size} 字节）`);
  }
  const expected = normalizeSha256(expectedSha256);
  if (expected && result.sha256 !== expected) {
    throw new Error('下载的 GitHub 资产 SHA-256 与预期不一致');
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * 下载 GitHub 资产到本地文件并同时计算 SHA-256；只有大小与摘要都与预期一致才保留文件。
 * 任何失败都会删除已写入的文件，避免把半成品或错误内容留给上传步骤。
 */
export async function downloadVerifiedFile(options = {}) {
  const {
    url,
    filePath,
    expectedSize,
    expectedSha256,
    fetchImpl = globalThis.fetch,
    totalTimeoutMs = DEFAULT_DOWNLOAD_TOTAL_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS
  } = options;
  if (!isGithubAssetUrl(url)) throw new Error('GitHub 资产下载地址不受信任（仅允许 https://github.com/）');
  const size = Number(expectedSize);
  if (!Number.isFinite(size) || size <= 0) throw new Error('缺少可信的预期大小，拒绝下载 GitHub 资产');
  const expected = normalizeSha256(expectedSha256);
  if (!expected) throw new Error('缺少可信的 SHA-256 摘要，拒绝下载 GitHub 资产');
  if (typeof filePath !== 'string' || !filePath) throw new Error('缺少下载临时文件路径');
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const hash = crypto.createHash('sha256');
  let downloaded = 0;
  try {
    const result = await fetchStreamWithTimeout({
      url,
      headers: GITHUB_DOWNLOAD_HEADERS,
      fetchImpl,
      totalTimeoutMs,
      idleTimeoutMs,
      label: '下载 GitHub 资产',
      consume: async (response, armIdle) => {
        const meter = new Transform({
          transform(chunk, _encoding, callback) {
            armIdle();
            downloaded += chunk.length;
            if (downloaded > size) {
              callback(new Error(`下载内容超过预期大小（期望 ${size} 字节）`));
              return;
            }
            hash.update(chunk);
            callback(null, chunk);
          }
        });
        await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(filePath));
        return { size: downloaded, sha256: hash.digest('hex') };
      }
    });
    if (result.size !== size) {
      throw new Error(`下载的 GitHub 资产大小不一致（期望 ${size} 字节，实际 ${result.size} 字节）`);
    }
    if (result.sha256 !== expected) throw new Error('下载的 GitHub 资产 SHA-256 与预期不一致');
    return { size: result.size, sha256: result.sha256 };
  } catch (error) {
    await fsp.rm(filePath, { force: true }).catch(() => {});
    throw error;
  }
}

/* ------------------------------- 发布资产计划 ------------------------------- */

function sortAssetPlan(entries) {
  const priority = (name) =>
    name === 'SHA256SUMS.txt' ? 0 : name === 'manifest.json' ? 1 : name.endsWith('.apk') ? 2 : 3;
  return [...entries].sort((a, b) => priority(a.name) - priority(b.name) || a.name.localeCompare(b.name));
}

async function annotateLocalCandidate(entry) {
  entry.localSize = 0;
  entry.localStatus = 'missing';
  if (!entry.localPath) return;
  try {
    const stat = await fsp.stat(entry.localPath);
    if (!stat.isFile()) {
      entry.localPath = '';
      return;
    }
    entry.localSize = stat.size;
    if (entry.size > 0 && stat.size !== entry.size) entry.localStatus = 'size-mismatch';
    else if (!entry.sha256) entry.localStatus = 'no-checksum';
    else entry.localStatus = 'candidate';
  } catch {
    entry.localPath = '';
  }
}

async function buildGithubAssetPlan({ githubRelease, localFiles, fetchImpl, log }) {
  const entries = new Map();
  const remoteAssets = Array.isArray(githubRelease.assets) ? githubRelease.assets : [];
  for (const asset of remoteAssets) {
    if (!asset || typeof asset.name !== 'string' || !asset.name) continue;
    if (entries.has(asset.name)) {
      log?.warn?.(`GitHub 发行版返回了重复的资产名 ${asset.name}，仅采用第一个。`);
      continue;
    }
    const rawSize = Number(asset.size);
    const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.trunc(rawSize) : 0;
    const sha256 = normalizeSha256(asset.digest);
    entries.set(asset.name, {
      name: asset.name,
      size,
      sha256,
      digestSource: sha256 ? 'github-digest' : '',
      url: isGithubAssetUrl(asset.browser_download_url) ? asset.browser_download_url : '',
      localPath: localFiles instanceof Map ? localFiles.get(asset.name) ?? '' : '',
      localSize: 0,
      localStatus: 'missing',
      trusted: Boolean(sha256),
      problem: ''
    });
  }
  if (entries.size === 0) return [];

  // 旧资产可能没有 digest：只接受 GitHub 官方发行的 SHA256SUMS.txt（下载后校验），不读取本地同名文件。
  if ([...entries.values()].some((entry) => !entry.sha256)) {
    const sumsEntry = entries.get('SHA256SUMS.txt');
    let checksums = new Map();
    if (sumsEntry && sumsEntry.url) {
      try {
        const text = await fetchGithubTextAsset({
          url: sumsEntry.url,
          expectedSize: sumsEntry.size,
          expectedSha256: sumsEntry.sha256,
          fetchImpl
        });
        checksums = parseSha256Sums(text);
      } catch (error) {
        log?.warn?.(
          `读取 GitHub 官方 SHA256SUMS.txt 失败（${describeUploadError(error)}），缺少 digest 的资产将无法补全摘要。`
        );
      }
    } else if (!sumsEntry) {
      log?.warn?.('GitHub 发行版中没有 SHA256SUMS.txt，缺少 digest 的资产将无法补全摘要。');
    }
    for (const entry of entries.values()) {
      if (entry.sha256) continue;
      const digest = checksums.get(entry.name);
      if (digest) {
        entry.sha256 = digest;
        entry.digestSource = 'github-sha256sums';
        entry.trusted = true;
      }
    }
  }
  const plan = [...entries.values()];
  for (const entry of plan) {
    if (!entry.sha256) entry.problem = 'GitHub 未返回 digest，且官方 SHA256SUMS.txt 中没有该文件的摘要';
    await annotateLocalCandidate(entry);
  }
  return sortAssetPlan(plan);
}

async function readLocalManifest(releaseDir, tag, log) {
  const map = new Map();
  const ignore = (warning) => {
    log?.warn?.(warning);
    return { map, usable: false, found: false };
  };
  if (!releaseDir) return { map, usable: false, found: false };
  let text;
  try {
    text = await fsp.readFile(path.join(releaseDir, 'manifest.json'), 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      log?.warn?.(`读取本地 manifest.json 失败（${fileErrorCode(error)}），已忽略其校验值。`);
    }
    return { map, usable: false, found: false };
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    return ignore('本地 manifest.json 不是有效 JSON，已忽略其校验值且不会上传该文件。');
  }
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.artifacts)) {
    return ignore('本地 manifest.json 结构无效，已忽略其校验值且不会上传该文件。');
  }
  const expectedVersion = String(tag || '').replace(/^v/, '');
  if (expectedVersion && typeof manifest.version === 'string' && manifest.version !== expectedVersion) {
    return ignore(`本地 manifest.json 版本（${manifest.version}）与标签 ${tag} 不一致，已忽略其校验值且不会上传该文件。`);
  }
  for (const artifact of manifest.artifacts) {
    if (!artifact || typeof artifact.file !== 'string' || !artifact.file) continue;
    const name = artifact.file
      .replace(/\\/g, '/')
      .split('/')
      .filter(Boolean)
      .pop();
    if (!name) continue;
    const sha256 = normalizeSha256(artifact.sha256);
    const rawSize = Number(artifact.size);
    const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.trunc(rawSize) : 0;
    const previous = map.get(name);
    if (previous && (previous.sha256 !== sha256 || previous.size !== size)) {
      map.set(name, { sha256: '', size: 0, conflict: true });
      continue;
    }
    if (!previous) map.set(name, { sha256, size, conflict: false });
  }
  return { map, usable: true, found: true };
}

async function readLocalSha256Sums(releaseDir, log) {
  if (!releaseDir) return { map: new Map(), found: false };
  try {
    const text = await fsp.readFile(path.join(releaseDir, 'SHA256SUMS.txt'), 'utf8');
    return { map: parseSha256Sums(text), found: true };
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      log?.warn?.(`读取本地 SHA256SUMS.txt 失败（${fileErrorCode(error)}），已忽略其校验值。`);
    }
    return { map: new Map(), found: false };
  }
}

async function buildLocalAssetPlan({ localFiles, releaseDir, tag, log }) {
  const manifestInfo = await readLocalManifest(releaseDir, tag, log);
  const sumsInfo = await readLocalSha256Sums(releaseDir, log);
  const entries = [];

  // 本地回退只能以本地 manifest.json / SHA256SUMS.txt 作为信任起点；两者自身没有独立摘要，
  // 因此作为“本地校验基准”一并同步，并明确提示这一限制。
  const addMetadataAnchor = async (name) => {
    const filePath = localFiles.get(name) ?? (releaseDir ? path.join(releaseDir, name) : '');
    if (!filePath) return;
    try {
      const stat = await fsp.stat(filePath);
      if (!stat.isFile()) return;
      const sha256 = await hashFile(filePath);
      entries.push({
        name,
        size: stat.size,
        sha256,
        digestSource: 'local-metadata-anchor',
        url: '',
        localPath: filePath,
        localSize: stat.size,
        localStatus: 'candidate',
        trusted: true,
        problem: ''
      });
    } catch (error) {
      log?.warn?.(`无法读取本地 ${name}（${fileErrorCode(error)}），不会上传该文件。`);
    }
  };
  if (sumsInfo.found) await addMetadataAnchor('SHA256SUMS.txt');
  if (manifestInfo.usable) await addMetadataAnchor('manifest.json');

  const candidates = [];
  for (const [name, filePath] of localFiles) {
    if (METADATA_ASSET_NAMES.has(name) || !isReleaseAssetName(name)) continue;
    try {
      const stat = await fsp.stat(filePath);
      if (stat.isFile()) candidates.push({ name, filePath, stat });
    } catch {
      // 读取失败的候选文件不进入计划。
    }
  }
  if (!sumsInfo.found && !manifestInfo.usable) {
    if (candidates.length > 0) {
      throw new Error(
        `GitHub API 不可用，且本地发布目录缺少可用的 SHA256SUMS.txt / manifest.json，无法校验本地文件（${candidates
          .map((item) => item.name)
          .join('、')}），已拒绝上传。`
      );
    }
    return [];
  }
  log?.info?.('GitHub API 不可用：使用本地 manifest.json / SHA256SUMS.txt 作为校验基准（无法独立校验这两个元数据文件自身）。');

  const untrusted = [];
  for (const { name, filePath, stat } of candidates) {
    const sumsSha = sumsInfo.map.get(name) ?? '';
    const manifestEntry = manifestInfo.usable ? manifestInfo.map.get(name) : undefined;
    if (manifestEntry?.conflict) {
      untrusted.push(`${name}（manifest.json 中同一文件存在相互冲突的摘要或大小）`);
      continue;
    }
    const manSha = manifestEntry?.sha256 ?? '';
    if (sumsSha && manSha && sumsSha !== manSha) {
      untrusted.push(`${name}（SHA256SUMS.txt 与 manifest.json 的 SHA-256 不一致）`);
      continue;
    }
    const sha256 = sumsSha || manSha;
    if (!sha256) {
      untrusted.push(`${name}（本地 SHA256SUMS.txt / manifest.json 中没有校验值）`);
      continue;
    }
    const manSize = manifestEntry?.size ?? 0;
    const expectedSize = manSize > 0 ? manSize : stat.size;
    entries.push({
      name,
      size: expectedSize,
      sha256,
      digestSource: sumsSha && manSha ? 'local-manifest+sums' : manSha ? 'local-manifest' : 'local-sha256sums',
      url: '',
      localPath: filePath,
      localSize: stat.size,
      localStatus: manSize > 0 && stat.size !== manSize ? 'size-mismatch' : 'candidate',
      trusted: true,
      problem: stat.size !== expectedSize ? `本地文件大小 ${stat.size} 与预期 ${expectedSize} 不一致` : ''
    });
  }
  if (untrusted.length > 0) {
    throw new Error(
      `本地发布文件缺少可信的 SHA-256 校验值，已拒绝上传：${untrusted.join(
        '、'
      )}。请清理旧文件或重新生成 SHA256SUMS.txt / manifest.json。`
    );
  }
  if (manifestInfo.usable) {
    const present = new Set(candidates.map((item) => item.name));
    const missing = [...manifestInfo.map.entries()]
      .filter(([name, info]) => !METADATA_ASSET_NAMES.has(name) && !info.conflict && !present.has(name))
      .map(([name]) => name);
    if (missing.length > 0) log?.warn?.(`本地缺少 manifest.json 中登记的产物：${missing.join('、')}，已跳过。`);
  }
  return sortAssetPlan(entries);
}

/**
 * 构建待同步资产计划。
 *
 * - GitHub 可用时：size 与 SHA-256 只取自 GitHub 元数据（asset.size 与 asset.digest），
 *   digest 缺失时才从 GitHub 官方 SHA256SUMS.txt 补全；本地同名文件仅作为候选，不会覆盖预期值。
 * - GitHub 不可用时：回退到本地 manifest.json / SHA256SUMS.txt 得到的预期 hash/size；
 *   没有可信校验值的发布文件会直接报错，不会进入上传计划。
 */
export async function buildAssetPlan({
  githubRelease = null,
  localFiles = new Map(),
  releaseDir = '',
  tag = '',
  fetchImpl = globalThis.fetch,
  log = console
} = {}) {
  if (githubRelease) return await buildGithubAssetPlan({ githubRelease, localFiles, fetchImpl, log });
  return await buildLocalAssetPlan({ localFiles, releaseDir, tag, log });
}

/* ----------------------------- 本地来源校验与获取 ----------------------------- */

function assertTrustedAsset(asset) {
  if (!asset || typeof asset.name !== 'string' || !asset.name) throw new Error('发布资产缺少有效的文件名');
  const size = Number(asset.size);
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error(`发布资产 ${asset.name} 缺少可信的预期大小，已拒绝处理`);
  }
  if (!normalizeSha256(asset.sha256)) {
    throw new Error(`发布资产 ${asset.name} 缺少可信的 SHA-256 摘要，已拒绝上传或核对`);
  }
}

/**
 * 解析出经过校验的本地待上传文件：
 * - 本地候选文件必须大小与 SHA-256 都与预期一致，否则拒绝使用；
 * - 本地缺失或已过期时，仅从 GitHub 下载到临时目录并校验 size + SHA-256；
 * - 找不到可信来源时抛错，绝不返回未经校验的文件。
 */
export async function resolveVerifiedAssetSource(asset, options = {}) {
  const { downloadDir = '', fetchImpl = globalThis.fetch, log = console } = options;
  assertTrustedAsset(asset);
  const expected = { size: Number(asset.size), sha256: asset.sha256 };
  if (asset.localPath) {
    const check = await verifyFileAgainstExpected(asset.localPath, expected);
    if (check.ok) return { path: asset.localPath, origin: 'local', size: check.actualSize, sha256: check.actualSha256 };
    log?.warn?.(
      `  ! 本地文件 ${asset.name} 已过期或与预期不一致（${check.reason}），拒绝使用${
        asset.url ? '，改为从 GitHub 重新下载并校验' : ''
      }`
    );
  } else {
    log?.info?.(`  … 本地缺少 ${asset.name}${asset.url ? '，将从 GitHub 下载并校验' : ''}`);
  }
  if (!asset.url) {
    const reason = asset.localPath ? '本地文件与预期的 SHA-256 或大小不一致' : '本地文件缺失';
    throw new Error(`无法获得可信的发布文件 ${asset.name}：${reason}，且没有可用的 GitHub 下载地址`);
  }
  if (!downloadDir) throw new Error(`无法下载并校验 ${asset.name}：未提供临时目录`);
  const target = path.join(downloadDir, asset.name);
  log?.info?.(`  … 从 GitHub 下载并校验 ${asset.name}…`);
  const result = await downloadVerifiedFile({
    url: asset.url,
    filePath: target,
    expectedSize: expected.size,
    expectedSha256: expected.sha256,
    fetchImpl
  });
  return { path: target, origin: 'github', size: result.size, sha256: result.sha256 };
}

/* ------------------------------ Gitee 既有附件核对 ------------------------------ */

export function attachmentSize(attachment) {
  const size = Number(attachment?.size);
  return Number.isFinite(size) && size > 0 ? Math.trunc(size) : 0;
}

/** Gitee API 目前通常不返回 SHA-256；若未来返回 sha256 / digest / checksum 字段则优先采用。 */
export function attachmentDigest(attachment) {
  if (!attachment || typeof attachment !== 'object') return '';
  for (const key of ['sha256', 'digest', 'checksum', 'hash']) {
    const digest = normalizeSha256(attachment[key]);
    if (digest) return digest;
  }
  return '';
}

/**
 * 判断 Gitee 已有同名附件是否可视为“已同步”。
 *
 * 大小不同直接替换；大小相同但缺少摘要时不能仅凭 size 认定一致，必须通过 downloadHash
 * 流式下载计算 SHA-256 与预期比对；下载或校验失败一律返回 replace（由调用方删除后重传）。
 */
export async function evaluateGiteeAttachment(attachment, expected, options = {}) {
  const { downloadHash } = options;
  const name = expected?.name || attachment?.name || '';
  const expectedSha = normalizeSha256(expected?.sha256);
  const expectedSize = Number(expected?.size);
  if (!expectedSha) throw new Error(`发布资产 ${name || '(未知)'} 缺少可信的 SHA-256 摘要，无法核对 Gitee 附件`);
  if (!Number.isFinite(expectedSize) || expectedSize <= 0) {
    throw new Error(`发布资产 ${name || '(未知)'} 缺少可信的预期大小，无法核对 Gitee 附件`);
  }
  const remoteSize = attachmentSize(attachment);
  if (remoteSize > 0 && remoteSize !== expectedSize) {
    return {
      action: 'replace',
      verification: 'size',
      reason: `大小不一致（Gitee ${remoteSize} 字节，期望 ${expectedSize} 字节）`
    };
  }
  const remoteDigest = attachmentDigest(attachment);
  if (remoteDigest) {
    return remoteDigest === expectedSha
      ? { action: 'skip', verification: 'digest', reason: 'Gitee 返回的 SHA-256 与预期一致' }
      : { action: 'replace', verification: 'digest', reason: 'Gitee 返回的 SHA-256 与预期不一致' };
  }
  if (typeof downloadHash !== 'function') {
    return { action: 'replace', verification: 'none', reason: 'Gitee 未返回 SHA-256，且无法下载附件进行校验' };
  }
  let remote;
  try {
    remote = await downloadHash(attachment);
  } catch (error) {
    return { action: 'replace', verification: 'none', reason: `无法下载核对 Gitee 附件（${describeUploadError(error)}）` };
  }
  const remoteHash = normalizeSha256(remote?.sha256);
  if (!remoteHash) {
    return { action: 'replace', verification: 'none', reason: '下载核对未得到有效的 SHA-256' };
  }
  const downloadedSize = Number(remote?.size);
  if (Number.isFinite(downloadedSize) && downloadedSize > 0 && downloadedSize !== expectedSize) {
    return {
      action: 'replace',
      verification: 'sha256',
      reason: `下载内容大小不一致（Gitee ${downloadedSize} 字节，期望 ${expectedSize} 字节）`
    };
  }
  if (remoteHash !== expectedSha) {
    return { action: 'replace', verification: 'sha256', reason: 'Gitee 现有附件的 SHA-256 与预期不一致' };
  }
  return { action: 'skip', verification: 'sha256', reason: 'Gitee 现有附件的 SHA-256 与预期一致' };
}

/**
 * 同步单个附件：
 * 1. 核对同名附件，通过校验的保留并跳过；旧的/重复的附件删除；
 * 2. 需要上传时先解析并复核本地待上传文件（防止下载或解析后被改动），再删除旧附件并上传。
 */
export async function syncGiteeAsset({
  asset,
  attachments = [],
  downloadHash,
  deleteAttachment,
  resolveSource,
  upload,
  log = console
}) {
  assertTrustedAsset(asset);
  const expected = { name: asset.name, size: Number(asset.size), sha256: normalizeSha256(asset.sha256) };
  const sameName = (Array.isArray(attachments) ? attachments : []).filter(
    (attachment) => attachment && attachment.name === asset.name
  );
  const verified = [];
  const stale = [];
  for (const attachment of sameName) {
    const verdict = await evaluateGiteeAttachment(attachment, expected, { downloadHash });
    (verdict.action === 'skip' ? verified : stale).push({ attachment, verdict });
  }
  if (verified.length > 0) {
    for (const { attachment } of verified.slice(1)) {
      if (attachment.id == null) {
        throw new Error(`Gitee 存在重复的同名附件 ${asset.name} 且缺少附件 ID，无法清理，请手动处理后重试`);
      }
      log?.info?.(`  - 删除 Gitee 重复的同名附件 ${asset.name}（id=${attachment.id}），保留一份已校验附件`);
      await deleteAttachment(attachment);
    }
    for (const { attachment, verdict } of stale) {
      if (attachment.id == null) {
        throw new Error(`Gitee 同名旧附件 ${asset.name} 缺少附件 ID，无法清理，请手动处理后重试`);
      }
      log?.info?.(`  - 删除 Gitee 同名旧附件 ${asset.name}（id=${attachment.id}）：${verdict.reason}`);
      await deleteAttachment(attachment);
    }
    log?.info?.(
      `  = Gitee 已有同名附件 ${asset.name}（id=${verified[0].attachment.id ?? '?'}）：${verified[0].verdict.reason}，跳过上传`
    );
    return { status: 'skipped', kept: verified[0].attachment };
  }
  if (typeof resolveSource !== 'function') throw new Error(`缺少 ${asset.name} 的本地待上传文件解析器`);
  if (typeof upload !== 'function') throw new Error(`缺少 ${asset.name} 的上传函数`);
  const source = await resolveSource(asset);
  if (!source || typeof source.path !== 'string' || !source.path) {
    throw new Error(`未能获得 ${asset.name} 的待上传文件`);
  }
  // 上传前再次核对本地文件（含刚从 GitHub 下载到临时目录的文件），防止解析后被改动。
  const check = await verifyFileAgainstExpected(source.path, { size: expected.size, sha256: expected.sha256 });
  if (!check.ok) throw new Error(`上传前复核 ${asset.name} 失败：${check.reason}`);
  for (const { attachment, verdict } of stale) {
    if (attachment.id == null) {
      throw new Error(`Gitee 同名旧附件 ${asset.name} 缺少附件 ID，无法安全替换，请手动清理后重试`);
    }
    if (typeof deleteAttachment !== 'function') throw new Error(`缺少删除 Gitee 旧附件 ${asset.name} 的操作`);
    log?.info?.(`  - 删除 Gitee 旧附件 ${asset.name}（id=${attachment.id}）：${verdict.reason}，随后重新上传`);
    await deleteAttachment(attachment);
  }
  await upload(asset, source.path);
  return { status: 'uploaded', source };
}

/**
 * 上传完成后的二次核对：每个可上传资产必须有且仅有一个同名附件，大小一致；
 * 若 Gitee 未返回大小/摘要，则流式下载计算 SHA-256 后再确认。
 * @returns {Promise<string[]>} 问题列表（空数组表示通过）
 */
export async function verifyGiteeAttachmentsAfterUpload({ assets = [], attachments = [], downloadHash, log = console } = {}) {
  const problems = [];
  for (const asset of assets) {
    if (!asset || !asset.name) {
      problems.push('发布计划中存在缺少文件名的资产');
      continue;
    }
    const expectedSha = normalizeSha256(asset.sha256);
    if (!expectedSha) {
      problems.push(`${asset.name}：缺少可信的 SHA-256 摘要`);
      continue;
    }
    const sameName = (Array.isArray(attachments) ? attachments : []).filter(
      (attachment) => attachment && attachment.name === asset.name
    );
    if (sameName.length === 0) {
      problems.push(`上传后未在 Gitee 附件列表中找到 ${asset.name}`);
      continue;
    }
    if (sameName.length > 1) {
      problems.push(`Gitee 存在 ${sameName.length} 个同名附件 ${asset.name}，请清理后重试`);
      continue;
    }
    const attachment = sameName[0];
    const remoteSize = attachmentSize(attachment);
    if (remoteSize > 0 && remoteSize !== Number(asset.size)) {
      problems.push(
        `Gitee 附件 ${asset.name} 大小不符（Gitee ${remoteSize} 字节，期望 ${Number(asset.size)} 字节）`
      );
      continue;
    }
    const remoteDigest = attachmentDigest(attachment);
    if (remoteDigest) {
      if (remoteDigest !== expectedSha) problems.push(`Gitee 附件 ${asset.name} 的 SHA-256 与预期不一致`);
      continue;
    }
    if (remoteSize === 0) {
      if (typeof downloadHash !== 'function') {
        problems.push(`Gitee 附件 ${asset.name} 未返回大小与摘要，无法确认完整性`);
        continue;
      }
      const verdict = await evaluateGiteeAttachment(
        attachment,
        { name: asset.name, size: asset.size, sha256: expectedSha },
        { downloadHash }
      );
      if (verdict.action !== 'skip') problems.push(`Gitee 附件 ${asset.name} 复核失败：${verdict.reason}`);
    }
  }
  return problems;
}
