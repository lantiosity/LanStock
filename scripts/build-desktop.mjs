/**
 * LanStock 桌面独立软件构建：
 *   Windows x64 / arm64 便携版 (.zip)
 *   Linux   x64 / arm64 便携版 (.tar.gz，保留可执行权限)
 *
 * 用法：
 *   node scripts/build-desktop.mjs                 # 构建全部四个目标
 *   node scripts/build-desktop.mjs --platform win32
 *   node scripts/build-desktop.mjs --arch arm64 --skip-build
 */
import { packager } from '@electron/packager';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { pack as tarPack } from 'tar-stream';
import { ZipFile } from 'yazl';
import zlib from 'node:zlib';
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
const MIRROR = (process.env.ELECTRON_MIRROR || 'https://registry.npmmirror.com/-/binary/electron/').replace(/\/?$/, '/');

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

async function sha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function ensureElectronZip(platform, arch, electronVersion) {
  const filename = `electron-v${electronVersion}-${platform}-${arch}.zip`;
  const destination = path.join(CACHE_DIR, filename);
  let expected;
  if (electronVersion === ELECTRON_VERSION) {
    const checksums = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'electron', 'checksums.json'), 'utf8'));
    expected = checksums[filename];
  } else {
    const sumsFile = path.join(CACHE_DIR, `SHASUMS256-${electronVersion}.txt`);
    if (!fs.existsSync(sumsFile)) {
      const response = await fetch(`${MIRROR}${electronVersion}/SHASUMS256.txt`, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(`无法获取 Electron ${electronVersion} 的校验清单（HTTP ${response.status}）`);
      await fsp.mkdir(CACHE_DIR, { recursive: true });
      await fsp.writeFile(sumsFile, await response.text(), 'utf8');
    }
    const line = fs
      .readFileSync(sumsFile, 'utf8')
      .split(/\r?\n/)
      .find((item) => item.endsWith(`*${filename}`) || item.endsWith(` ${filename}`));
    expected = line?.trim().split(/\s+/)[0];
  }
  if (!expected) throw new Error(`Electron 校验清单中没有 ${filename}`);
  if (fs.existsSync(destination)) {
    if ((await sha256(destination)) === expected) return destination;
    console.warn(`缓存校验失败，重新下载：${filename}`);
    await fsp.rm(destination, { force: true });
  }
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  const url = `${MIRROR}${electronVersion}/${filename}`;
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

启动
  解压整个文件夹后双击 LanStock.exe。无需安装 Node.js，也无需启动任何后台服务。
  首次运行若出现“Windows 已保护你的电脑”，这是未购买代码签名证书的提示：
  点击“更多信息”→“仍要运行”，或使用随附 SHA256 校验值确认文件未被篡改。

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
  1. 解压：tar -xzf LanStock-${PACKAGE_VERSION}-linux-${arch}.tar.gz
  2. 运行：cd LanStock-linux-${arch} && ./LanStock
  解压后若可执行位丢失：chmod +x LanStock chrome-sandbox chrome_crashpad_handler

桌面菜单集成（可选，当前用户，无需 root）
  ./install-desktop.sh
  之后可在应用菜单搜索 LanStock，或在终端运行 ~/.local/bin/lanstock。

沙箱提示
  若系统禁用非特权用户命名空间并提示 chrome-sandbox 权限问题，可二选一：
  • 设置 SUID 沙箱（推荐，需管理员）：sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox
  • 临时禁用沙箱运行：./LanStock --no-sandbox（仅建议在可信本机环境使用）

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

if [ "\$SELF_DIR" = "\$DEST" ]; then
  echo "已位于安装目录：\$DEST"
else
  rm -rf "\$DEST"
  mkdir -p "\$(dirname "\$DEST")"
  cp -a "\$SELF_DIR" "\$DEST"
fi
chmod +x "\$DEST/LanStock" "\$DEST/chrome-sandbox" "\$DEST/chrome_crashpad_handler" 2>/dev/null || true
mkdir -p "\$BIN_DIR" "\$APPS"
ln -sf "\$DEST/LanStock" "\$BIN_DIR/lanstock"
cat > "\$APPS/lanstock.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=LanStock
Comment=本地优先、多端同步的元器件库存管理
Exec="\$DEST/LanStock" %U
Terminal=false
Categories=Office;Utility;Engineering;
StartupWMClass=LanStock
Icon=\$DEST/icon.png
EOF
chmod 644 "\$APPS/lanstock.desktop"
echo "LanStock 已安装到 \$DEST，桌面菜单项已写入 \$APPS/lanstock.desktop"
`;

async function createZip(sourceDir, archivePath, rootName) {
  await fsp.mkdir(path.dirname(archivePath), { recursive: true });
  const zip = new ZipFile();
  const files = await listFilesRecursive(sourceDir);
  for (const file of files) {
    const stat = await fsp.stat(file.abs);
    zip.addFile(file.abs, `${rootName}/${file.rel}`, { mtime: stat.mtime, mode: 0o644 });
  }
  zip.end();
  const writer = fs.createWriteStream(archivePath);
  zip.outputStream.pipe(writer);
  await finished(writer);
}

async function archiveEntryMode(absPath, relPath) {
  const base = path.basename(relPath);
  if (base === 'chrome-sandbox') return 0o4755;
  if (base.endsWith('.sh') || base === 'LanStock' || base === 'chrome_crashpad_handler' || base === 'chrome_crashpad_handler.exe') {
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

async function createTarGz(sourceDir, archivePath, rootName) {
  await fsp.mkdir(path.dirname(archivePath), { recursive: true });
  const archive = tarPack();
  const gzip = zlib.createGzip({ level: 3 });
  const writer = fs.createWriteStream(archivePath);
  archive.pipe(gzip).pipe(writer);
  const done = finished(writer);
  const files = await listFilesRecursive(sourceDir);
  for (const file of files) {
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
      reader.on('error', reject);
      reader.pipe(entry);
    });
  }
  archive.finalize();
  await done;
}

async function packageTarget(target) {
  const { platform, arch } = target;
  const electronVersion = target.electronVersion ?? ELECTRON_VERSION;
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
  if (platform === 'win32') {
    await fsp.writeFile(path.join(outPath, 'README-WINDOWS.txt'), WINDOWS_README(arch), 'utf8');
    const zipName = `LanStock-${PACKAGE_VERSION}-windows-${arch}-portable.zip`;
    const archivePath = path.join(DESKTOP_RELEASE_DIR, zipName);
    console.log(`打包 ${zipName} …`);
    await createZip(outPath, archivePath, folderName);
    const info = await registerReleaseArtifact(archivePath, {
      platform: 'windows',
      arch,
      kind: 'portable-zip',
      runtime: `Electron ${electronVersion}`
    });
    console.log(`✓ release/${PACKAGE_VERSION}/${info.relativeFile} (${(info.size / 1024 / 1024).toFixed(1)} MB) sha256=${info.sha256.slice(0, 16)}…`);
  } else if (platform === 'linux') {
    await fsp.writeFile(path.join(outPath, 'README-LINUX.txt'), LINUX_README(arch), 'utf8');
    await fsp.copyFile(path.join(ASSETS_DIR, 'icon.png'), path.join(outPath, 'icon.png'));
    const installScript = path.join(outPath, 'install-desktop.sh');
    await fsp.writeFile(installScript, INSTALL_DESKTOP_SH.replace(/\r\n/g, '\n'), 'utf8');
    const tarName = `LanStock-${PACKAGE_VERSION}-linux-${arch}.tar.gz`;
    const archivePath = path.join(DESKTOP_RELEASE_DIR, tarName);
    console.log(`打包 ${tarName} …`);
    await createTarGz(outPath, archivePath, folderName);
    const info = await registerReleaseArtifact(archivePath, {
      platform: 'linux',
      arch,
      kind: 'portable-tar-gz',
      runtime: `Electron ${electronVersion}`
    });
    console.log(`✓ release/${PACKAGE_VERSION}/${info.relativeFile} (${(info.size / 1024 / 1024).toFixed(1)} MB) sha256=${info.sha256.slice(0, 16)}…`);
  } else {
    throw new Error(`不支持的平台：${platform}`);
  }
}

const options = parseArgs(process.argv.slice(2));
const targets = ALL_TARGETS.filter(
  (target) =>
    (options.platform === 'all' || options.platform === target.platform || (options.platform === 'win' && target.platform === 'win32')) &&
    (options.arch === 'all' || options.arch === target.arch)
);
if (targets.length === 0) throw new Error('没有匹配的构建目标');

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
for (const target of targets) {
  console.log(`\n=== 构建 ${target.platform}-${target.arch} ===`);
  await packageTarget(target);
}
console.log('\n全部桌面目标构建完成。');
