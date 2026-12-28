/**
 * 发布产物归档、清单与索引。
 *
 * 目录约定：
 *   release/README.md                    版本索引（自动生成）
 *   release/LATEST                       当前版本号（自动生成）
 *   release/<version>/README.md          版本发布说明（自动生成）
 *   release/<version>/manifest.json      机器可读产物清单
 *   release/<version>/SHA256SUMS.txt     校验值汇总
 *   release/<version>/desktop|android/   平台产物
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '../..');
export const RELEASE_ROOT = path.join(ROOT, 'release');
export const PACKAGE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
export const RELEASE_DIR = path.join(RELEASE_ROOT, PACKAGE_VERSION);

const ROOT_METADATA_FILES = ['README.md', 'LATEST'];
const VERSION_METADATA_FILES = ['manifest.json', 'SHA256SUMS.txt', 'README.md'];

export async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function sortedArtifacts(manifest) {
  return [...manifest.artifacts].sort((a, b) => a.file.localeCompare(b.file));
}

function platformLabel(artifact) {
  if (artifact.platform === 'windows') return 'Windows';
  if (artifact.platform === 'linux') return 'Linux';
  if (artifact.platform === 'android') return 'Android';
  return artifact.platform;
}

function kindLabel(artifact) {
  if (artifact.kind === 'signed-release-apk') return '签名 APK';
  if (artifact.kind === 'portable-zip') return '便携 ZIP';
  if (artifact.kind === 'portable-tar-gz') return '便携 tar.gz';
  return artifact.kind;
}

function formatSize(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

function checksumText(manifest) {
  const lines = sortedArtifacts(manifest).map((artifact) => `${artifact.sha256}  ${artifact.file}`);
  return `${lines.join('\n')}\n`;
}

function artifactPath(manifest, platform, arch) {
  return manifest.artifacts.find((artifact) => artifact.platform === platform && artifact.arch === arch)?.file ?? '';
}

function buildVersionReadme(manifest) {
  const windows = manifest.artifacts.filter((artifact) => artifact.platform === 'windows');
  const linux = manifest.artifacts.filter((artifact) => artifact.platform === 'linux');
  const android = manifest.artifacts.find((artifact) => artifact.platform === 'android');
  const lines = [
    `# LanStock ${manifest.version} 发布包`,
    '',
    '> 应用名：**LanStock**　版本：**' + manifest.version + '**',
    '',
    '本目录是 LanStock ' + manifest.version + ' 的固定版本发布归档，共 ' + manifest.artifacts.length + ' 个可独立运行的安装包。`manifest.json` 为机器可读清单，`SHA256SUMS.txt` 为校验值汇总；本文件与校验清单由发布脚本根据清单生成。',
    '',
    '## 产物清单',
    '',
    '| 平台 | 架构 | 类型 | 运行时 | 文件 | 大小 | SHA-256 |',
    '| --- | --- | --- | --- | --- | --- | --- |'
  ];
  for (const artifact of sortedArtifacts(manifest)) {
    const fileName = path.posix.basename(artifact.file);
    lines.push(
      '| ' + platformLabel(artifact) + ' | ' + artifact.arch + ' | ' + kindLabel(artifact) + ' | ' + (artifact.runtime ?? '—') +
        ' | [' + fileName + '](' + artifact.file + ') | ' + formatSize(artifact.size) + ' | `' + artifact.sha256 + '` |'
    );
  }
  lines.push(
    '',
    '## 快速安装',
    '',
    '### Windows（x64 / arm64）',
    ''
  );
  if (windows.length > 0) {
    for (const artifact of windows) {
      lines.push('- `' + artifact.arch + '`：解压 `' + artifact.file + '`，双击解压目录中的 `LanStock.exe`；未做商业代码签名，SmartScreen 提示时选择“更多信息 → 仍要运行”。');
    }
  } else {
    lines.push('- 本版本未提供 Windows 产物。');
  }
  lines.push(
    '',
    '### Linux（x64 / arm64 / armv7l）',
    '',
    '```bash',
    'tar -xzf <对应架构的 .tar.gz>',
    'cd <解压目录>',
    './LanStock            # 可选：./install-desktop.sh 添加桌面菜单',
    '```',
    ''
  );
  if (linux.length > 0) {
    for (const artifact of linux) {
      lines.push('- `' + artifact.arch + '`：`' + artifact.file + '`');
    }
  } else {
    lines.push('- 本版本未提供 Linux 产物。');
  }
  lines.push(
    '- 系统需要 GTK3、NSS、libasound2 等常见桌面库；如遇 `chrome-sandbox` 权限提示，请设置 root 所有的 `4755` 权限或临时使用 `./LanStock --no-sandbox`。',
    '',
    '### Android',
    ''
  );
  if (android) {
    lines.push(
      '- 安装 `' + android.file + '`（Android 8.0+；允许安装未知来源应用）。应用标签为 **LanStock**。',
      '- 当前 APK 为本地自签名发布包，未上架应用商店；首次使用相机扫码请允许相机权限。'
    );
  } else {
    lines.push('- 本版本未提供 Android 产物。');
  }
  lines.push(
    '',
    '## 校验',
    '',
    '在本目录（`release/' + manifest.version + '/`）执行：',
    '',
    '```bash',
    '# Linux / macOS',
    'sha256sum -c SHA256SUMS.txt',
    '```',
    '',
    '```powershell',
    '# Windows PowerShell（单个文件示例）',
    'Get-FileHash .\\desktop\\LanStock-' + manifest.version + '-windows-x64-portable.zip -Algorithm SHA256',
    '```',
    '',
    '## 数据、同步与边界',
    '',
    '- 数据默认保存在本地：Windows 桌面为 `%APPDATA%\\LanStock`，Linux 桌面为 `~/.config/LanStock`，Android 为应用私有 WebView 存储。团队服务器模式下库存集中保存在服务器、本地仅保留缓存。卸载/清理应用数据前请在“数据中心”导出完整备份。',
    '- 多格式库存导入：兼容了更多格式的库存记录导入。除常规 CSV / Excel / LanStock JSON 外，支持 components / inventory_items / storage_locations 多表库存备份及已展平的衍生格式；按物料 ID 与库位 ID 关联并展开为库存记录，规格参数写入备注。缺少库存单价时按 0 处理并提示。',
    '- 默认身份：首次启动的默认设备名与操作人名称自动读取当前设备名与系统用户名（桌面独立版、本机回环访问的 Web 与 Android 独立版），可在「设置」中修改；远程浏览器无法读取系统账号时回退到浏览器平台名称与“我”。',
    '- Android 外部链接：在独立应用中点击 GitHub App 安装、OAuth 帮助/授权页、访问令牌创建与仓库等外部链接时，直接通过系统浏览器打开，不在应用 WebView 内加载。',
    '- 移动端安全区：Android 顶栏、页面内容、Toast、抽屉与底部导航自动避让系统状态栏 / 通知栏和手势导航区域，避免顶部内容被系统区域遮挡。',
    '- 主题与关于：内置森林绿、海湾蓝、紫罗兰、赤陶橙四套主题配色，支持浅色、深色与跟随系统显示模式；偏好仅保存在当前设备。新增「关于 LanStock」页面，展示版本、核心能力、技术栈与数据隐私说明。',
    '- 元件分类与标签打印：元件分类标签直接采用立创商城原始类目名称（缺失时回退推断）；标签打印采用 A4 双列 95 × 40 mm 版式，支持 Web / 桌面打印预览与 Android 系统打印服务（可另存为 PDF），长类目自动换行。',
    '- 多端同步：各桌面端与 Android 端可加入同一个 GitHub / Gitee / GitLab 私有仓库并使用相同口令。发布构建内置公开的 OAuth Client ID：GitHub 使用仅申请 Contents 读写、Repository creation 读写与 Metadata 只读的 GitHub App（仅能访问安装时选择的仓库，过期令牌自动续期）；GitLab OAuth 仍使用账号级的 `api` scope，需要按项目最小权限时可改用 Fine-grained PAT。远端同步文件使用 AES-256-GCM 端到端加密。也可将库存集中保存在自定义 LanStock 团队服务器（访问令牌保护，不启用端到端加密），详见源码仓库 `docs/USER_GUIDE.md`。',
    '- 分发与更新：桌面构建未使用商业代码签名，Android 使用本地发布密钥自签名；不包含应用商店上架、商业桌面签名或自动更新。',
    '- 完整说明、构建方法与已知限制见源码仓库 `docs/RELEASE.md`。',
    ''
  );
  return lines.join('\n');
}

async function listVersionManifests() {
  const manifests = [];
  let entries = [];
  try {
    entries = await fsp.readdir(RELEASE_ROOT, { withFileTypes: true });
  } catch {
    return manifests;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const manifest = JSON.parse(await fsp.readFile(path.join(RELEASE_ROOT, entry.name, 'manifest.json'), 'utf8'));
      if (manifest && manifest.version === entry.name && Array.isArray(manifest.artifacts) && manifest.artifacts.length > 0) {
        manifests.push(manifest);
      }
    } catch {
      // 忽略尚未生成清单的目录
    }
  }
  return manifests.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
}

function buildRootReadme(manifests) {
  const lines = [
    '# LanStock 发布归档',
    '',
    '本目录按版本归档可直接分发的独立软件；每个版本目录内含平台产物、机器可读清单、校验值汇总与版本说明。',
    '',
    '当前最新版本：**' + PACKAGE_VERSION + '**（`LATEST` 文件），版本入口见下表。',
    '',
    '| 版本 | 产物数 | 总大小 | 发布说明 |',
    '| --- | --- | --- | --- |'
  ];
  for (const manifest of manifests) {
    const total = manifest.artifacts.reduce((sum, artifact) => sum + (artifact.size ?? 0), 0);
    lines.push(
      '| ' + manifest.version + ' | ' + manifest.artifacts.length + ' | ' + formatSize(total) + ' | [' + manifest.version + '/README.md](' + manifest.version + '/README.md) |'
    );
  }
  lines.push(
    '',
    '使用方式：进入对应版本目录，按其中的 `README.md` 选择平台与架构；先使用 `SHA256SUMS.txt` 校验下载文件，再按说明启动。',
    '',
    '维护方式：发布脚本在登记产物时自动更新本目录；可运行 `pnpm run release:organize` 校验清单与文件一致性并重建索引，`pnpm run verify:release` 进一步校验架构、归档权限与 APK 正式配置。',
    '',
    '二进制与签名私钥不纳入 Git（`release/` 已在 `.gitignore` 中忽略）；源码、构建脚本与文档见仓库根目录。',
    ''
  );
  return lines.join('\n');
}

async function writeReleaseIndex(manifest) {
  await fsp.mkdir(RELEASE_DIR, { recursive: true });
  const cleanManifest = {
    product: 'LanStock',
    version: manifest.version,
    artifacts: sortedArtifacts(manifest).map((artifact) => ({ ...artifact }))
  };
  await fsp.writeFile(path.join(RELEASE_DIR, 'manifest.json'), `${JSON.stringify(cleanManifest, null, 2)}\n`, 'utf8');
  await fsp.writeFile(path.join(RELEASE_DIR, 'SHA256SUMS.txt'), checksumText(cleanManifest), 'utf8');
  await fsp.writeFile(path.join(RELEASE_DIR, 'README.md'), buildVersionReadme(cleanManifest), 'utf8');
  const manifests = await listVersionManifests();
  await fsp.writeFile(path.join(RELEASE_ROOT, 'README.md'), buildRootReadme(manifests), 'utf8');
  await fsp.writeFile(path.join(RELEASE_ROOT, 'LATEST'), `${PACKAGE_VERSION}\n`, 'utf8');
  return cleanManifest;
}

export async function registerReleaseArtifact(filePath, metadata) {
  const absFile = path.resolve(filePath);
  const relativeFile = path.relative(RELEASE_DIR, absFile).split(path.sep).join('/');
  if (!relativeFile || relativeFile.startsWith('..') || path.isAbsolute(relativeFile)) {
    throw new Error(`发布产物必须位于版本目录 release/${PACKAGE_VERSION}/ 内：${absFile}`);
  }
  const stat = await fsp.stat(absFile);
  const sha256 = await sha256File(absFile);
  const manifestPath = path.join(RELEASE_DIR, 'manifest.json');
  let manifest = { product: 'LanStock', version: PACKAGE_VERSION, artifacts: [] };
  try {
    const existing = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
    if (existing && existing.version === PACKAGE_VERSION && Array.isArray(existing.artifacts)) {
      manifest = existing;
    }
  } catch {
    // 首次生成
  }
  manifest.product = 'LanStock';
  manifest.version = PACKAGE_VERSION;
  manifest.artifacts = manifest.artifacts.filter((artifact) => artifact.file !== relativeFile);
  manifest.artifacts.push({
    ...metadata,
    file: relativeFile,
    size: stat.size,
    sha256
  });
  await writeReleaseIndex(manifest);
  return { relativeFile, sha256, size: stat.size, releaseDir: RELEASE_DIR };
}

async function listFiles(dir, relative = '') {
  const out = [];
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await listFiles(path.join(dir, entry.name), rel)));
    else out.push(rel);
  }
  return out;
}

/**
 * 整理并校验当前版本发布目录：
 * - 校验清单中每个产物存在、大小一致、SHA-256 一致；
 * - 发现版本目录内未登记的产物文件时报错，避免遗留旧包；
 * - 重写 manifest、SHA256SUMS、版本 README、顶层 README 与 LATEST。
 */
export async function organizeRelease() {
  const manifestPath = path.join(RELEASE_DIR, 'manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  } catch {
    throw new Error(`缺少当前版本发布清单：${manifestPath}`);
  }
  if (manifest.product !== 'LanStock' || manifest.version !== PACKAGE_VERSION || !Array.isArray(manifest.artifacts)) {
    throw new Error('发布清单的 product/version/artifacts 与当前包不一致。');
  }
  if (manifest.artifacts.length === 0) throw new Error('发布清单为空。');
  const registered = new Set();
  let totalBytes = 0;
  for (const artifact of manifest.artifacts) {
    if (typeof artifact.file !== 'string' || artifact.file.startsWith('/') || artifact.file.includes('\\') || artifact.file.split('/').includes('..')) {
      throw new Error(`非法的产物相对路径：${String(artifact.file)}`);
    }
    const abs = path.resolve(RELEASE_DIR, artifact.file);
    if (!abs.startsWith(`${RELEASE_DIR}${path.sep}`)) throw new Error(`产物路径越界：${artifact.file}`);
    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch {
      throw new Error(`缺少已登记产物：${artifact.file}`);
    }
    if (!stat.isFile()) throw new Error(`产物不是普通文件：${artifact.file}`);
    if (stat.size !== artifact.size) throw new Error(`产物大小不一致：${artifact.file}（清单 ${artifact.size}，实际 ${stat.size}）`);
    const actualSha = await sha256File(abs);
    if (actualSha !== artifact.sha256) throw new Error(`产物 SHA-256 不一致：${artifact.file}`);
    registered.add(artifact.file);
    totalBytes += stat.size;
  }
  const rootEntries = await fsp.readdir(RELEASE_ROOT, { withFileTypes: true });
  for (const entry of rootEntries) {
    if (entry.isFile() && !ROOT_METADATA_FILES.includes(entry.name)) {
      throw new Error(`release 顶层存在未归档文件：${entry.name}`);
    }
  }
  const actualFiles = await listFiles(RELEASE_DIR);
  const extras = actualFiles.filter((file) => !registered.has(file) && !VERSION_METADATA_FILES.includes(file));
  if (extras.length > 0) {
    throw new Error(`发现未登记在 manifest 中的发布文件：${extras.join(', ')}。请清理旧文件后再运行整理脚本。`);
  }
  const cleanManifest = await writeReleaseIndex(manifest);
  return {
    version: PACKAGE_VERSION,
    artifactCount: cleanManifest.artifacts.length,
    totalBytes,
    releaseDir: RELEASE_DIR,
    readme: path.join(RELEASE_DIR, 'README.md'),
    rootReadme: path.join(RELEASE_ROOT, 'README.md')
  };
}
