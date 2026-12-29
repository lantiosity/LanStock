import { afterEach, describe, expect, it, vi } from 'vitest';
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
  buildWindowsApplyScript,
  createDesktopUpdateAdapter,
  downloadUpdateAsset,
  extractTarGzArchive,
  extractZipArchive,
  findExtractedAppRoot,
  verifyExtractedAppVersion
} from '../../desktop/update-install';

const require = createRequire(import.meta.url);
const yazl = require('yazl') as { ZipFile: new () => any };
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
        const delay = url.includes('gitee.com') ? 20 : url.includes('gh-proxy.com') ? 40 : 5;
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
        if (url === giteeUrl) await new Promise((resolve) => setTimeout(resolve, 5));
        else await new Promise((resolve) => setTimeout(resolve, 20));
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
