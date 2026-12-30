# LanStock · 多端同步元器件库存管理软件

> 把每一颗元件，放在看得见的地方。

LanStock 是一套**本地优先、多端同步**的电子元器件库存工作台。它把「立创 / 嘉立创订单导入、包装二维码扫码、立创商城选料、手动录入」四种入库方式，「手动、扫码、BOM 配料、批量」四种出库方式，以及多格式导入导出、可追溯的流水与审计、基于 Git 私有仓库的端到端加密同步与团队服务器集中存储，整合进同一套软件，并提供 **Web/PWA** 与 **Windows、Linux、Android 独立软件**。

- **本地优先**：默认模式下库存、流水、单据保存在当前设备本地，不经过中心数据库；由你掌控备份与同步仓库。
- **团队服务器模式**：可将库存集中保存在自定义 LanStock 服务器，团队成员共享同一套库存；本地仅作缓存，清除本地数据后重新连接即可恢复。
- **多端同步**：使用 GitHub、Gitee 或 GitLab 的专用私有仓库交换 AES-256-GCM 加密快照；GitHub / GitLab 支持 OAuth 2.0 设备授权直接登录。全部物料文本（规格参数、库存成本 / 估值、备注、主图地址、图标偏好等）立即同步；立创主图图片在空闲时缓存到本机，并通过独立图片资产文件在设备间同步，不阻塞文本同步。
- **独立软件**：桌面端为 Electron 应用（内嵌本地代理 + 稳定 `lanstock://app` 数据源）；Android 端为 Capacitor 应用（原生 HTTP 桥接，不依赖 Node 服务）。
- **自动更新**：并行读取 [GitHub 公开仓库 lantiosity/LanStock](https://github.com/lantiosity/LanStock) 与 [Gitee 镜像仓库 ytisoitnal/lanstock](https://gitee.com/ytisoitnal/lanstock) 的发行版，下载前对 Gitee、GitHub 官方与 GitHub 镜像测速并优先使用最快来源（可用 → 未返回 → 失败），失败或校验不通过时自动切换；Windows / Linux 桌面版与 Android 应用启动时自动检查更新、后台下载并校验 SHA-256，安装前由用户确认（桌面重启替换程序，Android 打开系统安装程序）。更新源、发布说明链接与重定向仅允许白名单 HTTPS 地址，并限制下载体积（桌面 512 MiB、Android 150 MB）；下载失败可在设置页直接「重试下载」，安装失败会显示错误，桌面下次启动时会提示上次失败原因。桌面端在客户端 Electron 版本与 OTA 增量包匹配时优先下载仅含 `resources/app` 的 OTA 包（约 10 MiB），不匹配时自动回退下载完整包；完整包采用高压缩率的 `.7z`（Windows）/ `.tar.xz`（Linux），Windows 端自动更新使用内置解压组件，手动解压需 7-Zip 或支持 7z 的工具。Web/PWA 随部署服务器更新。
- **面向硬件工作流**：原生解析立创小包标签，支持 BOM 缺料分析、跨批次 FIFO 分配与可撤销冲正。
- **开箱即用**：内置可一键载入 / 清除的演示工作区，桌面、移动端与浏览器均有响应式界面。
- **自动身份**：首次启动默认设备名自动获取当前设备名、默认操作人自动获取当前系统用户名，可在「设置」中修改；远程浏览器无法读取系统账号时回退为平台名称与「我」。

## 目录

- [快速开始](#快速开始)
- [核心能力](#核心能力)
- [界面预览](#界面预览)
- [独立软件](#独立软件)
- [团队服务器存储](#团队服务器存储)
- [Git 多端同步与直接登录授权](#git-多端同步与直接登录授权)
- [从源码构建与发布](#从源码构建与发布)
- [测试与验证](#测试与验证)
- [文档导航](#文档导航)
- [已知限制与注意事项](#已知限制与注意事项)

## 快速开始

### 环境要求

- **Node.js 22 或更高版本**（Web 服务与构建；Android 构建使用 Capacitor 9 CLI，需 **Node.js 24+**；CI 使用 Node.js 24）。
- **pnpm 10+**（仓库包含 pnpm 生成的 `pnpm-workspace.yaml`；CI 与 Docker 构建固定使用 pnpm 12.31.0）。
- Web/PWA 推荐最新版 Chrome / Edge；Safari（iOS 16.4+）与 Firefox 可使用基础功能。
- 独立软件不需要目标机器预装 Node.js；从源码构建桌面端或 Android 包的工具链见[发布说明](docs/RELEASE.md)。

### 启动

```powershell
# 1. 安装依赖
pnpm install

# 2. 构建并启动生产版本（前端静态资源 + 本地 API 代理，端口 8787）
pnpm run build
pnpm start

# 3. 浏览器打开
# http://localhost:8787
```

Windows 用户也可以双击 `start-lanstock.bat`，或在 PowerShell 中运行 `.\start-lanstock.ps1`。快捷脚本首次运行会自动安装依赖并构建，随后打开 <http://localhost:8787>。首次使用建议先在空工作台载入演示数据，或直接阅读[用户指南](docs/USER_GUIDE.md)。

### 开发模式

```powershell
pnpm run dev
# 前端：http://localhost:5173（/api 代理到 8787）
# API ：http://localhost:8787
```

### 环境变量

服务端不需要任何密钥，仅负责静态托管与外部 API 代理。复制 `.env.example` 为 `.env` 可按需修改；`pnpm start`、开发模式 API、Vite 的 `/api` 代理与快捷启动脚本都会读取它，命令行中已设置的环境变量优先：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 服务监听端口 |
| `HOST` | `0.0.0.0` | 监听地址；设为 `127.0.0.1` 可仅允许本机访问 |
| `LANSTOCK_GITHUB_OAUTH_CLIENT_ID` | 内置公开 Client ID | 可选覆盖。自有 GitHub App 的公开 Client ID（需启用 Device Flow 并配置细粒度仓库权限）；留空使用内置默认，无需 Client Secret |
| `LANSTOCK_GITLAB_OAUTH_CLIENT_ID` | 内置公开 Application ID | 可选覆盖。自有 GitLab OAuth Application 的公开 Application ID（GitLab 17.1+、允许 `api` scope）；留空使用内置默认，无需 Client Secret |
| `LANSTOCK_STORAGE_TOKEN` | 空（未启用） | 启用团队服务器存储所需的共享访问令牌；请使用足够长的随机值，不要提交到仓库 |
| `LANSTOCK_STORAGE_DIR` | `./data` | 团队库存快照目录（Docker 中为 `/data`，`inventory.json` 保存在其中） |
| `LANSTOCK_STORAGE_NAME` | `团队库存服务器` | 成员在「团队服务器」页看到的服务器名称 |
| `LANSTOCK_IMAGE_MAX_FILES` | `10000` | 团队服务器 `images/` 主图资产文件数上限 |
| `LANSTOCK_IMAGE_MAX_TOTAL_BYTES` | `536870912`（512 MiB） | 团队服务器 `images/` 主图资产 JSON 合计字节上限 |

- **Android 构建的 OAuth Client ID**：发布构建默认内置；仅在需要使用自有应用时，才在 `.env.android.local`（已被忽略，不提交）中设置 `VITE_GITHUB_OAUTH_CLIENT_ID` / `VITE_GITLAB_OAUTH_CLIENT_ID` 覆盖。正式构建（`pnpm run build:android`）只允许这两个覆盖键，出现联调上游地址等其他键会拒绝构建；联调测试由 `pnpm run build:android:e2e` 临时写入并在结束后恢复原文件。`.env.android.local` 是构建者配置，不是普通用户需要设置的项。
- **设备本机自定义**：同步页始终保留「自定义 OAuth Client ID（可选）」入口，不会显示内置 Client ID；填写后仅保存在当前设备本地，优先级为部署 / 构建级配置 > 设备自定义 > 内置默认。
- Client ID 是公开信息而不是密钥；**不要**把 Client Secret 写入项目或提交到仓库。详细配置、授权与最小权限说明见[用户指南 §7](docs/USER_GUIDE.md#7-多端同步操作)与[架构说明](docs/ARCHITECTURE.md#3-同步协议)。
- 团队服务器存储的环境变量、部署方式与成员连接步骤见[团队服务器存储](#团队服务器存储)。

### 可选：Docker 部署

```bash
docker compose up -d --build
# 访问 http://localhost:8787
```

> 默认情况下 Web 版库存保存在浏览器本地 IndexedDB。配置 `LANSTOCK_STORAGE_TOKEN` 后，可在「团队服务器」页启用团队服务器存储；[docker-compose.yml](docker-compose.yml) 把存储目录指向 `/data` 并使用命名卷 `lanstock-data:/data` 持久化。跨网络访问建议置于 HTTPS 反向代理之后。

> **Docker 镜像说明**：`Dockerfile` 采用多阶段构建，运行时只包含生产依赖，并以镜像内置的非 root 用户 `node`（uid/gid 1000）运行；`/data` 已在镜像中归属 `node`。[docker-compose.yml](docker-compose.yml) 使用命名卷 `lanstock-data:/data` 持久化数据，若改为宿主机目录挂载（如 `./data:/data`），请先在宿主机执行 `chown -R 1000:1000 ./data`。健康检查会读取运行时 `PORT`（默认 8787）请求 `/api/health`，自定义端口不会误判。镜像实际构建与运行尚未在本轮验证，首次部署请先执行 `docker compose up -d --build` 并核对健康检查。

## 核心能力

| 模块 | 能力 |
| --- | --- |
| 工作台 | 库存健康度、估值与分类构成、14 天出入库节奏、需补货清单、最近动态、今日入库 / 出库与低库存提醒 |
| 库存管理 | 按物料 × 库位 × 批次管理；分类标签采用立创商城原始类目；含立创编号的物料默认以立创主图作为图标，可手动切换为内置类目图标（偏好随同步保留）；关键词 / 状态 / 分类 / 库位筛选与排序；桌面表格与移动端卡片；详情抽屉、参数与规格书链接；安全库存、MOQ、移动加权成本、盘点、归档恢复与标签打印；工具栏「补全立创信息」与空闲后台任务自动补齐缺失的主图 / 参数 / 类目 / 品牌 / 封装 / 描述 / 链接，仅对零单价条目按库存数量补全立创阶梯价，已有非 0 单价不导入、不覆盖；带进度、取消、跳过剩余价格与可撤销的成本调整流水 |
| 入库 | ① 立创 / 嘉立创订单文件或粘贴文本导入（自动识别列、优先发货数量、防重复，确认时自动补全立创主图、参数与资料）② 包装二维码扫码（摄像头 / 图片 / 扫码枪 / 粘贴，`pdi` 去重，自动补全；同一包装跨设备重复扫描在同步合并后也只保留一条有效入库）③ 立创商城在线搜索（阶梯价、库存、参数，一键入库并保存主图与参数）④ 手动录入（可按 C 编号带出资料，提交时自动补全） |
| 出库 | ① 手动出库（含比例快捷填数）② 扫码出库（LanStock 标签直达、立创包装码找库存、纯型号兜底匹配、多批次候选）③ BOM 配料（缺料分析、FIFO 分配、手动改选、允许部分出库）④ 批量出库（CSV / Excel / 粘贴） |
| 流水与数据中心 | 单据级时间线、筛选与明细（含零数量「调价」成本调整流水，可撤销恢复原均价）；撤销以冲正单表达，原单保留，冲正 ID 确定性派生避免重复撤销重复回补；CSV / Excel / JSON 导入导出、列映射、多表库存备份与衍生格式导入（自动补全立创主图、参数与类目；导入先保存库存，可选仅为零单价条目在后台队列补全立创阶梯价，切换页面或刷新不丢已保存库存；快速 query/product 价格接口异常时回退限流搜索接口；导入行或匹配到的现有库存条目已有非 0 单价时不导入、不覆盖；盘点覆盖模式缺少数量的行报错并跳过，不会按 0 清空；合并导入在单事务内完成）；CSV 导出对以 `= + - @` 等开头的文本前置 `'` 防公式注入；完整备份恢复前完整校验字段、时间与链接，非法备份不会替换现有数据；模板下载 |
| 多端同步 | GitHub / GitLab OAuth 2.0 设备授权直接登录或手动访问令牌；Gitee 访问令牌；专用私有仓库；拒绝公开仓库；端到端加密（默认，信封算法 / 迭代次数 / 盐与 IV 均校验）或明文；全部文本字段（参数、成本 / 库存价值、主图地址、图标偏好等）随库存立即同步；立创主图空闲时下载缓存（内存按需加载 + LRU），并通过 `lanstock-images/` 独立资产文件跨设备同步（Git 模式每张至少间隔 1.5 秒，遇 401/403/429 暂停退避）；提交身份使用当前设备名（GitHub / Gitee 同时设置作者与提交者，GitLab 设置作者），邮箱由设备 ID 派生；GitLab 写入声明 `encoding=base64`、GitHub 大于 1 MB 文件自动 raw 回退；自动 / 手动同步、上传期间新增改动自动续传、跨端重复撤销 / 重复扫码去重、归档后补货自动恢复在库、设备列表、同步日志、安全设置与口令更正、断开同步 |
| 团队服务器 | 将库存、流水、单据、设备与立创主图缓存集中保存在自定义 LanStock 服务器（库存快照与 `images/` 资产目录分离，支持外部快照热替换感知）；访问令牌保护；主图配额（默认 10,000 文件 / 512 MiB，可配置）与严格 Base64 / 字节校验；成员共享同一套库存，修改自动保存并定时拉取；退出团队模式或切换连接后旧任务自动失效，无需刷新即可恢复 Git 同步；本地仅保留缓存，清除后重连即可恢复 |
| 外观与关于 | 森林绿 / 海湾蓝 / 紫罗兰 / 赤陶橙四套主题配色，浅色 / 深色 / 跟随系统三种显示模式；偏好仅保存在当前设备。「关于 LanStock」页面展示版本、核心能力、技术栈、数据隐私与快速入口 |
| 多端体验 | Windows / Linux / Android 独立软件与 Web/PWA（PWA 仅 Web 目标生成）；`Ctrl+K` 全局搜索、Toast、确认对话框、响应式布局、Android / 移动端安全区避让与 PWA 离线外壳；标签打印支持 Web / 桌面预览打印（兼容生产 CSP，无内联脚本）与 Android 系统打印服务；Android 外部链接统一由系统浏览器打开；Web 多标签页通过 `navigator.locks` 串行写入、`BroadcastChannel` 自动刷新 |
| 软件更新 | 设置页「软件更新」显示当前版本、可用下载源、发布说明与下载进度；启动时并行检查 GitHub / Gitee 发行版（稳定版只接受正式版，预发布版可接受预发布 / 正式版），合并两端下载来源，对 Gitee、GitHub 官方与镜像测速择优（可用 → 未返回 → 失败）下载并支持失败自动换源，后台校验 SHA-256 与包内版本（Gitee 资产无摘要时读取官方 `SHA256SUMS.txt`）；下载与重定向仅允许白名单 HTTPS 主机并限制体积；下载失败可「重试下载」，安装失败显示错误且桌面下次启动提示原因（写入 `updates/last-install-error.log`），Windows 跨盘更新可用；桌面端优先使用与当前 Electron 版本匹配的 OTA 增量包（仅替换 `resources/app`，否则回退完整包），由自替换脚本重启完成更新；Android 由原生插件下载 APK（显示进度）并打开系统安装程序；支持关闭自动更新、手动检查 / 下载。安装前再次确认，不自动重启或静默安装 |

各流程的详细操作与注意事项见[用户指南](docs/USER_GUIDE.md)，数据模型与同步协议见[架构说明](docs/ARCHITECTURE.md)。

## 界面预览

| 工作台 | 库存管理 |
| --- | --- |
| ![工作台](docs/screenshots/dashboard.png) | ![库存管理](docs/screenshots/inventory.png) |

| 立创商城搜索 | BOM 配料出库（缺料分析） |
| --- | --- |
| ![立创商城搜索](docs/screenshots/lcsc-search.png) | ![BOM 配料](docs/screenshots/bom-outbound.png) |

| 直接登录授权（OAuth 设备授权） | Windows 桌面独立版 |
| --- | --- |
| ![直接登录授权](docs/screenshots/oauth-login.png) | ![Windows 桌面版](docs/screenshots/windows-desktop.png) |

| Android 独立版（多端同步） | 移动端库存 |
| --- | --- |
| ![Android 多端同步](docs/screenshots/android-sync-connected.png) | ![移动端库存](docs/screenshots/mobile-inventory.png) |

| 团队服务器（集中存储） | Git 多端同步 |
| --- | --- |
| ![团队服务器](docs/screenshots/team-server.png) | ![Git 多端同步](docs/screenshots/sync-connected.png) |

更多截图见[文档中心 · 界面截图](docs/README.md#界面截图)。

## 独立软件

除 Web/PWA 外，LanStock 提供 Windows、Linux 与 Android 独立软件。它们与 Web 版共用同一套库存引擎、界面与同步协议，不需要目标机器预装 Node.js。

| 平台 | 架构 | 运行方式 | 说明 |
| --- | --- | --- | --- |
| Windows | x64 / arm64 | 解压便携 `.7z`（7-Zip 或支持 7z 的工具；Windows 11 24H2+ 已内置支持），双击 `LanStock.exe` | 便携运行；首次启动可能出现 SmartScreen 提示 |
| Linux | x64 / arm64 / armv7l | `tar -xJf` 解压 `.tar.xz`，运行 `./LanStock`；可执行 `./install-desktop.sh` 添加桌面入口 | 需要 GTK3、NSS、libasound2 等常见桌面库；armv7l 使用仍支持 32 位 ARM 的 Electron 40 分支 |
| Android | universal（arm64-v8a / armeabi-v7a / x86 / x86_64） | 安装 APK（Android 8.0+，需允许未知来源） | 首次使用摄像头扫码需授予相机权限 |

- 独立软件由 `pnpm run build:desktop` / `pnpm run build:android` 构建；发布脚本把产物与各版本说明归档到 `release/<version>/`，具体流程见[发布说明](docs/RELEASE.md)。桌面端发布 Windows `.7z`、Linux `.tar.xz` 完整包以及对应架构的 OTA 增量包，Android 发布通用 APK；不再发布新的 `.zip` / `.tar.gz` 桌面完整包（历史版本保留）。
- 源码与 GitHub Releases 位于公开仓库 [lantiosity/LanStock](https://github.com/lantiosity/LanStock)，Gitee 镜像仓库位于 [ytisoitnal/lanstock](https://gitee.com/ytisoitnal/lanstock)。自动更新并行读取两端公开 Releases；镜像只加速安装包下载，不作为可信元数据或摘要来源。下载前会并发测速，最快来源失败时按排序回退；SHA-256 来自 GitHub 资产 `digest` 或两端官方发行版中的 `SHA256SUMS.txt`。桌面端 Electron 版本与 OTA 包匹配时优先选择 OTA，否则下载完整包；新版本自动更新仍兼容旧 `.zip` / `.tar.gz` 解码。
- Gitee 仓库自带的 GitHub 自动同步只覆盖代码与标签，不包含发行版附件。发行版说明与附件通过 [`.github/workflows/sync-gitee-release.yml`](.github/workflows/sync-gitee-release.yml) 或 `pnpm run release:sync-gitee -- --tag vX.Y.Z` 同步，需要 Gitee 私人令牌（CI 中保存为 `GITEE_TOKEN` Secret，当前未必已配置）。同步脚本以 GitHub 元数据中的大小与 SHA-256 为准校验本地文件与 Gitee 已有附件（缺失摘要时仅从 GitHub 官方 `SHA256SUMS.txt` 补全，校验不通过会重新下载或删除重传），缺少可信校验值的文件拒绝上传。Gitee 单个发行版附件上限 100 MB（同步脚本按 100 MiB 阈值筛选）：Windows 完整包约 110 MiB 会超过上限，由 GitHub 官方与镜像提供；Linux 完整包约 81–96 MiB、OTA 增量包（约 10 MiB）与 Android APK 小于上限，可由 Gitee 同步提供（0.2.0-alpha.3 的 Gitee 发行版已同步上述可用资产）。历史 v0.2.0-alpha.2 的 Gitee 发行版仅包含 Android APK、`manifest.json` 与 `SHA256SUMS.txt`；v0.2.0-alpha.3 的 Gitee 发行版已同步 Linux 完整包、5 个 OTA 增量包、Android APK、manifest.json 与 SHA256SUMS.txt（2 个 Windows 完整包因超过上限未上传）。**0.2.0-alpha.4 已发布为预发布（pre-release）**：GitHub Release 上传 11 个产物及 `manifest.json`、`SHA256SUMS.txt`（共 13 个资产）；Gitee 发行版已同步 Linux 3 个完整包、5 个 OTA 增量包、Android APK、`manifest.json` 与 `SHA256SUMS.txt`（共 11 个附件），2 个超过 100 MB 的 Windows 完整包仅由 GitHub 官方 / 镜像提供。
- 桌面端未做商业代码签名；Android 使用首次构建时生成的发布密钥自签名，升级需使用同一签名。`0.2.0-alpha.4`（已发布为预发布）沿用现有签名密钥，Android `versionName` 为 `0.2.0-alpha.4`、`versionCode` 为 `9`；首次生成密钥时随机口令只经环境变量传给 `keytool`，`keystore.properties` 权限设为 `0600`。请妥善保管 `android/keystore/lanstock-release.jks` 与 `android/keystore.properties`（两者均不提交到 Git）。
- 自动更新面向 Windows / Linux 便携桌面版与 Android 独立应用：桌面程序需位于当前用户可写目录（可位于非系统盘，Windows 跨盘更新会回退为复制）；Android 需允许本应用“安装未知应用”。OTA 仅用于应用内自动更新，首次安装 / 手动下载请使用完整包，且 OTA 不会更新 README、桌面快捷脚本等运行时外文件。旧版 0.2.0-alpha.2 安装包不含自动更新，升级到 0.2.0-alpha.3 需手动下载完整包安装一次；自 0.2.0-alpha.3 起支持应用内更新；`0.2.0-alpha.4` 已作为预发布版本发布。Web/PWA 需由部署服务器更新后刷新页面；不提供应用商店版本。

## 团队服务器存储

除默认的本地模式外，LanStock 还可以把库存集中保存在团队自己的 LanStock 服务器上，适合小型团队内部共享一套库存。

- **工作方式**：服务器保存权威快照（库存条目、流水、单据与设备列表）；客户端 / 浏览器的本地 IndexedDB 只作为缓存与离线工作副本。
- **主图资产**：立创主图作为独立资产保存在服务器存储目录的 `images/` 下，不混入库存快照；客户端在主同步完成后利用空闲时间上传 / 拉取并缓存到本机。
- **配额与限流**：主图资产默认最多 10,000 个文件、合计 512 MiB（`LANSTOCK_IMAGE_MAX_FILES` / `LANSTOCK_IMAGE_MAX_TOTAL_BYTES` 可调），超限时客户端提示管理员清理；服务端默认按来源 IP 分接口限流（立创查询 300 次/分、立创图片 600 次/分、Git 600 次/分、团队存储 600 次/分，`/api/health` 豁免），JSON 请求体默认 1 MB、团队存储与 `git/file/put` 25 MB。置于反向代理后按代理地址计数；限流为单进程内存计数。
- **自动保存与共享**：连接后，每次入库、出库、盘点、撤销或资料修改会在后台自动合并并保存到服务器。页面打开期间每 20 秒检查其他成员的更新，窗口重新聚焦或点击「立即同步」时也会拉取。多人同时修改沿用 Git 同步的并集 / HLC 合并规则，修订号冲突时自动重读并重试。
- **本地数据清除后可恢复**：清除浏览器站点数据、删除桌面用户数据目录或清除 Android 应用数据不会影响服务器副本。重新进入「团队服务器」页，连接同一服务器并输入访问令牌，即可重新载入全部库存；已连接状态下也可以点击「从服务器重新载入本机缓存」丢弃本地缓存并重新拉取。
- **团队协作**：成员使用同一服务器地址与访问令牌，但应分别设置不同的操作人名称与设备名称。工作区名称、默认库位等偏好仍保存在各自设备本地。
- **互斥与保护**：团队服务器模式与 Git 多端同步不能同时启用；启用后本机清空库存、恢复备份、载入或清除演示数据会被禁用，避免单台设备误操作影响全队库存。退出团队服务器后，本机缓存保留为本地库存。
- **安全与部署**：服务器以 JSON 保存快照，通过共享访问令牌保护接口，**不启用端到端加密**；请使用 HTTPS / VPN、限制服务器存储目录与备份访问权限，不要将访问令牌提交到 Git。一个服务器对应一个团队库存工作区，并以单进程运行。

在运行 LanStock 服务的环境（`.env` 或 Docker 环境变量）中配置后重启：

```bash
LANSTOCK_STORAGE_TOKEN=<足够长的随机共享令牌>
LANSTOCK_STORAGE_DIR=./data
LANSTOCK_STORAGE_NAME=团队库存服务器
LANSTOCK_IMAGE_MAX_FILES=10000
LANSTOCK_IMAGE_MAX_TOTAL_BYTES=536870912
```

未设置 `LANSTOCK_STORAGE_TOKEN` 时团队存储保持关闭。成员使用方式：

- **Web/PWA**：直接打开团队服务器地址（页面与存储 API 由同一服务器提供），进入「团队服务器」，确认自动填入的当前站点地址，输入访问令牌并点击「连接并载入库存」。
- **Windows / Linux / Android 独立软件**：进入「团队服务器」，填写团队服务器根地址（如 `https://inventory.example.com`；Android 仅支持 HTTPS）与访问令牌后连接。
- 首次连接会把当前设备已有的库存与服务器快照合并；之后自动保存。服务器快照保存在 `LANSTOCK_STORAGE_DIR` 下的 `inventory.json`（服务端每次读取会校验文件签名，管理员在外部热替换快照后无需重启即可生效），请由管理员纳入备份计划；Docker 配置使用命名卷 `lanstock-data:/data` 持久化，改为宿主机目录挂载时请先 `chown -R 1000:1000`。

详细步骤见[用户指南 §8](docs/USER_GUIDE.md#8-团队服务器团队集中存储)，协议、API 与安全边界见[架构说明 §3.8](docs/ARCHITECTURE.md#38-团队服务器存储)。

## Git 多端同步与直接登录授权

如果不想维护服务器，也可以使用自己的 Git 私有仓库做端到端加密同步（以下为本地模式下的 Git 多端同步，与团队服务器模式互斥）。

每台设备独立运行 LanStock，数据保存在**当前设备本地**的 IndexedDB（Web/PWA 为浏览器站点存储，Windows / Linux / Android 独立软件为应用存储）。同步时，各端通过同一个 **Git 专用私有仓库**根目录下的 `lanstock-sync.json` 交换数据：

1. 启用端到端加密（默认）时，快照使用 AES-256-GCM 加密，密钥由同步口令经 PBKDF2-HMAC-SHA256（310,000 次迭代、随机盐）派生；解密前校验信封算法、迭代次数（100,000–1,000,000）、`tagLength=128`、盐 ≥ 16 字节与 12 字节 IV；访问令牌与同步口令只保存在当前设备本地，不写入仓库，也不上传到 LanStock 服务端存储。
2. GitHub / GitLab 支持 **OAuth 2.0 设备授权（Device Authorization Grant）** 直接登录：在同步页点击「使用 GitHub / GitLab 授权登录」，在系统浏览器确认一次性代码后自动换取令牌、验证账号并进入仓库设置。桌面端自动打开授权页；手机端先显示设备码，需先复制代码再手动点击「打开授权页面」，避免浏览器窗口遮挡代码。Gitee 暂不支持设备授权，使用个人访问令牌；GitHub / GitLab 同样保留手动访问令牌回退。
3. **首次连接**：选择平台并登录 → 创建新私有仓库（默认 `lanstock-sync`）或绑定已有仓库 → 设置至少 8 位同步口令 → 开始同步。
4. **其他设备加入**：使用同一 Git 账号授权登录或验证访问令牌，绑定同一个 `owner/repo` 并输入相同口令；首次同步会拉取全部数据。合并采用追加式流水并集 + 元数据 HLC 最新修改优先 + 按流水重算库存，多台设备可离线使用后合并；合并时对跨端重复撤销、重复扫码入库去重，同自然键（物料 × 库位 × 批次）的离线新建条目确定性归并，一端归档后另一端补货的条目录入库存后自动取消归档，真实采购成本优先于零差额补价。同步上传期间本机新增的改动会自动续传，不会漏传或误记为已同步。
5. **同步是并集合并，不是删除同步**：清空当前设备数据或清除演示数据不会传播删除；若云端或其他设备仍有记录，后续同步会合并回来。需要从零开始时，请断开同步并新建同步仓库。

发布二进制已内置公开的 GitHub App 与 GitLab OAuth Application Client ID，开箱即可直接登录，前端不展示内置值，仅保留可选的设备自定义入口。GitHub App 只申请 **Contents 读写、Repository creation 读写与 Metadata 只读**，实际可访问范围还受安装时选择的仓库限制（首次使用请在同步页点击安装入口，仅选择需要同步的仓库）；GitHub App 的过期访问令牌会在同步前自动续期。GitLab OAuth 仍需 `api` 权限，授权范围覆盖账号可见项目，建议仅在个人或受信账号使用；需要更小范围时请改用仅授权目标项目与所需权限的 Fine-grained PAT。企业自建 GitLab、Gitee 企业版暂不支持。配置说明见[环境变量](#环境变量)与[用户指南 §7](docs/USER_GUIDE.md#7-多端同步操作)。

操作步骤、安全设置与常见问题见[用户指南 §7](docs/USER_GUIDE.md#7-多端同步操作)；协议、错误映射与安全边界见[架构说明 §3](docs/ARCHITECTURE.md#3-同步协议)。

## 从源码构建与发布

桌面端使用 `@electron/packager` 打包（已移除未使用的 `electron-builder`），构建 devDependency `7zip-bin` 用于生成高压缩归档，并为更新器提供随包附带的 `7za(.exe)` 本地解压组件及相应第三方许可说明（见 `resources/updater/` 下的许可文本）；Android 端使用 Capacitor 9 + Gradle。构建脚本会下载并校验所需 Electron ZIP（默认镜像 npmmirror，可用 `ELECTRON_MIRROR` 覆盖；校验和只取自 GitHub 官方 `SHASUMS256.txt`，Linux `armv7l` 的 Electron 40.10.6 ZIP 使用固化 SHA-256）；Android 构建需要 JDK 25、Android SDK Platform 37、Build-Tools 37.0.0，并在首次运行时生成发布密钥。非 Web 目标不再打包 PWA 产物（`sw.js` / `workbox-*.js` / `manifest.webmanifest`）。

```powershell
# 代码检查与测试（CI 同样执行）
pnpm run typecheck
pnpm run lint
pnpm test

# 桌面：Windows x64 / arm64 + Linux x64 / arm64 / armv7l（完整包 + OTA 增量包）
pnpm run build:desktop

# Android：构建 dist-android → cap sync → Gradle assembleRelease → 签名 APK 与校验
pnpm run build:android

# 校验发布产物（SHA-256、完整包 PE/ELF 架构与权限位、新归档格式、OTA 内容、APK 正式配置与索引）
pnpm run verify:release

# 校验清单、检查遗留文件并重新生成 release/<version>/README.md 等索引
pnpm run release:organize
```

- 只构建部分桌面目标可加参数：`node scripts/build-desktop.mjs --platform linux --arch arm64 --skip-build`。
- 在新的开发机上首次执行 `pnpm run desktop:dev` 前，需先运行一次 `pnpm run electron:install`（Electron 45 不再通过 postinstall 自动下载本地开发用可执行文件）。
- **Lint 与 CI**：`pnpm run lint` 使用 ESLint 10（flat config，`eslint.config.mjs`），启用 React Hooks 与一批正确性规则；CI 工作流 [`.github/workflows/ci.yml`](.github/workflows/ci.yml) 在 push / pull_request 时以 Node.js 24、pnpm 12.31.0 运行类型检查、Lint、Vitest 与 Web 构建。CI 不运行 Playwright E2E、Android Gradle 构建、Docker 构建与跨端演练。
- **Android 构建配置**：正式构建的 `.env.android.local` 仅允许 `VITE_GITHUB_OAUTH_CLIENT_ID` / `VITE_GITLAB_OAUTH_CLIENT_ID` 两个覆盖键；出现联调上游地址等其他键会拒绝构建。正式构建会断言未开启 WebView 调试与明文流量，并校验 APK `applicationId` 为 `cn.lanstock.app`；需要联调覆盖时使用 `pnpm run build:android:e2e`，脚本临时写入配置并在结束后恢复（包括原有 `.env.android.local`）。
- **桌面发布格式与 OTA**：完整包为 Windows `LanStock-<version>-windows-<arch>-portable.7z`（原生 7z，LZMA2 最高档）与 Linux `LanStock-<version>-linux-<arch>.tar.xz`（LZMA2）；不再发布新的 `.zip` / `.tar.gz` 桌面完整包，历史版本保留。各 Windows / Linux 架构另生成 `LanStock-<version>-<platform>-<arch>-ota-electron<electronVersion>.tar.xz`，仅包含 `resources/app` 应用代码（约 10 MiB），文件名携带目标 Electron 运行时版本（Windows / Linux x64、arm64 为 Electron 45.8.2，Linux armv7l 为 Electron 40.10.6）。OTA 仅供应用内自动更新，不用于首次安装；客户端 Electron 版本匹配时优先选用 OTA（仅替换 `resources/app`，不更新 README、桌面快捷脚本等运行时外文件），不匹配时自动回退下载完整包。
- **发布渠道与体积**：Windows 完整包约 110 MiB，超过 Gitee 单附件 100 MB 上限（同步脚本阈值 100 MiB），由 GitHub 官方与镜像提供；Linux 完整包约 81–96 MiB、OTA 增量包与 Android APK 小于上限，可由 Gitee 同步 / 提供（0.2.0-alpha.3 已同步）。Gitee Release 附件同步仍需 `GITEE_TOKEN`，仓库内置同步只覆盖代码与标签。
- **保护签名密钥**：Android 首次构建会在 `android/keystore/lanstock-release.jks` 生成发布密钥，并在 `android/keystore.properties` 保存随机口令（两者均被 Git 忽略，不要提交）。随机口令只通过环境变量传给 `keytool`，不出现在命令行参数或构建日志中，`keystore.properties` 以 `0600` 权限写入；后续升级 APK 必须使用同一签名，请务必自行备份。
- **联调测试包**：`pnpm run build:android:e2e` 会在 `build/android-e2e/` 生成仅供自动化测试的 APK，`applicationId` 为独立包名 `cn.lanstock.app.e2e`（开启 WebView 调试、允许本地明文访问、指向本机模拟 Git 上游，完成后自动恢复 `capacitor.config.json`、`AndroidManifest.xml` 与 `.env.android.local` 原内容，不进入 `release/`）。配合 Android 模拟器运行 `pnpm run test:cross-device` 可复现 Windows Electron ↔ Android 双端加密同步演练：脚本只对 `cn.lanstock.app.e2e` 执行安装 / `pm clear` / 启动，不会触碰正式版数据；默认仅允许模拟器，物理机需显式设置 `LANSTOCK_E2E_ALLOW_PHYSICAL=1`。
- 构建配置、目标矩阵、安装说明与签名细节见[发布说明](docs/RELEASE.md)；运行时与安全设计见[架构说明](docs/ARCHITECTURE.md)。

## 测试与验证

```powershell
pnpm run typecheck   # TypeScript 类型检查
pnpm run lint        # ESLint 检查
pnpm test            # 单元 + 服务端路由 / 代理测试（不依赖网络）
pnpm test:e2e        # Playwright 端到端测试（本机 Chrome，自动构建并启动 / 复用 8787）
pnpm run smoke:api   # API 健康检查 + 真实立创搜索冒烟
pnpm run verify:release
```

`pnpm run typecheck`、`pnpm run lint`、`pnpm test` 与 `pnpm run build` 由 CI 自动执行（Node.js 24 / pnpm 12.31.0）。当前测试集覆盖：二维码 / 订单 / BOM / 表格解析、成本、FIFO、撤销、仓储、演示数据隔离、盘点导入口径、备份恢复校验、CSV 公式注入转义、批量资料补全与成本调整流水、立创价格零单价保护与任务互斥、query/product 快速价格接口与旧搜索回退、后台补价队列、同步信封参数校验、同步数据校验、合并（重复撤销 / 重复扫码去重、归档恢复、真实成本优先重放）、上传期间 pending、Web 多标签写锁、主图缓存 LRU 与同步退避、Git 平台与 OAuth 协议（含内置 Client ID、刷新令牌、权限收敛、GitLab `encoding=base64` 与 GitHub 大文件 raw 回退）、团队服务器存储（文件持久化、令牌认证、乐观锁冲突、快照外部变更感知、主图配额、清空本地数据后恢复、会话代次失效）、分桶限流与请求体上限、立创图片代理安全、自动更新（版本选择 / 测速排序 / URL 校验 / 重定向白名单 / 下载上限 / 失败重试 / 安全解压 / 跨盘回退 / 回滚 / 安装失败日志）、路由与安全、Android 桥接等；端到端测试覆盖工作台、库存、入库、出库、数据中心、流水与撤销、全局搜索、标签打印（生产 CSP 下自动打印与按钮点击）、PWA 离线、移动端布局、模拟双端加密同步、团队服务器共享与恢复、在线立创搜索，以及立创资料的后台自动补全、库存页主动补全与跳过剩余价格、库存导入先保存后后台补价（切换页面 / 刷新不丢数据），GitHub App OAuth 直登、内置默认/自定义 Client ID 与手机端手动打开授权页。在线立创用例依赖外部网络，离线时可单独跳过 `tests/e2e/live-lcsc.spec.ts`。测试数量与结果以实际命令输出为准。

详细测试分层与覆盖重点见[架构说明 §7](docs/ARCHITECTURE.md#7-测试分层)。

## 文档导航

完整阅读路径与文档清单见[文档中心](docs/README.md)。常用入口：

| 文档 | 适合 | 内容 |
| --- | --- | --- |
| [用户指南](docs/USER_GUIDE.md) | 使用者 | 启动与访问、PWA / 手机使用、入库、库存维护、出库、撤销、导入导出与备份、多端同步与 OAuth 直登、团队服务器、设置、常见问题 |
| [架构与同步协议](docs/ARCHITECTURE.md) | 开发者 / 维护者 | 系统结构、数据模型、库存规则、同步协议、Git 代理与 OAuth、团队服务器存储、服务端 API、安全模型、独立软件封装、测试分层 |
| [独立软件发布说明](docs/RELEASE.md) | 使用者 / 发布者 | 安装与运行、签名与分发、从源码构建、联调自动化与发布注意事项 |
| [文档中心](docs/README.md) | 所有人 | 阅读路径、文档清单、截图索引与术语表 |

## 已知限制与注意事项

1. **数据存储与备份**：本地模式下，库存、流水、设置、同步令牌与口令都在各端本地，没有中心数据库。Web 为浏览器站点 IndexedDB（换浏览器、清除站点数据或隐私模式会得到新工作区）；Windows 桌面为 `%APPDATA%\LanStock`，Linux 桌面为 `~/.config/LanStock`；Android 为应用私有 WebView 存储（`allowBackup=false`，卸载或清除应用数据会删除）。团队服务器模式下，库存与流水保存在服务器的 `LANSTOCK_STORAGE_DIR` 中，本机只保留缓存。请定期在「数据中心」导出完整备份；备份不包含同步令牌、团队访问令牌、口令与可重建的主图图片缓存。详见[用户指南 §1](docs/USER_GUIDE.md#1-开始之前)与 [§6](docs/USER_GUIDE.md#6-数据中心)。
2. **团队服务器模式**：需要自行部署并维护 LanStock 服务与 `LANSTOCK_STORAGE_TOKEN`；库存快照与主图缓存（`images/`）保存在服务器存储目录，主图资产默认限制 10,000 个文件 / 512 MiB（`LANSTOCK_IMAGE_MAX_FILES` / `LANSTOCK_IMAGE_MAX_TOTAL_BYTES` 可调），**不提供端到端加密**，安全性依赖访问令牌、HTTPS / VPN 与服务器磁盘权限；一个服务器对应一个团队工作区，以单进程运行。服务端默认按来源 IP 分接口限流（立创查询 300 次/分、立创图片 600 次/分、Git 600 次/分、团队存储 600 次/分，`/api/health` 豁免），JSON 请求体默认上限 1 MB、团队存储与 `git/file/put` 为 25 MB；限流为单进程内存计数，多实例部署需在上层处理，反向代理后按代理地址计数。Docker 镜像为多阶段构建、运行时仅含生产依赖并以非 root 用户 `node`（uid/gid 1000）运行，compose 使用命名卷 `lanstock-data:/data`；改用宿主机目录挂载前需 `chown -R 1000:1000`。该模式与 Git 多端同步互斥，并会禁用本机清空、恢复备份与演示数据；退出后本机缓存保留为本地库存。服务器的存储目录备份由管理员负责。
3. **立创数据来源**：搜索接口、query/product 价格接口与商品详情页是公开页面 / 接口，不是官方开放平台 API，可能调整、限流或变更字段；应用已做缓存、输入校验、快速价格接口异常回退与中文错误提示。数据仅供参考，价格 / 库存 / 参数以立创官方页面为准，不提供历史价格趋势。
4. **Git 多端同步与 OAuth**：同步仓库必须是专用私有仓库，公开仓库会被拒绝绑定。OAuth 直接登录仅支持 GitHub 与 GitLab（GitLab 17.1+）；发布构建内置公开的 GitHub App / GitLab Client ID，不需要 Client Secret。GitHub App 权限收敛为 Contents 读写、Repository creation 读写与 Metadata 只读，且只能访问安装时选中的仓库（新建的仓库由 GitHub 按 App 授权规则纳入范围）；GitLab 的 OAuth `api` 权限无法按项目收窄，权限较宽，建议使用仅授权目标项目的 Fine-grained PAT 替代。GitHub App 访问令牌在过期前自动续期；刷新令牌过期、被撤销，或 GitLab 令牌失效后需重新授权。企业自建 GitLab、Gitee 企业版暂不支持。立创主图空闲同步会额外在仓库 `lanstock-images/` 目录写入按 URL 派生的独立图片资产文件；这些文件是公开商品主图，不受库存快照口令加密，也不包含库存业务文本。Git 模式仍为每张主图一个提交，上传至少间隔 1.5 秒，遇 401/403/429 会暂停整批并退避；本机主图 dataUrl 按需从 IndexedDB 载入并仅保留最近 128 张 / 64 MB 内存缓存，缓存不进入完整备份。同步提交的显示身份为当前「本机设备名称」，邮箱为设备 ID 派生的 `lanstock+<设备ID>@lanstock.local`（不暴露真实邮箱）；GitHub / Gitee 同时设置作者与提交者，GitLab 文件 API 仅支持设置作者，提交者由令牌账号决定。
5. **平台范围与兼容性**：提供 Windows、Linux、Android 独立软件与 Web/PWA，不提供 macOS / iOS 应用。Linux 桌面包需要常见图形桌面库，若系统禁用非特权用户命名空间可能需要处理 `chrome-sandbox` 权限。Android 需 8.0+；不同厂商 WebView、无相机设备或系统打印 / 文件保存行为可能存在差异，可改用图片识别、粘贴内容或「数据中心」导出备份。
6. **签名、分发与更新**：Windows / Linux 桌面包未做商业代码签名（可能触发 SmartScreen）；Android 正式 APK 使用首次构建时生成的本地发布密钥自签名，仅可安装 / 升级同签名包（`0.2.0-alpha.4` 已作为预发布版本发布，沿用现有签名密钥，Android `versionName` 为 `0.2.0-alpha.4`、`versionCode` 为 `9`；GitHub 与 Gitee 发行版均已发布）；未上架应用商店。自动更新并行读取 GitHub 与 Gitee 官方发行版，从 Gitee、GitHub 官方或 GitHub 镜像下载（测速排序为可用 → 未返回 → 失败，失败回退），仅接受白名单 HTTPS 来源并逐跳校验重定向，下载包绝对上限桌面 512 MiB / Android 150 MB，以资产 SHA-256 与包内版本双重校验，安装前需用户确认；下载失败可在设置页直接重试，安装失败按 `error` 字段提示，桌面安装失败原因写入 `updates/last-install-error.log` 并在下次启动提示一次。桌面自替换要求程序目录对当前用户可写（Windows 程序位于非系统盘时跨盘回退为复制，回滚前清理残缺目标），Android 需在系统设置中允许本应用安装未知应用。桌面完整包改为 `.7z` / `.tar.xz`：手动解压 Windows `.7z` 需 7-Zip 或支持 7z 的工具（Windows 11 24H2+ 已内置），应用内自动更新使用随包附带的 7za 在本机解压（仅本机解压，不联网）；自动更新仍兼容旧 `.zip` / `.tar.gz` 解码。桌面端 Electron 版本与 OTA 增量包匹配时优先使用 OTA（仅替换 `resources/app`，不更新 README、桌面快捷脚本等运行时外文件），不匹配时自动回退下载完整包；OTA 仅用于应用内更新，首次安装 / 手动下载请使用完整包。Gitee 单个附件上限 100 MB（同步脚本按 100 MiB 阈值）：Windows 完整包约 110 MiB 会超限，由 GitHub 官方 / 镜像提供；Linux 完整包（约 81–96 MiB）、OTA 增量包与 Android APK 可由 Gitee 提供（0.2.0-alpha.3、0.2.0-alpha.4 已同步可用资产）；镜像不参与可信元数据与摘要读取。0.2.0-alpha.2 及更早安装包不含自动更新，升级到 0.2.0-alpha.3 需手动下载完整包安装一次（自 0.2.0-alpha.3 起支持应用内更新）。升级 Android 前请妥善保管 `android/keystore/lanstock-release.jks` 与 `android/keystore.properties`（两者均被 Git 忽略，不应提交）。
7. **安全与部署**：本地模式下设备本身的安全决定数据安全；团队服务器模式下服务器与访问令牌的安全决定团队数据安全。桌面内嵌服务仅绑定 `127.0.0.1` 随机端口，并使用每次启动随机生成的访问令牌；Renderer 开启 `contextIsolation` 与沙箱。若将 Web 服务部署到公网，应置于 HTTPS 反向代理与访问控制之后；团队服务器模式建议使用 HTTPS / VPN，并限制 `LANSTOCK_STORAGE_DIR` 的访问权限。服务端默认按来源 IP 分桶限流并区分请求体上限（默认 1 MB，团队存储与 `git/file/put` 25 MB）；主图代理只允许位图白名单并带 `default-src 'none'; sandbox` CSP。详见[架构说明 §5](docs/ARCHITECTURE.md#5-安全与威胁模型)。
8. **规模与非目标**：订单单次最多 500 行，BOM / 批量出库最多 1,000 行，库存导入最多 10,000 行；数万条流水的较大工作区会明显增加加解密、推送与服务器快照保存耗时（JSON 请求体默认上限 1 MB，团队存储与 `git/file/put` 为 25 MB）。应用不执行采购下单、支付、收货、发票动作，不保存立创账号密码，也不抓取个人订单接口（订单通过导出文件 / 粘贴导入）。
9. **已验证与未验证事项**：GitHub Actions 的 Linux CI 已通过类型检查、Lint、全量单元测试与 Web 构建；Windows 本机全量单元测试与 Playwright E2E 通过。跨端加密同步演练已在 Windows Electron 与 Android 16（API 36，x86_64）模拟器之间通过（`CROSS_DEVICE_SYNC_PASS`），正式签名 APK 也在同一模拟器验证了安装、冷启动与关于页显示 `v0.2.0-alpha.4`。**仍未验证**：Docker 多阶段镜像未实际构建 / 运行；Android 真机安装、应用内更新与打印流程未在物理设备上验证；GitHub 大于 1 MB 文件的 raw 回退与 GitLab `encoding=base64` 写入由单元测试与模拟往返覆盖，尚未针对真实大文件仓库 / 真实 GitLab 实例做端到端同步验证。Android 原生插件已提供取消下载能力，但当前界面尚无取消按钮。

---

LanStock · 为电子工程师与小团队打造的本地优先库存工作台。
