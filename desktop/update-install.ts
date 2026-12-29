/**
 * Electron 桌面端更新包下载、校验、解压与自替换辅助（不直接依赖 Electron，可在 Node 单测中复用）。
 */
import crypto from 'node:crypto';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import yauzl from 'yauzl';
import { extract as tarExtract } from 'tar-stream';
import type { AppUpdateAsset, AppUpdateRelease, AppUpdateSource } from '../shared/contracts';
import { getUpdateAssetSources, probeUpdateSources } from '../shared/update';
import type { UpdateAdapter, UpdateProgressCallback } from '../server/update';

const MAX_EXTRACTED_BYTES = 1024 * 1024 * 1024;

export type DesktopUpdateSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess;

export type DesktopUpdateAdapterOptions = {
  userDataDir: string;
  exePath: string;
  isPackaged: boolean;
  platform: NodeJS.Platform;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  spawnImpl?: DesktopUpdateSpawn;
  quit?: () => void;
  now?: () => Date;
};

export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

async function downloadUpdateFromSource(
  asset: AppUpdateAsset,
  source: AppUpdateSource,
  destination: string,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  onProgress: UpdateProgressCallback,
  signal: AbortSignal
): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(source.url, {
      method: 'GET',
      headers: { Accept: 'application/octet-stream', 'User-Agent': 'LanStock-Updater' },
      redirect: 'follow',
      signal
    });
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw new Error('更新包下载已取消');
    throw new Error('无法连接更新服务器，请检查网络后重试');
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`下载更新包失败（HTTP ${response.status}）`);
  }
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  const headerTotal = Number(response.headers.get('content-length'));
  const total = Number.isFinite(headerTotal) && headerTotal > 0 ? headerTotal : asset.size;
  const hash = crypto.createHash('sha256');
  let received = 0;
  let lastReport = 0;
  const nodeStream = Readable.fromWeb(response.body as never);
  nodeStream.on('data', (chunk: Buffer) => {
    hash.update(chunk);
    received += chunk.byteLength;
    const now = Date.now();
    if (now - lastReport >= 100 || (total > 0 && received >= total)) {
      lastReport = now;
      onProgress(received, total);
    }
  });
  try {
    await pipeline(nodeStream, fs.createWriteStream(destination));
  } catch {
    await fsp.rm(destination, { force: true });
    if (signal.aborted) throw new Error('更新包下载已取消');
    throw new Error('更新包下载中断，请稍后重试');
  }
  const digest = hash.digest('hex').toLowerCase();
  if (digest !== asset.sha256.toLowerCase()) {
    await fsp.rm(destination, { force: true });
    throw new Error('更新包校验失败（SHA-256 不匹配），已删除下载文件');
  }
  if (asset.size > 0 && received !== asset.size) {
    await fsp.rm(destination, { force: true });
    throw new Error('更新包大小与发布清单不一致，已删除下载文件');
  }
  onProgress(received, total || received);
}

function summarizeDownloadErrors(failures: Array<{ source: AppUpdateSource; message: string }>): string {
  if (failures.length === 1) return failures[0].message;
  return `所有更新源下载失败：${failures.map((failure) => `${failure.source.label}：${failure.message}`).join('；')}`;
}

/**
 * 流式下载更新包到指定文件：先对可信候选源测速，最快源失败或校验不通过时自动切换到下一来源；
 * 每个来源的下载结果都必须通过发布清单的 SHA-256 与大小校验。
 */
export async function downloadUpdateAsset(
  asset: AppUpdateAsset,
  destination: string,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  onProgress: UpdateProgressCallback,
  signal: AbortSignal
): Promise<void> {
  if (!asset.sha256) throw new Error('更新包缺少 SHA-256 校验值，无法下载');
  const sources = getUpdateAssetSources(asset);
  if (sources.length === 0) throw new Error('更新包地址不受信任');
  if (signal.aborted) throw new Error('更新包下载已取消');
  const orderedSources = await probeUpdateSources(sources, fetchImpl, { signal, expectedSize: asset.size });
  if (signal.aborted) throw new Error('更新包下载已取消');
  const failures: Array<{ source: AppUpdateSource; message: string }> = [];
  for (const source of orderedSources) {
    if (signal.aborted) throw new Error('更新包下载已取消');
    try {
      await downloadUpdateFromSource(asset, source, destination, fetchImpl, onProgress, signal);
      return;
    } catch (error) {
      await fsp.rm(destination, { force: true }).catch(() => undefined);
      if (signal.aborted || (error instanceof Error && error.message === '更新包下载已取消')) {
        throw new Error('更新包下载已取消');
      }
      failures.push({
        source,
        message: error instanceof Error && error.message ? error.message : '下载失败'
      });
    }
  }
  throw new Error(summarizeDownloadErrors(failures));
}

function isInsideDir(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 安全解压 ZIP（拒绝绝对路径、.. 穿越、符号链接与超限体积）。 */
export async function extractZipArchive(zipPath: string, destDir: string): Promise<void> {
  await fsp.mkdir(destDir, { recursive: true });
  const root = path.resolve(destDir);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let totalBytes = 0;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    yauzl.open(zipPath, { lazyEntries: true }, (openError: Error | null, zip: any) => {
      if (openError || !zip) {
        fail(new Error('无法读取更新包（ZIP 格式错误）'));
        return;
      }
      zip.on('error', () => fail(new Error('更新包解压失败（ZIP 已损坏）')));
      zip.on('end', () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      zip.on('entry', (entry: any) => {
        if (settled) return;
        const rawName = String(entry.fileName ?? '').replace(/\\/g, '/');
        if (!rawName || rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName) || rawName.split('/').includes('..')) {
          fail(new Error('更新包包含不安全的文件路径'));
          return;
        }
        const target = path.resolve(root, rawName);
        if (!isInsideDir(root, target)) {
          fail(new Error('更新包包含不安全的文件路径'));
          return;
        }
        const mode = (Number(entry.externalFileAttributes) >>> 16) & 0o170000;
        if (mode === 0o120000) {
          fail(new Error('更新包包含不支持的符号链接'));
          return;
        }
        if (/\/$/.test(rawName)) {
          void fsp.mkdir(target, { recursive: true }).then(
            () => zip.readEntry(),
            () => fail(new Error('更新包目录创建失败'))
          );
          return;
        }
        const declaredSize = Number(entry.uncompressedSize) || 0;
        totalBytes += declaredSize;
        if (totalBytes > MAX_EXTRACTED_BYTES) {
          fail(new Error('更新包解压体积超出限制'));
          return;
        }
        void fsp.mkdir(path.dirname(target), { recursive: true }).then(
          () => {
            zip.openReadStream(entry, (streamError: Error | null, stream: NodeJS.ReadableStream | null) => {
              if (streamError || !stream) {
                fail(new Error('更新包解压失败'));
                return;
              }
              pipeline(stream, fs.createWriteStream(target)).then(
                () => {
                  if (settled) return;
                  zip.readEntry();
                },
                () => fail(new Error('更新包解压失败（写入文件出错）'))
              );
            });
          },
          () => fail(new Error('更新包目录创建失败'))
        );
      });
      zip.readEntry();
    });
  });
}

/** 安全解压 tar.gz（保留文件权限位；拒绝路径穿越、链接与超限体积）。 */
export async function extractTarGzArchive(archivePath: string, destDir: string): Promise<void> {
  await fsp.mkdir(destDir, { recursive: true });
  const root = path.resolve(destDir);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let streamEnded = false;
    let pendingEntries = 0;
    let totalBytes = 0;
    const source = fs.createReadStream(archivePath);
    const gunzip = zlib.createGunzip();
    const extract = tarExtract();
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      source.destroy();
      gunzip.destroy();
      extract.destroy();
      reject(error);
    };
    const maybeResolve = () => {
      if (!settled && streamEnded && pendingEntries === 0) {
        settled = true;
        resolve();
      }
    };
    const completeEntry = (next: () => void) => {
      pendingEntries -= 1;
      next();
      maybeResolve();
    };
    extract.on('entry', (header: any, stream: NodeJS.ReadableStream, next: () => void) => {
      if (settled) {
        stream.resume();
        return;
      }
      pendingEntries += 1;
      const rawName = String(header.name ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
      const target = path.resolve(root, rawName);
      if (!rawName || rawName.startsWith('/') || rawName.split('/').includes('..') || !isInsideDir(root, target)) {
        stream.resume();
        fail(new Error('更新包包含不安全的文件路径'));
        return;
      }
      if (header.type === 'directory') {
        void fsp
          .mkdir(target, { recursive: true })
          .then(() => {
            stream.on('end', () => completeEntry(next));
            stream.resume();
          })
          .catch(() => fail(new Error('更新包目录创建失败')));
        return;
      }
      if (header.type !== 'file') {
        stream.resume();
        fail(new Error('更新包包含不支持的文件类型'));
        return;
      }
      const declaredSize = Number(header.size) || 0;
      totalBytes += declaredSize;
      if (totalBytes > MAX_EXTRACTED_BYTES) {
        stream.resume();
        fail(new Error('更新包解压体积超出限制'));
        return;
      }
      const mode = Number(header.mode) & 0o7777;
      void fsp
        .mkdir(path.dirname(target), { recursive: true })
        .then(
          () => {
            const writer = fs.createWriteStream(target, { mode: mode > 0 ? mode : 0o644 });
            return pipeline(stream, writer).then(async () => {
              if (settled) return;
              if (!writer.closed) {
                await new Promise<void>((resolveClosed) => writer.once('close', () => resolveClosed()));
              }
              if (mode > 0) {
                try {
                  await fsp.chmod(target, mode);
                } catch {
                  // 某些文件系统不支持 setuid / 权限位，启动失败时由安装说明处理。
                }
              }
              completeEntry(next);
            });
          },
          () => {
            stream.resume();
            throw new Error('更新包目录创建失败');
          }
        )
        .catch((error) => {
          if (error instanceof Error && error.message.startsWith('更新包')) fail(error);
          else fail(new Error('更新包解压失败（写入文件出错）'));
        });
    });
    extract.on('finish', () => {
      streamEnded = true;
      maybeResolve();
    });
    extract.on('error', () => fail(new Error('更新包解压失败（压缩包已损坏）')));
    gunzip.on('error', () => fail(new Error('更新包解压失败（压缩包已损坏）')));
    source.on('error', () => fail(new Error('无法读取下载的更新包')));
    source.pipe(gunzip).pipe(extract);
  });
}

/** 找到解压目录中包含可执行文件、resources/app/package.json 的应用根目录。 */
export async function findExtractedAppRoot(extractDir: string, platform: NodeJS.Platform): Promise<string> {
  const exeName = platform === 'win32' ? 'LanStock.exe' : 'LanStock';
  const entries = await fsp.readdir(extractDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const root = path.join(extractDir, entry.name);
    try {
      await Promise.all([
        fsp.access(path.join(root, exeName), fs.constants.R_OK),
        fsp.access(path.join(root, 'resources', 'app', 'package.json'), fs.constants.R_OK)
      ]);
      return root;
    } catch {
      // 继续检查下一个目录
    }
  }
  throw new Error('更新包中未找到 LanStock 应用目录');
}

/** 校验解压出的应用版本与发布版本一致，避免安装错误或损坏的更新包。 */
export async function verifyExtractedAppVersion(rootDir: string, expectedVersion: string): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fsp.readFile(path.join(rootDir, 'resources', 'app', 'package.json'), 'utf8'));
  } catch {
    throw new Error('更新包内容校验失败（无法读取应用清单）');
  }
  const version = parsed && typeof parsed === 'object' ? (parsed as { version?: unknown }).version : undefined;
  if (version !== expectedVersion) throw new Error('更新包内容校验失败（版本与发布信息不一致）');
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** 生成 Windows 自替换 PowerShell 脚本（由独立进程在 LanStock 退出后执行）。 */
export function buildWindowsApplyScript(params: {
  targetDir: string;
  stagedDir: string;
  backupDir: string;
  exeName: string;
  pid: number;
}): string {
  const target = psSingleQuote(params.targetDir);
  const staged = psSingleQuote(params.stagedDir);
  const backup = psSingleQuote(params.backupDir);
  const exe = psSingleQuote(params.exeName);
  return [
    "$ErrorActionPreference = 'Stop'",
    `$target = ${target}`,
    `$staged = ${staged}`,
    `$backup = ${backup}`,
    `$exe = Join-Path $target ${exe}`,
    '$deadline = (Get-Date).AddSeconds(30)',
    `while ((Get-Process -Id ${params.pid} -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $deadline)) { Start-Sleep -Milliseconds 300 }`,
    'Start-Sleep -Milliseconds 800',
    'try {',
    '  $moved = $false',
    '  for ($i = 0; $i -lt 20; $i++) {',
    '    try {',
    '      if (Test-Path -LiteralPath $target) { Move-Item -LiteralPath $target -Destination $backup -Force }',
    '      $moved = $true',
    '      break',
    '    } catch { Start-Sleep -Milliseconds 500 }',
    '  }',
    "  if (-not $moved) { throw '无法替换当前应用目录' }",
    '  try {',
    '    Move-Item -LiteralPath $staged -Destination $target -Force',
    '  } catch {',
    '    if ((-not (Test-Path -LiteralPath $target)) -and (Test-Path -LiteralPath $backup)) { Move-Item -LiteralPath $backup -Destination $target -Force -ErrorAction SilentlyContinue }',
    '    throw',
    '  }',
    '  if (Test-Path -LiteralPath $exe) { Start-Process -FilePath $exe }',
    '  Start-Sleep -Milliseconds 600',
    '  Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue',
    '} catch {',
    '  if ((-not (Test-Path -LiteralPath $target)) -and (Test-Path -LiteralPath $backup)) { Move-Item -LiteralPath $backup -Destination $target -Force -ErrorAction SilentlyContinue }',
    '}',
    ''
  ].join('\r\n');
}

/** 生成 Linux 自替换 POSIX shell 脚本（由独立进程在 LanStock 退出后执行）。 */
export function buildLinuxApplyScript(params: {
  targetDir: string;
  stagedDir: string;
  backupDir: string;
  exeName: string;
  pid: number;
}): string {
  const target = shSingleQuote(params.targetDir);
  const staged = shSingleQuote(params.stagedDir);
  const backup = shSingleQuote(params.backupDir);
  const exe = shSingleQuote(params.exeName);
  return [
    '#!/bin/sh',
    `TARGET=${target}`,
    `STAGED=${staged}`,
    `BACKUP=${backup}`,
    `EXE=${exe}`,
    'i=0',
    `while kill -0 ${params.pid} 2>/dev/null && [ "$i" -lt 120 ]; do sleep 0.5; i=$((i+1)); done`,
    'sleep 0.5',
    'if ! mv "$TARGET" "$BACKUP"; then exit 1; fi',
    'if ! mv "$STAGED" "$TARGET"; then',
    '  if ! cp -a "$STAGED" "$TARGET"; then',
    '    mv "$BACKUP" "$TARGET"',
    '    exit 1',
    '  fi',
    '  rm -rf "$STAGED"',
    'fi',
    'chmod +x "$TARGET/$EXE" "$TARGET/chrome-sandbox" "$TARGET/chrome_crashpad_handler" "$TARGET/install-desktop.sh" 2>/dev/null || true',
    'cd "$TARGET" && nohup "./$EXE" >/dev/null 2>&1 &',
    'sleep 0.5',
    'rm -rf "$BACKUP"',
    ''
  ].join('\n');
}

type PreparedUpdate = {
  version: string;
  workDir: string;
  stagedDir: string;
  targetDir: string;
};

/** 创建 Electron 桌面端更新适配器（下载 ZIP/tar.gz、校验版本、生成自替换脚本并退出重启）。 */
export function createDesktopUpdateAdapter(options: DesktopUpdateAdapterOptions): UpdateAdapter {
  const platform = options.platform;
  const platformSupported = platform === 'win32' || platform === 'linux';
  const fetchImpl = options.fetchImpl ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init));
  const spawnImpl: DesktopUpdateSpawn = options.spawnImpl ?? ((command, args, spawnOptions) => nodeSpawn(command, args as string[], spawnOptions));
  const now = options.now ?? (() => new Date());
  let prepared: PreparedUpdate | null = null;

  return {
    installSupported: options.isPackaged && platformSupported,

    async download(asset, release, onProgress, signal) {
      if (!options.isPackaged || !platformSupported) throw new Error('当前运行形态不支持应用内安装更新');
      const safeName = path.basename(asset.name);
      if (!safeName || safeName !== asset.name) throw new Error('更新包文件名不合法');
      const workDir = path.join(options.userDataDir, 'updates', release.version);
      await fsp.rm(workDir, { recursive: true, force: true });
      await fsp.mkdir(workDir, { recursive: true });
      const archivePath = path.join(workDir, safeName);
      await downloadUpdateAsset(asset, archivePath, fetchImpl, onProgress, signal);
      const extractDir = path.join(workDir, 'extracted');
      if (safeName.endsWith('.zip')) await extractZipArchive(archivePath, extractDir);
      else if (safeName.endsWith('.tar.gz')) await extractTarGzArchive(archivePath, extractDir);
      else throw new Error('不支持的更新包格式');
      const stagedDir = await findExtractedAppRoot(extractDir, platform);
      await verifyExtractedAppVersion(stagedDir, release.version);
      prepared = {
        version: release.version,
        workDir,
        stagedDir,
        targetDir: path.dirname(options.exePath)
      };
    },

    async install(release) {
      if (!prepared || prepared.version !== release.version) {
        throw new Error('更新包尚未准备完成，请重新下载');
      }
      const { targetDir, stagedDir, workDir } = prepared;
      const exeName = path.basename(options.exePath);
      if (!exeName) throw new Error('无法确定当前应用可执行文件');
      try {
        await fsp.access(path.dirname(targetDir), fs.constants.W_OK);
      } catch {
        throw new Error('当前应用目录不可写，请手动下载安装包更新');
      }
      const backupDir = `${targetDir}.old-${now().getTime()}`;
      let child: ChildProcess;
      if (platform === 'win32') {
        const scriptPath = path.join(workDir, 'apply-update.ps1');
        const script = buildWindowsApplyScript({ targetDir, stagedDir, backupDir, exeName, pid: process.pid });
        await fsp.writeFile(scriptPath, `\ufeff${script}`, 'utf8');
        // Windows PowerShell 5.1 读取 UTF-8 BOM 脚本，路径含中文也可正确解析。
        const systemRoot = process.env.SystemRoot || 'C:\\Windows';
        const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        if (!fs.existsSync(powershell)) throw new Error('未找到系统 PowerShell，无法执行自动更新');
        child = spawnImpl(
          powershell,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
          { detached: true, stdio: 'ignore', windowsHide: true }
        );
      } else {
        const scriptPath = path.join(workDir, 'apply-update.sh');
        const script = buildLinuxApplyScript({ targetDir, stagedDir, backupDir, exeName, pid: process.pid });
        await fsp.writeFile(scriptPath, script, 'utf8');
        await fsp.chmod(scriptPath, 0o755);
        child = spawnImpl('/bin/sh', [scriptPath], { detached: true, stdio: 'ignore' });
      }
      let spawnError: Error | null = null;
      (child as Partial<ChildProcess>).on?.('error', (error: Error) => {
        spawnError = error;
      });
      // 等待异步 spawn 的错误事件，避免在更新程序未能启动时提前退出应用。
      await new Promise((resolve) => setTimeout(resolve, 120));
      if (spawnError) throw new Error('无法启动更新重启程序，请检查系统权限后重试');
      child.unref();
      setTimeout(() => options.quit?.(), 150);
      return { message: `正在退出并应用 v${release.version} 更新…` };
    }
  };
}
