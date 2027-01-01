/**
 * Electron 桌面端更新包下载、校验、解压与自替换辅助（不直接依赖 Electron，可在 Node 单测中复用）。
 */
import crypto from 'node:crypto';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import yauzl from 'yauzl';
import { extract as tarExtract } from 'tar-stream';
import type { AppUpdateAsset, AppUpdateSource, AppUpdateStatus } from '../shared/contracts';
import { hasControlChars, replaceControlChars } from '../shared/control-chars';
import { UPDATE_GITHUB_MIRROR_PREFIXES, getUpdateAssetSources, probeUpdateSources } from '../shared/update';
import type { UpdateAdapter, UpdateController, UpdateProgressCallback } from '../server/update';

const MAX_EXTRACTED_BYTES = 1024 * 1024 * 1024;
/** 单个更新包允许下载的绝对上限（512 MiB）；资产声明了大小（>0）时还会以该大小作为更严格的上限。 */
export const MAX_UPDATE_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const MAX_UPDATE_REDIRECTS = 5;
const INSTALL_ERROR_LOG_NAME = 'last-install-error.log';
const INSTALL_ERROR_MAX_CHARS = 1000;
const SEVEN_ZIP_STDERR_TAIL_CHARS = 8192;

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
  /** 内置 7za 可执行文件路径，用于解压 `.tar.xz` 与 `.7z` 更新包。 */
  sevenZipPath?: string;
};

export type DownloadUpdateAssetOptions = {
  /** 仅用于测试或特殊场景覆盖单次下载上限；生产环境使用 512 MiB 绝对上限。 */
  maxBytes?: number;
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

/** 重定向目标主机白名单：官方 GitHub 及其 CDN，以及内置镜像主机（仅 HTTPS）。 */
function isAllowedUpdateRedirectHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'github.com') return true;
  // GitHub Release 资产 CDN（release-assets.githubusercontent.com / objects.githubusercontent.com）
  if (host.endsWith('.githubusercontent.com')) return true;
  return UPDATE_GITHUB_MIRROR_PREFIXES.some((prefix) => {
    try {
      return new URL(prefix).hostname.toLowerCase() === host;
    } catch {
      return false;
    }
  });
}

/**
 * 逐跳请求更新源：禁用自动重定向，每一跳都必须是 HTTPS 且落在允许的主机白名单内，
 * 限制最大跳数，缺失 Location 直接拒绝，避免开放重定向把下载引向任意主机。
 */
async function fetchUpdateResponse(
  source: AppUpdateSource,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  signal: AbortSignal
): Promise<Response> {
  let currentUrl = source.url;
  let redirects = 0;
  for (;;) {
    let response: Response;
    try {
      response = await fetchImpl(currentUrl, {
        method: 'GET',
        headers: { Accept: 'application/octet-stream', 'User-Agent': 'LanStock-Updater' },
        redirect: 'manual',
        signal
      });
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw new Error('更新包下载已取消', { cause: error });
      }
      throw new Error('无法连接更新服务器，请检查网络后重试', { cause: error });
    }
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => undefined);
    if (!location) throw new Error('更新源重定向缺少目标地址');
    if (redirects >= MAX_UPDATE_REDIRECTS) throw new Error('更新源重定向次数过多');
    let target: URL;
    try {
      target = new URL(location, currentUrl);
    } catch {
      throw new Error('更新源重定向地址无效');
    }
    if (target.protocol !== 'https:') throw new Error('更新源重定向地址必须使用 HTTPS');
    if (target.username || target.password) throw new Error('更新源重定向地址不合法');
    if (target.port && target.port !== '443') throw new Error('更新源重定向地址只能使用 443 端口');
    if (!isAllowedUpdateRedirectHost(target.hostname)) throw new Error('更新源重定向到不受信任的主机');
    redirects += 1;
    currentUrl = target.toString();
  }
}

async function downloadUpdateFromSource(
  asset: AppUpdateAsset,
  source: AppUpdateSource,
  destination: string,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  onProgress: UpdateProgressCallback,
  signal: AbortSignal,
  maxBytes: number
): Promise<void> {
  const response = await fetchUpdateResponse(source, fetchImpl, signal);
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`下载更新包失败（HTTP ${response.status}）`);
  }
  const headerTotal = Number(response.headers.get('content-length'));
  if (Number.isFinite(headerTotal) && headerTotal > maxBytes) {
    await response.body.cancel().catch(() => undefined);
    throw new Error(`更新包下载体积超出限制（最大 ${maxBytes} 字节）`);
  }
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  const total = Number.isFinite(headerTotal) && headerTotal > 0 ? headerTotal : asset.size;
  const hash = crypto.createHash('sha256');
  let received = 0;
  let lastReport = 0;
  let limitError: Error | null = null;
  const nodeStream = Readable.fromWeb(response.body as never);
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.byteLength;
      if (received > maxBytes) {
        limitError = new Error(`更新包下载体积超出限制（最大 ${maxBytes} 字节）`);
        callback(limitError);
        return;
      }
      hash.update(chunk);
      const now = Date.now();
      if (now - lastReport >= 100 || (total > 0 && received >= total)) {
        lastReport = now;
        onProgress(received, total);
      }
      callback(null, chunk);
    }
  });
  try {
    await pipeline(nodeStream, meter, fs.createWriteStream(destination));
  } catch {
    await fsp.rm(destination, { force: true });
    if (limitError) throw limitError;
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
  signal: AbortSignal,
  options: DownloadUpdateAssetOptions = {}
): Promise<void> {
  if (!asset.sha256) throw new Error('更新包缺少 SHA-256 校验值，无法下载');
  const sources = getUpdateAssetSources(asset);
  if (sources.length === 0) throw new Error('更新包地址不受信任');
  if (signal.aborted) throw new Error('更新包下载已取消');
  const absoluteMax =
    typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.min(Math.trunc(options.maxBytes), MAX_UPDATE_DOWNLOAD_BYTES)
      : MAX_UPDATE_DOWNLOAD_BYTES;
  if (asset.size > MAX_UPDATE_DOWNLOAD_BYTES || asset.size > absoluteMax) {
    throw new Error(`更新包超出最大允许下载体积（${absoluteMax} 字节）`);
  }
  // 资产声明了大小就以声明值作为更严格的流式上限；未声明时使用绝对上限。
  const maxBytes = asset.size > 0 ? Math.min(asset.size, absoluteMax) : absoluteMax;
  const orderedSources = await probeUpdateSources(sources, fetchImpl, { signal, expectedSize: asset.size });
  if (signal.aborted) throw new Error('更新包下载已取消');
  const failures: Array<{ source: AppUpdateSource; message: string }> = [];
  for (const source of orderedSources) {
    if (signal.aborted) throw new Error('更新包下载已取消');
    try {
      await downloadUpdateFromSource(asset, source, destination, fetchImpl, onProgress, signal, maxBytes);
      return;
    } catch (error) {
      await fsp.rm(destination, { force: true }).catch(() => undefined);
      if (signal.aborted || (error instanceof Error && error.message === '更新包下载已取消')) {
        throw new Error('更新包下载已取消', { cause: error });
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

const ARCHIVE_UNSAFE_PATH_MESSAGE = '更新包包含不安全的文件路径';
const ARCHIVE_UNSAFE_TYPE_MESSAGE = '更新包包含不支持的符号链接或特殊文件';
const ARCHIVE_ENCRYPTED_MESSAGE = '更新包包含加密内容，无法自动安装';
const SEVEN_ZIP_UNAVAILABLE_MESSAGE = '缺少内置解压组件（7za），无法解压更新包';
const MAX_ARCHIVE_ENTRIES = 50_000;
const MAX_SEVEN_ZIP_LIST_BYTES = 32 * 1024 * 1024;

/** 为一次解压创建与目标目录同级的临时目录，成功后原子替换目标目录。 */
function makeStagingDir(destDir: string): string {
  const root = path.resolve(destDir);
  return path.join(
    path.dirname(root),
    `.${path.basename(root)}.extract-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  );
}

async function replaceWithStaging(stagingDir: string, destDir: string): Promise<void> {
  const root = path.resolve(destDir);
  await fsp.rm(root, { recursive: true, force: true });
  await fsp.rename(stagingDir, root);
}

function sevenZipLaunchError(error: NodeJS.ErrnoException): Error {
  if (error.code === 'ENOENT') return new Error(SEVEN_ZIP_UNAVAILABLE_MESSAGE);
  return new Error('无法启动内置解压组件（7za），请检查程序完整性后重试');
}

/**
 * 持续排空子进程 stderr 并只保留末尾有限字符：即使 7za 输出大量警告/错误也不会写满管道缓冲区
 * 导致父子进程互相等待（死锁），同时可在失败时给出诊断尾部信息。
 */
export function attachBoundedStderrTail(
  stream: NodeJS.ReadableStream | null | undefined,
  limit = SEVEN_ZIP_STDERR_TAIL_CHARS
): { readonly text: string; readonly truncated: boolean; dispose(): void } {
  const maxChars = Math.max(1, Math.trunc(limit));
  let tail = '';
  let truncated = false;
  const onData = (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (text.length === 0) return;
    tail += text;
    if (tail.length > maxChars) {
      truncated = true;
      tail = tail.slice(-maxChars);
    }
  };
  stream?.on('data', onData);
  return {
    get text() {
      return tail;
    },
    get truncated() {
      return truncated;
    },
    dispose() {
      stream?.off('data', onData);
    }
  };
}

function formatSevenZipStderr(text: string, maxChars = 600): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxChars ? clean.slice(-maxChars) : clean;
}

/** 校验内置 7za 路径存在且可执行；缺失时给出明确的“缺少内置解压组件”错误。 */
async function resolveSevenZipTool(sevenZipPath: string | undefined): Promise<string> {
  const raw = typeof sevenZipPath === 'string' ? sevenZipPath.trim() : '';
  if (!raw) throw new Error(SEVEN_ZIP_UNAVAILABLE_MESSAGE);
  const tool = path.isAbsolute(raw) ? raw : path.resolve(raw);
  try {
    const stat = await fsp.stat(tool);
    if (!stat.isFile()) throw new Error('not-a-file');
  } catch {
    throw new Error(SEVEN_ZIP_UNAVAILABLE_MESSAGE);
  }
  try {
    await fsp.access(tool, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
  } catch {
    throw new Error('内置解压组件（7za）不可用，请重新安装应用后重试');
  }
  return tool;
}

/** 安全解压 ZIP（拒绝绝对路径、.. 穿越、符号链接与超限体积）。 */
export async function extractZipArchive(zipPath: string, destDir: string): Promise<void> {
  await fsp.mkdir(destDir, { recursive: true });
  const root = path.resolve(destDir);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let totalBytes = 0;
    let entryCount = 0;
    let zip: any = null;
    const closeZip = () => {
      try {
        zip?.close();
      } catch {
        // 关闭句柄失败不覆盖原始错误。
      }
      zip = null;
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      closeZip();
      reject(error);
    };
    yauzl.open(zipPath, { lazyEntries: true }, (openError: Error | null, openedZip: any) => {
      if (openError || !openedZip) {
        fail(new Error('无法读取更新包（ZIP 格式错误）'));
        return;
      }
      zip = openedZip;
      zip.on('error', () => fail(new Error('更新包解压失败（ZIP 已损坏）')));
      zip.on('end', () => {
        if (!settled) {
          settled = true;
          closeZip();
          resolve();
        }
      });
      zip.on('entry', (entry: any) => {
        if (settled) return;
        const rawName = String(entry.fileName ?? '').replace(/\\/g, '/');
        entryCount += 1;
        if (entryCount > MAX_ARCHIVE_ENTRIES) {
          fail(new Error('更新包条目数量超出限制'));
          return;
        }
        if (
          !rawName ||
          rawName.startsWith('/') ||
          /^[A-Za-z]:/.test(rawName) ||
          rawName.includes(':') ||
          hasControlChars(rawName) ||
          rawName.split('/').includes('..') ||
          rawName.split('/').some((segment) => segment !== '' && segment !== '.' && /[. ]$/.test(segment))
        ) {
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

/**
 * 将 tar 流安全解压到 destDir：拒绝绝对路径、`..` 穿越、链接与非常规条目，限制总解压体积，
 * 保留文件权限位。tarStream 由调用方连接到解压出的 tar 数据来源。
 */
function extractTarStream(tarStream: Readable, destDir: string, onAbort: () => void): Promise<void> {
  const root = path.resolve(destDir);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let streamEnded = false;
    let pendingEntries = 0;
    let totalBytes = 0;
    const extract = tarExtract();
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      try {
        extract.destroy();
      } catch {
        // 忽略销毁异常
      }
      try {
        tarStream.destroy();
      } catch {
        // 忽略销毁异常
      }
      try {
        onAbort();
      } catch {
        // 忽略清理异常
      }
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
      stream.on('error', () => fail(new Error('更新包解压失败（压缩包已损坏）')));
      const rawName = String(header.name ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
      const segments = rawName.split('/');
      const target = path.resolve(root, rawName);
      if (
        !rawName ||
        rawName.startsWith('/') ||
        /[A-Za-z]:/.test(rawName) ||
        rawName.includes(':') ||
        hasControlChars(rawName) ||
        segments.some((segment) => segment === '..' || (segment !== '' && segment !== '.' && /[. ]$/.test(segment))) ||
        !isInsideDir(root, target)
      ) {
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
                await new Promise<void>((resolveClosed) => { writer.once('close', () => resolveClosed()); });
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
    tarStream.on('error', (error: unknown) => {
      if (error instanceof Error && error.message.startsWith('更新包')) fail(error);
      else fail(new Error('更新包解压失败（压缩包已损坏）'));
    });
    tarStream.pipe(extract);
  });
}

/** 安全解压 tar.gz（保留文件权限位；拒绝路径穿越、链接与超限体积）。 */
export async function extractTarGzArchive(archivePath: string, destDir: string): Promise<void> {
  const stagingDir = makeStagingDir(destDir);
  await fsp.mkdir(stagingDir, { recursive: true });
  const source = fs.createReadStream(archivePath);
  const gunzip = zlib.createGunzip();
  const abort = () => {
    source.destroy();
    gunzip.destroy();
  };
  try {
    source.on('error', () => gunzip.destroy(new Error('无法读取下载的更新包')));
    const extraction = extractTarStream(gunzip, stagingDir, abort);
    source.pipe(gunzip);
    await extraction;
    await replaceWithStaging(stagingDir, destDir);
  } catch (error) {
    abort();
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * 使用内置 7za 安全解压 tar.xz（Linux 完整包与 Windows/Linux OTA 包）：
 * `7za x -so` 输出 tar 流，再交给与 tar.gz 相同的安全 tar 解压逻辑（拒绝路径穿越、
 * 链接、非常规类型与超限体积，保留权限位）。失败时终止子进程并清理临时目录。
 */
export async function extractTarXzArchive(archivePath: string, destDir: string, sevenZipPath: string): Promise<void> {
  const tool = await resolveSevenZipTool(sevenZipPath);
  const archive = path.resolve(archivePath);
  const stagingDir = makeStagingDir(destDir);
  await fsp.mkdir(stagingDir, { recursive: true });
  const child = nodeSpawn(tool, ['x', '-so', '-bsp0', '-p-', archive], {
    cwd: stagingDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  // 必须立即持续读取 stderr，否则 7za 输出超过管道缓冲区时会阻塞并造成死锁。
  const stderrTail = attachBoundedStderrTail(child.stderr);
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClosed) => {
    child.once('close', (code, signal) => resolveClosed({ code, signal }));
    child.once('error', () => resolveClosed({ code: null, signal: null }));
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    let extractionDone = false;
    let childClosed = false;
    let exitCode: number | null = null;
    let spawnError: NodeJS.ErrnoException | null = null;
    let finalizing = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      void (async () => {
        if (!childClosed && !spawnError) {
          try {
            child.kill();
          } catch {
            // 忽略终止异常
          }
          await Promise.race([closed, new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, 1500); })]);
        }
        child.stdout?.destroy();
        await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        rejectPromise(error);
      })();
    };
    const finalize = async () => {
      if (settled || finalizing) return;
      finalizing = true;
      try {
        await replaceWithStaging(stagingDir, destDir);
        if (settled) return;
        settled = true;
        resolvePromise();
      } catch (error) {
        finalizing = false;
        fail(error instanceof Error ? error : new Error('更新包解压失败'));
      }
    };
    const check = () => {
      if (settled) return;
      if (spawnError) {
        fail(sevenZipLaunchError(spawnError));
        return;
      }
      if (childClosed && exitCode !== 0) {
        const diagnostic = formatSevenZipStderr(stderrTail.text);
        fail(
          new Error(
            `更新包解压失败（7za 退出码 ${exitCode ?? '未知'}）${diagnostic ? `：${diagnostic}` : ''}`
          )
        );
        return;
      }
      if (extractionDone && childClosed) void finalize();
    };
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnError = error;
      check();
    });
    child.once('close', (code: number | null) => {
      childClosed = true;
      exitCode = code;
      check();
    });
    if (!child.stdout) {
      fail(new Error('无法启动内置解压组件（7za），请检查程序完整性后重试'));
      return;
    }
    extractTarStream(child.stdout, stagingDir, () => {
      try {
        child.kill();
      } catch {
        // 忽略终止异常
      }
    })
      .then(() => {
        extractionDone = true;
        check();
      })
      .catch((error: unknown) => fail(error instanceof Error ? error : new Error('更新包解压失败')));
  });
}

type SevenZipListEntry = {
  path: string;
  size: number;
  attributes: string;
  encrypted: boolean;
  anti: boolean;
  link: boolean;
};

type SevenZipListResult = {
  stdout: string;
  stderr: string;
  code: number | null;
  spawnError: NodeJS.ErrnoException | null;
  tooLarge: boolean;
};

const POSIX_MODE_TOKEN_RE = /^[0pc35bd79lBsDEF-][rwxStTs-]{9}$/;
const SAFE_WINDOWS_ATTRIBUTE_TOKEN_RE = /^[RHS8DANTsCIOVXPU_]+$/;

/** 解析 7z 的 Unix 权限模式与 Windows 属性字符，拒绝链接、设备等非常规条目。 */
function classifySevenZipAttributes(raw: string): 'file' | 'dir' | 'unsafe' {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  let kind: 'file' | 'dir' = 'file';
  for (const token of tokens) {
    if (POSIX_MODE_TOKEN_RE.test(token)) {
      const type = token[0];
      if (type === 'd') kind = 'dir';
      else if (type !== '-') return 'unsafe';
      continue;
    }
    if (/^[A-Za-z_]+$/.test(token) && SAFE_WINDOWS_ATTRIBUTE_TOKEN_RE.test(token)) continue;
    return 'unsafe';
  }
  return kind;
}

/** 解析 `7za l -slt` 输出中的条目（跳过归档头部，直到 `----------` 分隔线）。 */
function parseSevenZipListing(stdout: string): SevenZipListEntry[] {
  const lines = stdout.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^-{10,}$/.test(lines[i].trim())) {
      start = i + 1;
      break;
    }
  }
  if (start < 0) throw new Error('无法读取更新包（7z 列表格式异常）');
  const entries: SevenZipListEntry[] = [];
  let fields: Record<string, string> | null = null;
  const flush = () => {
    if (!fields) return;
    const current = fields;
    fields = null;
    if (Object.keys(current).length === 0) return;
    const rawPath = current.Path;
    if (typeof rawPath !== 'string' || rawPath.length === 0) {
      throw new Error(ARCHIVE_UNSAFE_PATH_MESSAGE);
    }
    if (hasControlChars(rawPath)) throw new Error(ARCHIVE_UNSAFE_PATH_MESSAGE);
    const rawSize = current.Size;
    const size = rawSize === undefined || rawSize === '' ? Number.NaN : Number(rawSize);
    if (!Number.isInteger(size) || size < 0) throw new Error('无法读取更新包（7z 列表格式异常）');
    entries.push({
      path: rawPath,
      size,
      attributes: current.Attributes ?? '',
      encrypted: current.Encrypted === '+',
      anti: current.Anti === '+',
      link: Boolean(current['Symbolic Link'] || current['Hard Link'] || current.Link)
    });
    if (entries.length > MAX_ARCHIVE_ENTRIES) throw new Error('更新包条目数量超出限制');
  };
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      flush();
      continue;
    }
    // 不解析 7z 的多行 `{ ... }` 块：文件名中的换行可借此夹带符号链接/加密条目绕过校验；
    // 所有合法条目属性均为单行 `Key = Value`，其他形式一律拒绝。
    if (line === '{' || line === '}' || line.trim() === '{' || line.trim() === '}') {
      throw new Error('无法读取更新包（7z 列表格式异常）');
    }
    const eq = line.indexOf(' = ');
    if (eq <= 0) throw new Error('无法读取更新包（7z 列表格式异常）');
    const key = line.slice(0, eq);
    const value = line.slice(eq + 3);
    if (!fields) fields = {};
    // 同一属性重复出现意味着文件名中夹带了换行等控制字符，直接拒绝以避免覆盖校验结果。
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      throw new Error(ARCHIVE_UNSAFE_PATH_MESSAGE);
    }
    fields[key] = value;
  }
  flush();
  return entries;
}

/** 校验 7z 条目列表：路径、属性、加密、数量与解压总大小。 */
function validateSevenZipEntries(entries: SevenZipListEntry[], destRoot: string): void {
  if (entries.length > MAX_ARCHIVE_ENTRIES) throw new Error('更新包条目数量超出限制');
  const root = path.resolve(destRoot);
  let totalBytes = 0;
  for (const entry of entries) {
    if (entry.encrypted) throw new Error(ARCHIVE_ENCRYPTED_MESSAGE);
    if (entry.anti) throw new Error('更新包包含不支持的条目类型');
    if (entry.link) throw new Error(ARCHIVE_UNSAFE_TYPE_MESSAGE);
    const normalized = entry.path.replace(/\\/g, '/');
    if (
      normalized.length === 0 ||
      normalized.startsWith('/') ||
      /^[A-Za-z]:/.test(normalized) ||
      normalized.includes(':') ||
      normalized.includes('\0')
    ) {
      throw new Error(ARCHIVE_UNSAFE_PATH_MESSAGE);
    }
    for (const segment of normalized.split('/')) {
      if (segment === '' || segment === '.') continue;
      if (segment === '..') throw new Error(ARCHIVE_UNSAFE_PATH_MESSAGE);
      // Windows 会忽略尾随的点与空格，`.. `、`...` 等等价于 `..`，一律拒绝。
      if (/[. ]$/.test(segment) || hasControlChars(segment)) {
        throw new Error(ARCHIVE_UNSAFE_PATH_MESSAGE);
      }
    }
    const target = path.resolve(root, normalized);
    if (!isInsideDir(root, target)) throw new Error(ARCHIVE_UNSAFE_PATH_MESSAGE);
    const kind = classifySevenZipAttributes(entry.attributes);
    if (kind === 'unsafe') throw new Error(ARCHIVE_UNSAFE_TYPE_MESSAGE);
    if (kind === 'dir') continue;
    totalBytes += entry.size;
    if (totalBytes > MAX_EXTRACTED_BYTES) throw new Error('更新包解压体积超出限制');
  }
}

/** 运行 `7za l -slt` 读取条目列表（禁用密码提示与进度输出，限制输出体积）。 */
function runSevenZipList(tool: string, archive: string, cwd: string): Promise<SevenZipListResult> {
  return new Promise((resolveList) => {
    const child = nodeSpawn(tool, ['l', '-slt', '-bd', '-p-', archive], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    const stderrTail = attachBoundedStderrTail(child.stderr);
    let tooLarge = false;
    let spawnError: NodeJS.ErrnoException | null = null;
    let finished = false;
    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      resolveList({ stdout: Buffer.concat(chunks).toString('utf8'), stderr: stderrTail.text, code, spawnError, tooLarge });
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      bytes += chunk.length;
      if (bytes > MAX_SEVEN_ZIP_LIST_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        try {
          child.kill();
        } catch {
          // 忽略终止异常
        }
        return;
      }
      chunks.push(chunk);
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnError = error;
      finish(null);
    });
    child.once('close', (code: number | null) => finish(code));
  });
}

/** 运行 `7za x` 解压到独立临时目录（不使用 shell，参数以 argv 传递）。 */
function runSevenZipExtract(tool: string, archive: string, stagingDir: string): Promise<void> {
  return new Promise((resolveExtract, rejectExtract) => {
    const child = nodeSpawn(tool, ['x', '-bd', '-bso0', '-bsp0', '-y', '-p-', `-o${stagingDir}`, archive], {
      cwd: stagingDir,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    });
    const stderrTail = attachBoundedStderrTail(child.stderr);
    let spawnError: NodeJS.ErrnoException | null = null;
    let finished = false;
    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      if (spawnError) {
        rejectExtract(sevenZipLaunchError(spawnError));
        return;
      }
      if (code !== 0) {
        if (/wrong password|encrypted/i.test(stderrTail.text)) rejectExtract(new Error(ARCHIVE_ENCRYPTED_MESSAGE));
        else {
          const diagnostic = formatSevenZipStderr(stderrTail.text);
          rejectExtract(
            new Error(`更新包解压失败（7za 退出码 ${code ?? '未知'}）${diagnostic ? `：${diagnostic}` : ''}`)
          );
        }
        return;
      }
      resolveExtract();
    };
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnError = error;
      finish(null);
    });
    child.once('close', (code: number | null) => finish(code));
  });
}

/** 解压完成后递归 lstat，拒绝 7za 创建的任何符号链接、联接点或特殊文件。 */
async function assertSafeExtractedTree(dir: string): Promise<void> {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const stat = await fsp.lstat(full);
    if (stat.isSymbolicLink()) throw new Error(ARCHIVE_UNSAFE_TYPE_MESSAGE);
    if (stat.isDirectory()) {
      await assertSafeExtractedTree(full);
      continue;
    }
    if (!stat.isFile()) throw new Error(ARCHIVE_UNSAFE_TYPE_MESSAGE);
  }
}

/**
 * 使用内置 7za 安全解压原生 `.7z` 完整包：先解析并校验 `7za l -slt` 条目列表，
 * 再解压到独立临时目录；成功后递归 lstat 复核，失败或非法时删除临时目录并抛出中文错误。
 */
export async function extract7zArchive(archivePath: string, destDir: string, sevenZipPath: string): Promise<void> {
  const tool = await resolveSevenZipTool(sevenZipPath);
  const archive = path.resolve(archivePath);
  const stagingDir = makeStagingDir(destDir);
  await fsp.mkdir(stagingDir, { recursive: true });
  try {
    const listing = await runSevenZipList(tool, archive, stagingDir);
    if (listing.spawnError) throw sevenZipLaunchError(listing.spawnError);
    if (listing.tooLarge) throw new Error('更新包条目数量超出限制');
    if (listing.code !== 0) {
      const diagnostic = `${listing.stderr}\n${listing.stdout}`;
      if (/wrong password|encrypted/i.test(diagnostic)) throw new Error(ARCHIVE_ENCRYPTED_MESSAGE);
      throw new Error(`无法读取更新包（7z 列表失败，退出码 ${listing.code ?? '未知'}）`);
    }
    const entries = parseSevenZipListing(listing.stdout);
    validateSevenZipEntries(entries, stagingDir);
    await runSevenZipExtract(tool, archive, stagingDir);
    await assertSafeExtractedTree(stagingDir);
    await replaceWithStaging(stagingDir, destDir);
  } catch (error) {
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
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
        fsp.access(path.join(root, 'resources', 'app', 'package.json'), fs.constants.R_OK),
        fsp.access(path.join(root, 'resources', 'app', 'main.cjs'), fs.constants.R_OK)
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

/**
 * 在目标目录执行实际写入探针（创建唯一临时文件、写入后删除），比 fs.access(W_OK) 在 Windows ACL
 * 与只读介质上更可靠；失败时仅清理自己创建的探针文件，不会触碰目录中的任何用户文件。
 */
export async function probeDirectoryWritable(directory: string, errorMessage: string): Promise<void> {
  const probeName = `.lanstock-update-probe-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  const probePath = path.join(directory, probeName);
  let created = false;
  let handle: fsp.FileHandle | null = null;
  try {
    const stat = await fsp.stat(directory);
    if (!stat.isDirectory()) throw new Error('not-a-directory');
    handle = await fsp.open(probePath, 'wx', 0o600);
    created = true;
    await handle.writeFile('lanstock-update-probe', 'utf8');
    await handle.close();
    handle = null;
    await fsp.unlink(probePath);
    created = false;
  } catch {
    if (handle) await handle.close().catch(() => undefined);
    if (created) await fsp.rm(probePath, { force: true }).catch(() => undefined);
    throw new Error(errorMessage);
  }
}

/** 更新安装失败日志路径（位于 userData/updates 下，供下次启动读取后删除）。 */
export function installErrorLogPath(userDataDir: string): string {
  return path.join(userDataDir, 'updates', INSTALL_ERROR_LOG_NAME);
}

/** 写入上次安装失败日志：只保留单行简明原因并限制长度，避免记录任何敏感数据。 */
export async function writeInstallErrorLog(userDataDir: string, message: string): Promise<void> {
  const clean = replaceControlChars(String(message ?? ''), ' ', { preserve: '\t\n\r' })
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, INSTALL_ERROR_MAX_CHARS);
  const detail = clean || '未知错误';
  await fsp.mkdir(path.dirname(installErrorLogPath(userDataDir)), { recursive: true });
  await fsp.writeFile(installErrorLogPath(userDataDir), `更新安装失败：${detail}\n`, 'utf8');
}

/**
 * 读取并消费（删除）上次安装失败日志，确保下次启动只提示一次。
 * 返回规范化后的失败原因；不存在、为空或不可读时返回 null。
 */
export async function consumeInstallErrorLog(
  userDataDir: string,
  maxChars = INSTALL_ERROR_MAX_CHARS
): Promise<string | null> {
  const logPath = installErrorLogPath(userDataDir);
  let raw: string;
  try {
    raw = await fsp.readFile(logPath, 'utf8');
  } catch {
    return null;
  }
  try {
    await fsp.rm(logPath, { force: true });
  } catch {
    // 删除失败不阻塞启动提示；下次启动会再次尝试。
  }
  const clean = replaceControlChars(raw.replace(/^\uFEFF/, ''), ' ', { preserve: '\t\n\r' })
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, Math.max(1, Math.trunc(maxChars)));
  return clean || null;
}

function psSingleQuote(value: string): string {
  if (/[\u2018\u2019\u201A\u201B]/.test(value)) {
    throw new Error('安装路径包含不支持的 Unicode 引号字符，无法安全生成更新脚本');
  }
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
  logFile?: string;
}): string {
  const target = psSingleQuote(params.targetDir);
  const staged = psSingleQuote(params.stagedDir);
  const backup = psSingleQuote(params.backupDir);
  const exe = psSingleQuote(params.exeName);
  const log = psSingleQuote(params.logFile ?? '');
  return [
    "$ErrorActionPreference = 'Stop'",
    // 先离开应用目标目录，避免从安装目录启动的进程自身占用 $target 导致后续替换失败。
    '[System.IO.Directory]::SetCurrentDirectory([System.IO.Path]::GetTempPath())',
    `$target = ${target}`,
    `$staged = ${staged}`,
    `$backup = ${backup}`,
    `$log = ${log}`,
    `$exe = Join-Path $target ${exe}`,
    'function Write-InstallError([string]$message) {',
    '  if (-not $log) { return }',
    '  try {',
    '    $dir = Split-Path -Parent $log',
    '    if ($dir -and (-not (Test-Path -LiteralPath $dir))) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
    "    $clean = (($message -replace '\\s+', ' ').Trim())",
    '    if ($clean.Length -gt 500) { $clean = $clean.Substring(0, 500) }',
    "    Set-Content -LiteralPath $log -Value ('更新安装失败：' + $clean) -Encoding UTF8 -ErrorAction Stop",
    '  } catch { }',
    '}',
    'function Remove-DirectoryStrict([string]$path) {',
    '  if (-not (Test-Path -LiteralPath $path)) { return }',
    '  for ($attempt = 0; $attempt -lt 5; $attempt++) {',
    '    try { Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop } catch { if ($attempt -eq 4) { throw "无法删除目录：$path" } }',
    '    if (-not (Test-Path -LiteralPath $path)) { return }',
    '    if ($attempt -lt 4) { Start-Sleep -Milliseconds 200 }',
    '  }',
    '  if (Test-Path -LiteralPath $path) { throw "无法删除目录：$path" }',
    '}',
    'function Restore-Backup {',
    '  if (-not (Test-Path -LiteralPath $backup)) { return $true }',
    '  for ($attempt = 0; $attempt -lt 4; $attempt++) {',
    '    try {',
    '      Remove-DirectoryStrict $target',
    '      if (Test-Path -LiteralPath $target) { throw "目标目录仍存在：$target" }',
    '      Move-Item -LiteralPath $backup -Destination $target -Force -ErrorAction Stop',
    '      return $true',
    '    } catch {',
    '      if ($attempt -eq 3) { return $false }',
    '      Start-Sleep -Milliseconds 300',
    '    }',
    '  }',
    '  return $false',
    '}',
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
    '    Move-Item -LiteralPath $staged -Destination $target -Force -ErrorAction Stop',
    '  } catch {',
    '    Remove-DirectoryStrict $target',
    '    if (Test-Path -LiteralPath $target) { throw "无法清理残余目标目录：$target" }',
    '    Copy-Item -LiteralPath $staged -Destination $target -Recurse -Force -ErrorAction Stop',
    '    Remove-Item -LiteralPath $staged -Recurse -Force -ErrorAction SilentlyContinue',
    '  }',
    '  $newMain = Join-Path $target "resources\\app\\main.cjs"',
    '  if (-not (Test-Path -LiteralPath $newMain)) { throw "新版本主程序文件缺失：$newMain" }',
    '  if (-not (Test-Path -LiteralPath $exe)) { throw "新版本可执行文件缺失：$exe" }',
    '  Start-Process -FilePath $exe',
    '  Start-Sleep -Milliseconds 600',
    '  try { Remove-DirectoryStrict $backup } catch { }',
    '} catch {',
    '  $installError = $_.Exception.Message',
    '  if (-not (Restore-Backup)) { $installError = $installError + "；自动回滚失败，备份保留在：" + $backup }',
    '  Write-InstallError $installError',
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
  logFile?: string;
}): string {
  const target = shSingleQuote(params.targetDir);
  const staged = shSingleQuote(params.stagedDir);
  const backup = shSingleQuote(params.backupDir);
  const exe = shSingleQuote(params.exeName);
  const log = shSingleQuote(params.logFile ?? '');
  return [
    '#!/bin/sh',
    `TARGET=${target}`,
    `STAGED=${staged}`,
    `BACKUP=${backup}`,
    `EXE=${exe}`,
    `LOG=${log}`,
    'write_error() {',
    '  [ -n "$LOG" ] || return 0',
    '  mkdir -p "$(dirname "$LOG")" 2>/dev/null || true',
    "  printf '更新安装失败：%s\\n' \"$1\" > \"$LOG\" 2>/dev/null || true",
    '}',
    'rollback() {',
    '  [ -e "$BACKUP" ] || return 0',
    '  rm -rf "$TARGET" || return 1',
    '  [ -e "$TARGET" ] && return 1',
    '  mv "$BACKUP" "$TARGET" 2>/dev/null || return 1',
    '  return 0',
    '}',
    'i=0',
    `while kill -0 ${params.pid} 2>/dev/null && [ "$i" -lt 120 ]; do sleep 0.5; i=$((i+1)); done`,
    'sleep 0.5',
    'if ! mv "$TARGET" "$BACKUP"; then',
    "  write_error '无法替换当前应用目录'",
    '  exit 1',
    'fi',
    'if ! mv "$STAGED" "$TARGET"; then',
    '  if ! rm -rf "$TARGET" || [ -e "$TARGET" ]; then',
    '    rollback || true',
    "    write_error '无法清理残缺的目标目录，备份已保留'",
    '    exit 1',
    '  fi',
    '  if ! cp -a "$STAGED" "$TARGET"; then',
    '    if ! rollback; then',
    "      write_error '复制新版本失败，且自动回滚失败，备份已保留'",
    '      exit 1',
    '    fi',
    "    write_error '复制新版本失败，已回滚到旧版本'",
    '    exit 1',
    '  fi',
    '  rm -rf "$STAGED"',
    'fi',
    'if [ ! -f "$TARGET/resources/app/main.cjs" ]; then',
    '  if ! rollback; then',
    "    write_error '新版本主程序文件缺失，且自动回滚失败，备份已保留'",
    '    exit 1',
    '  fi',
    "  write_error '新版本主程序文件缺失，已回滚到旧版本'",
    '  exit 1',
    'fi',
    'if [ ! -e "$TARGET/$EXE" ]; then',
    '  if ! rollback; then',
    "    write_error '新版本可执行文件缺失，且自动回滚失败，备份已保留'",
    '    exit 1',
    '  fi',
    "  write_error '新版本可执行文件缺失，已回滚到旧版本'",
    '  exit 1',
    'fi',
    'chmod +x "$TARGET/$EXE" "$TARGET/chrome-sandbox" "$TARGET/chrome_crashpad_handler" "$TARGET/install-desktop.sh" 2>/dev/null || true',
    'cd "$TARGET" && nohup "./$EXE" >/dev/null 2>&1 &',
    'sleep 0.5',
    'if [ -e "$TARGET/$EXE" ] && [ -f "$TARGET/resources/app/main.cjs" ]; then rm -rf "$BACKUP"; fi',
    ''
  ].join('\n');
}

/**
 * 生成 Windows OTA 更新 PowerShell 脚本（由独立进程在 LanStock 退出后执行）：
 * 仅备份并替换 `<targetDir>/resources/app`，失败时回滚，然后启动应用并清理备份。
 */
export function buildWindowsOtaApplyScript(params: {
  targetDir: string;
  stagedAppDir: string;
  backupDir: string;
  exeName: string;
  pid: number;
  logFile?: string;
}): string {
  const target = psSingleQuote(params.targetDir);
  const staged = psSingleQuote(params.stagedAppDir);
  const backup = psSingleQuote(params.backupDir);
  const exe = psSingleQuote(params.exeName);
  const log = psSingleQuote(params.logFile ?? '');
  return [
    "$ErrorActionPreference = 'Stop'",
    '[System.IO.Directory]::SetCurrentDirectory([System.IO.Path]::GetTempPath())',
    `$target = ${target}`,
    "$resources = Join-Path $target 'resources'",
    "$app = Join-Path $resources 'app'",
    `$staged = ${staged}`,
    `$backup = ${backup}`,
    `$log = ${log}`,
    `$exe = Join-Path $target ${exe}`,
    'function Write-InstallError([string]$message) {',
    '  if (-not $log) { return }',
    '  try {',
    '    $dir = Split-Path -Parent $log',
    '    if ($dir -and (-not (Test-Path -LiteralPath $dir))) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
    "    $clean = (($message -replace '\\s+', ' ').Trim())",
    '    if ($clean.Length -gt 500) { $clean = $clean.Substring(0, 500) }',
    "    Set-Content -LiteralPath $log -Value ('更新安装失败：' + $clean) -Encoding UTF8 -ErrorAction Stop",
    '  } catch { }',
    '}',
    'function Remove-DirectoryStrict([string]$path) {',
    '  if (-not (Test-Path -LiteralPath $path)) { return }',
    '  for ($attempt = 0; $attempt -lt 5; $attempt++) {',
    '    try { Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop } catch { if ($attempt -eq 4) { throw "无法删除目录：$path" } }',
    '    if (-not (Test-Path -LiteralPath $path)) { return }',
    '    if ($attempt -lt 4) { Start-Sleep -Milliseconds 200 }',
    '  }',
    '  if (Test-Path -LiteralPath $path) { throw "无法删除目录：$path" }',
    '}',
    'function Restore-Backup {',
    '  if (-not (Test-Path -LiteralPath $backup)) { return $true }',
    '  for ($attempt = 0; $attempt -lt 4; $attempt++) {',
    '    try {',
    '      Remove-DirectoryStrict $app',
    '      if (Test-Path -LiteralPath $app) { throw "目标资源目录仍存在：$app" }',
    '      Move-Item -LiteralPath $backup -Destination $app -Force -ErrorAction Stop',
    '      return $true',
    '    } catch {',
    '      if ($attempt -eq 3) { return $false }',
    '      Start-Sleep -Milliseconds 300',
    '    }',
    '  }',
    '  return $false',
    '}',
    '$deadline = (Get-Date).AddSeconds(30)',
    `while ((Get-Process -Id ${params.pid} -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $deadline)) { Start-Sleep -Milliseconds 300 }`,
    'Start-Sleep -Milliseconds 800',
    'try {',
    '  $moved = $false',
    '  for ($i = 0; $i -lt 20; $i++) {',
    '    try {',
    '      if (Test-Path -LiteralPath $app) { Move-Item -LiteralPath $app -Destination $backup -Force }',
    '      $moved = $true',
    '      break',
    '    } catch { Start-Sleep -Milliseconds 500 }',
    '  }',
    "  if (-not $moved) { throw '无法备份当前应用资源目录' }",
    '  try {',
    '    try {',
    '      Move-Item -LiteralPath $staged -Destination $app -Force -ErrorAction Stop',
    '    } catch {',
    '      Remove-DirectoryStrict $app',
    '      if (Test-Path -LiteralPath $app) { throw "无法清理残余目标资源目录：$app" }',
    '      Copy-Item -LiteralPath $staged -Destination $app -Recurse -Force -ErrorAction Stop',
    '      Remove-Item -LiteralPath $staged -Recurse -Force -ErrorAction SilentlyContinue',
    '    }',
    '  } catch {',
    '    throw',
    '  }',
    '  $newMain = Join-Path $app "main.cjs"',
    '  if (-not (Test-Path -LiteralPath $newMain)) { throw "新版本主程序文件缺失：$newMain" }',
    '  if (-not (Test-Path -LiteralPath $exe)) { throw "新版本可执行文件缺失：$exe" }',
    '  Start-Process -FilePath $exe',
    '  Start-Sleep -Milliseconds 600',
    '  try { Remove-DirectoryStrict $backup } catch { }',
    '} catch {',
    '  $installError = $_.Exception.Message',
    '  if (-not (Restore-Backup)) { $installError = $installError + "；自动回滚失败，备份保留在：" + $backup }',
    '  Write-InstallError $installError',
    '}',
    ''
  ].join('\r\n');
}

/**
 * 生成 Linux OTA 更新 POSIX shell 脚本（由独立进程在 LanStock 退出后执行）：
 * 仅备份并替换 `<targetDir>/resources/app`，mv 失败时回退 cp -a，失败回滚后启动应用并清理备份。
 */
export function buildLinuxOtaApplyScript(params: {
  targetDir: string;
  stagedAppDir: string;
  backupDir: string;
  exeName: string;
  pid: number;
  logFile?: string;
}): string {
  const target = shSingleQuote(params.targetDir);
  const staged = shSingleQuote(params.stagedAppDir);
  const backup = shSingleQuote(params.backupDir);
  const exe = shSingleQuote(params.exeName);
  const log = shSingleQuote(params.logFile ?? '');
  return [
    '#!/bin/sh',
    `TARGET=${target}`,
    'APP="$TARGET/resources/app"',
    `STAGED=${staged}`,
    `BACKUP=${backup}`,
    `EXE=${exe}`,
    `LOG=${log}`,
    'write_error() {',
    '  [ -n "$LOG" ] || return 0',
    '  mkdir -p "$(dirname "$LOG")" 2>/dev/null || true',
    "  printf '更新安装失败：%s\\n' \"$1\" > \"$LOG\" 2>/dev/null || true",
    '}',
    'rollback() {',
    '  [ -e "$BACKUP" ] || return 0',
    '  rm -rf "$APP" || return 1',
    '  [ -e "$APP" ] && return 1',
    '  mv "$BACKUP" "$APP" 2>/dev/null || return 1',
    '  return 0',
    '}',
    'i=0',
    `while kill -0 ${params.pid} 2>/dev/null && [ "$i" -lt 120 ]; do sleep 0.5; i=$((i+1)); done`,
    'sleep 0.5',
    'if ! mv "$APP" "$BACKUP"; then',
    "  write_error '无法备份当前应用资源目录'",
    '  exit 1',
    'fi',
    'if ! mv "$STAGED" "$APP"; then',
    '  if ! rm -rf "$APP" || [ -e "$APP" ]; then',
    '    rollback || true',
    "    write_error '无法清理残缺的资源目录，备份已保留'",
    '    exit 1',
    '  fi',
    '  if ! cp -a "$STAGED" "$APP"; then',
    '    if ! rollback; then',
    "      write_error '复制新版本失败，且自动回滚失败，备份已保留'",
    '      exit 1',
    '    fi',
    "    write_error '复制新版本失败，已回滚到旧版本'",
    '    exit 1',
    '  fi',
    '  rm -rf "$STAGED"',
    'fi',
    'if [ ! -f "$APP/main.cjs" ]; then',
    '  if ! rollback; then',
    "    write_error '新版本主程序文件缺失，且自动回滚失败，备份已保留'",
    '    exit 1',
    '  fi',
    "  write_error '新版本主程序文件缺失，已回滚到旧版本'",
    '  exit 1',
    'fi',
    'chmod +x "$TARGET/$EXE" "$TARGET/chrome-sandbox" "$TARGET/chrome_crashpad_handler" "$TARGET/install-desktop.sh" 2>/dev/null || true',
    'cd "$TARGET" && nohup "./$EXE" >/dev/null 2>&1 &',
    'sleep 0.5',
    'if [ -f "$APP/main.cjs" ]; then rm -rf "$BACKUP"; fi',
    ''
  ].join('\n');
}

type PreparedUpdate = {
  version: string;
  workDir: string;
  targetDir: string;
  mode: 'full' | 'ota';
  /** 完整包为解压出的应用根目录；OTA 包为解压目录（其下为 resources/app）。 */
  stagedDir: string;
  /** 解压出的 resources/app 目录：OTA 安装时替换的就是这个目录。 */
  stagedAppDir: string;
};

/** 桌面端自动更新的平台映射：仅明确支持 Windows 与 Linux，其余平台返回 null（不误映射为 Linux）。 */
export function resolveDesktopUpdatePlatform(platform: NodeJS.Platform): 'windows' | 'linux' | null {
  if (platform === 'win32') return 'windows';
  if (platform === 'linux') return 'linux';
  return null;
}

/** 不支持自动更新的桌面平台（如 macOS）：不检查/下载/安装，也不误报为 Linux 更新。 */
export function createUnsupportedDesktopUpdateController(currentVersion: string): UpdateController {
  const status: AppUpdateStatus = {
    platform: 'web',
    currentVersion,
    supported: false,
    installSupported: false,
    phase: 'idle',
    update: null,
    progress: 0,
    message: '当前平台暂不支持应用内自动更新，请手动下载安装包。',
    error: '',
    checkedAt: null
  };
  const snapshot = () => ({ ...status });
  return {
    getStatus: snapshot,
    check: async () => snapshot(),
    download: async () => snapshot(),
    install: async () => snapshot()
  };
}

/** 创建 Electron 桌面端更新适配器（下载 ZIP/tar.gz/tar.xz/7z、校验版本、生成自替换或 OTA 脚本并退出重启）。 */
export function createDesktopUpdateAdapter(options: DesktopUpdateAdapterOptions): UpdateAdapter {
  const platform = options.platform;
  const platformSupported = resolveDesktopUpdatePlatform(platform) !== null;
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
      const format = safeName.endsWith('.zip')
        ? 'zip'
        : safeName.endsWith('.tar.gz')
          ? 'tar.gz'
          : safeName.endsWith('.tar.xz')
            ? 'tar.xz'
            : safeName.endsWith('.7z')
              ? '7z'
              : null;
      if (!format) throw new Error('不支持的更新包格式');
      // 下载前真正校验 7za 是否存在、为文件且可执行，缺失时立即失败，避免无谓的网络下载。
      if (format === 'tar.xz' || format === '7z') await resolveSevenZipTool(options.sevenZipPath);
      const workDir = path.join(options.userDataDir, 'updates', release.version);
      await fsp.rm(workDir, { recursive: true, force: true });
      await fsp.mkdir(workDir, { recursive: true });
      const archivePath = path.join(workDir, safeName);
      await downloadUpdateAsset(asset, archivePath, fetchImpl, onProgress, signal);
      const extractDir = path.join(workDir, 'extracted');
      const targetDir = path.dirname(options.exePath);
      const packageKind = (asset as AppUpdateAsset & { packageKind?: 'full' | 'ota' }).packageKind;
      if (format === 'zip') await extractZipArchive(archivePath, extractDir);
      else if (format === 'tar.gz') await extractTarGzArchive(archivePath, extractDir);
      else if (format === 'tar.xz') await extractTarXzArchive(archivePath, extractDir, options.sevenZipPath as string);
      else await extract7zArchive(archivePath, extractDir, options.sevenZipPath as string);
      const isOta = format === 'tar.xz' && (packageKind === 'ota' || safeName.includes('-ota-electron'));
      if (isOta) {
        // OTA 包根目录即 resources/app，只替换应用资源，不触碰 Electron 运行时。
        const stagedAppDir = path.join(extractDir, 'resources', 'app');
        await verifyExtractedAppVersion(extractDir, release.version);
        let hasMain: boolean;
        try {
          hasMain = (await fsp.stat(path.join(stagedAppDir, 'main.cjs'))).isFile();
        } catch {
          hasMain = false;
        }
        if (!hasMain) throw new Error('更新包内容校验失败（缺少应用入口 main.cjs）');
        prepared = {
          version: release.version,
          workDir,
          targetDir,
          mode: 'ota',
          stagedDir: extractDir,
          stagedAppDir
        };
      } else {
        const stagedDir = await findExtractedAppRoot(extractDir, platform);
        await verifyExtractedAppVersion(stagedDir, release.version);
        prepared = {
          version: release.version,
          workDir,
          targetDir,
          mode: 'full',
          stagedDir,
          stagedAppDir: path.join(stagedDir, 'resources', 'app')
        };
      }
    },

    async install(release) {
      if (!prepared || prepared.version !== release.version) {
        throw new Error('更新包尚未准备完成，请重新下载');
      }
      const { targetDir, stagedDir, stagedAppDir, workDir, mode } = prepared;
      const exeName = path.basename(options.exePath);
      if (!exeName) throw new Error('无法确定当前应用可执行文件');
      const probeDir = mode === 'ota' ? path.join(targetDir, 'resources') : path.dirname(targetDir);
      await probeDirectoryWritable(probeDir, '当前应用目录不可写或不存在，请手动下载安装包更新');
      const timestamp = now().getTime();
      const logFile = installErrorLogPath(options.userDataDir);
      let backupDir: string;
      let script: string;
      if (mode === 'ota') {
        backupDir = path.join(targetDir, 'resources', `app.old-${timestamp}`);
        script =
          platform === 'win32'
            ? buildWindowsOtaApplyScript({ targetDir, stagedAppDir, backupDir, exeName, pid: process.pid, logFile })
            : buildLinuxOtaApplyScript({ targetDir, stagedAppDir, backupDir, exeName, pid: process.pid, logFile });
      } else {
        backupDir = `${targetDir}.old-${timestamp}`;
        script =
          platform === 'win32'
            ? buildWindowsApplyScript({ targetDir, stagedDir, backupDir, exeName, pid: process.pid, logFile })
            : buildLinuxApplyScript({ targetDir, stagedDir, backupDir, exeName, pid: process.pid, logFile });
      }
      let child: ChildProcess;
      if (platform === 'win32') {
        const scriptPath = path.join(workDir, 'apply-update.ps1');
        await fsp.writeFile(scriptPath, `\ufeff${script}`, 'utf8');
        // Windows PowerShell 5.1 读取 UTF-8 BOM 脚本，路径含中文也可正确解析。
        const systemRoot = process.env.SystemRoot || 'C:\\Windows';
        const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        if (!fs.existsSync(powershell)) throw new Error('未找到系统 PowerShell，无法执行自动更新');
        child = spawnImpl(
          powershell,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
          { detached: true, stdio: 'ignore', windowsHide: true, cwd: workDir }
        );
      } else {
        const scriptPath = path.join(workDir, 'apply-update.sh');
        await fsp.writeFile(scriptPath, script, 'utf8');
        await fsp.chmod(scriptPath, 0o755);
        child = spawnImpl('/bin/sh', [scriptPath], { detached: true, stdio: 'ignore', cwd: workDir });
      }
      let spawnError: Error | null = null;
      (child as Partial<ChildProcess>).on?.('error', (error: Error) => {
        spawnError = error;
      });
      // 等待异步 spawn 的错误事件，避免在更新程序未能启动时提前退出应用。
      await new Promise((resolve) => { setTimeout(resolve, 120); });
      if (spawnError) throw new Error('无法启动更新重启程序，请检查系统权限后重试');
      child.unref();
      setTimeout(() => options.quit?.(), 150);
      return { message: `正在退出并应用 v${release.version} 更新…` };
    }
  };
}
