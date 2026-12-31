/**
 * LanStock 桌面独立软件构建：
 *   Windows x64 / arm64 完整包：原生 7z（LZMA2 -mx=9，solid），根目录 LanStock-win32-<arch>/
 *   Linux   x64 / arm64 / armv7l 完整包：tar.xz（保留可执行权限），根目录 LanStock-linux-<arch>/
 *   两个平台另产出仅含 resources/app 的 OTA 增量包（tar.xz，文件名携带实际 Electron 版本）
 *
 * 压缩工具统一使用 7zip-bin 提供的 7za（不依赖系统 PATH）；完整包内会携带目标平台对应的 7za
 * 与 7zip-bin 包装许可（resources/updater/7zip-bin-LICENSE.txt）、7-Zip 本体许可
 * （resources/updater/7zip-LICENSE.txt，来自 third_party/7zip-LICENSE.txt），供应用内解压 OTA / 完整更新包。
 *
 * 用法：
 *   node scripts/build-desktop.mjs                 # 构建全部五个目标
 *   node scripts/build-desktop.mjs --platform win32
 *   node scripts/build-desktop.mjs --arch arm64 --skip-build
 */
import { packager } from '@electron/packager';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { pack as tarPack } from 'tar-stream';
import { fileURLToPath } from 'node:url';
import { PACKAGE_VERSION, RELEASE_DIR, registerReleaseArtifact } from './lib/release.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PACKAGE_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const ELECTRON_VERSION = PACKAGE_JSON.devDependencies.electron;
// Electron 45 不再提供 Linux armv7l 预编译包；为覆盖 32 位 ARM Linux，该目标沿用仍受支持的 Electron 40 LTS 分支。
const ARMHF_ELECTRON_VERSION = process.env.LANSTOCK_ARMHF_ELECTRON_VERSION || '40.10.6';
const CACHE_DIR = path.join(ROOT, 'cache', 'electron');
const STAGE_DIR = path.join(ROOT, 'build', 'desktop-stage');
const BUILD_OUT_DIR = path.join(ROOT, 'build', 'desktop');
const DESKTOP_RELEASE_DIR = path.join(RELEASE_DIR, 'desktop');
const ASSETS_DIR = path.join(ROOT, 'build-resources');
const MIRROR_TEMPLATE =
  process.env.ELECTRON_MIRROR?.trim() || 'https://registry.npmmirror.com/-/binary/electron/';
// Electron 官方发布校验清单（信任根）：GitHub Releases 为官方发布通道；ELECTRON_MIRROR 仅用于下载 zip，
// 绝不能作为校验清单的信任来源。Linux armv7l 固定使用 Electron 40.10.6（当前 Electron 45 不再提供该架构），
// 其哈希固化自官方 v40.10.6 SHASUMS256.txt：
// https://github.com/electron/electron/releases/download/v40.10.6/SHASUMS256.txt
const OFFICIAL_ELECTRON_RELEASES = 'https://github.com/electron/electron/releases/download';
const PINNED_ELECTRON_SHA256 = new Map([
  ['40.10.6/electron-v40.10.6-linux-armv7l.zip', '8cf7740943ce67162de75b46188d0ba1cb86074f02ccf0ff109b434a05b8e0c2']
]);

const require = createRequire(import.meta.url);
// 宿主使用 7zip-bin 随包提供的当前平台 7za；目标应用携带的 7za 按目标 platform/arch 映射。
const SEVEN_ZIP_BIN_DIR = path.dirname(require.resolve('7zip-bin/package.json'));
const SEVEN_ZIP_LICENSE = path.join(SEVEN_ZIP_BIN_DIR, 'LICENSE.txt');
const SEVEN_ZIP_APP_LICENSE = path.join(ROOT, 'third_party', '7zip-LICENSE.txt');
const HOST_7ZA = require('7zip-bin').path7za;
const TARGET_7ZA = {
  'win32-x64': 'win/x64/7za.exe',
  'win32-arm64': 'win/arm64/7za.exe',
  'linux-x64': 'linux/x64/7za',
  'linux-arm64': 'linux/arm64/7za',
  'linux-armv7l': 'linux/arm/7za'
};

const ALL_TARGETS = [
  { platform: 'win32', arch: 'x64' },
  { platform: 'win32', arch: 'arm64' },
  { platform: 'linux', arch: 'x64' },
  { platform: 'linux', arch: 'arm64' },
  { platform: 'linux', arch: 'armv7l', electronVersion: ARMHF_ELECTRON_VERSION }
];

function parseArgs(argv) {
  const args = { platform: 'all', arch: 'all', skipBuild: false };
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (item === '--skip-build') args.skipBuild = true;
    else if (item === '--platform') args.platform = argv[++i];
    else if (item === '--arch') args.arch = argv[++i];
    else if (item === '--help' || item === '-h') {
      console.log('用法: node scripts/build-desktop.mjs [--platform win32|linux|all] [--arch x64|arm64|all] [--skip-build]');
      process.exit(0);
    } else throw new Error(`未知参数：${item}`);
  }
  return args;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  const self = fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? entry.toLowerCase() === self.toLowerCase() : entry === self;
}

async function sha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function normalizeSha256(value) {
  const hash = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[0-9a-f]{64}$/.test(hash) ? hash : undefined;
}

function findChecksum(manifest, filename) {
  const line = manifest
    .split(/\r?\n/)
    .find((item) => item.endsWith(`*${filename}`) || item.endsWith(` ${filename}`));
  return normalizeSha256(line?.trim().split(/\s+/)[0]);
}

/** 官方 SHASUMS256.txt 只从 GitHub Releases 获取并按版本缓存，绝不读取镜像提供的校验清单。 */
async function loadOfficialChecksums(electronVersion) {
  const cacheFile = path.join(CACHE_DIR, `SHASUMS256-v${electronVersion}.official.txt`);
  if (fs.existsSync(cacheFile)) return fs.readFileSync(cacheFile, 'utf8');
  const url = `${OFFICIAL_ELECTRON_RELEASES}/v${electronVersion}/SHASUMS256.txt`;
  console.log(`获取 Electron ${electronVersion} 官方校验清单 … ${url}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`无法获取 Electron ${electronVersion} 的官方校验清单（HTTP ${response.status}）`);
  const text = await response.text();
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  await fsp.writeFile(cacheFile, text, 'utf8');
  return text;
}

async function resolveExpectedElectronSha256(filename, electronVersion) {
  // 1) 固化哈希优先：armv7l 的 40.10.6 不依赖镜像清单，也不受镜像篡改影响。
  const pinned = PINNED_ELECTRON_SHA256.get(`${electronVersion}/${filename}`);
  if (pinned) {
    console.log(`使用固化的官方 SHA-256 校验 ${filename}`);
    return pinned;
  }
  // 2) 默认 Electron 版本沿用随 npm 包分发的官方校验清单。
  if (electronVersion === ELECTRON_VERSION) {
    const checksumsFile = path.join(ROOT, 'node_modules', 'electron', 'checksums.json');
    if (fs.existsSync(checksumsFile)) {
      const checksums = JSON.parse(fs.readFileSync(checksumsFile, 'utf8'));
      const expected = normalizeSha256(checksums[filename]);
      if (expected) return expected;
    }
  }
  // 3) 其他版本（例如 LANSTOCK_ARMHF_ELECTRON_VERSION 覆盖）回落到官方清单，而不是镜像清单。
  const expected = findChecksum(await loadOfficialChecksums(electronVersion), filename);
  if (!expected) throw new Error(`Electron 官方校验清单中没有 ${filename}`);
  return expected;
}

async function ensureElectronZip(platform, arch, electronVersion) {
  const filename = `electron-v${electronVersion}-${platform}-${arch}.zip`;
  const destination = path.join(CACHE_DIR, filename);
  const expected = await resolveExpectedElectronSha256(filename, electronVersion);
  if (fs.existsSync(destination)) {
    if ((await sha256(destination)) === expected) return destination;
    console.warn(`缓存校验失败，重新下载：${filename}`);
    await fsp.rm(destination, { force: true });
  }
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  // 默认镜像按 <version>/<filename> 组织；也支持 {version} 占位符，
  // 例如 GitHub 官方发布源可用 https://github.com/electron/electron/releases/download/v{version}/。
  const base = MIRROR_TEMPLATE.includes('{version}')
    ? MIRROR_TEMPLATE.replace(/\{version\}/g, electronVersion)
    : `${MIRROR_TEMPLATE.replace(/\/?$/, '/')}${electronVersion}`;
  const url = `${base.replace(/\/?$/, '/')}${filename}`;
  console.log(`下载 Electron ${electronVersion} ${platform}-${arch} … ${url}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(10 * 60 * 1000) });
  if (!response.ok || !response.body) throw new Error(`下载失败 HTTP ${response.status}: ${url}`);
  const temp = `${destination}.download`;
  const writer = fs.createWriteStream(temp);
  Readable.fromWeb(response.body).pipe(writer);
  await finished(writer);
  const actual = await sha256(temp);
  if (actual !== expected) {
    await fsp.rm(temp, { force: true });
    throw new Error(`Electron 压缩包校验失败：${filename}`);
  }
  await fsp.rename(temp, destination);
  return destination;
}

function run(command, args, options = {}) {
  console.log(`$ ${command} ${args.join(' ')}`);
  // Windows 下 pnpm / .cmd 脚本需要经由 shell 启动；node 等可执行文件直接启动以避免路径空格问题。
  const needsShell = process.platform === 'win32' && (command === 'pnpm' || /\.(?:cmd|bat)$/i.test(command));
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    ...(needsShell ? { shell: true } : {}),
    ...options
  });
  if (result.status !== 0) throw new Error(`命令失败（${result.status}）：${command} ${args.join(' ')}`);
}

async function prepareStage() {
  await fsp.rm(STAGE_DIR, { recursive: true, force: true });
  await fsp.mkdir(STAGE_DIR, { recursive: true });
  await fsp.cp(path.join(ROOT, 'dist-electron'), path.join(STAGE_DIR, 'dist'), { recursive: true });
  await fsp.copyFile(path.join(ROOT, 'dist-desktop', 'main.cjs'), path.join(STAGE_DIR, 'main.cjs'));
  await fsp.copyFile(path.join(ASSETS_DIR, 'icon.png'), path.join(STAGE_DIR, 'icon.png'));
  const stagePackage = {
    name: 'lanstock',
    productName: 'LanStock',
    version: PACKAGE_VERSION,
  description: 'LanStock — 本地优先、多端同步的电子元器件库存管理软件',
    author: 'LanStock',
    license: 'MIT',
    main: 'main.cjs'
  };
  await fsp.writeFile(path.join(STAGE_DIR, 'package.json'), `${JSON.stringify(stagePackage, null, 2)}\n`, 'utf8');
}

async function listFilesRecursive(dir) {
  const out = [];
  async function walk(current, relative) {
    const entries = await fsp.readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(abs, rel);
      else out.push({ abs, rel });
    }
  }
  await walk(dir, '');
  return out;
}

const WINDOWS_README = (arch) => `LanStock ${PACKAGE_VERSION} · Windows ${arch} 便携版
============================================================

解压与启动
  完整包为原生 7z（LZMA2，solid）。请使用 7-Zip、NanaZip 或其他支持 7z 的解压工具
  解压整个压缩包到任意目录，然后双击解压目录 LanStock-win32-${arch} 中的 LanStock.exe。
  无需安装 Node.js，也无需启动任何后台服务。
  命令行解压示例：
    7z x LanStock-${PACKAGE_VERSION}-windows-${arch}-portable.7z -o.
    tar -xf LanStock-${PACKAGE_VERSION}-windows-${arch}-portable.7z   （Windows 11 24H2+ 自带 tar）
  首次运行若出现“Windows 已保护你的电脑”，这是未购买代码签名证书的提示：
  点击“更多信息”→“仍要运行”，或使用随附 SHA256 校验值确认文件未被篡改。

自动更新与 OTA 增量包
  应用内自动更新会校验 SHA-256 与包内版本；当前 Electron 版本匹配时优先下载 OTA 增量包
  （LanStock-${PACKAGE_VERSION}-windows-${arch}-ota-electron<版本>.tar.xz，仅含 resources/app），
  否则下载完整包。OTA 增量包不能用于首次安装。
  随包携带 7zip-bin 提供的 7za.exe 解压组件（resources/updater/7za.exe），供应用内解压更新包；
  7zip-bin 包装层许可见 resources/updater/7zip-bin-LICENSE.txt，
  7za 本体（7-Zip）许可见 resources/updater/7zip-LICENSE.txt。

数据存储
  库存、流水与同步配置保存在 %APPDATA%\\LanStock（Electron/Chromium 用户数据）。
  卸载或清理该目录会删除本机数据，请定期在“数据中心”导出完整备份。

多端同步
  打开“多端同步”，使用 GitHub / Gitee / GitLab 个人访问令牌与口令连接私有仓库。
  同步文件 lanstock-sync.json 使用 AES-256-GCM 端到端加密，桌面端与 Android 端可加入同一仓库。
  同步为并集合并；归档与清空不会作为删除传播。

立创查询
  桌面端内嵌本地代理（仅监听 127.0.0.1 随机端口，并带进程级访问令牌），无需独立开启 Node 服务。
  立创数据来自公开商品接口，仅供参考，价格与库存以立创官方页面为准。
`;

const LINUX_README = (arch) => `LanStock ${PACKAGE_VERSION} · Linux ${arch} 独立版
===========================================================

启动
  1. 解压：tar -xJf LanStock-${PACKAGE_VERSION}-linux-${arch}.tar.xz
  2. 运行：cd LanStock-linux-${arch} && ./LanStock
  解压后若可执行位丢失：chmod +x LanStock chrome-sandbox chrome_crashpad_handler
  （如 7za 可执行位丢失，也请执行 chmod +x resources/updater/7za）

桌面菜单集成（可选，当前用户，无需 root）
  ./install-desktop.sh
  之后可在应用菜单搜索 LanStock，或在终端运行 ~/.local/bin/lanstock。

沙箱提示
  若系统禁用非特权用户命名空间并提示 chrome-sandbox 权限问题，可二选一：
  • 设置 SUID 沙箱（推荐，需管理员）：sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox
  • 临时禁用沙箱运行：./LanStock --no-sandbox（仅建议在可信本机环境使用）

自动更新与 OTA 增量包
  应用内自动更新会校验 SHA-256 与包内版本；当前 Electron 版本匹配时优先下载 OTA 增量包
  （LanStock-${PACKAGE_VERSION}-linux-${arch}-ota-electron<版本>.tar.xz，仅含 resources/app），
  否则下载完整包。OTA 增量包不能用于首次安装。
  随包携带 7zip-bin 提供的 7za 解压组件（resources/updater/7za），供应用内解压更新包；
  7zip-bin 包装层许可见 resources/updater/7zip-bin-LICENSE.txt，
  7za 本体（7-Zip）许可见 resources/updater/7zip-LICENSE.txt。

数据存储
  库存与同步配置保存在 ~/.config/LanStock。请定期在“数据中心”导出完整备份。

多端同步
  与 Windows 桌面端、Android 端完全互通：同一私有仓库、相同同步口令；文件使用 AES-256-GCM 加密。

依赖说明
  Electron 需要系统提供 GTK3、NSS、libasound2 等常见桌面库；无界面服务器建议继续使用 Web/PWA 版。
  本构建未进行 Linux 实机运行测试，已校验归档结构与 ELF 架构。
`;

const INSTALL_DESKTOP_SH = `#!/usr/bin/env bash
# 将 LanStock 安装到当前用户目录并注册桌面菜单项（无需 root）
set -euo pipefail
SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
DEST="\${HOME}/.local/opt/lanstock"
BIN_DIR="\${HOME}/.local/bin"
APPS="\${HOME}/.local/share/applications"

if [ "$SELF_DIR" = "$DEST" ]; then
  echo "已位于安装目录：$DEST"
else
  rm -rf "$DEST"
  mkdir -p "$(dirname "$DEST")"
  cp -a "$SELF_DIR" "$DEST"
fi
chmod +x "$DEST/LanStock" "$DEST/chrome-sandbox" "$DEST/chrome_crashpad_handler" 2>/dev/null || true
mkdir -p "$BIN_DIR" "$APPS"
ln -sf "$DEST/LanStock" "$BIN_DIR/lanstock"
cat > "$APPS/lanstock.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=LanStock
Comment=本地优先、多端同步的元器件库存管理
Exec="$DEST/LanStock" %U
Terminal=false
Categories=Office;Utility;Engineering;
StartupWMClass=LanStock
Icon=$DEST/icon.png
EOF
chmod 644 "$APPS/lanstock.desktop"
echo "LanStock 已安装到 $DEST，桌面菜单项已写入 $APPS/lanstock.desktop"
`;

async function archiveEntryMode(absPath, relPath) {
  const base = path.basename(relPath);
  if (base === 'chrome-sandbox') return 0o4755;
  if (
    base.endsWith('.sh') ||
    base === 'LanStock' ||
    base === '7za' ||
    base === 'chrome_crashpad_handler' ||
    base === 'chrome_crashpad_handler.exe'
  ) {
    return 0o755;
  }
  // 其余 ELF 可执行文件/共享库使用 755，普通 JS/资源保持 644。
  const handle = await fsp.open(absPath, 'r');
  try {
    const buffer = Buffer.alloc(4);
    await handle.read(buffer, 0, 4, 0);
    if (buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46) return 0o755;
  } finally {
    await handle.close();
  }
  return 0o644;
}

function assertSevenZipAvailable() {
  if (typeof HOST_7ZA !== 'string' || !fs.existsSync(HOST_7ZA)) {
    throw new Error(`7zip-bin 未提供当前宿主平台可用的 7za：${String(HOST_7ZA)}`);
  }
  if (process.platform !== 'win32') {
    try {
      fs.accessSync(HOST_7ZA, fs.constants.X_OK);
    } catch {
      try {
        // pnpm 的某些 Linux 安装不保留包内可执行位；与单元测试一致，在构建前补上。
        fs.chmodSync(HOST_7ZA, 0o755);
      } catch (chmodError) {
        throw new Error(
          `7zip-bin 提供的 7za 不可执行且无法修复权限（${HOST_7ZA}）：${chmodError instanceof Error ? chmodError.message : String(chmodError)}`,
          { cause: chmodError }
        );
      }
      // access 失败原因仅是缺少执行位时已修复；若仍不可用，后续 spawn 会给出明确错误。
    }
  }
  if (!fs.existsSync(SEVEN_ZIP_LICENSE)) {
    throw new Error(`缺少 7zip-bin 许可证文件：${SEVEN_ZIP_LICENSE}`);
  }
  if (!fs.existsSync(SEVEN_ZIP_APP_LICENSE)) {
    throw new Error(`缺少 7-Zip 本体许可证文件：${SEVEN_ZIP_APP_LICENSE}`);
  }
}

function stderrTail(text, maxLines = 8) {
  return String(text ?? '')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-maxLines)
    .join(' | ');
}

async function removeIfExists(target) {
  await fsp.rm(target, { recursive: true, force: true });
}

/** 复制目标平台对应的 7za、7zip-bin 包装许可与 7-Zip 本体许可到 resources/updater/。 */
async function installUpdaterTools(outPath, platform, arch) {
  const key = `${platform}-${arch}`;
  const relative = TARGET_7ZA[key];
  if (!relative) throw new Error(`7zip-bin 没有目标 ${key} 的 7za 映射`);
  const source = path.join(SEVEN_ZIP_BIN_DIR, ...relative.split('/'));
  if (!fs.existsSync(source)) throw new Error(`7zip-bin 缺少目标 ${key} 的 7za：${relative}`);
  if (!fs.existsSync(SEVEN_ZIP_LICENSE)) throw new Error(`缺少 7zip-bin 许可证文件：${SEVEN_ZIP_LICENSE}`);
  if (!fs.existsSync(SEVEN_ZIP_APP_LICENSE)) throw new Error(`缺少 7-Zip 本体许可证文件：${SEVEN_ZIP_APP_LICENSE}`);
  const updaterDir = path.join(outPath, 'resources', 'updater');
  await fsp.mkdir(updaterDir, { recursive: true });
  const binaryName = platform === 'win32' ? '7za.exe' : '7za';
  await fsp.copyFile(source, path.join(updaterDir, binaryName));
  await fsp.copyFile(SEVEN_ZIP_LICENSE, path.join(updaterDir, '7zip-bin-LICENSE.txt'));
  await fsp.copyFile(SEVEN_ZIP_APP_LICENSE, path.join(updaterDir, '7zip-LICENSE.txt'));
  console.log(
    `随包携带解压组件：resources/updater/${binaryName}（来自 7zip-bin/${relative}）与 resources/updater/7zip-bin-LICENSE.txt、resources/updater/7zip-LICENSE.txt`
  );
}

/**
 * 使用 7za 将目录压缩为原生 7z（LZMA2 -mx=9，solid）。
 * 归档根为 rootName（即 sourceDir 的目录名），cwd 为 sourceDir 的父目录（build/desktop）。
 */
async function createSevenZip(sourceDir, archivePath, rootName) {
  if (path.basename(sourceDir) !== rootName) {
    throw new Error(`7z 归档根目录名与源目录不一致：${rootName} != ${path.basename(sourceDir)}`);
  }
  await fsp.mkdir(path.dirname(archivePath), { recursive: true });
  const tempArchive = `${archivePath}.partial.7z`;
  await removeIfExists(tempArchive);
  try {
    const args = [
      'a',
      '-t7z',
      '-m0=lzma2',
      '-mx=9',
      '-mmt=on',
      '-ms=on',
      '-bd',
      '-bso0',
      '-bsp0',
      '-y',
      tempArchive,
      rootName
    ];
    const result = spawnSync(HOST_7ZA, args, {
      cwd: path.dirname(sourceDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024
    });
    if (result.error) throw new Error(`无法启动 7za（${HOST_7ZA}）：${result.error.message}`);
    if (result.status !== 0) {
      const detail = stderrTail(result.stderr || result.stdout);
      throw new Error(
        `7za 创建 ${path.basename(archivePath)} 失败（退出码 ${result.status ?? 'null'}${result.signal ? `，信号 ${result.signal}` : ''}）${detail ? `：${detail}` : ''}`
      );
    }
    const stat = await fsp.stat(tempArchive).catch(() => null);
    if (!stat || !stat.isFile() || stat.size === 0) throw new Error(`7za 未生成有效的 7z 归档：${tempArchive}`);
    await fsp.rename(tempArchive, archivePath);
  } catch (error) {
    await removeIfExists(tempArchive);
    throw error;
  }
}

/**
 * 用 tar-stream 生成 tar 流并经 stdin 交给 7za 压缩为 tar.xz（不落地大临时 tar）。
 * 归档条目为 rootName/...，权限位沿用 archiveEntryMode；失败时清理半成品。
 */
async function createTarXz(sourceDir, archivePath, rootName) {
  if (!fs.existsSync(sourceDir)) throw new Error(`待打包目录不存在：${sourceDir}`);
  await fsp.mkdir(path.dirname(archivePath), { recursive: true });
  const tempArchive = `${archivePath}.partial`;
  await removeIfExists(tempArchive);
  const archive = tarPack();
  let packError = null;
  archive.on('error', (error) => {
    packError = error;
  });
  const child = spawn(HOST_7ZA, ['a', '-txz', '-mx=9', '-mmt=on', '-bso0', '-bsp0', '-si', tempArchive], {
    cwd: ROOT,
    stdio: ['pipe', 'ignore', 'pipe'],
    windowsHide: true
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    if (stderr.length < 16_384) stderr += chunk;
  });
  let exitInfo = null;
  let spawnError = null;
  let settleExit;
  const exitPromise = new Promise((resolve) => {
    settleExit = resolve;
  });
  const describeFailure = () => {
    const detail = stderrTail(stderr);
    const code = exitInfo?.code ?? 'null';
    const signal = exitInfo?.signal ? `，信号 ${exitInfo.signal}` : '';
    return `7za 压缩 ${path.basename(archivePath)} 失败（退出码 ${code}${signal}）${detail ? `：${detail}` : ''}`;
  };
  child.once('error', (error) => {
    spawnError = error;
    archive.destroy(error);
    settleExit();
  });
  child.once('close', (code, signal) => {
    exitInfo = { code, signal };
    if (code !== 0) archive.destroy(new Error(describeFailure()));
    settleExit();
  });
  if (child.stdin) {
    // 7za 提前退出时向 stdin 写入会触发 EPIPE；错误统一由退出码与 packError 上报。
    child.stdin.on('error', () => {});
    archive.pipe(child.stdin);
  } else {
    spawnError = new Error('无法打开 7za 的标准输入');
    archive.destroy(spawnError);
  }
  try {
    const files = await listFilesRecursive(sourceDir);
    for (const file of files) {
      if (spawnError) throw spawnError;
      if (exitInfo && exitInfo.code !== 0) throw new Error(describeFailure());
      if (packError) throw packError;
      const stat = await fsp.stat(file.abs);
      const mode = await archiveEntryMode(file.abs, file.rel);
      await new Promise((resolve, reject) => {
        const entry = archive.entry(
          {
            name: `${rootName}/${file.rel}`,
            type: 'file',
            size: stat.size,
            mode,
            mtime: stat.mtime
          },
          (error) => (error ? reject(error) : resolve())
        );
        const reader = fs.createReadStream(file.abs);
        reader.on('error', (error) => {
          entry.destroy(error);
          reject(error);
        });
        reader.pipe(entry);
      });
    }
    if (packError) throw packError;
    if (exitInfo && exitInfo.code !== 0) throw new Error(describeFailure());
    archive.finalize();
    await exitPromise;
    if (spawnError) throw spawnError;
    if (!exitInfo || exitInfo.code !== 0) throw new Error(describeFailure());
    if (packError) throw packError;
    const stat = await fsp.stat(tempArchive).catch(() => null);
    if (!stat || !stat.isFile() || stat.size === 0) throw new Error(`7za 未生成有效的 tar.xz 归档：${tempArchive}`);
    await fsp.rename(tempArchive, archivePath);
  } catch (error) {
    archive.destroy();
    child.stdin?.destroy();
    if (!exitInfo && !spawnError) {
      try {
        child.kill();
      } catch {
        // 进程可能已经退出
      }
    }
    await exitPromise.catch(() => {});
    await removeIfExists(tempArchive);
    throw error;
  }
}

function logArtifact(info) {
  console.log(
    `✓ release/${PACKAGE_VERSION}/${info.relativeFile}（${(info.size / 1024 / 1024).toFixed(2)} MiB，sha256=${info.sha256}）`
  );
}

async function packageTarget(target) {
  const { platform, arch } = target;
  const electronVersion = target.electronVersion ?? ELECTRON_VERSION;
  const platformName = platform === 'win32' ? 'windows' : platform;
  if (platformName !== 'windows' && platformName !== 'linux') throw new Error(`不支持的平台：${platform}`);
  await ensureElectronZip(platform, arch, electronVersion);
  const icon = platform === 'win32' ? path.join(ASSETS_DIR, 'icon.ico') : path.join(ASSETS_DIR, 'icon.png');
  const appPaths = await packager({
    dir: STAGE_DIR,
    out: BUILD_OUT_DIR,
    platform,
    arch,
    overwrite: true,
    electronVersion,
    electronZipDir: CACHE_DIR,
    name: 'LanStock',
    executableName: 'LanStock',
    appVersion: PACKAGE_VERSION,
    appCopyright: 'Copyright © 2026 LanStock',
    icon,
    asar: false,
    prune: false,
    quiet: true,
    win32metadata: {
      CompanyName: 'LanStock',
      FileDescription: 'LanStock',
      OriginalFilename: 'LanStock.exe',
      ProductName: 'LanStock',
      InternalName: 'LanStock'
    }
  });
  const outPath = Array.isArray(appPaths) ? appPaths[0] : appPaths;
  const folderName = path.basename(outPath);
  await installUpdaterTools(outPath, platform, arch);
  if (platform === 'win32') {
    await fsp.writeFile(path.join(outPath, 'README-WINDOWS.txt'), WINDOWS_README(arch), 'utf8');
  } else {
    await fsp.writeFile(path.join(outPath, 'README-LINUX.txt'), LINUX_README(arch), 'utf8');
    await fsp.copyFile(path.join(ASSETS_DIR, 'icon.png'), path.join(outPath, 'icon.png'));
    const installScript = path.join(outPath, 'install-desktop.sh');
    await fsp.writeFile(installScript, INSTALL_DESKTOP_SH.replace(/\r\n/g, '\n'), 'utf8');
  }

  // 1) 完整包：Windows 原生 7z，Linux tar.xz。
  const fullName =
    platform === 'win32'
      ? `LanStock-${PACKAGE_VERSION}-windows-${arch}-portable.7z`
      : `LanStock-${PACKAGE_VERSION}-linux-${arch}.tar.xz`;
  const fullPath = path.join(DESKTOP_RELEASE_DIR, fullName);
  console.log(`\n打包完整包 ${fullName} …`);
  if (platform === 'win32') await createSevenZip(outPath, fullPath, folderName);
  else await createTarXz(outPath, fullPath, folderName);
  const fullInfo = await registerReleaseArtifact(fullPath, {
    platform: platformName,
    arch,
    kind: platform === 'win32' ? 'portable-7z' : 'portable-tar-xz',
    runtime: `Electron ${electronVersion}`
  });
  logArtifact(fullInfo);

  // 2) OTA 增量包：只含 resources/app 下的应用代码，归档根为 resources/app/。
  const appDir = path.join(outPath, 'resources', 'app');
  const otaName = `LanStock-${PACKAGE_VERSION}-${platformName}-${arch}-ota-electron${electronVersion}.tar.xz`;
  const otaPath = path.join(DESKTOP_RELEASE_DIR, otaName);
  console.log(`打包 OTA 增量包 ${otaName} …`);
  await createTarXz(appDir, otaPath, 'resources/app');
  const otaInfo = await registerReleaseArtifact(otaPath, {
    platform: platformName,
    arch,
    kind: 'ota-tar-xz',
    runtime: `Electron ${electronVersion}`,
    electronVersion,
    ota: true
  });
  logArtifact(otaInfo);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const targets = ALL_TARGETS.filter(
    (target) =>
      (options.platform === 'all' || options.platform === target.platform || (options.platform === 'win' && target.platform === 'win32')) &&
      (options.arch === 'all' || options.arch === target.arch)
  );
  if (targets.length === 0) throw new Error('没有匹配的构建目标');
  assertSevenZipAvailable();

  if (!options.skipBuild) {
    run('node', ['scripts/generate-desktop-assets.mjs']);
    run(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--mode', 'electron', '--outDir', 'dist-electron', '--emptyOutDir']);
    run(process.execPath, ['scripts/build-desktop-main.mjs']);
  }
  if (!fs.existsSync(path.join(ROOT, 'dist-electron', 'index.html')) || !fs.existsSync(path.join(ROOT, 'dist-desktop', 'main.cjs'))) {
    throw new Error('缺少桌面构建产物，请移除 --skip-build 后重试');
  }
  await prepareStage();
  await fsp.mkdir(DESKTOP_RELEASE_DIR, { recursive: true });
  console.log(`桌面构建目标：${targets.map((target) => `${target.platform}-${target.arch}`).join(', ')}`);
  const completed = [];
  for (const target of targets) {
    console.log(`\n=== 构建 ${target.platform}-${target.arch} ===`);
    await packageTarget(target);
    completed.push(`${target.platform}-${target.arch}`);
  }
  console.log(`\n全部桌面目标构建完成（${completed.length}/${targets.length}）：${completed.join(', ')}`);
}

if (isMainModule()) await main();

export { ensureElectronZip, findChecksum, resolveExpectedElectronSha256 };
