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
  /** 内置 7za 可执行文件路径，用于解压 `.tar.xz` 与 `.7z` 更新包。 */
  sevenZipPath?: string;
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
        /[\u0000-\u001f]/.test(rawName) ||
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
          await Promise.race([closed, new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 1500))]);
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
        fail(new Error(`更新包解压失败（7za 退出码 ${exitCode ?? '未知'}）`));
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
  let skippingMultiLine = false;
  const flush = () => {
    if (!fields) return;
    const current = fields;
    fields = null;
    if (Object.keys(current).length === 0) return;
    const rawPath = current.Path;
    if (typeof rawPath !== 'string' || rawPath.length === 0) {
      throw new Error(ARCHIVE_UNSAFE_PATH_MESSAGE);
    }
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
  };
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i];
    if (skippingMultiLine) {
      if (line === '}') skippingMultiLine = false;
      continue;
    }
    if (line.trim() === '') {
      flush();
      continue;
    }
    if (line === '{') {
      skippingMultiLine = true;
      continue;
    }
    const eq = line.indexOf(' = ');
    if (eq <= 0) continue;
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
      if (/[. ]$/.test(segment) || /[\u0000-\u001f]/.test(segment)) {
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
    let stderr = '';
    let tooLarge = false;
    let spawnError: NodeJS.ErrnoException | null = null;
    let finished = false;
    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      resolveList({ stdout: Buffer.concat(chunks).toString('utf8'), stderr, code, spawnError, tooLarge });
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
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 8192) stderr += chunk.toString('utf8');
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
    let stderr = '';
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
        if (/wrong password|encrypted/i.test(stderr)) rejectExtract(new Error(ARCHIVE_ENCRYPTED_MESSAGE));
        else rejectExtract(new Error(`更新包解压失败（7za 退出码 ${code ?? '未知'}）`));
        return;
      }
      resolveExtract();
    };
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 8192) stderr += chunk.toString('utf8');
    });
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
}): string {
  const target = psSingleQuote(params.targetDir);
  const staged = psSingleQuote(params.stagedAppDir);
  const backup = psSingleQuote(params.backupDir);
  const exe = psSingleQuote(params.exeName);
  return [
    "$ErrorActionPreference = 'Stop'",
    `$target = ${target}`,
    "$resources = Join-Path $target 'resources'",
    "$app = Join-Path $resources 'app'",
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
    '      if (Test-Path -LiteralPath $app) { Move-Item -LiteralPath $app -Destination $backup -Force }',
    '      $moved = $true',
    '      break',
    '    } catch { Start-Sleep -Milliseconds 500 }',
    '  }',
    "  if (-not $moved) { throw '无法备份当前应用资源目录' }",
    '  try {',
    '    try {',
    '      Move-Item -LiteralPath $staged -Destination $app -Force',
    '    } catch {',
    '      Copy-Item -LiteralPath $staged -Destination $app -Recurse -Force',
    '      Remove-Item -LiteralPath $staged -Recurse -Force -ErrorAction SilentlyContinue',
    '    }',
    '  } catch {',
    '    if (Test-Path -LiteralPath $backup) {',
    '      if (Test-Path -LiteralPath $app) { Remove-Item -LiteralPath $app -Recurse -Force -ErrorAction SilentlyContinue }',
    '      Move-Item -LiteralPath $backup -Destination $app -Force -ErrorAction SilentlyContinue',
    '    }',
    '    throw',
    '  }',
    '  if (Test-Path -LiteralPath $exe) { Start-Process -FilePath $exe }',
    '  Start-Sleep -Milliseconds 600',
    '  Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue',
    '} catch {',
    '  if (Test-Path -LiteralPath $backup) {',
    '    if (Test-Path -LiteralPath $app) { Remove-Item -LiteralPath $app -Recurse -Force -ErrorAction SilentlyContinue }',
    '    Move-Item -LiteralPath $backup -Destination $app -Force -ErrorAction SilentlyContinue',
    '  }',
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
}): string {
  const target = shSingleQuote(params.targetDir);
  const staged = shSingleQuote(params.stagedAppDir);
  const backup = shSingleQuote(params.backupDir);
  const exe = shSingleQuote(params.exeName);
  return [
    '#!/bin/sh',
    `TARGET=${target}`,
    'APP="$TARGET/resources/app"',
    `STAGED=${staged}`,
    `BACKUP=${backup}`,
    `EXE=${exe}`,
    'i=0',
    `while kill -0 ${params.pid} 2>/dev/null && [ "$i" -lt 120 ]; do sleep 0.5; i=$((i+1)); done`,
    'sleep 0.5',
    'if ! mv "$APP" "$BACKUP"; then exit 1; fi',
    'if ! mv "$STAGED" "$APP"; then',
    '  if ! cp -a "$STAGED" "$APP"; then',
    '    rm -rf "$APP"',
    '    mv "$BACKUP" "$APP" 2>/dev/null || true',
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
  targetDir: string;
  mode: 'full' | 'ota';
  /** 完整包为解压出的应用根目录；OTA 包为解压目录（其下为 resources/app）。 */
  stagedDir: string;
  /** 解压出的 resources/app 目录：OTA 安装时替换的就是这个目录。 */
  stagedAppDir: string;
};

/** 创建 Electron 桌面端更新适配器（下载 ZIP/tar.gz/tar.xz/7z、校验版本、生成自替换或 OTA 脚本并退出重启）。 */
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
      // 缺少 7za 时在下载前直接失败，避免无谓的网络下载。
      if ((format === 'tar.xz' || format === '7z') && !options.sevenZipPath) {
        throw new Error(SEVEN_ZIP_UNAVAILABLE_MESSAGE);
      }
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
        let hasMain = false;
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
      try {
        await fsp.access(path.dirname(targetDir), fs.constants.W_OK);
      } catch {
        throw new Error('当前应用目录不可写，请手动下载安装包更新');
      }
      const timestamp = now().getTime();
      let backupDir: string;
      let script: string;
      if (mode === 'ota') {
        backupDir = path.join(targetDir, 'resources', `app.old-${timestamp}`);
        script =
          platform === 'win32'
            ? buildWindowsOtaApplyScript({ targetDir, stagedAppDir, backupDir, exeName, pid: process.pid })
            : buildLinuxOtaApplyScript({ targetDir, stagedAppDir, backupDir, exeName, pid: process.pid });
      } else {
        backupDir = `${targetDir}.old-${timestamp}`;
        script =
          platform === 'win32'
            ? buildWindowsApplyScript({ targetDir, stagedDir, backupDir, exeName, pid: process.pid })
            : buildLinuxApplyScript({ targetDir, stagedDir, backupDir, exeName, pid: process.pid });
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
          { detached: true, stdio: 'ignore', windowsHide: true }
        );
      } else {
        const scriptPath = path.join(workDir, 'apply-update.sh');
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
