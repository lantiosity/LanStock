import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { describeUploadError, runWithConcurrency, uploadMultipartFile } from '../../scripts/lib/gitee-upload.mjs';

const servers: http.Server[] = [];
const tempDirs: string[] = [];

async function makeTempFile(content: Buffer): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lanstock-gitee-upload-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'LanStock-test.apk');
  await fs.writeFile(file, content);
  return file;
}

async function startServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/attach_files`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
    )
  );
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Gitee 附件上传（流式 multipart）', () => {
  it('使用显式 Content-Length 流式上传文件，Authorization 只出现在请求头', async () => {
    const content = Buffer.from('LanStock upload test payload\n'.repeat(2000));
    const filePath = await makeTempFile(content);
    let captured: {
      method?: string;
      url?: string;
      headers?: http.IncomingHttpHeaders;
      body?: Buffer;
    } = {};
    const url = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        captured = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'att-1', name: 'LanStock-test.apk' }));
      });
    });

    const progress: Array<{ sent: number; total: number; percent: number }> = [];
    const result = await uploadMultipartFile({
      url,
      token: 'test-token-value',
      filePath,
      fileName: 'LanStock-test.apk',
      totalTimeoutMs: 10_000,
      idleTimeoutMs: 5_000,
      onProgress: (item) => progress.push(item)
    });

    expect(result).toEqual({ status: 200, body: JSON.stringify({ id: 'att-1', name: 'LanStock-test.apk' }) });
    expect(captured.method).toBe('POST');
    expect(captured.url).toBe('/attach_files');
    expect(captured.headers?.authorization).toBe('Bearer test-token-value');
    expect(captured.headers?.['content-type']).toMatch(/^multipart\/form-data; boundary=----LanStock[0-9a-f]+$/);
    expect(captured.headers?.['content-length']).toBe(String(captured.body?.length));
    expect(captured.body?.length).toBeGreaterThan(content.length);
    const raw = captured.body?.toString('utf8') ?? '';
    expect(raw).toContain('Content-Disposition: form-data; name="file"; filename="LanStock-test.apk"');
    expect(raw).toContain('Content-Type: application/octet-stream');
    expect(raw.includes(content.toString('utf8'))).toBe(true);
    expect(raw.endsWith('--\r\n')).toBe(true);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)).toEqual({ sent: content.length, total: content.length, percent: 100 });
  });

  it('返回非 2xx 响应状态供上层映射（不把 Token 写入错误或 URL）', async () => {
    const filePath = await makeTempFile(Buffer.from('data'));
    const url = await startServer((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'invalid token' }));
    });
    const result = await uploadMultipartFile({
      url,
      token: 'secret-token-should-not-leak',
      filePath,
      fileName: 'LanStock-test.apk',
      totalTimeoutMs: 10_000,
      idleTimeoutMs: 5_000
    });
    expect(result.status).toBe(401);
    expect(result.body).toContain('invalid token');
    expect(result.body).not.toContain('secret-token-should-not-leak');
  });

  it('服务端长时间无响应时按总超时中止，并给出可读原因', async () => {
    const filePath = await makeTempFile(Buffer.from('data'));
    const url = await startServer((req) => {
      req.resume();
      // 故意不返回响应，模拟上传长期挂起。
    });
    await expect(
      uploadMultipartFile({
        url,
        token: 'test-token',
        filePath,
        fileName: 'LanStock-test.apk',
        totalTimeoutMs: 150,
        idleTimeoutMs: 5_000
      })
    ).rejects.toThrow(/上传超过 1 分钟，已中止/);
  });

  it('describeUploadError 递归显示底层 cause 与 Node 网络错误码', () => {
    const wrapped = new TypeError('fetch failed', {
      cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' })
    });
    const text = describeUploadError(wrapped);
    expect(text).toContain('fetch failed');
    expect(text).toContain('Headers Timeout Error');
    expect(text).toContain('UND_ERR_HEADERS_TIMEOUT');
    expect(describeUploadError(new Error('上传附件失败（HTTP 401）'))).toBe('上传附件失败（HTTP 401）');
    expect(describeUploadError(null)).toBe('未知网络错误');
  });

  it('runWithConcurrency 按并发上限处理全部条目', async () => {
    let active = 0;
    let maxActive = 0;
    const seen: number[] = [];
    await runWithConcurrency([0, 1, 2, 3, 4, 5, 6], 3, async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      seen.push(item);
      active -= 1;
    });
    expect(maxActive).toBe(3);
    expect(seen.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    const empty: number[] = [];
    await runWithConcurrency(empty, 3, async () => {
      throw new Error('should not run');
    });
  });
});
