# LanStock 独立软件发布说明

本说明介绍 LanStock 独立软件的安装、运行、签名与从源码构建发布的方法。独立软件与 Web/PWA 共用同一套界面和本地优先引擎：Windows / Linux 桌面端使用 Electron，Android 端使用 Capacitor WebView + 原生 HTTP 桥接；各端可在本地模式通过专用 Git 私有仓库交换 `lanstock-sync.json`（启用端到端加密时使用 AES-256-GCM），也可以连接团队自己的 LanStock 服务器集中保存库存。

当前源码版本为 **0.2.0-alpha.4**（已发布为预发布），是 **预发布版本（pre-release）**，也是 0.2.0 系列的第四个 alpha。本版本是基于 0.2.0-alpha.3 的修复与安全加固版本，不改变安装包格式、同步快照格式或发布渠道，重点修复两份代码审阅报告发现的问题：

- **自动更新**：修正多源测速排序（可用 → 未返回 → 失败）、下载失败后可直接「重试下载」、安装失败按 `error` 字段提示（Android 不再误报“系统安装程序已启动”）；更新源 URL 与发布说明链接增加路径穿越防护和官方仓库域名限制。桌面端增加单包 512 MiB 下载上限、逐跳 HTTPS 主机白名单重定向校验（最多 5 跳）、内置 `7za` 缺失预检、`stderr` 持续排空、实际目录写探针、Windows 跨盘复制回退，以及 Windows / Linux 回滚前清理残缺目标；安装失败原因写入 `updates/last-install-error.log`，下次启动提示一次。Android 原生插件收紧 URL 与重定向校验，新增下载进度事件与取消能力（界面暂无取消按钮），FileProvider 仅暴露 `cache/updates/`。
- **安全与服务端**：立创主图代理仅允许 JPEG / PNG / WebP / GIF / AVIF 位图（拒绝 SVG）、流式 2 MB 上限、逐跳重定向主机校验，响应增加 `Content-Security-Policy: default-src 'none'; sandbox`。团队服务器新增主图配额（默认 10,000 个文件 / 512 MiB，可用 `LANSTOCK_IMAGE_MAX_FILES` / `LANSTOCK_IMAGE_MAX_TOTAL_BYTES` 调整）、严格 Base64 与字节数校验、磁盘快照外部变更感知；API 按来源 IP 分接口限流（lcsc 300 次/分、lcscImage 600 次/分、git 600 次/分、storage 600 次/分，可配置或关闭，`/api/health` 豁免），JSON 请求体默认 1 MB、团队存储与 `git/file/put` 25 MB。Docker 改为多阶段构建、运行时仅含生产依赖、以非 root 用户 `node` 运行并预置 `/data` 属主，健康检查跟随 `PORT`，新增 `.dockerignore`。
- **同步与库存**：加密信封增加 PBKDF2 / SHA-256、迭代次数 100,000–1,000,000、AES-GCM、`tagLength=128`、盐 ≥ 16 字节与 12 字节 IV 校验；同步数据、备份恢复与团队存储增加严格字段 / 时间 / URL 校验与链接清洗。修复退出团队服务器后需刷新才能恢复 Git 同步、Git 上传或团队轮询期间新写入漏传 / 误记为已保存、Web 端跨源 HTTPS 绕过同源检查、GitLab 写入未声明 `encoding=base64`、GitHub 大于 1 MB 文件读取失败等问题。修复两端重复撤销 / 重复扫码导致库存重复回补或入库、同自然键离线新建条目重复、归档后补货仍隐藏、零库存改价被流水重放覆盖、盘点导入缺数量被当作 0、演示数据影响真实库存、合并导入非原子与多标签页并发写；主图缓存改为按需加载 + LRU（默认 128 张 / 64 MB），后台主图与立创补全同时避开 Git 与团队同步，并补充 OAuth 续期与限流退避。
- **构建与移动端**：`.env.android.local` 在正式构建中仅允许 OAuth Client ID 覆盖键；签名口令仅经环境变量传给 `keytool`，`keystore.properties` 权限设为 `0600`；E2E 联调包改用独立 `applicationId` `cn.lanstock.app.e2e`，脚本默认仅操作模拟器（物理机需 `LANSTOCK_E2E_ALLOW_PHYSICAL=1`）；Linux `armv7l` 使用的 Electron 40.10.6 ZIP 使用固化 SHA-256 校验；非 Web 目标不再生成或打包 PWA 产物；移除未使用的 `electron-builder`；新增 ESLint 与 CI（类型检查、Lint、Vitest、Web 构建）。

Android `versionName` 为 `0.2.0-alpha.4`、`versionCode` 为 `9`，仍沿用现有发布签名密钥。已有本地记录、同步仓库与团队服务器库存可原地升级；0.2.0-alpha.2 及更早安装包不含应用内自动更新，升级到 0.2.0-alpha.3 需手动下载完整包安装一次（自 0.2.0-alpha.3 起支持应用内更新）。**本版本已发布为预发布（pre-release）**：标签 `v0.2.0-alpha.4`、GitHub Release（13 个资产）与 Gitee 发行版（11 个附件；2 个超过 100 MB 的 Windows 完整包仅由 GitHub 官方 / 镜像提供）均已完成。详细说明见下方“从源码构建”、[用户指南](USER_GUIDE.md)与[架构说明](ARCHITECTURE.md)。

源码与 GitHub Releases 位于公开仓库 [lantiosity/LanStock](https://github.com/lantiosity/LanStock)，Gitee 镜像仓库为 [ytisoitnal/lanstock](https://gitee.com/ytisoitnal/lanstock)。**0.2.0-alpha.4 已发布为预发布（pre-release）**（标签 `v0.2.0-alpha.4`）：GitHub Release 已上传 11 个产物及 `manifest.json`、`SHA256SUMS.txt`（共 13 个资产）；Gitee 发行版已同步 Linux 3 个完整包、5 个 OTA 增量包、Android APK、`manifest.json` 与 `SHA256SUMS.txt`（共 11 个附件，逐附件 SHA-256 与 GitHub 元数据一致），2 个超过 100 MB 的 Windows 完整包仅由 GitHub 官方 / 镜像提供。**0.2.0-alpha.3 已发布**，其源码包含自 alpha.2 以来的累积更新（设备名作为同步仓库提交身份、Windows / Linux / Android 应用内自动更新与桌面 OTA 增量更新、多渠道测速择优与失败回退、官方 `SHA256SUMS.txt` 补全摘要、桌面高压缩率 7z / tar.xz 完整包、Gitee Release 同步），Gitee 发行版已同步 Linux 完整包、5 个 OTA 增量包、Android APK、`manifest.json` 与 `SHA256SUMS.txt`（2 个 Windows 完整包因超过上限未上传，仍由 GitHub 官方 / 镜像提供）。Gitee 的发行版说明与附件由 `.github/workflows/sync-gitee-release.yml` 或 `pnpm run release:sync-gitee -- --tag vX.Y.Z` 同步（仓库内置自动同步只覆盖代码与标签），需配置 `GITEE_TOKEN`；同步脚本按 100 MiB（104,857,600 字节）为单个附件上限，超过上限的 Windows 完整包（约 110 MiB）会被跳过并在发行版说明中给出 GitHub 下载指引；Linux 完整包约 81–96 MiB、OTA 增量包（约 10 MiB）与 Android APK 可由 Gitee 提供。历史 `v0.2.0-alpha.2` 的 Gitee 发行版仅有 Android APK、`manifest.json` 与 `SHA256SUMS.txt`，其安装包不含自动更新；`v0.2.0-alpha.2` 已发布的 GitHub 标签、Release 与安装包保持原样，历史 `.zip` / `.tar.gz` 资产继续保留供旧版本下载，新版本不再发布旧格式完整包。

## 目录

- [1. 平台与运行时](#1-平台与运行时)
- [2. 安装与启动](#2-安装与启动)
- [3. 多端同步互通](#3-多端同步互通)
- [4. 团队服务器部署（可选）](#4-团队服务器部署可选)
- [5. 从源码构建](#5-从源码构建)
- [6. 发布目录与校验](#6-发布目录与校验)
- [7. 已知限制与注意事项](#7-已知限制与注意事项)
- [8. 相关文档](#8-相关文档)

## 1. 平台与运行时

| 平台 | 架构 | 封装 | 说明 |
| --- | --- | --- | --- |
| Windows 桌面 | x64 / arm64 | Electron 便携 7z | 自带运行时，使用 7-Zip 或支持 7z 的工具解压后运行 `LanStock.exe`（Windows 11 24H2+ 已内置支持） |
| Linux 桌面 | x64 / arm64 / armv7l | Electron 便携 `tar.xz` | 自带运行时，`tar -xJf` 解压后运行 `./LanStock`；armv7l 使用仍提供 32 位 ARM 预编译包的 Electron 40 分支 |
| Android | universal（arm64-v8a / armeabi-v7a / x86 / x86_64） | Capacitor 9 / Android WebView | Android 8.0+，安装通用 APK |
| Web / PWA | 现代浏览器 | Vite 静态资源 + Node/Express 代理 | 需运行 `pnpm start` 或使用 Docker；可启用团队服务器存储 |

- **桌面端**：应用内嵌 Express 代理与静态资源，无需目标机器预装 Node.js。渲染进程关闭 Node 集成，启用 `contextIsolation`、沙箱与 `webSecurity`；外部链接由系统浏览器打开。默认设备名与操作人名称自动读取当前计算机名与系统用户名，可在「设置」中修改。
- **Android 端**：WebView 内直接复用服务端的 Git / OAuth / 立创服务逻辑，通过 Capacitor 原生 HTTP 请求访问上游，不依赖 Node 服务或中心代理。正式构建关闭 WebView 调试并禁止明文 HTTP 流量。默认设备名与操作人名称由原生插件读取系统设备名与用户名（读取不到时回退到通用默认值），可在「设置」中修改。
- **Web/PWA**：与独立软件共用前端代码；生产模式下由 Node 服务托管静态资源并代理外部 API，也提供 Docker 配置。通过本机回环地址访问时自动读取本机计算机名与系统用户名；局域网或远程浏览器无法读取客户端系统账号，回退到浏览器平台名称与“我”。
- **独立软件与团队服务器**：Windows / Linux / Android 独立软件可在「团队服务器」页连接远程团队服务器（Android 正式版仅支持 HTTPS）；Web 版需由团队服务器自身同时提供页面与存储接口。
- **桌面分发格式**：完整包为 Windows `LanStock-<version>-windows-<arch>-portable.7z`（原生 7z，LZMA2 最高档，约 110 MiB）与 Linux `LanStock-<version>-linux-<arch>.tar.xz`（LZMA2，约 95 MiB）；每个桌面架构另生成 `LanStock-<version>-<platform>-<arch>-ota-electron<electronVersion>.tar.xz` OTA 增量包，仅包含 `resources/app` 应用代码，不用于首次安装。历史 `.zip` / `.tar.gz` 资产保留，新版本不再发布旧格式完整包。

## 2. 安装与启动

### 2.1 Windows（x64 / arm64）

1. 确认系统架构：`设置 → 系统 → 关于` 中的“系统类型”；x64 选择 x64 安装包，Windows on ARM 选择 arm64 安装包。
2. 使用 7-Zip 或支持 7z 的解压工具（Windows 11 24H2 及以上已内置 7z 支持）解压 `.7z` 完整包到任意可写目录（保持整个文件夹完整），进入解压目录 `LanStock-win32-<arch>` 双击 `LanStock.exe`。
3. 首次运行可能出现 SmartScreen“Windows 已保护你的电脑”：桌面构建未使用商业代码签名证书，可点击“更多信息 → 仍要运行”，或先核对安装包附带的 SHA-256 校验值。
4. 数据目录为 `%APPDATA%\LanStock`（包含 IndexedDB、缓存与设置）。删除该目录会丢失当前设备上的库存数据，请定期在“数据中心”导出备份。

### 2.2 Linux（x64 / arm64 / armv7l）

```bash
tar -xJf LanStock-<version>-linux-x64.tar.xz      # arm64 或 armv7l 替换为对应文件
cd LanStock-linux-<arch>
./LanStock
```

- 可选桌面集成（当前用户，无需 root）：运行目录内 `./install-desktop.sh`，会把应用复制到 `~/.local/opt/lanstock`，在 `~/.local/bin/lanstock` 建立命令，并写入 `~/.local/share/applications/lanstock.desktop`。
- 系统需要 GTK3、NSS、libasound2 等常见桌面库；适合带图形会话的 Linux 发行版，无图形界面的服务器可继续使用 Web 服务模式。
- 归档保留可执行权限：`LanStock` 与 `install-desktop.sh` 为 `755`，`chrome-sandbox` 记录为 `4755`。若解压工具丢失执行位，可执行 `chmod +x LanStock chrome-sandbox chrome_crashpad_handler install-desktop.sh resources/updater/7za`。
- 若系统禁用非特权用户命名空间并报 `chrome-sandbox` 权限错误：推荐执行 `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`；或在可信本机临时使用 `./LanStock --no-sandbox`。
- 数据目录为 `~/.config/LanStock`。

### 2.3 Android

1. 要求 Android 8.0+（API 26，targetSdk 37）且 Android System WebView 为较新版本；安装包为通用 APK，不区分 CPU 架构。
2. 将 APK 传到手机或平板，允许“安装未知应用”后安装；首次启动会显示 LanStock 启动屏。
3. 摄像头扫码需要授予“相机”权限；也可改用“从图片识别”、USB 扫码枪或粘贴内容、手动录入。应用不申请存储、位置、通讯录或麦克风权限，且 `allowBackup=false`。
4. 数据保存在应用私有 WebView 存储中；清除应用数据或卸载会删除当前设备上的库存与同步令牌，请在“数据中心”导出备份。
5. 正式 APK 使用本地生成的发布密钥自签名，关闭 WebView 调试、禁止明文 HTTP 流量；Android 硬件/手势返回键按页面层级返回：优先关闭打开的详情抽屉、对话框或菜单，入库/出库子页返回对应工作台，其余顶层页面返回工作台首页，首页再返回退出应用（不按浏览器历史回退到任意上一页）。同步页的 GitHub App 安装、OAuth 帮助/授权页、访问令牌创建与仓库等外部链接会直接交给系统浏览器打开，不在应用 WebView 内加载。

**发布签名密钥**：`pnpm run build:android` 首次运行会生成 `android/keystore/lanstock-release.jks` 与 `android/keystore.properties`（两者均被 Git 忽略，不应提交）。生成发布密钥时，随机口令只通过环境变量传给 `keytool`（`-storepass:env` / `-keypass:env`），不会出现在命令行参数或构建日志中；`android/keystore.properties` 在类 Unix 系统上以 `0600` 权限写入（其中仍保存口令供 Gradle 读取，请同样保护）。后续升级 APK 必须使用同一签名密钥，请妥善备份；丢失后无法覆盖安装已发布的同签名应用。`0.2.0-alpha.4` 继续沿用现有签名密钥，`versionCode` 为 `9`。

## 3. 多端同步互通

Windows、Linux、Android 与 Web/PWA 使用同一份同步协议、同一个 `lanstock-sync.json` 文件名与同一仓库格式，可以任意组合：

1. 在任意一台设备打开「多端同步」，选择 GitHub、Gitee 或 GitLab：
   - GitHub / GitLab 可直接授权登录（OAuth 2.0 设备授权，发布构建内置公开的 Client ID，开箱可用，见[用户指南 §7.2](USER_GUIDE.md#72-直接登录授权github--gitlab推荐)），也可填写个人访问令牌；
   - GitHub 使用内置的细粒度权限 GitHub App：首次使用需先安装，仅选择需要同步的仓库；GitLab OAuth 仍使用 `api` scope，范围较宽，需要按项目最小授权时请改用 Fine-grained PAT；
   - Gitee 使用个人访问令牌。
2. 第一台设备创建专用私有仓库（或绑定已有私有仓库），设置至少 8 位的同步口令（开启端到端加密时）。
3. 其他设备在「多端同步」中选择“绑定已有仓库”，填入 `所有者/仓库名` 与完全相同的同步口令，首次同步会拉取已有库存。
4. 之后各端可关闭自动同步离线使用，再点击“立即同步”做双向合并。同步为并集合并，不会传播删除；路由、冲突处理与安全说明见[架构说明 §3](ARCHITECTURE.md#3-同步协议)。

**连接方式差异**：

- **桌面端**：内嵌 Express 服务只监听 `127.0.0.1` 随机端口；界面使用稳定来源 `lanstock://app/`，协议处理器把 `/api/*` 转发给内嵌服务并附加仅存在于主进程内存的随机访问令牌。数据来源稳定，因此 IndexedDB 跨重启持久；关闭窗口即退出，不常驻后台服务。
- **Android 端**：不运行 Node 服务。WebView 内直接复用 `server/git.ts`、`server/oauth.ts`、`server/lcsc.ts` 的服务逻辑，将 `fetch` 换成 Capacitor 原生 HTTP 请求并拦截同源 `/api/*`；立创与 Git 请求由 Android 原生网络栈直接发往上游。手机端直接登录会先显示设备码，不自动拉起浏览器，需复制代码后手动点击「打开授权页面」。
- **Web/PWA**：由运行的 Node 服务托管静态资源并代理同源 `/api/*`；数据保存在浏览器站点存储中。

## 4. 团队服务器部署（可选）

LanStock 的 Web 服务默认仅作为静态托管与 API 代理；配置共享访问令牌后，可同时作为小型团队的集中库存服务器，把库存、流水、单据与设备列表保存在服务器上，成员共享同一套库存。

在服务器环境（`.env` 或 Docker 环境变量）中配置后重启服务：

```bash
LANSTOCK_STORAGE_TOKEN=<足够长的随机共享令牌>   # 必需；留空则团队存储关闭
LANSTOCK_STORAGE_DIR=./data                     # 快照目录，默认 ./data；Docker 中为 /data
LANSTOCK_STORAGE_NAME=团队库存服务器            # 成员连接页显示的服务器名称
LANSTOCK_IMAGE_MAX_FILES=10000                  # images/ 最多资产文件数
LANSTOCK_IMAGE_MAX_TOTAL_BYTES=536870912        # images/ 资产 JSON 总字节上限（512 MiB）
```

- **持久化**：库存快照保存在 `LANSTOCK_STORAGE_DIR/inventory.json`。服务以单进程方式串行写入，使用临时文件 + 原子重命名；读取时按文件大小、`mtime`、`ctime` 与 inode 校验缓存，管理员在外部热恢复或替换快照后无需重启即可生效；一个服务器对应一个团队工作区，请让同一目录只被一个服务进程使用。
- **主图配额**：`images/` 下主图资产默认最多 10,000 个文件、合计 512 MiB（按资产 JSON 的磁盘字节计算，覆盖同一资产只计算增量），可用 `LANSTOCK_IMAGE_MAX_FILES` / `LANSTOCK_IMAGE_MAX_TOTAL_BYTES` 调整；超限返回 413 `STORAGE_QUOTA_EXCEEDED`，客户端会提示管理员清理。写入前校验资产 ID、立创主图地址、位图类型、严格 Base64 与声明的 `bytes` 是否等于实际解码长度。
- **限流与请求体**：服务端默认按来源 IP（`req.ip`，不采信 `X-Forwarded-For`）对 `/api/lcsc/*` 300 次/分、`/api/lcsc/image` 600 次/分、`/api/git/*` 600 次/分、`/api/storage/*` 600 次/分做固定窗口限流，超限返回 429 `RATE_LIMITED` 与 `Retry-After`，`/api/health` 豁免；限流为单进程内存计数，置于反向代理后所有请求共享代理地址。JSON 请求体默认上限 1 MB，`/api/storage/*` 与 `/api/git/file/put` 放宽到 25 MB，超限返回 413 `PAYLOAD_TOO_LARGE`。
- **访问令牌**：`LANSTOCK_STORAGE_TOKEN` 是团队共享密钥，建议使用至少 24 位随机字符；通过 `Authorization: Bearer` 访问团队存储接口。不要把令牌提交到 Git，更换令牌后各成员需要重新连接。
- **安全与备份**：团队服务器不启用端到端加密，服务器管理员可直接读取快照文件；请将服务置于可信内网或 HTTPS 反向代理 / VPN 之后，限制快照目录权限，并定期备份该目录。需要端到端加密或不想维护服务器时，可使用 Git 多端同步（两者互斥）。
- **Docker**：`Dockerfile` 为多阶段构建（构建阶段产出 `dist` / `dist-server`，运行时阶段仅安装生产 `dependencies` 并复制 `node_modules` 与构建产物，不带 Electron、Playwright 等开发依赖，镜像安装阶段使用 `--ignore-scripts`）；容器以镜像内置的非 root 用户 `node`（uid/gid 1000）运行，`/data` 已预先创建并归属 `node`。`docker-compose.yml` 会把 `LANSTOCK_STORAGE_TOKEN`、`LANSTOCK_STORAGE_NAME` 与主图配额变量传入容器，使用命名卷 `lanstock-data:/data` 持久化；如改用宿主机目录挂载（如 `./data:/data`），请先在宿主机执行 `chown -R 1000:1000 ./data`，否则服务无法写入。`HEALTHCHECK` 读取运行时 `PORT` 请求 `/api/health`，自定义端口时不会误判；`.dockerignore` 排除 `.env*`、密钥、本地数据与构建产物。在 `.env` 中设置 `LANSTOCK_STORAGE_TOKEN` 后执行 `docker compose up -d --build`。
- **客户端连接**：成员在独立软件的「团队服务器」页填写团队服务器根地址与访问令牌（Android 仅支持 HTTPS）；Web 成员直接打开团队服务器地址，在同一页面确认当前站点地址并输入令牌。首次连接会把当前设备已有的库存与服务器快照合并；之后修改自动保存，本地数据被清除后重新连接即可恢复。

完整操作步骤见[用户指南 §8](USER_GUIDE.md#8-团队服务器团队集中存储)，协议、接口与安全边界见[架构说明 §3.8](ARCHITECTURE.md#38-团队服务器存储)。

## 5. 从源码构建

### 5.1 工具链

- **Node.js**：Web 服务与构建需要 Node.js 22+；Android 构建使用 Capacitor 9 CLI，需要 Node.js 24+；CI 使用 Node.js 24。
- **pnpm**：10+（仓库包含 pnpm 生成的 `pnpm-workspace.yaml`；CI 与 Docker 构建固定使用 pnpm 12.31.0）。
- **桌面打包**：使用 `@electron/packager`，无额外原生编译工具；构建 devDependency `7zip-bin` 提供 `7za`（用于生成高压缩率的 7z / tar.xz 归档，并将 `7za(.exe)` 作为本机解压组件随桌面应用附带于 `resources/updater/`，供更新器解压更新包，仅用于本机解压、不联网）。随包附带相应第三方许可说明 `resources/updater/7zip-LICENSE.txt`（7za 本体）与 `resources/updater/7zip-bin-LICENSE.txt`（`7zip-bin` 包装层），7za 本体许可为 LGPL-2.1+（含 unRAR 限制），包装层为 MIT，具体以随包文本为准。打包脚本从镜像下载 Electron ZIP（默认 npmmirror，可用 `ELECTRON_MIRROR` 覆盖），不依赖本机已安装 Electron；Linux `armv7l` 使用的 Electron 40.10.6 ZIP 使用固化在构建脚本中的 SHA-256 校验，不信任镜像提供的校验清单，其他 Electron 版本从 GitHub 官方 Releases 的 `SHASUMS256.txt` 获取摘要。`electron-builder` 已从依赖中移除。
- **Android**：JDK 25、Android SDK Platform 37、Build-Tools 37.0.0、Gradle Wrapper（首次构建时自动下载，需要访问 Google Maven / Maven Central）。
- 如需运行 `pnpm run desktop:dev`，在新的开发机上首次执行前先运行一次 `pnpm run electron:install`（Electron 45 不再通过 postinstall 自动下载本地开发用可执行文件）。

### 5.2 命令

```powershell
pnpm install

# 代码检查与测试（CI 同样执行）
pnpm run typecheck
pnpm run lint
pnpm test

# 可选：仅运行 pnpm run desktop:dev 前需要本地 Electron 可执行文件
pnpm run electron:install

# 桌面全部 5 个架构（首次约需下载 5 个 Electron ZIP，默认缓存于 cache/electron；输出 7z/tar.xz 完整包与 OTA 增量包）
pnpm run build:desktop

# 只构建指定目标
node scripts/build-desktop.mjs --platform windows --arch arm64 --skip-build
node scripts/build-desktop.mjs --platform linux --arch armv7l --skip-build

# Android 正式签名包（首次会自动生成发布密钥并写入 android/keystore*）
pnpm run build:android

# 校验发布产物并整理发布目录与索引
pnpm run verify:release
pnpm run release:organize
```

- **构建输出**：桌面与 Android 产物分别写入 `release/<version>/desktop/` 与 `release/<version>/android/`；桌面产物包括 Windows `.7z`、Linux `.tar.xz` 完整包，以及按架构生成的 OTA 增量包 `LanStock-<version>-<platform>-<arch>-ota-electron<electronVersion>.tar.xz`。同时生成 `release/<version>/manifest.json`、`SHA256SUMS.txt`、`README.md` 以及顶层 `release/README.md`、`release/LATEST`。`release/`、`cache/`、`build/` 与 `android/app/build/` 为本地生成目录，不纳入 Git。`0.2.0-alpha.4` 不改变上述产物格式、文件名或 `manifest.json` 字段，也没有新增或调整发布渠道。
- **Electron 版本**：Windows x64 / arm64 与 Linux x64 / arm64 使用 Electron 45.8.2；Linux armv7l 使用 Electron 40.10.6（可用 `LANSTOCK_ARMHF_ELECTRON_VERSION` 覆盖，但需确认目标版本存在 armv7l 资产）。OTA 包文件名携带对应 Electron 版本（`ota-electron45.8.2` / `ota-electron40.10.6`），客户端仅在自身运行时版本匹配时优先选用，否则回退下载完整包。
- **索引维护**：每次登记产物时，发布脚本会自动重写版本说明、校验汇总和顶层索引；`pnpm run release:organize` 可在不重新构建的情况下校验清单与文件一致性并重新生成索引；`pnpm run verify:release` 进一步校验 SHA-256、大小、完整包的 PE/ELF 架构与 Linux 权限位、随包 `7za` 与许可文件、新归档格式（7z / tar.xz）与 OTA 内容（仅应用代码、版本一致）、APK 正式配置与桥接路由完整性。
- **Lint 与 CI**：`pnpm run lint` 使用 ESLint 10（flat config，`eslint.config.mjs`），启用 React Hooks 规则与一批高价值正确性规则；CI 工作流 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 在 `push` / `pull_request` 时以 Node.js 24、pnpm 12.31.0 运行 `pnpm run typecheck`、`pnpm run lint`、`pnpm test` 与 `pnpm run build`（Web）。CI 不运行 Playwright E2E、Android Gradle 构建、Docker 镜像构建与跨端演练，这些需在本地或专用环境执行。
- **Android 构建配置**：正式构建（`pnpm run build:android`）会检查 `.env.android.local`，仅允许 `VITE_GITHUB_OAUTH_CLIENT_ID` / `VITE_GITLAB_OAUTH_CLIENT_ID` 两个覆盖键；出现联调用的 `VITE_GIT_API_BASE_*` 等其他键时拒绝构建。需要临时覆盖上游地址时请使用 `pnpm run build:android:e2e`。正式构建还会断言未开启 WebView 调试与明文流量，并校验生成 APK 的 `applicationId` 为 `cn.lanstock.app`。

### 5.3 Gitee 发行版同步

Gitee 仓库中的「从 GitHub 自动同步」只同步代码与标签，不会同步 GitHub Release 的说明与附件；发行版需要单独同步。发布新版本（tag 已在 Gitee 同步后）可任选以下方式：

1. **GitHub Actions 自动同步**：在 GitHub 仓库 Settings → Secrets and variables → Actions 添加 `GITEE_TOKEN`（Gitee 私人令牌，需有仓库 / 发行版读写权限）。之后每次发布 GitHub Release 会触发 [`.github/workflows/sync-gitee-release.yml`](../.github/workflows/sync-gitee-release.yml)，创建或更新 Gitee 同名发行版、写入发布说明，并上传 `SHA256SUMS.txt`、`manifest.json`、Android APK、OTA 增量包与 Linux 完整包等不超过脚本 100 MiB 阈值的资产；Windows 完整包（约 110 MiB）超过上限会自动跳过，并在发行版说明中指向 GitHub Releases / 镜像。未配置 Secret 时工作流会跳过并输出提示。也可在 Actions 页手动运行 `Sync release to Gitee` 并填写标签。
2. **本地手动同步**：

```powershell
# 先确认 Gitee 已同步对应 tag，并已在 release/<version>/ 生成发布产物（以实际版本号替换 vX.Y.Z）
pnpm run release:sync-gitee -- --tag vX.Y.Z --dry-run
pnpm run release:sync-gitee -- --tag vX.Y.Z
```

脚本使用 `GITEE_TOKEN` 环境变量；未设置时读取本机 `git credential` 中 `gitee.com` 的登录令牌，不打印、不写入令牌。脚本会读取 GitHub Release 的标题 / 说明，创建或更新 Gitee 发行版，并上传 `SHA256SUMS.txt`、`manifest.json`、Android APK、OTA 增量包与 Linux 完整包等 ≤100 MiB（脚本阈值 104,857,600 字节）的资产；Windows 完整包约 110 MiB 超过阈值（平台单附件 100 MB、仓库附件总量 1 GB 限制），会自动跳过并在 Gitee 发行版说明中补充 GitHub Releases 下载指引。**校验与幂等策略**：GitHub API 可用时，资产大小与 SHA-256 只以 GitHub 元数据（`asset.size` / `asset.digest`）为准，缺少 `digest` 时仅从 GitHub 官方 `SHA256SUMS.txt` 补全；本地同名文件只作为候选来源，必须通过大小与 SHA-256 校验才会被上传，否则从 GitHub 重新下载并校验（下载或校验失败即报错，不上传未知内容）。GitHub API 不可用时回退到本地 `manifest.json` / `SHA256SUMS.txt` 作为校验基准，缺少可信校验值的文件会被拒绝。Gitee 已有同名附件时先比较大小与摘要，大小相同但摘要未知时流式下载并计算 SHA-256，内容一致才跳过，不一致则删除旧附件后重新上传；下载缓存写入操作系统临时目录并在结束时清理，不再写入 `release/<version>/gitee-assets/`。附件上传使用原生 HTTPS 流式 multipart 并显式发送 `Content-Length`，单附件总超时 2 小时、连接空闲超时 10 分钟（GitHub 托管 runner 到 Gitee 的大文件上传可能持续较久）；默认同时上传 4 个附件，可用环境变量 `GITEE_UPLOAD_CONCURRENCY`（1–6）调整；上传出错时先查询 Gitee 附件列表确认是否已落盘，再最多重试 3 次，并输出分阶段进度与底层网络错误原因。LanStock 桌面端会自动从可用来源（Gitee 上的 Linux 完整包 / OTA，或 GitHub 官方与镜像上的完整包 / OTA）选择下载，Android 端可直接使用 Gitee 来源；历史 `v0.2.0-alpha.2` 的 Gitee 发行版仅包含 APK、`manifest.json` 与 `SHA256SUMS.txt`，`v0.2.0-alpha.3` 的 Gitee 发行版已同步 Linux 完整包与 5 个 OTA 增量包。Gitee 发行版 API 的附件目前不带 `digest` / `size`，客户端的做法是从两端官方 Release 合并 GitHub 的摘要与大小，或在仅 Gitee 可用时读取 Gitee 发行版中的 `SHA256SUMS.txt`；因此同步时**不要删除 `SHA256SUMS.txt`**。

### 5.4 联调测试包与跨端自动化

```powershell
# 1. 构建仅用于自动化的 Android 测试 APK 到 build/android-e2e/lanstock-e2e-debug.apk
pnpm run build:android:e2e

# 2. 启动一个 Android 模拟器（示例 AVD 名 LanStock_Test，请按本机实际 AVD 替换）
emulator -avd LanStock_Test -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect

# 3. 运行双端同步演练（脚本启动本地模拟 GitHub 上游、安装测试 APK、使用 adb reverse 与 CDP）
pnpm run test:cross-device
```

`build:android:e2e` 生成 `applicationId` 为 `cn.lanstock.app.e2e` 的独立测试 APK（Gradle 属性 `-PlanstockE2e=true`），与正式包 `cn.lanstock.app` 隔离。构建时临时改动 `capacitor.config.json`（开启 WebView 调试）、`AndroidManifest.xml`（允许明文流量以访问 `adb reverse` 的 `http://127.0.0.1:19555`）并写入 `.env.android.local`（仅把 GitHub API 基址指向本机模拟服务），构建完成后恢复三处文件；若原先存在 `.env.android.local`（例如配置了 OAuth Client ID），会恢复原内容。构建脚本用 `aapt2` 校验 APK 的 `applicationId`（找不到工具时打印警告并跳过校验）。测试 APK **不得分发**，也不会写入 `release/`。`test:cross-device` 只对 `cn.lanstock.app.e2e` 执行安装、`pm clear` 与启动：安装前校验 APK 包名，安装后确认目标包存在才会清理；默认拒绝在非模拟器上运行，确需物理机时显式设置 `LANSTOCK_E2E_ALLOW_PHYSICAL=1`。演练脚本依赖 Playwright（`@playwright/test`）与本机 Chrome/Electron，并需要可用的 `adb`（来自 `ANDROID_HOME/platform-tools` 或 PATH，可用 `ADB_PATH` 覆盖路径）。

## 6. 发布目录与校验

发布目录按版本归档；每个版本包含平台产物、机器可读清单、校验值汇总与安装说明：

```text
release/
├─ README.md                 版本索引（发布脚本生成）
├─ LATEST                    最新版本号（发布脚本生成）
└─ <version>/
   ├─ README.md              该版本的安装说明与校验命令（发布脚本生成）
   ├─ manifest.json          产物清单（平台、架构、运行时、大小、SHA-256）
   ├─ SHA256SUMS.txt         校验值汇总（sha256sum -c 格式）
   ├─ desktop/               Windows / Linux 桌面产物（7z / tar.xz 完整包与 OTA 增量包）
   └─ android/               Android 通用 APK
```

在某个版本的发布目录内校验文件。当前版本桌面完整包为 `LanStock-<version>-windows-<arch>-portable.7z` 与 `LanStock-<version>-linux-<arch>.tar.xz`，OTA 增量包为 `LanStock-<version>-<platform>-<arch>-ota-electron<electronVersion>.tar.xz`；旧版本目录中的 `.zip` / `.tar.gz` 保留，校验方式相同。`SHA256SUMS.txt` 覆盖版本目录内登记的全部产物（含完整包、OTA 与 APK）：

```bash
# Linux / macOS：校验 SHA256SUMS.txt 中列出的全部文件
sha256sum -c SHA256SUMS.txt
```

```powershell
# Windows PowerShell：单个完整包示例
Get-FileHash .\desktop\LanStock-<version>-windows-x64-portable.7z -Algorithm SHA256

# OTA 增量包示例（Linux x64）
Get-FileHash .\desktop\LanStock-<version>-linux-x64-ota-electron45.8.2.tar.xz -Algorithm SHA256
```

版本说明、产物列表与校验值由发布脚本根据 `manifest.json` 生成；下载或分发前请以对应版本目录中的 `README.md` 与 `SHA256SUMS.txt` 为准。手动解压 `.7z` 需 7-Zip 或支持 7z 的解压工具（Windows 11 24H2+ 已内置），`.tar.xz` 可用 `tar -xJf`。

## 7. 已知限制与注意事项

- **平台范围**：提供 Windows、Linux、Android 独立软件与 Web/PWA，不提供 macOS / iOS 应用。Linux 桌面需要常见图形库，并按第 2.2 节处理执行位与 `chrome-sandbox` 权限；Android 最低版本为 8.0。
- **设备差异**：Android 上的摄像头对焦、文件保存、打印以及不同厂商 WebView 的表现可能随设备与系统版本不同；没有可用摄像头时可通过图片识别、粘贴二维码内容或手动录入完成操作，数据可通过“数据中心”导出备份。
- **签名与更新**：桌面构建未使用商业代码签名证书，Windows 可能显示 SmartScreen 提示；Android APK 使用本地自签名发布密钥，未上架应用商店。当前源码（0.2.0-alpha.4，已发布为预发布）已内置多渠道自动更新：并行读取公开仓库 `lantiosity/LanStock`（GitHub）与 `ytisoitnal/lanstock`（Gitee）的官方 Releases，合并两端下载来源，对 Gitee、GitHub 官方与 GitHub 镜像测速择优（可用 → 未返回 → 失败）、失败自动回退；更新源与发布说明链接仅接受白名单 HTTPS 地址（GitHub / Gitee 官方仓库路径与官方 CDN、内置镜像主机），并拒绝路径穿越与编码绕过。下载后校验 SHA-256 与包内版本，安装前再次确认；下载失败后可在设置页直接「重试下载」，安装失败按 `error` 字段显示错误，不再误报成功。桌面端单个更新包下载上限 512 MiB，重定向逐跳校验（最多 5 跳）；下载前预检内置 `7za`，解压时持续排空 `stderr`，安装前用临时文件写删探针确认目标目录可写；Windows 完整包在暂存目录与程序目录跨盘时回退为复制，Windows / Linux 回滚前先清理残缺目标目录；安装失败原因写入 `updates/last-install-error.log`，下次启动提示一次。桌面通过用户数据目录中的自替换脚本重启完成更新（要求程序目录对当前用户可写），Android 通过系统安装程序更新（需允许本应用安装未知应用），不会静默安装；Android 原生插件逐跳校验重定向（最多 6 次）、限制 150 MB、按 150 ms 节流上报进度并支持 `cancelDownload`（**当前界面尚无取消按钮**）。桌面完整包为 `.7z` / `.tar.xz`：手动解压 Windows `.7z` 需要 7-Zip 或支持 7z 的解压工具（Windows 11 24H2+ 已内置），Linux 使用 `tar -xJf`；应用内自动更新使用随包附带的 `7za` 等本机解压组件（不联网）。桌面端仅在客户端 Electron 版本匹配时优先使用 OTA 增量包（约 10 MiB，仅更新 `resources/app` 应用代码，不更新 README、桌面快捷脚本等运行时外文件），版本不匹配时自动回退下载完整包；OTA 不用于首次安装。Gitee 单附件上限 100 MB（同步脚本按 100 MiB 阈值）：Windows 完整包约 110 MiB 超过上限，由 GitHub 官方 / 镜像提供；Linux 完整包（约 81–96 MiB）、OTA 增量包与 Android APK 小于阈值，可由 Gitee 提供（0.2.0-alpha.3 已同步）。Gitee 仓库自动同步不包含 Release 附件，新版本发布后请按第 5.3 节同步（需 `GITEE_TOKEN`）；历史 `v0.2.0-alpha.2` 的 Gitee 发行版仅含 APK、清单与校验文件；`0.2.0-alpha.4` 尚未发布，也未向 Gitee 上传任何资产。0.2.0-alpha.2 及更早安装包不含应用内自动更新，升级到 0.2.0-alpha.3 需手动下载完整包安装一次（自 0.2.0-alpha.3 起支持应用内更新）。升级 Android 时必须使用同一签名密钥（本版本沿用现有密钥，`versionName` 为 `0.2.0-alpha.4`，`versionCode` 为 `9`）；请勿提交或丢失 `android/keystore/` 与 `android/keystore.properties`。
- **Git 平台与 OAuth**：企业自建 GitLab、Gitee 企业版暂不支持。OAuth 直接登录仅支持 GitHub 与 GitLab（GitLab 需 17.1+）。发布构建内置公开的 GitHub App / GitLab Client ID，不需要 Client Secret，前端不展示内置值并保留自定义入口；GitHub App 只申请 Contents 读写、Repository creation 读写与 Metadata 只读，仅能访问安装时授权的仓库（新建仓库按 GitHub 规则纳入），过期访问令牌在同步前自动续期；GitLab 的 OAuth `api` 权限覆盖账号可见项目，无法按单个项目收窄，建议仅用于个人或受信账号，或改用按项目授权的 Fine-grained PAT。刷新令牌过期/被撤销或 GitLab 令牌失效后需重新授权。Gitee 使用个人访问令牌。
- **同步与备份**：同步仓库必须是专用私有仓库，公开仓库会被拒绝绑定；同步采用并集合并，不会传播删除。本地模式下数据只保存在各端本地，卸载应用、清除应用数据或删除桌面用户数据目录会丢失本地数据；完整备份不包含同步令牌与同步口令。团队服务器模式下本地清除不影响服务器副本，但服务器快照目录需由管理员备份。
- **团队服务器**：需要自行部署与维护 LanStock 服务及 `LANSTOCK_STORAGE_TOKEN`；库存以 JSON 明文保存在服务器快照目录中，不提供端到端加密，安全边界依赖 HTTPS / VPN、访问令牌与服务器磁盘权限。主图资产默认限制 10,000 个文件 / 512 MiB（`LANSTOCK_IMAGE_MAX_FILES` / `LANSTOCK_IMAGE_MAX_TOTAL_BYTES` 可调）；API 默认按来源 IP 分桶限流（lcsc 300 次/分、立创图片 600 次/分、Git 600 次/分、团队存储 600 次/分，超限 429 + `Retry-After`，`/api/health` 豁免），JSON 请求体默认上限 1 MB、团队存储与 `git/file/put` 为 25 MB；限流为单进程内存计数，多实例部署需自行在上层处理。Docker 运行时以非 root 用户 `node`（uid/gid 1000）运行，compose 使用命名卷 `lanstock-data:/data`；改用宿主机目录挂载时需先 `chown -R 1000:1000`。团队模式与 Git 多端同步互斥，并会禁用本地清空、恢复备份与演示数据；本地数据清除后重新连接服务器即可恢复库存，服务器快照目录由管理员备份。
- **立创数据**：搜索与商品详情来自公开页面 / 接口，不是官方开放平台 API，可能调整、限流或变更字段；价格、库存与参数仅供参考，请以立创官方页面为准。
- **已验证事项（本轮）**：GitHub Actions 的 Linux CI 已通过类型检查、Lint、全量单元测试与 Web 构建；Windows 本机全量单元测试与 Playwright E2E 通过；Windows Electron ↔ Android 16（API 36，x86_64）模拟器的跨端加密同步演练通过（`CROSS_DEVICE_SYNC_PASS`）；正式签名 APK 已在同款模拟器验证安装、冷启动与关于页显示 `v0.2.0-alpha.4`。
- **未验证事项（本轮）**：Docker 多阶段镜像未在本环境实际执行 `docker compose build` / 运行验证；Android 真机安装、应用内更新与打印流程未在物理设备上验证（联调脚本默认仅面向模拟器的 E2E 包）；GitHub 大于 1 MB 文件的 raw 回退与 GitLab `encoding=base64` 写入由单元测试与模拟往返覆盖，尚未针对真实大文件仓库 / 真实 GitLab 实例做端到端同步验证。首次在目标环境使用这些路径前，请先完成对应验证。

## 8. 相关文档

- [文档中心](README.md) — 阅读路径、文档清单、截图索引与术语表
- [项目 README](../README.md) — 项目概览、快速开始、环境变量与文档导航
- [用户指南](USER_GUIDE.md) — 从入库到多端同步与团队服务器的完整操作、常见问题
- [架构与同步协议](ARCHITECTURE.md) — 实现、协议、API 与安全模型
