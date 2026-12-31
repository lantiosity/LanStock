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
  if (artifact.kind === 'portable-7z') return '便携 7z';
  if (artifact.kind === 'portable-tar-xz') return '便携 tar.xz';
  if (artifact.kind === 'ota-tar-xz') return 'OTA 增量包 tar.xz';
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
  const isOta = (artifact) => artifact.kind === 'ota-tar-xz';
  const windowsAll = manifest.artifacts.filter((artifact) => artifact.platform === 'windows');
  const linuxAll = manifest.artifacts.filter((artifact) => artifact.platform === 'linux');
  const android = manifest.artifacts.find((artifact) => artifact.platform === 'android');
  const windows = windowsAll.filter((artifact) => !isOta(artifact));
  const linux = linuxAll.filter((artifact) => !isOta(artifact));
  const windowsOta = windowsAll.filter(isOta);
  const linuxOta = linuxAll.filter(isOta);
  const otaArtifacts = manifest.artifacts.filter(isOta);
  const fullArtifacts = manifest.artifacts.filter((artifact) => !isOta(artifact));
  const prerelease = manifest.version.includes('-');
  const lines = [
    `# LanStock ${manifest.version} 发布包`,
    '',
    '> 应用名：**LanStock**　版本：**' + manifest.version + '**',
    ...(prerelease
      ? ['', '> **预发布版本（pre-release）**：用于提前验证新功能，功能与数据格式仍可能调整；正式工作区请先做好完整备份。']
      : []),
    '',
    '本目录是 LanStock ' + manifest.version + ' 的固定版本发布归档，共 ' + fullArtifacts.length + ' 个可独立运行的安装包与 ' + otaArtifacts.length + ' 个 OTA 增量包。`manifest.json` 为机器可读清单，`SHA256SUMS.txt` 为校验值汇总；本文件与校验清单由发布脚本根据清单生成。',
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
      if (artifact.kind === 'portable-7z') {
        lines.push(
          '- `' + artifact.arch + '`：用 7-Zip（或 NanaZip 等支持 7z 的解压工具）解压 `' + artifact.file + '`，双击解压目录 `LanStock-win32-' + artifact.arch + '` 中的 `LanStock.exe`；未做商业代码签名，SmartScreen 提示时选择“更多信息 → 仍要运行”。'
        );
      } else {
        lines.push('- `' + artifact.arch + '`：解压 `' + artifact.file + '`，双击解压目录中的 `LanStock.exe`；未做商业代码签名，SmartScreen 提示时选择“更多信息 → 仍要运行”。');
      }
    }
    const example =
      windows.find((artifact) => artifact.kind === 'portable-7z' && artifact.arch === 'x64') ??
      windows.find((artifact) => artifact.kind === 'portable-7z');
    if (example) {
      const exampleFile = example.file.split('/').join('\\');
      lines.push(
        '',
        '完整包为原生 7z（LZMA2，solid）。命令行解压示例（以 `' + example.arch + '` 为例）：',
        '',
        '```powershell',
        '# 使用 7-Zip（或支持 7z 的解压工具）',
        '7z x .\\' + exampleFile + ' -o.',
        '# Windows 11 24H2 及以上也可使用内置 tar（libarchive 支持 7z）',
        'tar -xf .\\' + exampleFile,
        '```'
      );
    }
  } else {
    lines.push('- 本版本未提供 Windows 产物。');
  }
  lines.push(
    '',
    '### Linux（x64 / arm64 / armv7l）',
    ''
  );
  const linuxExample =
    linux.find((artifact) => artifact.kind === 'portable-tar-xz' && artifact.arch === 'x64') ??
    linux.find((artifact) => artifact.kind === 'portable-tar-xz') ??
    linux.find((artifact) => artifact.arch === 'x64') ??
    linux[0];
  if (linuxExample) {
    const extractFlag = linuxExample.kind === 'portable-tar-xz' ? '-xJf' : '-xzf';
    lines.push(
      '```bash',
      'tar ' + extractFlag + ' ' + linuxExample.file + '        # 解压完整包',
      'cd LanStock-linux-' + linuxExample.arch,
      './LanStock            # 可选：./install-desktop.sh 添加桌面菜单',
      '```',
      ''
    );
  } else {
    lines.push(
      '```bash',
      'tar -xJf <对应架构的 .tar.xz>',
      'cd <解压目录>',
      './LanStock            # 可选：./install-desktop.sh 添加桌面菜单',
      '```',
      ''
    );
  }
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
    '## OTA 增量包',
    ''
  );
  if (otaArtifacts.length > 0) {
    lines.push(
      '- OTA 增量包仅包含应用代码（归档内为 `resources/app/...`：`main.cjs`、`package.json`、`dist/` 等），不包含 Electron 运行时，**仅用于应用内自动更新**，不能用于首次安装或手动替换整个程序目录。',
      '- 自动更新会校验 SHA-256 与包内版本；客户端实际 Electron 版本与文件名中的 `ota-electron<版本>` 匹配时优先下载 OTA 增量包，否则下载对应平台的完整安装包。',
      ''
    );
    if (windowsOta.length > 0) {
      lines.push('Windows：', '');
      for (const artifact of windowsOta) {
        lines.push(
          '- `' + artifact.arch + '`：`' + artifact.file + '`' + (artifact.electronVersion ? '（Electron ' + artifact.electronVersion + '）' : '')
        );
      }
      lines.push('');
    }
    if (linuxOta.length > 0) {
      lines.push('Linux：', '');
      for (const artifact of linuxOta) {
        lines.push(
          '- `' + artifact.arch + '`：`' + artifact.file + '`' + (artifact.electronVersion ? '（Electron ' + artifact.electronVersion + '）' : '')
        );
      }
      lines.push('');
    }
  } else {
    lines.push('本版本未提供 OTA 增量包；自动更新将直接下载对应平台的完整安装包。', '');
  }
  const windowsFull =
    windows.find((artifact) => artifact.kind === 'portable-7z' && artifact.arch === 'x64') ??
    windows.find((artifact) => artifact.kind === 'portable-7z') ??
    windows.find((artifact) => artifact.arch === 'x64') ??
    windows[0];
  const hashExample = windowsFull
    ? windowsFull.file.split('/').join('\\')
    : 'desktop\\LanStock-' + manifest.version + '-windows-x64-portable.7z';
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
    'Get-FileHash .\\' + hashExample + ' -Algorithm SHA256',
    '```',
    '',
    '## 数据、同步与边界',
    '',
    '- 数据默认保存在本地：Windows 桌面为 `%APPDATA%\\LanStock`，Linux 桌面为 `~/.config/LanStock`，Android 为应用私有 WebView 存储。团队服务器模式下库存集中保存在服务器、本地仅保留缓存。卸载/清理应用数据前请在“数据中心”导出完整备份。',
    '- 立创资料补全：入库、订单导入、立创搜索与手动入库、库存导入都会自动补全立创主图、规格参数、类目、品牌、封装、描述、数据手册与商品链接；库存页可随时主动「补全立创信息」，应用空闲时也会在后台自动补全缺失资料（跳过演示数据与已归档条目）。已有参数值优先保留，详情查询失败不影响入库。',
    '- 立创价格与零单价保护：库存导入先保存库存，随后由全局后台队列仅对零单价条目补价，可继续使用或切换页面，切换页面或刷新不会丢失已保存库存；后台与主动补全同样只对库存单价为 0 的条目按库存数量匹配立创阶梯价，导入行或现有库存已有非 0 单价时绝不查询、不导入、不覆盖。价格优先使用 query/product 快速接口（实测批量查询快且不触发旧接口限流），异常时自动回退旧搜索接口并保留等待 / 跳过机制。',
    '- 成本调整流水：价格补全不改变库存数量，而是写入数量变动为 0 的「调价」成本调整流水并汇总为可撤销的「立创价格补全」调整单；撤销后恢复补全前均价，成本调整随流水同步重放。',
    '- 完整文本同步：全部物料文本字段（规格参数、成本 / 库存估值、备注、主图地址、图标偏好等）随库存立即同步；合并后库存数量与移动加权成本由流水重放，两端一致。',
    '- 立创主图空闲同步：主图图片在空闲时缓存到本机，离线刷新仍可显示；Git 模式保存为私有仓库 lanstock-images/ 下的独立资产文件，团队服务器模式保存到存储目录 images/ 并经 /api/storage/assets/:id 同步，不混入库存文本快照、不阻塞文本同步。',
    '- 多格式库存导入与跨端体验：兼容 components / inventory_items / storage_locations 多表库存备份及已展平衍生格式；支持四套主题与深色模式、关于页面、立创原始类目标签与跨端标签打印、Android 系统浏览器外链与安全区避让，以及自动读取设备名与操作人名称。',
    '- 多端同步：各桌面端与 Android 端可加入同一个 GitHub / Gitee / GitLab 私有仓库并使用相同口令。发布构建内置公开的 OAuth Client ID：GitHub 使用仅申请 Contents 读写、Repository creation 读写与 Metadata 只读的 GitHub App（仅能访问安装时选择的仓库，过期令牌自动续期）；GitLab OAuth 仍使用账号级的 `api` scope，需要按项目最小权限时可改用 Fine-grained PAT。远端同步文件使用 AES-256-GCM 端到端加密。也可将库存集中保存在自定义 LanStock 团队服务器（访问令牌保护，不启用端到端加密），详见源码仓库 `docs/USER_GUIDE.md`。',
    '- 自动更新：Windows / Linux 桌面版与 Android 应用启动检查 GitHub 公开仓库 lantiosity/LanStock 的官方 Releases，合并官方与镜像下载来源；下载前自动测速择优，当前来源失败或校验不通过时自动切换下一来源。支持 Alpha / RC / Release 更新渠道：Alpha 接受 Alpha / Beta / RC 与正式版，RC 接受 RC 与正式版，Release 只接受正式版；未保存偏好时按当前版本类型选择默认渠道。桌面完整包新格式为 Windows 原生 7z、Linux tar.xz，另提供仅含 `resources/app` 的 OTA 增量包（文件名携带实际 Electron 版本）；客户端检测到 Electron 版本匹配的 OTA 时优先下载 OTA，否则下载完整包，历史 zip / tar.gz 资产仍兼容。后台下载并校验 SHA-256 与包内版本（缺少摘要时读取官方 SHA256SUMS.txt）；就绪后在设置页或右下角提示中由用户确认安装（桌面重启替换程序目录，Android 打开系统安装程序），不会自动静默安装。Web/PWA 随部署服务器更新。',
    '- 分发与更新限制：桌面构建未使用商业代码签名，Android 使用本地发布密钥自签名；不包含应用商店上架或商业桌面签名。Windows 完整包采用原生 7z（LZMA2 solid），Linux 完整包与 OTA 增量包采用 tar.xz；完整包随附 7zip-bin 提供的 `7za` 第三方解压组件（`resources/updater/`）及其许可文件：`resources/updater/7zip-LICENSE.txt` 为 7-Zip 本体许可（LGPL-2.1+，含 unRAR 限制），`resources/updater/7zip-bin-LICENSE.txt` 为 7zip-bin 包装层 MIT 许可，供应用内解压更新包。桌面自动更新要求程序目录对当前用户可写；Android 需在系统设置中允许本应用安装未知应用。',
    '- 稳定性与安全（0.2.0-alpha.4 起）：更新器源地址/重定向/下载上限/跨盘更新与回滚加固；立创图片代理仅位图白名单、流式上限与独立 CSP；团队服务器限流、图片配额、严格 Base64 与磁盘快照感知；同步信封与同步数据边界校验、上传/轮询期间新变化续传、退出团队模式的会话保护；库存备份先校验后替换、演示数据隔离、盘点缺数量不当 0、重复冲正/扫码去重与自然键条目归并、归档有货自动恢复、真实采购成本优先；CSV 公式注入防护、标签打印兼容生产 CSP、纯型号扫码出库；Android 更新地址校验、进度/取消原生能力、E2E 独立 applicationId 与签名口令脱敏；CI/ESLint 与严格未使用检查。',
    '- 性能与体验（0.2.0-alpha.5 起）：Android 下关闭玻璃模糊、整页入场动画与卡片阴影，库存卡片启用内容可见性优化；库存页按视口只挂载卡片或表格，每批 60 条按需加载，筛选或页签变化时立即回到首批；图片缓存逐条校验并限制自动惰性加载，数据刷新合并处理，后台主图同步在页面不可见时暂停并降低 Android 本机同步频率；设置页改为分组枢纽与独立子页，Android 返回键在设置子页按层级回到设置枢纽。',
    '- 0.2.0-rc.1 汇总（0.2.0-alpha.1 起）：立创主图 / 参数 / 价格自动补全与可撤销成本调整、完整文本同步与主图独立资产通道、设备名提交身份；桌面与 Android 应用内自动更新、多渠道测速回退与桌面 OTA；安全、同步与库存一致性修复；Android 性能、库存分批加载与设置页分组导航。',
    '- 0.2.0-rc.2 更新（0.2.0-rc.1 起）：库存改为每页 10 / 20 / 30 / 50 可选的分页显示，默认按类目排序并在搜索、筛选或页签变化时回到第一页；软件更新渠道可选 Alpha / RC / Release，按渠道筛选候选版本并保存在当前设备；更新来源仅保留 GitHub 官方与内置镜像，移除 Gitee 官方仓库来源及相关发行版同步工具。',
    '- 0.2.0-rc.3 修复（0.2.0-rc.2 起）：跨端归并持久化历史物料 ID 与包装去重记录，修复改库位后再同步拆分/增库存、同编号不同型号重复建条、撤销去重入库后旧快照复活、跨库位重复扫码补回已出库库存与历史标签失效；盘点与导入拒绝重复目标、缺数量不按 0 覆盖、显式零发货不入库，并发盘点按绝对目标重放；完整备份校验流水引用并原样保留归档状态、历史归属与移动均价；团队/本机恢复与 Git/团队绑定在写锁内复核会话，断开或切换后旧任务不再上传或写回旧配置，换口令写入成功后不再回滚；后台补全丢弃已改编号的过期资料与价格；GitHub 文件读取校验正文与版本一致；更新渠道切换或检查失败后不再重试旧包，支持读取后续 Releases 分页并提示搜索范围受限；Android 正式构建禁用 Git 基址覆盖；修复库存末页回退后自动跳回旧页并更新用户指南分页说明。',
    '- 0.2.0-rc.4 更新（0.2.0-rc.3 起）：页面切换增加前进/后退方向滑入淡入、侧栏与移动端导航激活反馈；Android 使用更短更轻的页面过渡，系统开启减少动态效果时立即完成。移动端“更多”半屏面板改为从底部滑入、关闭时下滑退出后再卸载，遮罩同步淡入淡出。',
    '- 0.2.0 正式版（0.1.3 起）：汇总 0.2.0 全部 alpha / rc 更新，包含立创资料与价格自动补全、完整文本与主图同步、设备名提交身份、桌面与 Android 应用内自动更新及 OTA、库存与成本一致性修复、安全与同步加固、导入解析与备份恢复修复、库存分页与类目排序、Alpha / RC / Release 更新渠道、页面切换与“更多”半屏面板动画。',
    '- 完整发布说明与已知限制见 GitHub Releases 页面。',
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
