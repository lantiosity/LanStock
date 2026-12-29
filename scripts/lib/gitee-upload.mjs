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

// GitHub 托管 runner 到 Gitee 的持续上传吞吐可能低至约 20 KB/s，100 MiB 附件需预留约 90 分钟；
// 总超时设为 2 小时，避免大文件在即将完成时被误判超时，同时仍低于 Actions 作业 6 小时上限。
export const DEFAULT_UPLOAD_TOTAL_TIMEOUT_MS = 120 * 60 * 1000;
export const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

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
