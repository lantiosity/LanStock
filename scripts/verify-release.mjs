/**
 * 发布产物自动校验（版本目录 release/<version>/）：
 * - manifest.json 中每个产物的 SHA-256 与文件大小；
 * - Windows 完整包 portable-7z：用 7zip-bin 的 7za 解压到系统临时目录，校验 PE 架构（x64=0x8664 / arm64=0xAA64）、
 *   README-WINDOWS.txt、resources/app 关键文件、package.json 版本、resources/updater/7za.exe 与两份许可文件，结束后清理临时目录；
 * - Linux 完整包 portable-tar-xz：用 7za 流式解压 tar.xz 到 tar-stream，校验 ELF 架构（x64=62 / arm64=183 / armv7l=40）、
 *   可执行权限位（LanStock、install-desktop.sh、resources/updater/7za）、chrome-sandbox 4755、关键文件、两份许可文件与包版本；
 * - OTA 增量包 ota-tar-xz（Windows / Linux）：流式解包，校验所有条目仅位于 resources/app/（或根目录资源布局）、
 *   拒绝符号链接 / 硬链接与路径穿越，包含 package.json（版本与 manifest 一致）、main.cjs 与 dist/index.html；
 * - 历史兼容：Windows 便携 ZIP、Linux 便携 tar.gz 与 Android APK 仍按原规则校验；
 * - manifest 中出现未知 kind 时报错，避免未校验的产物被发布。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { extract as tarExtract } from 'tar-stream';
import yauzl from 'yauzl';
import zlib from 'node:zlib';
import { PACKAGE_VERSION, RELEASE_DIR, RELEASE_ROOT } from './lib/release.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const sevenZipPath = require('7zip-bin').path7za;
const sevenZipAvailable = typeof sevenZipPath === 'string' && fs.existsSync(sevenZipPath);
const manifest = JSON.parse(await fsp.readFile(path.join(RELEASE_DIR, 'manifest.json'), 'utf8'));

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function stderrTail(text, maxLines = 6) {
  return String(text ?? '')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-maxLines)
    .join(' | ');
}

async function isFile(file) {
  try {
    return (await fsp.stat(file)).isFile();
  } catch {
    return false;
  }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (data) => hash.update(data));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function zipEntries(file, wanted, maxBytes = () => 4096) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: true }, (error, zip) => {
      if (error || !zip) {
        reject(error ?? new Error('无法打开 ZIP'));
        return;
      }
      const names = new Set();
      const buffers = new Map();
      zip.on('error', reject);
      zip.on('end', () => resolve({ names, buffers }));
      zip.on('entry', (entry) => {
        names.add(entry.fileName);
        if (!wanted(entry.fileName)) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            reject(streamError ?? new Error('无法读取 ZIP 条目'));
            return;
          }
          const chunks = [];
          const limit = maxBytes(entry.fileName);
          let total = 0;
          let done = false;
          stream.on('data', (chunk) => {
            if (done) return;
            chunks.push(chunk);
            total += chunk.length;
            if (total >= limit) {
              done = true;
              buffers.set(entry.fileName, Buffer.concat(chunks).subarray(0, limit));
              stream.destroy();
              zip.readEntry();
            }
          });
          stream.on('end', () => {
            if (done) return;
            done = true;
            buffers.set(entry.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
          stream.on('error', (readError) => {
            if (readError.code === 'ERR_STREAM_PREMATURE_CLOSE') return;
            reject(readError);
          });
        });
      });
      zip.readEntry();
    });
  });
}

/** 读取 PE 文件的 Machine 字段（x64=0x8664 / arm64=0xAA64）。 */
async function readPeMachine(file) {
  const handle = await fsp.open(file, 'r');
  try {
    const dos = Buffer.alloc(0x40);
    const dosRead = await handle.read(dos, 0, dos.length, 0);
    if (dosRead.bytesRead < 0x40 || dos.toString('latin1', 0, 2) !== 'MZ') throw new Error('缺少 MZ 头');
    const peOffset = dos.readUInt32LE(0x3c);
    if (peOffset < 0x40 || peOffset > 16 * 1024 * 1024) throw new Error(`PE 头偏移异常：0x${peOffset.toString(16)}`);
    const header = Buffer.alloc(6);
    const headerRead = await handle.read(header, 0, header.length, peOffset);
    if (headerRead.bytesRead < 6 || header.toString('latin1', 0, 4) !== 'PE\u0000\u0000') throw new Error('缺少 PE 签名');
    return { machine: header.readUInt16LE(4) };
  } finally {
    await handle.close();
  }
}

/** 历史兼容：检查旧版 Linux tar.gz（gzip 解压后交给 tar-stream）。 */
function inspectTarGz(file) {
  return new Promise((resolve, reject) => {
    const extract = tarExtract();
    const probe = {};
    let pending = 0;
    let finishedReading = false;
    const maybeDone = () => {
      if (finishedReading && pending === 0) resolve(probe);
    };
    extract.on('entry', (header, stream, next) => {
      pending++;
      const name = header.name;
      if (name.endsWith('/LanStock')) probe.main = { mode: header.mode };
      if (name.endsWith('/chrome-sandbox')) probe.sandboxMode = header.mode;
      if (name.endsWith('/install-desktop.sh')) probe.installMode = header.mode;
      if (name.endsWith('/README-LINUX.txt')) probe.hasReadme = true;
      if (name.endsWith('/icon.png')) probe.hasIcon = true;
      if (name.endsWith('/resources/app/dist/index.html')) probe.hasIndex = true;
      if (name.endsWith('/resources/app/main.cjs')) probe.hasMain = true;
      if (name.endsWith('/LanStock')) {
        const chunks = [];
        let total = 0;
        stream.on('data', (chunk) => {
          if (total < 64) chunks.push(chunk);
          total += chunk.length;
        });
        stream.on('end', () => {
          probe.elfMagic = Buffer.concat(chunks).subarray(0, 4).toString('hex');
          probe.elfMachine = Buffer.concat(chunks).readUInt16LE(18);
          pending--;
          next();
          maybeDone();
        });
        stream.on('error', reject);
        stream.resume();
      } else {
        stream.on('end', () => {
          pending--;
          next();
          maybeDone();
        });
        stream.on('error', reject);
        stream.resume();
      }
    });
    extract.on('finish', () => {
      finishedReading = true;
      maybeDone();
    });
    extract.on('error', reject);
    const gunzip = zlib.createGunzip();
    gunzip.on('error', reject);
    fs.createReadStream(file).pipe(gunzip).pipe(extract);
  });
}

function normalizeTarName(name) {
  return String(name ?? '').replace(/^\.\//, '');
}

/**
 * 将 tar 流解析为条目列表与所需文件内容（不落地解压）。
 * wanted(name, header) 返回需要读取的最大字节数；返回 0 表示只记录条目不读取内容。
 */
function collectTar(readable, wanted) {
  return new Promise((resolve, reject) => {
    const extract = tarExtract();
    const entries = [];
    const buffers = new Map();
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      extract.destroy();
      readable.destroy();
      reject(error);
    };
    extract.on('entry', (header, stream, next) => {
      const name = normalizeTarName(header.name);
      entries.push({
        name,
        rawName: header.name,
        type: header.type,
        mode: header.mode ?? 0,
        size: header.size ?? 0,
        linkname: header.linkname ?? ''
      });
      const limit = header.type === 'file' ? Number(wanted(name, header)) || 0 : 0;
      if (limit <= 0) {
        stream.on('end', next);
        stream.on('error', fail);
        stream.resume();
        return;
      }
      const chunks = [];
      let total = 0;
      stream.on('data', (chunk) => {
        if (total >= limit) return;
        const remaining = limit - total;
        chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        total += chunk.length;
      });
      stream.on('end', () => {
        buffers.set(name, Buffer.concat(chunks).subarray(0, limit));
        next();
      });
      stream.on('error', fail);
    });
    extract.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve({ entries, buffers });
    });
    extract.on('error', fail);
    readable.on('error', fail);
    readable.pipe(extract);
  });
}

/** 用 7za `x -so` 把 tar.xz 流式解为 tar 并交给 tar-stream 扫描，不落地临时文件。 */
async function scanTarXz(archivePath, wanted) {
  if (!sevenZipAvailable) throw new Error(`7zip-bin 的 7za 不可用：${String(sevenZipPath)}`);
  const child = spawn(sevenZipPath, ['x', '-so', '-bsp0', archivePath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    if (stderr.length < 16_384) stderr += chunk;
  });
  let settled = false;
  let settleExit;
  const exitPromise = new Promise((resolve) => {
    settleExit = resolve;
  });
  child.once('error', (error) => {
    if (settled) return;
    settled = true;
    settleExit({ code: null, signal: null, error });
  });
  child.once('close', (code, signal) => {
    if (settled) return;
    settled = true;
    settleExit({ code, signal, error: null });
  });
  try {
    if (!child.stdout) {
      const result = await exitPromise;
      throw new Error(`无法读取 7za 的标准输出：${result.error ? errorMessage(result.error) : 'stdout 不可用'}`);
    }
    const collected = await collectTar(child.stdout, wanted);
    const result = await exitPromise;
    if (result.error) throw new Error(`无法启动 7za（${sevenZipPath}）：${errorMessage(result.error)}`);
    if (result.code !== 0) {
      const detail = stderrTail(stderr);
      throw new Error(
        `7za 解压 ${path.basename(archivePath)} 失败（退出码 ${result.code ?? 'null'}${result.signal ? `，信号 ${result.signal}` : ''}）${detail ? `：${detail}` : ''}`
      );
    }
    return collected;
  } catch (error) {
    child.kill();
    await exitPromise.catch(() => {});
    throw error;
  }
}

/** 校验 Windows 完整包 portable-7z：解压到系统临时目录后检查架构与关键文件，最后清理。 */
async function verifyPortable7z(artifact, abs, issues) {
  const expectedPe = { x64: 0x8664, arm64: 0xaa64 }[artifact.arch];
  if (expectedPe === undefined) issues.push(`未知的 Windows 架构：${artifact.arch}`);
  if (!sevenZipAvailable) {
    issues.push(`7zip-bin 的 7za 不可用，无法解压并校验 portable-7z：${String(sevenZipPath)}`);
    return null;
  }
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lanstock-verify-7z-'));
  try {
    const result = spawnSync(sevenZipPath, ['x', '-bd', '-bso0', '-bsp0', '-y', `-o${tempDir}`, abs], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024
    });
    if (result.error) {
      issues.push(`7za 解压失败：${result.error.message}`);
      return null;
    }
    if (result.status !== 0) {
      const detail = stderrTail(result.stderr || result.stdout);
      issues.push(
        `7za 解压失败（退出码 ${result.status ?? 'null'}${result.signal ? `，信号 ${result.signal}` : ''}）${detail ? `：${detail}` : ''}`
      );
      return null;
    }
    const rootName = `LanStock-win32-${artifact.arch}`;
    const rootDir = path.join(tempDir, rootName);
    const topEntries = await fsp.readdir(tempDir, { withFileTypes: true });
    if (!topEntries.some((entry) => entry.isDirectory() && entry.name === rootName)) {
      issues.push(`缺少归档根目录 ${rootName}/（实际顶层：${topEntries.map((entry) => entry.name).join(', ') || '空'}）`);
    }
    const required = [
      'LanStock.exe',
      'resources/app/main.cjs',
      'resources/app/dist/index.html',
      'resources/app/package.json',
      'README-WINDOWS.txt',
      'resources/updater/7za.exe',
      'resources/updater/7zip-LICENSE.txt',
      'resources/updater/7zip-bin-LICENSE.txt'
    ];
    for (const relative of required) {
      if (!(await isFile(path.join(rootDir, relative)))) issues.push(`缺少 ${rootName}/${relative}`);
    }
    let pe = 'missing';
    const exePath = path.join(rootDir, 'LanStock.exe');
    if (await isFile(exePath)) {
      try {
        const info = await readPeMachine(exePath);
        pe = `0x${info.machine.toString(16)}`;
        if (expectedPe !== undefined && info.machine !== expectedPe) {
          issues.push(`PE 架构不符：0x${info.machine.toString(16)} != 0x${expectedPe.toString(16)}`);
        }
      } catch (error) {
        issues.push(`读取 LanStock.exe 的 PE 头失败：${errorMessage(error)}`);
      }
    }
    const pkgPath = path.join(rootDir, 'resources/app/package.json');
    if (await isFile(pkgPath)) {
      try {
        const pkg = JSON.parse(await fsp.readFile(pkgPath, 'utf8'));
        if (pkg.version !== manifest.version) issues.push(`package.json 版本不符：${pkg.version} != ${manifest.version}`);
      } catch (error) {
        issues.push(`package.json 无法解析：${errorMessage(error)}`);
      }
    }
    return { kind: artifact.kind, pe, root: rootName };
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
}

/** 校验 Linux 完整包 portable-tar-xz：流式扫描 tar.xz 的 ELF、权限位与关键文件。 */
async function verifyPortableTarXz(artifact, abs, issues) {
  const expectedElf = { x64: 62, arm64: 183, armv7l: 40 }[artifact.arch];
  if (expectedElf === undefined) issues.push(`未知的 Linux 架构：${artifact.arch}`);
  const rootName = `LanStock-linux-${artifact.arch}`;
  const names = {
    main: `${rootName}/LanStock`,
    sandbox: `${rootName}/chrome-sandbox`,
    install: `${rootName}/install-desktop.sh`,
    readme: `${rootName}/README-LINUX.txt`,
    icon: `${rootName}/icon.png`,
    index: `${rootName}/resources/app/dist/index.html`,
    mainCjs: `${rootName}/resources/app/main.cjs`,
    pkg: `${rootName}/resources/app/package.json`,
    sevenZip: `${rootName}/resources/updater/7za`,
    appLicense: `${rootName}/resources/updater/7zip-LICENSE.txt`,
    license: `${rootName}/resources/updater/7zip-bin-LICENSE.txt`
  };
  const { entries, buffers } = await scanTarXz(abs, (name) => {
    if (name === names.main) return 64;
    if (name === names.pkg) return 1024 * 1024;
    return 0;
  });
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const requireFile = (name) => {
    const entry = byName.get(name);
    if (!entry) {
      issues.push(`缺少 ${name}`);
      return null;
    }
    if (entry.type !== 'file') {
      issues.push(`${name} 不是普通文件（type=${entry.type}）`);
      return null;
    }
    return entry;
  };
  const mainEntry = requireFile(names.main);
  const sandboxEntry = requireFile(names.sandbox);
  const installEntry = requireFile(names.install);
  requireFile(names.readme);
  requireFile(names.icon);
  requireFile(names.index);
  requireFile(names.mainCjs);
  const pkgEntry = requireFile(names.pkg);
  const sevenZipEntry = requireFile(names.sevenZip);
  requireFile(names.appLicense);
  requireFile(names.license);

  const stray = entries.filter((entry) => {
    if (entry.name === rootName && entry.type === 'directory') return false;
    return !entry.name.startsWith(`${rootName}/`);
  });
  if (stray.length > 0) {
    issues.push(
      `存在 ${rootName}/ 之外的条目：${stray
        .slice(0, 3)
        .map((entry) => entry.rawName)
        .join(', ')}${stray.length > 3 ? ' 等' : ''}`
    );
  }

  let elfMachine = null;
  const mainBuffer = mainEntry ? buffers.get(mainEntry.name) : null;
  if (mainEntry) {
    if (!mainBuffer || mainBuffer.length < 20) {
      issues.push('主程序 ELF 头不完整');
    } else {
      const magic = mainBuffer.subarray(0, 4).toString('hex');
      elfMachine = mainBuffer.readUInt16LE(18);
      if (magic !== '7f454c46') issues.push('主程序不是 ELF 文件');
      if (expectedElf !== undefined && elfMachine !== expectedElf) issues.push(`ELF 架构不符：${elfMachine} != ${expectedElf}`);
    }
    if (((mainEntry.mode ?? 0) & 0o111) === 0) issues.push('主程序缺少可执行位');
  }
  if (sandboxEntry && ((sandboxEntry.mode ?? 0) & 0o7777) !== 0o4755) {
    issues.push(`chrome-sandbox 权限异常：${((sandboxEntry.mode ?? 0) & 0o7777).toString(8)}（应为 4755）`);
  }
  if (installEntry && ((installEntry.mode ?? 0) & 0o111) === 0) issues.push('install-desktop.sh 缺少可执行位');
  if (sevenZipEntry && ((sevenZipEntry.mode ?? 0) & 0o111) === 0) issues.push('resources/updater/7za 缺少可执行位');

  const pkgBuffer = pkgEntry ? buffers.get(pkgEntry.name) : null;
  if (pkgEntry) {
    if (!pkgBuffer) issues.push('无法读取 resources/app/package.json 内容');
    else {
      try {
        const pkg = JSON.parse(pkgBuffer.toString('utf8'));
        if (pkg.version !== manifest.version) issues.push(`package.json 版本不符：${pkg.version} != ${manifest.version}`);
      } catch (error) {
        issues.push(`package.json 无法解析：${errorMessage(error)}`);
      }
    }
  }

  return {
    kind: artifact.kind,
    elf: elfMachine,
    sandboxMode: sandboxEntry ? ((sandboxEntry.mode ?? 0) & 0o7777).toString(8) : 'missing',
    installMode: installEntry ? ((installEntry.mode ?? 0) & 0o7777).toString(8) : 'missing',
    sevenZipMode: sevenZipEntry ? ((sevenZipEntry.mode ?? 0) & 0o7777).toString(8) : 'missing',
    entries: entries.length
  };
}

function unsafeTarNameReason(name) {
  if (!name) return '条目名为空';
  if (name.includes('\0')) return '包含 NUL 字符';
  if (name.includes('\\')) return '包含反斜杠';
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return '是绝对路径';
  if (name.split('/').some((segment) => segment === '..')) return '包含 .. 路径穿越';
  return '';
}

/** 校验 OTA 增量包：仅应用代码（resources/app/... 或根目录资源布局）、无符号链接/穿越、版本一致。 */
async function verifyOtaTarXz(artifact, abs, issues) {
  const { entries, buffers } = await scanTarXz(abs, (name) => {
    if (name === 'resources/app/package.json' || name === 'package.json') return 1024 * 1024;
    return 0;
  });
  if (entries.length === 0) issues.push('OTA 归档为空');
  const layouts = new Set();
  const fileNames = new Set();
  for (const entry of entries) {
    const isDirectory = entry.type === 'directory';
    const normalized = isDirectory ? entry.name.replace(/\/+$/, '') : entry.name;
    if (isDirectory && (normalized === '' || normalized === 'resources/app')) continue;
    const reason = unsafeTarNameReason(normalized);
    if (reason) {
      issues.push(`OTA 条目 ${JSON.stringify(entry.rawName)} 不安全：${reason}`);
      continue;
    }
    if (entry.type === 'symlink' || entry.type === 'link') {
      issues.push(`OTA 归档包含${entry.type === 'symlink' ? '符号链接' : '硬链接'}条目：${entry.name}`);
      continue;
    }
    if (entry.type !== 'file' && entry.type !== 'directory') {
      issues.push(`OTA 归档包含不支持的条目类型 ${entry.type}：${entry.name}`);
      continue;
    }
    if (normalized === 'resources/app' || normalized.startsWith('resources/app/')) {
      layouts.add('resources/app');
      if (entry.type === 'file') fileNames.add(normalized.slice('resources/app/'.length));
    } else {
      layouts.add('root');
      if (entry.type === 'file') fileNames.add(normalized);
    }
  }
  if (layouts.size > 1) issues.push('OTA 归档混用 resources/app/ 与根目录资源布局');
  const layout = layouts.has('resources/app') ? 'resources/app' : layouts.has('root') ? 'root' : 'unknown';
  for (const required of ['package.json', 'main.cjs', 'dist/index.html']) {
    if (!fileNames.has(required)) {
      issues.push(`OTA 归档缺少 ${layout === 'resources/app' ? 'resources/app/' : ''}${required}`);
    }
  }
  const pkgName = layout === 'resources/app' ? 'resources/app/package.json' : 'package.json';
  let packageVersion = null;
  if (fileNames.has('package.json')) {
    const pkgBuffer = buffers.get(pkgName);
    if (!pkgBuffer) issues.push('无法读取 OTA 的 package.json 内容');
    else {
      try {
        const pkg = JSON.parse(pkgBuffer.toString('utf8'));
        packageVersion = pkg.version ?? null;
        if (pkg.version !== manifest.version) issues.push(`OTA package.json 版本不符：${pkg.version} != ${manifest.version}`);
      } catch (error) {
        issues.push(`OTA package.json 无法解析：${errorMessage(error)}`);
      }
    }
  }
  if (artifact.electronVersion === undefined) {
    issues.push('OTA 产物元数据缺少 electronVersion');
  } else if (typeof artifact.electronVersion !== 'string' || artifact.electronVersion.length === 0) {
    issues.push('OTA 元数据 electronVersion 无效');
  } else if (!path.posix.basename(artifact.file).endsWith(`-ota-electron${artifact.electronVersion}.tar.xz`)) {
    issues.push(`OTA 文件名与元数据 electronVersion=${artifact.electronVersion} 不一致`);
  }
  return {
    kind: artifact.kind,
    layout,
    entries: entries.length,
    packageVersion,
    electronVersion: artifact.electronVersion ?? null
  };
}

/** 历史兼容：旧版 Windows 便携 ZIP。 */
async function verifyPortableZip(artifact, abs, issues) {
  const expectedPe = expected[`win32-${artifact.arch}`]?.pe;
  if (expectedPe === undefined) issues.push(`未知的 Windows 架构：${artifact.arch}`);
  const { names, buffers } = await zipEntries(
    abs,
    (name) =>
      /\/LanStock\.exe$/.test(name) ||
      /\/resources\/app\/(main\.cjs|dist\/index\.html|package\.json)$/.test(name) ||
      /README-WINDOWS\.txt$/.test(name)
  );
  const exeName = [...names].find((name) => /\/LanStock\.exe$/.test(name));
  let pe = 'missing';
  if (!exeName) issues.push('ZIP 中缺少 LanStock.exe');
  else {
    const data = buffers.get(exeName);
    const machine = data.readUInt16LE(data.readUInt32LE(0x3c) + 4);
    pe = `0x${machine.toString(16)}`;
    if (expectedPe !== undefined && machine !== expectedPe) issues.push(`PE 架构不符：0x${machine.toString(16)}`);
  }
  if (![...names].some((name) => name.endsWith('/resources/app/main.cjs'))) issues.push('缺少内嵌主进程 main.cjs');
  if (![...names].some((name) => name.endsWith('/resources/app/dist/index.html'))) issues.push('缺少界面 dist/index.html');
  if (![...names].some((name) => name.endsWith('/README-WINDOWS.txt'))) issues.push('缺少 README-WINDOWS.txt');
  return { kind: artifact.kind, pe };
}

/** 历史兼容：旧版 Linux 便携 tar.gz。 */
async function verifyPortableTarGz(artifact, abs, issues) {
  const wantElf = expected[`linux-${artifact.arch}`]?.elf;
  if (wantElf === undefined) issues.push(`未知的 Linux 架构：${artifact.arch}`);
  const probe = await inspectTarGz(abs);
  if (probe.elfMagic !== '7f454c46') issues.push('主程序不是 ELF 文件');
  if (wantElf !== undefined && probe.elfMachine !== wantElf) issues.push(`ELF 架构不符：${probe.elfMachine} != ${wantElf}`);
  if (((probe.main?.mode ?? 0) & 0o111) === 0) issues.push('主程序缺少可执行位');
  if (((probe.sandboxMode ?? 0) & 0o7777) !== 0o4755) issues.push(`chrome-sandbox 权限异常：${(probe.sandboxMode ?? 0).toString(8)}`);
  if (((probe.installMode ?? 0) & 0o111) === 0) issues.push('install-desktop.sh 缺少可执行位');
  for (const [key, label] of [['hasReadme', 'README-LINUX.txt'], ['hasIcon', 'icon.png'], ['hasIndex', 'dist/index.html'], ['hasMain', 'main.cjs']]) {
    if (!probe[key]) issues.push(`缺少 ${label}`);
  }
  return {
    kind: artifact.kind,
    elf: probe.elfMachine,
    sandboxMode: (probe.sandboxMode ?? 0).toString(8),
    installMode: (probe.installMode ?? 0).toString(8)
  };
}

/** Android APK：内嵌桥接 chunk、正式配置（不含 WebView 调试/测试地址）。 */
async function verifyAndroid(artifact, abs, issues) {
  const { names, buffers } = await zipEntries(
    abs,
    (name) => name === 'assets/capacitor.config.json' || /^assets\/public\/assets\/android-bridge-.*\.js$/.test(name),
    (name) => (/android-bridge-.*\.js$/.test(name) ? 2_000_000 : 200_000)
  );
  const required = ['AndroidManifest.xml', 'assets/public/index.html', 'assets/capacitor.config.json'];
  for (const name of required) if (!names.has(name)) issues.push(`APK 缺少 ${name}`);
  const bridgeEntry = [...names].find((name) => /^assets\/public\/assets\/android-bridge-.*\.js$/.test(name));
  if (!bridgeEntry) issues.push('APK 缺少 Android 原生桥接 chunk');
  else {
    const bridgeText = buffers.get(bridgeEntry)?.toString('utf8') ?? '';
    if (
      !bridgeText.includes('/api/lcsc/search') ||
      !bridgeText.includes('/api/git/file/put') ||
      !bridgeText.includes('/api/git/files/put') ||
      !bridgeText.includes('/api/update/status')
    ) {
      issues.push('桥接 chunk 未包含完整 API 路由');
    }
    // 正式包必须使用官方 Git API 基址，且不得残留联调构建开关 / Git 基址覆盖配置。
    // Vite 会在构建时静态替换 import.meta.env.VITE_*：若产物里仍出现这些变量名，说明构建未按发布配置完成。
    if (!bridgeText.includes('https://api.github.com')) issues.push('桥接 chunk 未包含官方 Git API 基址');
    for (const [token, label] of [
      ['VITE_LANSTOCK_E2E', '联调构建开关'],
      ['VITE_GIT_API_BASE_', 'Git API 基址覆盖配置'],
      ['127.0.0.1:19555', '联调测试地址'],
      ['localhost:19555', '联调测试地址']
    ]) {
      if (bridgeText.includes(token)) issues.push(`APK 桥接 chunk 仍包含${label}（${token}）`);
    }
  }
  const configText = buffers.get('assets/capacitor.config.json')?.toString('utf8') ?? '{}';
  try {
    const config = JSON.parse(configText);
    if (config.android?.webContentsDebuggingEnabled === true) issues.push('APK 仍开启 WebView 调试');
    if (config.appId !== 'cn.lanstock.app') issues.push('appId 异常');
  } catch {
    issues.push('capacitor.config.json 无法解析');
  }
  return {
    kind: artifact.kind,
    bridgeChunk: bridgeEntry?.split('/').pop(),
    configHardened: !configText.includes('webContentsDebuggingEnabled')
  };
}

const expected = {
  'win32-x64': { pe: 0x8664 },
  'win32-arm64': { pe: 0xaa64 },
  'linux-x64': { elf: 62 },
  'linux-arm64': { elf: 183 },
  'linux-armv7l': { elf: 40 }
};

const KNOWN_KINDS = new Set([
  'portable-7z',
  'portable-tar-xz',
  'ota-tar-xz',
  'portable-zip',
  'portable-tar-gz',
  'signed-release-apk'
]);

/** 历史清单缺少 kind 字段时按平台推断旧格式，保持兼容。 */
function legacyKindForPlatform(platform) {
  if (platform === 'windows') return 'portable-zip';
  if (platform === 'linux') return 'portable-tar-gz';
  if (platform === 'android') return 'signed-release-apk';
  return '';
}

let failed = false;
const report = [];
const metadataIssues = [];
if (manifest.version !== PACKAGE_VERSION || manifest.product !== 'LanStock') {
  metadataIssues.push(`manifest 的 product/version 异常：${manifest.product}/${manifest.version}`);
}
for (const relativePath of ['README.md', 'LATEST']) {
  if (!fs.existsSync(path.join(RELEASE_ROOT, relativePath))) metadataIssues.push(`缺少发布索引文件：release/${relativePath}`);
}
for (const relativePath of ['README.md', 'SHA256SUMS.txt', 'manifest.json']) {
  if (!fs.existsSync(path.join(RELEASE_DIR, relativePath))) metadataIssues.push(`缺少版本元数据：${relativePath}`);
}
try {
  const latest = fs.readFileSync(path.join(RELEASE_ROOT, 'LATEST'), 'utf8').trim();
  if (latest !== PACKAGE_VERSION) metadataIssues.push(`LATEST 内容为 ${latest}，应为 ${PACKAGE_VERSION}`);
} catch {
  // 已在上方记录缺失
}
if (metadataIssues.length > 0) {
  failed = true;
  console.log(`BAD  发布索引与元数据\n    - ${metadataIssues.join('\n    - ')}`);
}
for (const artifact of manifest.artifacts) {
  const abs = path.join(RELEASE_DIR, artifact.file);
  const issues = [];
  const kind = artifact.kind ?? legacyKindForPlatform(artifact.platform);
  let reportEntry = null;
  if (!fs.existsSync(abs)) {
    issues.push('文件不存在');
  } else {
    const stat = await fsp.stat(abs);
    if (stat.size !== artifact.size) issues.push(`大小不符：${stat.size} != ${artifact.size}`);
    const hash = await sha256File(abs);
    if (hash !== artifact.sha256) issues.push(`SHA-256 不符：${hash}`);
    try {
      if (!KNOWN_KINDS.has(kind)) {
        issues.push(`未知的产物类型 kind=${String(artifact.kind)}，未执行归档校验`);
      } else if (kind === 'portable-7z') {
        if (artifact.platform !== 'windows') issues.push(`portable-7z 应属于 windows 平台，实际为 ${artifact.platform}`);
        reportEntry = await verifyPortable7z(artifact, abs, issues);
      } else if (kind === 'portable-tar-xz') {
        if (artifact.platform !== 'linux') issues.push(`portable-tar-xz 应属于 linux 平台，实际为 ${artifact.platform}`);
        reportEntry = await verifyPortableTarXz(artifact, abs, issues);
      } else if (kind === 'ota-tar-xz') {
        if (artifact.platform !== 'windows' && artifact.platform !== 'linux') {
          issues.push(`ota-tar-xz 平台异常：${artifact.platform}`);
        }
        reportEntry = await verifyOtaTarXz(artifact, abs, issues);
      } else if (kind === 'portable-zip') {
        if (artifact.platform !== 'windows') issues.push(`portable-zip 应属于 windows 平台，实际为 ${artifact.platform}`);
        else reportEntry = await verifyPortableZip(artifact, abs, issues);
      } else if (kind === 'portable-tar-gz') {
        if (artifact.platform !== 'linux') issues.push(`portable-tar-gz 应属于 linux 平台，实际为 ${artifact.platform}`);
        else reportEntry = await verifyPortableTarGz(artifact, abs, issues);
      } else if (kind === 'signed-release-apk') {
        if (artifact.platform !== 'android') issues.push(`signed-release-apk 应属于 android 平台，实际为 ${artifact.platform}`);
        else reportEntry = await verifyAndroid(artifact, abs, issues);
      }
    } catch (error) {
      issues.push(`校验异常：${errorMessage(error)}`);
    }
  }
  if (reportEntry) report.push({ file: artifact.file, platform: artifact.platform, arch: artifact.arch, ...reportEntry });
  else report.push({ file: artifact.file, platform: artifact.platform, arch: artifact.arch, kind, verified: false, issues: [...issues] });
  if (issues.length > 0) failed = true;
  console.log(`${issues.length === 0 ? 'OK ' : 'BAD'} ${artifact.file}${issues.length ? `\n    - ${issues.join('\n    - ')}` : ''}`);
}

await fsp.mkdir(path.join(ROOT, 'test-results'), { recursive: true });
await fsp.writeFile(
  path.join(ROOT, 'test-results', 'release-verify.json'),
  JSON.stringify(
    {
      product: manifest.product,
      version: manifest.version,
      releaseDir: `release/${manifest.version}`,
      pass: !failed,
      metadataIssues,
      artifacts: report,
      manifest: manifest.artifacts.map(({ file, sha256, size, kind }) => ({ file, sha256, size, kind }))
    },
    null,
    2
  )
);
console.log(failed ? '\nRELEASE_VERIFY_FAIL' : `\nRELEASE_VERIFY_PASS (${manifest.artifacts.length} artifacts)`);
process.exitCode = failed ? 1 : 0;
