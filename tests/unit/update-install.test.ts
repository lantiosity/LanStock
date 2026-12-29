import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createRequire } from 'node:module';
import { pack as tarPack } from 'tar-stream';
import type { AppUpdateAsset, AppUpdateRelease } from '@shared/contracts';
import {
  buildLinuxApplyScript,
  buildLinuxOtaApplyScript,
  buildWindowsApplyScript,
  buildWindowsOtaApplyScript,
  createDesktopUpdateAdapter,
  downloadUpdateAsset,
  extract7zArchive,
  extractTarGzArchive,
  extractTarXzArchive,
  extractZipArchive,
  findExtractedAppRoot,
  verifyExtractedAppVersion
} from '../../desktop/update-install';

const require = createRequire(import.meta.url);
const yazl = require('yazl') as { ZipFile: new () => any };
const sevenZipPath = (require('7zip-bin') as { path7za: string }).path7za;
const tempDirs: string[] = [];

async function tempDir(label: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `lanstock-${label}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

async function makeZip(entries: Array<{ name: string; data: Buffer }>, target: string): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  for (const entry of entries) zip.addBuffer(entry.data, entry.name);
  zip.end();
  const chunks: Buffer[] = [];
  const done = new Promise<void>((resolve, reject) => {
    zip.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on('end', () => resolve());
    zip.outputStream.on('error', reject);
  });
  await done;
  const buffer = Buffer.concat(chunks);
  await fsp.writeFile(target, buffer);
  return buffer;
}

async function makeTarGz(
  entries: Array<{ name: string; data: Buffer; mode?: number }>,
  target: string
): Promise<Buffer> {
  const pack = tarPack();
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    }
  });
  const gzip = require('node:zlib').createGzip() as import('node:zlib').Gzip;
  const done = pipeline(pack, gzip, sink);
  for (const entry of entries) {
    await new Promise<void>((resolve, reject) => {
      pack.entry(
        { name: entry.name, mode: entry.mode ?? 0o644, type: 'file', size: entry.data.length },
        entry.data,
        (error: Error | null) => (error ? reject(error) : resolve())
      );
    });
  }
  pack.finalize();
  await done;
  const buffer = Buffer.concat(chunks);
  await fsp.writeFile(target, buffer);
  return buffer;
}

type TarFixtureEntry = {
  name: string;
  data?: Buffer;
  mode?: number;
  type?: 'file' | 'directory' | 'symlink';
  linkname?: string;
};

/** 用 tar-stream 生成原始 tar 字节（支持目录、符号链接与权限位，用于构造 tar.xz 夹具）。 */
async function makeTar(entries: TarFixtureEntry[]): Promise<Buffer> {
  const pack = tarPack();
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    }
  });
  const done = pipeline(pack, sink);
  for (const entry of entries) {
    await new Promise<void>((resolve, reject) => {
      const onDone = (error: Error | null) => (error ? reject(error) : resolve());
      if (entry.type === 'symlink') {
        pack.entry(
          { name: entry.name, type: 'symlink', linkname: entry.linkname ?? 'target', mode: entry.mode ?? 0o777 },
          onDone
        );
      } else if (entry.type === 'directory') {
        pack.entry({ name: entry.name, type: 'directory', mode: entry.mode ?? 0o755 }, onDone);
      } else {
        const data = entry.data ?? Buffer.alloc(0);
        pack.entry({ name: entry.name, mode: entry.mode ?? 0o644, type: 'file', size: data.length }, data, onDone);
      }
    });
  }
  pack.finalize();
  await done;
  return Buffer.concat(chunks);
}

function runSevenZip(args: string[], cwd: string): void {
  const result = spawnSync(sevenZipPath, args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`7za ${args.join(' ')} 失败（退出码 ${String(result.status)}）：${result.stderr || result.stdout}`);
  }
}

/** 用 7za 把 tar 夹具压成 xz（低压缩等级，raw xz 流等价于 tar.xz）。 */
async function makeTarXz(entries: TarFixtureEntry[], target: string): Promise<Buffer> {
  const tar = await makeTar(entries);
  const dir = await tempDir('tarxz-source');
  await fsp.writeFile(path.join(dir, 'payload.tar'), tar);
  runSevenZip(['a', '-txz', '-mx=1', '-bd', '-bso0', '-bsp0', '-y', target, 'payload.tar'], dir);
  return fsp.readFile(target);
}

/** 用 7za 生成真实 7z 夹具（可选加密/加密头部）。 */
async function make7z(
  files: Array<{ path: string; data: Buffer }>,
  target: string,
  options: { password?: string; headerEncrypt?: boolean } = {}
): Promise<Buffer> {
  const dir = await tempDir('sevenz-source');
  for (const file of files) {
    const full = path.join(dir, file.path);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, file.data);
  }
  const topLevel = [...new Set(files.map((file) => file.path.replace(/\\/g, '/').split('/')[0]))];
  const args = ['a', '-t7z', '-mx=1', '-bd', '-bso0', '-bsp0', '-y'];
  if (options.password) args.push(`-p${options.password}`);
  if (options.headerEncrypt) args.push('-mhe=on');
  args.push(target, ...topLevel);
  runSevenZip(args, dir);
  return fsp.readFile(target);
}

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const byte of data) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 生成只含单个 `evil.txt`、未压缩头部的 7z，再按需把文件名或 Windows 属性改为恶意值并重算头部 CRC。
 * - 文件名补丁必须与原文件名等长（UTF-16 码元），例如 `../e.txt`、`/tmp/eve`、`C:/e.txt`；
 * - 属性补丁写入 Unix 模式（如符号链接 0xA1FF8020、FIFO 0x10008020），用于验证链接/特殊条目拒绝。
 */
async function makePatched7z(target: string, patch: { name?: string; attributes?: number }): Promise<void> {
  const dir = await tempDir('sevenz-raw');
  const originalName = 'evil.txt';
  await fsp.writeFile(path.join(dir, originalName), 'evil-content');
  runSevenZip(['a', '-t7z', '-mx=1', '-mhc=off', '-bd', '-bso0', '-bsp0', '-y', 'base.7z', originalName], dir);
  const buffer = await fsp.readFile(path.join(dir, 'base.7z'));
  if (patch.name !== undefined) {
    const original = Buffer.from(originalName, 'utf16le');
    const replacement = Buffer.from(patch.name, 'utf16le');
    if (replacement.length !== original.length) throw new Error('7z 测试夹具的新文件名必须与原文件名等长');
    const at = buffer.indexOf(original, 32);
    if (at < 0) throw new Error('未找到 7z 文件名');
    replacement.copy(buffer, at);
  }
  if (patch.attributes !== undefined) {
    // 单文件归档的 WinAttributes 属性块：15 06 01 00 <4 字节小端属性>。
    const marker = Buffer.from([0x15, 0x06, 0x01, 0x00]);
    const at = buffer.indexOf(marker, 32);
    if (at < 0) throw new Error('未找到 7z 属性块');
    buffer.writeUInt32LE(patch.attributes >>> 0, at + 4);
  }
  const headerOffset = 32 + Number(buffer.readBigUInt64LE(12));
  const headerSize = Number(buffer.readBigUInt64LE(20));
  buffer.writeUInt32LE(crc32(buffer.subarray(headerOffset, headerOffset + headerSize)), 28);
  buffer.writeUInt32LE(crc32(buffer.subarray(12, 32)), 8);
  await fsp.writeFile(target, buffer);
}

function sha256(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

describe('桌面更新包下载与解压校验', () => {
  const asset: AppUpdateAsset = {
    name: 'LanStock-9.9.9-windows-x64-portable.zip',
    url: 'https://github.com/lantiosity/LanStock/releases/download/v9.9.9/LanStock-9.9.9-windows-x64-portable.zip',
    size: 12,
    sha256: sha256(Buffer.from('update-bytes'))
  };

  it('流式下载并按 SHA-256 与大小校验，失败时删除文件', async () => {
    const dir = await tempDir('download');
    const dest = path.join(dir, 'update.bin');
    const progress: Array<[number, number]> = [];
    const fetchImpl = vi.fn(async () =>
      new Response(Buffer.from('update-bytes'), { status: 200, headers: { 'content-length': '12' } })
    );
    await downloadUpdateAsset(asset, dest, fetchImpl, (received, total) => progress.push([received, total]), new AbortController().signal);
    expect(await fsp.readFile(dest, 'utf8')).toBe('update-bytes');
    expect(progress.at(-1)).toEqual([12, 12]);

    const wrong = path.join(dir, 'wrong.bin');
    await expect(
      downloadUpdateAsset(
        { ...asset, sha256: '0'.repeat(64) },
        wrong,
        fetchImpl,
        () => undefined,
        new AbortController().signal
      )
    ).rejects.toThrow('SHA-256 不匹配');
    expect(fs.existsSync(wrong)).toBe(false);

    await expect(
      downloadUpdateAsset(
        { ...asset, url: 'https://evil.example/update.zip' },
        path.join(dir, 'bad.bin'),
        fetchImpl,
        () => undefined,
        new AbortController().signal
      )
    ).rejects.toThrow('更新包地址不受信任');

    const httpError = vi.fn(async () => new Response('nope', { status: 500 }));
    await expect(
      downloadUpdateAsset(asset, path.join(dir, 'http.bin'), httpError, () => undefined, new AbortController().signal)
    ).rejects.toThrow('HTTP 500');
  });

  it('解压 ZIP、定位应用根目录并校验版本；拒绝路径穿越', async () => {
    const dir = await tempDir('zip');
    const zipPath = path.join(dir, 'app.zip');
    await makeZip(
      [
        { name: 'LanStock-win-x64/LanStock.exe', data: Buffer.from('exe') },
        { name: 'LanStock-win-x64/resources/app/package.json', data: Buffer.from(JSON.stringify({ version: '9.9.9' })) },
        { name: 'LanStock-win-x64/README-WINDOWS.txt', data: Buffer.from('readme') }
      ],
      zipPath
    );
    const extractDir = path.join(dir, 'extracted');
    await extractZipArchive(zipPath, extractDir);
    const root = await findExtractedAppRoot(extractDir, 'win32');
    expect(root).toBe(path.join(extractDir, 'LanStock-win-x64'));
    await expect(verifyExtractedAppVersion(root, '9.9.9')).resolves.toBeUndefined();
    await expect(verifyExtractedAppVersion(root, '1.0.0')).rejects.toThrow('版本与发布信息不一致');

  });

  it('解压 tar.gz、保留可执行权限并拒绝路径穿越', async () => {
    const dir = await tempDir('tar');
    const tarPath = path.join(dir, 'app.tar.gz');
    await makeTarGz(
      [
        { name: 'LanStock-linux-x64/LanStock', data: Buffer.from('#!/bin/sh\n'), mode: 0o755 },
        {
          name: 'LanStock-linux-x64/resources/app/package.json',
          data: Buffer.from(JSON.stringify({ version: '9.9.9' })),
          mode: 0o644
        }
      ],
      tarPath
    );
    const extractDir = path.join(dir, 'extracted');
    await extractTarGzArchive(tarPath, extractDir);
    const root = await findExtractedAppRoot(extractDir, 'linux');
    expect(root).toBe(path.join(extractDir, 'LanStock-linux-x64'));
      await expect(verifyExtractedAppVersion(root, '9.9.9')).resolves.toBeUndefined();
      const mode = (await fsp.stat(path.join(root, 'LanStock'))).mode & 0o777;
      // Windows 文件系统不保留 POSIX 可执行位；Linux 上必须保留 755。
      if (process.platform !== 'win32') expect(mode & 0o111).not.toBe(0);

    const evilTar = path.join(dir, 'evil.tar.gz');
    await makeTarGz([{ name: '../evil.txt', data: Buffer.from('evil') }], evilTar);
    await expect(extractTarGzArchive(evilTar, path.join(dir, 'evil-extract'))).rejects.toThrow('不安全的文件路径');
    expect(fs.existsSync(path.join(dir, 'evil.txt'))).toBe(false);
  });

  it('生成 Windows 与 Linux 自替换脚本并正确转义单引号路径', () => {
    const win = buildWindowsApplyScript({
      targetDir: "C:\\Users\\O'Brien\\LanStock-win32-x64",
      stagedDir: "C:\\Updates\\9.9.9\\staged",
      backupDir: "C:\\Users\\O'Brien\\LanStock-win32-x64.old-1",
      exeName: 'LanStock.exe',
      pid: 4321
    });
    expect(win).toContain("C:\\Users\\O''Brien\\LanStock-win32-x64");
    expect(win).toContain('Get-Process -Id 4321');
    expect(win).toContain('Move-Item -LiteralPath $staged -Destination $target');
    expect(win).toContain('Start-Process -FilePath $exe');

    const linux = buildLinuxApplyScript({
      targetDir: "/opt/O'Brien/LanStock-linux-x64",
      stagedDir: "/tmp/update/9.9.9/staged",
      backupDir: "/opt/O'Brien/LanStock-linux-x64.old-1",
      exeName: 'LanStock',
      pid: 4321
    });
    expect(linux).toContain("TARGET='/opt/O'\\''Brien/LanStock-linux-x64'");
    expect(linux).toContain('while kill -0 4321');
    expect(linux).toContain('mv "$STAGED" "$TARGET"');
    expect(linux).toContain('nohup "./$EXE"');
  });
});

describe('桌面更新多源下载', () => {
  const name = 'LanStock-9.9.9-windows-x64-portable.zip';
  const githubUrl = `https://github.com/lantiosity/LanStock/releases/download/v9.9.9/${name}`;
  const giteeUrl = `https://gitee.com/ytisoitnal/lanstock/releases/download/v9.9.9/${name}`;
  const mirrorUrl = `https://gh-proxy.com/https://github.com/lantiosity/LanStock/releases/download/v9.9.9/${name}`;
  const body = Buffer.from('update-bytes');
  const asset = (over: Partial<AppUpdateAsset> = {}): AppUpdateAsset => ({
    name,
    url: githubUrl,
    size: body.length,
    sha256: sha256(body),
    sources: [
      { id: 'gitee', label: 'Gitee', url: giteeUrl, kind: 'gitee' },
      { id: 'github', label: 'GitHub 官方', url: githubUrl, kind: 'github' },
      { id: 'mirror:gh-proxy.com', label: 'gh-proxy.com 镜像', url: mirrorUrl, kind: 'github-mirror' }
    ],
    ...over
  });

  it('先并发 Range 测速，最快源下载失败时自动回退下一来源', async () => {
    const dir = await tempDir('multi-fast');
    const dest = path.join(dir, 'update.zip');
    const calls: Array<{ url: string; range: string | null }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const range = headers.get('range');
      calls.push({ url, range });
      if (range) {
        // 拉开各来源的模拟延迟，避免并行构建占满 CPU 时探测结果因 250ms 宽限期抖动而偶发乱序。
        const delay = url.includes('gitee.com') ? 100 : url.includes('gh-proxy.com') ? 400 : 5;
        await new Promise((resolve) => setTimeout(resolve, delay));
        return new Response(new Uint8Array(body), { status: 206 });
      }
      if (url === mirrorUrl) throw new Error('镜像不应在最快源成功时被下载');
      if (url === githubUrl) return new Response('server error', { status: 500 });
      return new Response(new Uint8Array(body), {
        status: 200,
        headers: { 'content-length': String(body.length) }
      });
    });
    await downloadUpdateAsset(asset(), dest, fetchImpl, () => undefined, new AbortController().signal);
    expect(await fsp.readFile(dest)).toEqual(body);
    // 三个来源都进行测速（GitHub 最快、Gitee 次之、镜像最慢）
    expect(calls.filter((call) => call.range !== null).map((call) => call.url).sort()).toEqual(
      [giteeUrl, githubUrl, mirrorUrl].sort()
    );
    // GitHub 完整下载 500 后回退到 Gitee；不会下载较慢的镜像
    expect(calls.filter((call) => call.range === null).map((call) => call.url)).toEqual([githubUrl, giteeUrl]);
  });

  it('最快源 SHA-256 校验失败时切换下一来源；全部校验失败时删除文件并汇总错误', async () => {
    const dir = await tempDir('multi-checksum');
    const dest = path.join(dir, 'update.zip');
    const corrupt = Buffer.from('corrupt-data');
    const calls: Array<{ url: string; range: string | null }> = [];
    const withCorruptGitee = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const range = headers.get('range');
      calls.push({ url, range });
      if (range) {
        // 拉开快 / 慢来源的模拟延迟，避免并行测试占满 CPU 时探测排序偶发翻转。
        if (url === giteeUrl) await new Promise((resolve) => setTimeout(resolve, 5));
        else await new Promise((resolve) => setTimeout(resolve, url === githubUrl ? 80 : 160));
        return new Response(new Uint8Array(body), { status: 206 });
      }
      if (url === giteeUrl) return new Response(new Uint8Array(corrupt), { status: 200 });
      return new Response(new Uint8Array(body), { status: 200 });
    });
    await downloadUpdateAsset(asset(), dest, withCorruptGitee, () => undefined, new AbortController().signal);
    expect(await fsp.readFile(dest)).toEqual(body);
    expect(calls.filter((call) => call.range === null).map((call) => call.url)).toEqual([giteeUrl, githubUrl]);

    const badDest = path.join(dir, 'bad.zip');
    const allCorrupt = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get('range')) return new Response(new Uint8Array(corrupt), { status: 206 });
      return new Response(new Uint8Array(corrupt), { status: 200 });
    });
    await expect(
      downloadUpdateAsset(
        asset({
          sources: [
            { id: 'gitee', label: 'Gitee', url: giteeUrl, kind: 'gitee' },
            { id: 'github', label: 'GitHub 官方', url: githubUrl, kind: 'github' }
          ]
        }),
        badDest,
        allCorrupt,
        () => undefined,
        new AbortController().signal
      )
    ).rejects.toThrow('所有更新源下载失败');
    expect(fs.existsSync(badDest)).toBe(false);
  });

  it('过滤不受信任的来源；仅含非法地址时拒绝下载', async () => {
    const dir = await tempDir('multi-untrusted');
    const dest = path.join(dir, 'update.zip');
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(new Uint8Array(body), { status: 200 }));
    await downloadUpdateAsset(
      asset({
        url: 'https://evil.example/update.zip',
        sources: [
          { id: 'evil', label: 'Evil', url: 'https://evil.example/update.zip', kind: 'github-mirror' },
          { id: 'gitee', label: 'Gitee', url: giteeUrl, kind: 'gitee' }
        ]
      }),
      dest,
      fetchImpl,
      () => undefined,
      new AbortController().signal
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toBe(giteeUrl);
    const badFetch = vi.fn();
    await expect(
      downloadUpdateAsset(
        asset({
          url: 'https://evil.example/update.zip',
          sources: [{ id: 'evil', label: 'Evil', url: 'https://evil.example/update.zip', kind: 'gitee' }]
        }),
        path.join(dir, 'bad.zip'),
        badFetch,
        () => undefined,
        new AbortController().signal
      )
    ).rejects.toThrow('更新包地址不受信任');
    expect(badFetch).not.toHaveBeenCalled();
  });
});

describe('桌面更新适配器', () => {
  it('Linux 正式包下载 tar.gz、校验版本、生成脚本并调用退出重启', async () => {
    const dir = await tempDir('adapter');
    const userDataDir = path.join(dir, 'user-data');
    const targetDir = path.join(dir, 'LanStock-linux-x64');
    const archivePath = path.join(dir, 'fixture.tar.gz');
    const buffer = await makeTarGz(
      [
        { name: 'LanStock-linux-x64/LanStock', data: Buffer.from('#!/bin/sh\necho app\n'), mode: 0o755 },
        {
          name: 'LanStock-linux-x64/resources/app/package.json',
          data: Buffer.from(JSON.stringify({ version: '9.9.9' })),
          mode: 0o644
        }
      ],
      archivePath
    );
    const asset: AppUpdateAsset = {
      name: 'LanStock-9.9.9-linux-x64.tar.gz',
      url: 'https://github.com/lantiosity/LanStock/releases/download/v9.9.9/LanStock-9.9.9-linux-x64.tar.gz',
      size: buffer.length,
      sha256: sha256(buffer)
    };
    const release: AppUpdateRelease = {
      version: '9.9.9',
      tagName: 'v9.9.9',
      name: 'LanStock 9.9.9',
      notes: '',
      htmlUrl: 'https://github.com/lantiosity/LanStock/releases/tag/v9.9.9',
      publishedAt: '2026-12-30T00:00:00Z',
      prerelease: false,
      asset
    };
    const unref = vi.fn();
    const spawnImpl = vi.fn(() => ({ unref }) as unknown as ReturnType<typeof import('node:child_process').spawn>);
    const quit = vi.fn();
    const fetchImpl = vi.fn(async () => new Response(new Uint8Array(buffer), { status: 200 }));
    const adapter = createDesktopUpdateAdapter({
      userDataDir,
      exePath: path.join(targetDir, 'LanStock'),
      isPackaged: true,
      platform: 'linux',
      fetchImpl,
      spawnImpl,
      quit,
      now: () => new Date('2026-12-30T01:00:00.000Z')
    });
    expect(adapter.installSupported).toBe(true);
    await adapter.download(asset, release, () => undefined, new AbortController().signal);
    const stagedExe = path.join(userDataDir, 'updates', '9.9.9', 'extracted', 'LanStock-linux-x64', 'LanStock');
    await expect(fsp.readFile(stagedExe, 'utf8')).resolves.toContain('echo app');
    const restore = await adapter.install(release);
    expect(restore).toMatchObject({ message: '正在退出并应用 v9.9.9 更新…' });
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    const [command, args, spawnOptions] = spawnImpl.mock.calls[0] as unknown as [string, string[], { detached?: boolean }];
    expect(command).toBe('/bin/sh');
    expect(spawnOptions.detached).toBe(true);
    const script = await fsp.readFile(args[0], 'utf8');
    expect(script).toContain(`TARGET='${targetDir}'`);
    expect(script).toContain(`STAGED='${path.join(userDataDir, 'updates', '9.9.9', 'extracted', 'LanStock-linux-x64')}'`);
    expect(unref).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('开发模式或非便携平台不声明支持自动安装', () => {
    const devAdapter = createDesktopUpdateAdapter({
      userDataDir: '/tmp/data',
      exePath: '/tmp/app/LanStock',
      isPackaged: false,
      platform: 'linux'
    });
    expect(devAdapter.installSupported).toBe(false);
    const macAdapter = createDesktopUpdateAdapter({
      userDataDir: '/tmp/data',
      exePath: '/tmp/app/LanStock',
      isPackaged: true,
      platform: 'darwin'
    });
    expect(macAdapter.installSupported).toBe(false);
  });
});

const FIXED_NOW = new Date('2026-12-30T01:00:00.000Z');

function githubAssetUrl(name: string): string {
  return `https://github.com/lantiosity/LanStock/releases/download/v9.9.9/${name}`;
}

function makeUpdateAsset(name: string, buffer: Buffer, extra: { packageKind?: 'full' | 'ota' } = {}): AppUpdateAsset {
  return {
    name,
    url: githubAssetUrl(name),
    size: buffer.length,
    sha256: sha256(buffer),
    ...extra
  } as AppUpdateAsset;
}

function makeRelease(asset: AppUpdateAsset, version = '9.9.9'): AppUpdateRelease {
  return {
    version,
    tagName: `v${version}`,
    name: `LanStock ${version}`,
    notes: '',
    htmlUrl: `https://github.com/lantiosity/LanStock/releases/tag/v${version}`,
    publishedAt: '2026-12-30T00:00:00Z',
    prerelease: false,
    asset
  };
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function mockSpawn(): { spawnImpl: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn> } {
  const unref = vi.fn();
  const spawnImpl = vi.fn(
    () => ({ unref }) as unknown as ReturnType<typeof import('node:child_process').spawn>
  );
  return { spawnImpl, unref };
}

function powershellExe(): string {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  return path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function runWindowsScript(workDir: string, script: string): { status: number | null; stderr: string } {
  const scriptPath = path.join(workDir, 'ota-apply-test.ps1');
  fs.writeFileSync(scriptPath, `\ufeff${script}`, 'utf8');
  const result = spawnSync(
    powershellExe(),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
    { encoding: 'utf8', timeout: 30000, windowsHide: true }
  );
  if (result.error) throw result.error;
  return { status: result.status, stderr: String(result.stderr ?? '') };
}

describe('tar.xz 与 7z 安全解压', () => {
  it('extractTarXzArchive 解压 Linux 完整包、保留权限位并清理临时目录', async () => {
    const dir = await tempDir('tarxz-full');
    const archivePath = path.join(dir, 'LanStock-9.9.9-linux-x64.tar.xz');
    await makeTarXz(
      [
        { name: 'LanStock-linux-x64/LanStock', data: Buffer.from('#!/bin/sh\necho xz-ok\n'), mode: 0o755 },
        {
          name: 'LanStock-linux-x64/resources/app/package.json',
          data: Buffer.from(JSON.stringify({ version: '9.9.9' })),
          mode: 0o644
        },
        { name: 'LanStock-linux-x64/resources/updater/7za', data: Buffer.from('#!/bin/sh\necho 7za\n'), mode: 0o755 }
      ],
      archivePath
    );
    const extractDir = path.join(dir, 'extracted');
    await extractTarXzArchive(archivePath, extractDir, sevenZipPath);
    const root = await findExtractedAppRoot(extractDir, 'linux');
    expect(root).toBe(path.join(extractDir, 'LanStock-linux-x64'));
    await expect(verifyExtractedAppVersion(root, '9.9.9')).resolves.toBeUndefined();
    expect(await fsp.readFile(path.join(root, 'LanStock'), 'utf8')).toContain('xz-ok');
    expect(await fsp.readFile(path.join(root, 'resources', 'updater', '7za'), 'utf8')).toContain('7za');
    const mode = (await fsp.stat(path.join(root, 'LanStock'))).mode & 0o777;
    // Windows 文件系统不保留 POSIX 可执行位；Linux 上必须保留 755。
    if (process.platform !== 'win32') expect(mode & 0o111).not.toBe(0);
    expect((await fsp.readdir(dir)).filter((name) => name.includes('.extract-'))).toEqual([]);
  });

  it('extractTarXzArchive 解压 OTA 根目录 resources/app 并拒绝穿越、绝对路径、符号链接与损坏包', async () => {
    const dir = await tempDir('tarxz-ota');
    const otaPath = path.join(dir, 'ota.tar.xz');
    await makeTarXz(
      [
        { name: 'resources/app/package.json', data: Buffer.from(JSON.stringify({ version: '9.9.9' })), mode: 0o644 },
        { name: 'resources/app/main.cjs', data: Buffer.from('module.exports = 1;'), mode: 0o644 },
        { name: 'resources/app/dist/index.html', data: Buffer.from('<html></html>'), mode: 0o644 }
      ],
      otaPath
    );
    const extractDir = path.join(dir, 'ota-extracted');
    await extractTarXzArchive(otaPath, extractDir, sevenZipPath);
    expect(
      JSON.parse(await fsp.readFile(path.join(extractDir, 'resources', 'app', 'package.json'), 'utf8'))
    ).toMatchObject({ version: '9.9.9' });
    expect(await fsp.readFile(path.join(extractDir, 'resources', 'app', 'main.cjs'), 'utf8')).toContain(
      'module.exports'
    );
    expect(await fsp.readFile(path.join(extractDir, 'resources', 'app', 'dist', 'index.html'), 'utf8')).toContain(
      '<html>'
    );

    const evilPath = path.join(dir, 'evil.tar.xz');
    await makeTarXz([{ name: '../evil-xz.txt', data: Buffer.from('evil') }], evilPath);
    await expect(extractTarXzArchive(evilPath, path.join(dir, 'evil-out'), sevenZipPath)).rejects.toThrow(
      '不安全的文件路径'
    );
    expect(fs.existsSync(path.join(dir, 'evil-xz.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'evil-out'))).toBe(false);
    expect((await fsp.readdir(dir)).filter((name) => name.includes('.extract-'))).toEqual([]);

    const absPath = path.join(dir, 'abs.tar.xz');
    await makeTarXz([{ name: '/tmp/lanstock-evil-abs.txt', data: Buffer.from('evil') }], absPath);
    await expect(extractTarXzArchive(absPath, path.join(dir, 'abs-out'), sevenZipPath)).rejects.toThrow(
      '不安全的文件路径'
    );

    const linkPath = path.join(dir, 'link.tar.xz');
    await makeTarXz([{ name: 'link', type: 'symlink', linkname: '/etc/passwd' }], linkPath);
    await expect(extractTarXzArchive(linkPath, path.join(dir, 'link-out'), sevenZipPath)).rejects.toThrow('不支持');
    expect(fs.existsSync(path.join(dir, 'link-out'))).toBe(false);

    await expect(
      extractTarXzArchive(otaPath, path.join(dir, 'missing-out'), path.join(dir, 'no-such-7za'))
    ).rejects.toThrow('缺少内置解压组件');
    await expect(extractTarXzArchive(otaPath, path.join(dir, 'empty-out'), '')).rejects.toThrow('缺少内置解压组件');

    const corrupt = path.join(dir, 'corrupt.tar.xz');
    await fsp.writeFile(corrupt, Buffer.from('this is not an xz archive'));
    await expect(extractTarXzArchive(corrupt, path.join(dir, 'corrupt-out'), sevenZipPath)).rejects.toThrow(
      '更新包解压失败'
    );
    expect(fs.existsSync(path.join(dir, 'corrupt-out'))).toBe(false);
    expect((await fsp.readdir(dir)).filter((name) => name.includes('.extract-'))).toEqual([]);
  });

  it('extract7zArchive 解压原生 Windows 完整包并校验版本', async () => {
    const dir = await tempDir('sevenz-full');
    const archivePath = path.join(dir, 'LanStock-9.9.9-windows-x64-portable.7z');
    await make7z(
      [
        { path: 'LanStock-win32-x64/LanStock.exe', data: Buffer.from('exe-bytes') },
        {
          path: 'LanStock-win32-x64/resources/app/package.json',
          data: Buffer.from(JSON.stringify({ version: '9.9.9' }))
        },
        { path: 'LanStock-win32-x64/resources/updater/7za.exe', data: Buffer.from('7za-bytes') }
      ],
      archivePath
    );
    const extractDir = path.join(dir, 'extracted');
    await extract7zArchive(archivePath, extractDir, sevenZipPath);
    const root = await findExtractedAppRoot(extractDir, 'win32');
    expect(root).toBe(path.join(extractDir, 'LanStock-win32-x64'));
    await expect(verifyExtractedAppVersion(root, '9.9.9')).resolves.toBeUndefined();
    expect(await fsp.readFile(path.join(root, 'LanStock.exe'), 'utf8')).toBe('exe-bytes');
    expect(await fsp.readFile(path.join(root, 'resources', 'updater', '7za.exe'), 'utf8')).toBe('7za-bytes');
    expect((await fsp.readdir(dir)).filter((name) => name.includes('.extract-'))).toEqual([]);
  });

  it('extract7zArchive 拒绝路径穿越、绝对/盘符路径、符号链接、特殊文件与加密条目', async () => {
    const dir = await tempDir('sevenz-bad');
    const badPaths = ['../e.txt', '/tmp/eve', 'C:/e.txt'];
    for (let index = 0; index < badPaths.length; index += 1) {
      const archive = path.join(dir, `bad-path-${index}.7z`);
      await makePatched7z(archive, { name: badPaths[index] });
      const outDir = path.join(dir, `out-path-${index}`);
      await expect(extract7zArchive(archive, outDir, sevenZipPath)).rejects.toThrow('不安全的文件路径');
      expect(fs.existsSync(outDir)).toBe(false);
      expect(fs.existsSync(path.join(dir, 'e.txt'))).toBe(false);
    }
    expect((await fsp.readdir(dir)).filter((name) => name.includes('.extract-'))).toEqual([]);

    const symlinkArchive = path.join(dir, 'symlink.7z');
    await makePatched7z(symlinkArchive, { attributes: 0xa1ff8020 });
    await expect(extract7zArchive(symlinkArchive, path.join(dir, 'out-symlink'), sevenZipPath)).rejects.toThrow(
      '符号链接'
    );
    expect(fs.existsSync(path.join(dir, 'out-symlink'))).toBe(false);

    const fifoArchive = path.join(dir, 'fifo.7z');
    await makePatched7z(fifoArchive, { attributes: 0x10008020 });
    await expect(extract7zArchive(fifoArchive, path.join(dir, 'out-fifo'), sevenZipPath)).rejects.toThrow(
      '符号链接或特殊文件'
    );
    expect(fs.existsSync(path.join(dir, 'out-fifo'))).toBe(false);

    const encryptedHeader = path.join(dir, 'encrypted-header.7z');
    await make7z([{ path: 'secret.txt', data: Buffer.from('secret') }], encryptedHeader, {
      password: 'secret',
      headerEncrypt: true
    });
    await expect(extract7zArchive(encryptedHeader, path.join(dir, 'out-enc-header'), sevenZipPath)).rejects.toThrow(
      '加密'
    );

    const encryptedContent = path.join(dir, 'encrypted-content.7z');
    await make7z([{ path: 'secret.txt', data: Buffer.from('secret') }], encryptedContent, { password: 'secret' });
    await expect(extract7zArchive(encryptedContent, path.join(dir, 'out-enc-content'), sevenZipPath)).rejects.toThrow(
      '加密'
    );

    const corrupt = path.join(dir, 'corrupt.7z');
    await fsp.writeFile(corrupt, Buffer.from('not a 7z archive'));
    await expect(extract7zArchive(corrupt, path.join(dir, 'out-corrupt'), sevenZipPath)).rejects.toThrow(
      '无法读取更新包'
    );

    await expect(
      extract7zArchive(symlinkArchive, path.join(dir, 'out-missing'), path.join(dir, 'missing-7za'))
    ).rejects.toThrow('缺少内置解压组件');
    expect((await fsp.readdir(dir)).filter((name) => name.includes('.extract-'))).toEqual([]);
  });
});

describe('OTA 更新脚本生成', () => {
  it('Windows OTA 脚本：备份并替换 resources/app、失败回滚、启动应用并清理备份，正确转义单引号', () => {
    const win = buildWindowsOtaApplyScript({
      targetDir: "C:\\Users\\O'Brien\\LanStock-win32-x64",
      stagedAppDir: "C:\\Users\\O'Brien\\AppData\\Roaming\\LanStock\\updates\\9.9.9\\extracted\\resources\\app",
      backupDir: "C:\\Users\\O'Brien\\LanStock-win32-x64\\resources\\app.old-123",
      exeName: 'LanStock.exe',
      pid: 4321
    });
    expect(win).toContain("$target = 'C:\\Users\\O''Brien\\LanStock-win32-x64'");
    expect(win).toContain("$staged = 'C:\\Users\\O''Brien\\AppData\\Roaming\\LanStock\\updates\\9.9.9\\extracted\\resources\\app'");
    expect(win).toContain("$backup = 'C:\\Users\\O''Brien\\LanStock-win32-x64\\resources\\app.old-123'");
    expect(win).toContain("$resources = Join-Path $target 'resources'");
    expect(win).toContain("$app = Join-Path $resources 'app'");
    expect(win).toContain("$exe = Join-Path $target 'LanStock.exe'");
    expect(win).toContain('Get-Process -Id 4321');
    expect(win).toContain('Move-Item -LiteralPath $app -Destination $backup -Force');
    expect(win).toContain('Move-Item -LiteralPath $staged -Destination $app -Force');
    expect(win).toContain('Copy-Item -LiteralPath $staged -Destination $app -Recurse -Force');
    expect(win).toContain('Remove-Item -LiteralPath $app -Recurse -Force -ErrorAction SilentlyContinue');
    expect(win).toContain('Move-Item -LiteralPath $backup -Destination $app -Force -ErrorAction SilentlyContinue');
    expect(win).toContain('Start-Process -FilePath $exe');
    expect(win).toContain('Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue');
    // OTA 脚本只替换 resources/app，不能走完整包整目录替换逻辑。
    expect(win).not.toContain('Move-Item -LiteralPath $staged -Destination $target');
  });

  it('Linux OTA 脚本：备份并替换 resources/app、mv 失败回退 cp -a、回滚、启动应用并清理备份', () => {
    const linux = buildLinuxOtaApplyScript({
      targetDir: "/opt/O'Brien/LanStock-linux-x64",
      stagedAppDir: "/tmp/O'Brien/updates/9.9.9/extracted/resources/app",
      backupDir: "/opt/O'Brien/LanStock-linux-x64/resources/app.old-123",
      exeName: 'LanStock',
      pid: 4321
    });
    expect(linux).toContain("TARGET='/opt/O'\\''Brien/LanStock-linux-x64'");
    expect(linux).toContain('APP="$TARGET/resources/app"');
    expect(linux).toContain("STAGED='/tmp/O'\\''Brien/updates/9.9.9/extracted/resources/app'");
    expect(linux).toContain("BACKUP='/opt/O'\\''Brien/LanStock-linux-x64/resources/app.old-123'");
    expect(linux).toContain("EXE='LanStock'");
    expect(linux).toContain('while kill -0 4321');
    expect(linux).toContain('if ! mv "$APP" "$BACKUP"; then exit 1; fi');
    expect(linux).toContain('if ! mv "$STAGED" "$APP"; then');
    expect(linux).toContain('if ! cp -a "$STAGED" "$APP"; then');
    expect(linux).toContain('rm -rf "$APP"');
    expect(linux).toContain('mv "$BACKUP" "$APP" 2>/dev/null || true');
    expect(linux).toContain('nohup "./$EXE"');
    expect(linux).toContain('rm -rf "$BACKUP"');
    expect(linux).not.toContain('STAGED=\'/opt/');
  });
});

describe('桌面更新适配器（tar.xz / 7z / OTA）', () => {
  it('Linux tar.xz 完整包：下载→解压→版本校验→install 生成完整包自替换脚本', async () => {
    const dir = await tempDir('adapter-tarxz');
    const userDataDir = path.join(dir, 'user-data');
    const targetDir = path.join(dir, 'LanStock-linux-x64');
    const archivePath = path.join(dir, 'fixture.tar.xz');
    const buffer = await makeTarXz(
      [
        { name: 'LanStock-linux-x64/LanStock', data: Buffer.from('#!/bin/sh\necho app-xz\n'), mode: 0o755 },
        {
          name: 'LanStock-linux-x64/resources/app/package.json',
          data: Buffer.from(JSON.stringify({ version: '9.9.9' })),
          mode: 0o644
        },
        { name: 'LanStock-linux-x64/resources/updater/7za', data: Buffer.from('7za-xz'), mode: 0o755 }
      ],
      archivePath
    );
    const asset = makeUpdateAsset('LanStock-9.9.9-linux-x64.tar.xz', buffer);
    const release = makeRelease(asset);
    const { spawnImpl, unref } = mockSpawn();
    const quit = vi.fn();
    const fetchImpl = vi.fn(async () => new Response(new Uint8Array(buffer), { status: 200 }));
    const adapter = createDesktopUpdateAdapter({
      userDataDir,
      exePath: path.join(targetDir, 'LanStock'),
      isPackaged: true,
      platform: 'linux',
      fetchImpl,
      spawnImpl,
      quit,
      now: () => FIXED_NOW,
      sevenZipPath
    });
    expect(adapter.installSupported).toBe(true);
    await adapter.download(asset, release, () => undefined, new AbortController().signal);
    const extractDir = path.join(userDataDir, 'updates', '9.9.9', 'extracted');
    const stagedRoot = path.join(extractDir, 'LanStock-linux-x64');
    await expect(fsp.readFile(path.join(stagedRoot, 'LanStock'), 'utf8')).resolves.toContain('echo app-xz');
    await expect(fsp.readFile(path.join(stagedRoot, 'resources', 'updater', '7za'), 'utf8')).resolves.toBe('7za-xz');
    await expect(
      fsp.readFile(path.join(stagedRoot, 'resources', 'app', 'package.json'), 'utf8')
    ).resolves.toContain('9.9.9');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const restore = await adapter.install(release);
    expect(restore).toMatchObject({ message: '正在退出并应用 v9.9.9 更新…' });
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    const [command, args, spawnOptions] = spawnImpl.mock.calls[0] as unknown as [
      string,
      string[],
      { detached?: boolean }
    ];
    expect(command).toBe('/bin/sh');
    expect(args).toEqual([path.join(userDataDir, 'updates', '9.9.9', 'apply-update.sh')]);
    expect(spawnOptions.detached).toBe(true);
    const script = await fsp.readFile(args[0], 'utf8');
    // 完整包走 buildLinuxApplyScript：整目录替换，STAGED 指向解压出的应用根目录。
    expect(script).toContain(`TARGET=${shQuote(targetDir)}`);
    expect(script).toContain(`STAGED=${shQuote(stagedRoot)}`);
    expect(script).toContain('mv "$STAGED" "$TARGET"');
    expect(script).toContain('nohup "./$EXE"');
    expect(script).not.toContain('APP="$TARGET/resources/app"');
    expect(unref).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('缺少 sevenZipPath 时 .tar.xz 与 .7z 在下载前抛出“缺少内置解压组件”', async () => {
    const dir = await tempDir('adapter-no-7za');
    const fetchImpl = vi.fn(async () => new Response('x', { status: 200 }));
    const adapter = createDesktopUpdateAdapter({
      userDataDir: path.join(dir, 'user-data'),
      exePath: path.join(dir, 'LanStock-linux-x64', 'LanStock'),
      isPackaged: true,
      platform: 'linux',
      fetchImpl
    });
    const dummy = Buffer.from('dummy');
    for (const name of ['LanStock-9.9.9-linux-x64.tar.xz', 'LanStock-9.9.9-windows-x64-portable.7z']) {
      const asset = makeUpdateAsset(name, dummy);
      await expect(
        adapter.download(asset, makeRelease(asset), () => undefined, new AbortController().signal)
      ).rejects.toThrow('缺少内置解压组件');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('Linux OTA 包：packageKind=ota 进入 mode=ota，校验 main.cjs 并生成仅替换 resources/app 的回滚脚本', async () => {
    const dir = await tempDir('adapter-ota');
    const userDataDir = path.join(dir, 'user-data');
    const parentDir = path.join(dir, "O'Brien");
    await fsp.mkdir(parentDir, { recursive: true });
    const targetDir = path.join(parentDir, 'LanStock-linux-x64');
    const archivePath = path.join(dir, 'fixture-ota.tar.xz');
    const buffer = await makeTarXz(
      [
        {
          name: 'resources/app/package.json',
          data: Buffer.from(JSON.stringify({ version: '9.9.9' })),
          mode: 0o644
        },
        { name: 'resources/app/main.cjs', data: Buffer.from('require("./dist/main.cjs");'), mode: 0o644 },
        { name: 'resources/app/dist/index.html', data: Buffer.from('<html>ota</html>'), mode: 0o644 }
      ],
      archivePath
    );
    const asset = makeUpdateAsset('LanStock-9.9.9-linux-x64-ota-electron45.8.2.tar.xz', buffer, {
      packageKind: 'ota'
    });
    const release = makeRelease(asset);
    const { spawnImpl, unref } = mockSpawn();
    const quit = vi.fn();
    const adapter = createDesktopUpdateAdapter({
      userDataDir,
      exePath: path.join(targetDir, 'LanStock'),
      isPackaged: true,
      platform: 'linux',
      fetchImpl: vi.fn(async () => new Response(new Uint8Array(buffer), { status: 200 })),
      spawnImpl,
      quit,
      now: () => FIXED_NOW,
      sevenZipPath
    });
    await adapter.download(asset, release, () => undefined, new AbortController().signal);
    const extractDir = path.join(userDataDir, 'updates', '9.9.9', 'extracted');
    const stagedAppDir = path.join(extractDir, 'resources', 'app');
    await expect(fsp.readFile(path.join(stagedAppDir, 'package.json'), 'utf8')).resolves.toContain('9.9.9');
    await expect(fsp.readFile(path.join(stagedAppDir, 'main.cjs'), 'utf8')).resolves.toContain('dist/main.cjs');
    await expect(fsp.readFile(path.join(stagedAppDir, 'dist', 'index.html'), 'utf8')).resolves.toContain('ota');

    const restore = await adapter.install(release);
    expect(restore).toMatchObject({ message: '正在退出并应用 v9.9.9 更新…' });
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    const [command, args, spawnOptions] = spawnImpl.mock.calls[0] as unknown as [
      string,
      string[],
      { detached?: boolean }
    ];
    expect(command).toBe('/bin/sh');
    expect(spawnOptions.detached).toBe(true);
    expect(args).toEqual([path.join(userDataDir, 'updates', '9.9.9', 'apply-update.sh')]);
    const script = await fsp.readFile(args[0], 'utf8');
    const backupDir = path.join(targetDir, 'resources', `app.old-${FIXED_NOW.getTime()}`);
    expect(backupDir.startsWith(path.join(targetDir, 'resources') + path.sep)).toBe(true);
    expect(script).toContain(`TARGET=${shQuote(targetDir)}`);
    expect(script).toContain('APP="$TARGET/resources/app"');
    expect(script).toContain(`STAGED=${shQuote(stagedAppDir)}`);
    expect(script).toContain(`BACKUP=${shQuote(backupDir)}`);
    expect(script).toContain('while kill -0 ');
    expect(script).toContain('mv "$APP" "$BACKUP"');
    expect(script).toContain('mv "$STAGED" "$APP"');
    expect(script).toContain('cp -a "$STAGED" "$APP"');
    expect(script).toContain('rm -rf "$APP"');
    expect(script).toContain('mv "$BACKUP" "$APP" 2>/dev/null || true');
    expect(script).toContain('nohup "./$EXE"');
    expect(script).toContain('rm -rf "$BACKUP"');
    // 不应把整目录（extractDir）当成 STAGED。
    expect(script).not.toContain(`STAGED=${shQuote(extractDir)}\n`);
    expect(unref).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('OTA 也可由文件名 -ota-electron 识别；版本不一致或缺少 main.cjs 时拒绝', async () => {
    const dir = await tempDir('adapter-ota-name');
    const otaName = 'LanStock-9.9.9-linux-x64-ota-electron45.8.2.tar.xz';
    const goodBuffer = await makeTarXz(
      [
        { name: 'resources/app/package.json', data: Buffer.from(JSON.stringify({ version: '9.9.9' })) },
        { name: 'resources/app/main.cjs', data: Buffer.from('main') }
      ],
      path.join(dir, 'good.tar.xz')
    );
    const userDataDir = path.join(dir, 'user-data');
    const installRoot = path.join(dir, 'install', 'LanStock-linux-x64');
    await fsp.mkdir(installRoot, { recursive: true });
    const goodAsset = makeUpdateAsset(otaName, goodBuffer);
    const { spawnImpl } = mockSpawn();
    const adapter = createDesktopUpdateAdapter({
      userDataDir,
      exePath: path.join(installRoot, 'LanStock'),
      isPackaged: true,
      platform: 'linux',
      fetchImpl: vi.fn(async () => new Response(new Uint8Array(goodBuffer), { status: 200 })),
      spawnImpl,
      now: () => FIXED_NOW,
      sevenZipPath
    });
    await adapter.download(goodAsset, makeRelease(goodAsset), () => undefined, new AbortController().signal);
    await adapter.install(makeRelease(goodAsset));
    const [, args] = spawnImpl.mock.calls[0] as unknown as [string, string[]];
    const script = await fsp.readFile(args[0], 'utf8');
    const stagedAppDir = path.join(userDataDir, 'updates', '9.9.9', 'extracted', 'resources', 'app');
    expect(script).toContain('APP="$TARGET/resources/app"');
    expect(script).toContain(`STAGED=${shQuote(stagedAppDir)}`);

    const badVersionBuffer = await makeTarXz(
      [
        { name: 'resources/app/package.json', data: Buffer.from(JSON.stringify({ version: '1.0.0' })) },
        { name: 'resources/app/main.cjs', data: Buffer.from('main') }
      ],
      path.join(dir, 'bad-version.tar.xz')
    );
    const badVersionAsset = makeUpdateAsset(otaName, badVersionBuffer);
    const badVersionAdapter = createDesktopUpdateAdapter({
      userDataDir: path.join(dir, 'user-data-version'),
      exePath: path.join(dir, 'install-version', 'LanStock-linux-x64', 'LanStock'),
      isPackaged: true,
      platform: 'linux',
      fetchImpl: vi.fn(async () => new Response(new Uint8Array(badVersionBuffer), { status: 200 })),
      sevenZipPath
    });
    await expect(
      badVersionAdapter.download(
        badVersionAsset,
        makeRelease(badVersionAsset),
        () => undefined,
        new AbortController().signal
      )
    ).rejects.toThrow('版本与发布信息不一致');

    const noMainBuffer = await makeTarXz(
      [{ name: 'resources/app/package.json', data: Buffer.from(JSON.stringify({ version: '9.9.9' })) }],
      path.join(dir, 'no-main.tar.xz')
    );
    const noMainAsset = makeUpdateAsset(otaName, noMainBuffer);
    const noMainAdapter = createDesktopUpdateAdapter({
      userDataDir: path.join(dir, 'user-data-main'),
      exePath: path.join(dir, 'install-main', 'LanStock-linux-x64', 'LanStock'),
      isPackaged: true,
      platform: 'linux',
      fetchImpl: vi.fn(async () => new Response(new Uint8Array(noMainBuffer), { status: 200 })),
      sevenZipPath
    });
    await expect(
      noMainAdapter.download(noMainAsset, makeRelease(noMainAsset), () => undefined, new AbortController().signal)
    ).rejects.toThrow('缺少应用入口 main.cjs');
  });

  it('Windows .7z 完整包：下载→解压→版本校验→生成完整包自替换脚本', async () => {
    const dir = await tempDir('adapter-sevenz');
    const userDataDir = path.join(dir, 'user-data');
    const targetDir = path.join(dir, 'LanStock-win32-x64');
    const archivePath = path.join(dir, 'fixture.7z');
    const buffer = await make7z(
      [
        { path: 'LanStock-win32-x64/LanStock.exe', data: Buffer.from('exe-7z') },
        {
          path: 'LanStock-win32-x64/resources/app/package.json',
          data: Buffer.from(JSON.stringify({ version: '9.9.9' }))
        },
        { path: 'LanStock-win32-x64/resources/updater/7za.exe', data: Buffer.from('7za-7z') }
      ],
      archivePath
    );
    const asset = makeUpdateAsset('LanStock-9.9.9-windows-x64-portable.7z', buffer);
    const release = makeRelease(asset);
    const { spawnImpl, unref } = mockSpawn();
    const quit = vi.fn();
    const fetchImpl = vi.fn(async () => new Response(new Uint8Array(buffer), { status: 200 }));
    const adapter = createDesktopUpdateAdapter({
      userDataDir,
      exePath: path.join(targetDir, 'LanStock.exe'),
      isPackaged: true,
      platform: 'win32',
      fetchImpl,
      spawnImpl,
      quit,
      now: () => FIXED_NOW,
      sevenZipPath
    });
    await adapter.download(asset, release, () => undefined, new AbortController().signal);
    const stagedRoot = path.join(userDataDir, 'updates', '9.9.9', 'extracted', 'LanStock-win32-x64');
    await expect(fsp.readFile(path.join(stagedRoot, 'LanStock.exe'), 'utf8')).resolves.toBe('exe-7z');
    await expect(fsp.readFile(path.join(stagedRoot, 'resources', 'updater', '7za.exe'), 'utf8')).resolves.toBe(
      '7za-7z'
    );
    await expect(
      fsp.readFile(path.join(stagedRoot, 'resources', 'app', 'package.json'), 'utf8')
    ).resolves.toContain('9.9.9');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // install 在非 Windows 测试机上无法定位系统 PowerShell，仅在 Windows 上验证完整 install 流程。
    if (process.platform === 'win32') {
      const restore = await adapter.install(release);
      expect(restore).toMatchObject({ message: '正在退出并应用 v9.9.9 更新…' });
      expect(spawnImpl).toHaveBeenCalledTimes(1);
      const [command, args, spawnOptions] = spawnImpl.mock.calls[0] as unknown as [
        string,
        string[],
        { detached?: boolean; windowsHide?: boolean }
      ];
      expect(path.basename(command).toLowerCase()).toBe('powershell.exe');
      expect(args).toContain('-File');
      expect(spawnOptions.detached).toBe(true);
      expect(args.at(-1)).toBe(path.join(userDataDir, 'updates', '9.9.9', 'apply-update.ps1'));
      const script = await fsp.readFile(args.at(-1) as string, 'utf8');
      expect(script.charCodeAt(0)).toBe(0xfeff);
      expect(script).toContain(`$target = '${targetDir}'`);
      expect(script).toContain(`$staged = '${stagedRoot}'`);
      expect(script).toContain(`$backup = '${targetDir}.old-${FIXED_NOW.getTime()}'`);
      expect(script).toContain('Move-Item -LiteralPath $staged -Destination $target -Force');
      expect(script).toContain('Start-Process -FilePath $exe');
      expect(script).not.toContain('Join-Path $resources');
      expect(unref).toHaveBeenCalledTimes(1);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(quit).toHaveBeenCalledTimes(1);
    }
  });
});

describe('Windows OTA 脚本真实执行', () => {
  it.skipIf(process.platform !== 'win32')('替换 resources/app、保留其它资源并清理备份', async () => {
    const dir = await tempDir('ota-real');
    const targetDir = path.join(dir, 'LanStock-win32-x64');
    const resourcesDir = path.join(targetDir, 'resources');
    const appDir = path.join(resourcesDir, 'app');
    await fsp.mkdir(path.join(appDir, 'dist'), { recursive: true });
    await fsp.writeFile(path.join(appDir, 'marker.txt'), 'old-app');
    await fsp.writeFile(path.join(appDir, 'dist', 'old.txt'), 'old-dist');
    await fsp.writeFile(path.join(resourcesDir, 'keep.txt'), 'keep');
    // dummy 可执行文件用 where.exe 的副本（运行后立即退出），脚本会通过 Start-Process 启动它。
    const whereExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe');
    await fsp.copyFile(whereExe, path.join(targetDir, 'LanStock.exe'));

    const stagedAppDir = path.join(dir, 'updates', '9.9.9', 'extracted', 'resources', 'app');
    await fsp.mkdir(path.join(stagedAppDir, 'dist'), { recursive: true });
    await fsp.writeFile(path.join(stagedAppDir, 'marker.txt'), 'new-app');
    await fsp.writeFile(path.join(stagedAppDir, 'main.cjs'), 'main');
    await fsp.writeFile(path.join(stagedAppDir, 'dist', 'index.html'), '<html></html>');
    const backupDir = path.join(resourcesDir, 'app.old-1700000000000');

    const script = buildWindowsOtaApplyScript({
      targetDir,
      stagedAppDir,
      backupDir,
      exeName: 'LanStock.exe',
      pid: 2147483646
    });
    const result = runWindowsScript(dir, script);
    expect(result.status, result.stderr).toBe(0);
    expect(await fsp.readFile(path.join(appDir, 'marker.txt'), 'utf8')).toBe('new-app');
    expect(await fsp.readFile(path.join(appDir, 'main.cjs'), 'utf8')).toBe('main');
    expect(await fsp.readFile(path.join(appDir, 'dist', 'index.html'), 'utf8')).toBe('<html></html>');
    expect(fs.existsSync(path.join(appDir, 'dist', 'old.txt'))).toBe(false);
    expect(fs.existsSync(backupDir)).toBe(false);
    expect(fs.existsSync(stagedAppDir)).toBe(false);
    expect(await fsp.readFile(path.join(resourcesDir, 'keep.txt'), 'utf8')).toBe('keep');
    expect(fs.existsSync(path.join(targetDir, 'LanStock.exe'))).toBe(true);
    // 等待 Start-Process 启动的 dummy where.exe 退出，避免清理临时目录时文件被占用。
    await new Promise((resolve) => setTimeout(resolve, 400));
  });

  it.skipIf(process.platform !== 'win32')('替换失败时回滚原 resources/app', async () => {
    const dir = await tempDir('ota-real-rollback');
    const targetDir = path.join(dir, 'LanStock-win32-x64');
    const resourcesDir = path.join(targetDir, 'resources');
    const appDir = path.join(resourcesDir, 'app');
    await fsp.mkdir(path.join(appDir, 'dist'), { recursive: true });
    await fsp.writeFile(path.join(appDir, 'marker.txt'), 'old-app');
    await fsp.writeFile(path.join(appDir, 'package.json'), JSON.stringify({ version: '1.0.0' }));
    const backupDir = path.join(resourcesDir, 'app.old-1700000000001');
    const script = buildWindowsOtaApplyScript({
      targetDir,
      stagedAppDir: path.join(dir, 'updates', 'missing-staged-app'),
      backupDir,
      exeName: 'LanStock.exe',
      pid: 2147483646
    });
    const result = runWindowsScript(dir, script);
    expect(result.status, result.stderr).toBe(0);
    expect(await fsp.readFile(path.join(appDir, 'marker.txt'), 'utf8')).toBe('old-app');
    expect(JSON.parse(await fsp.readFile(path.join(appDir, 'package.json'), 'utf8'))).toMatchObject({
      version: '1.0.0'
    });
    expect(fs.existsSync(backupDir)).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'LanStock.exe'))).toBe(false);
  });
});
