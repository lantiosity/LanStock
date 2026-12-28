# LanStock · 多端同步元器件库存管理软件

> 把每一颗元件，放在看得见的地方。

LanStock 是一套**本地优先、多端同步**的电子元器件库存工作台。它把「立创 / 嘉立创订单导入、包装二维码扫码、立创商城选料、手动录入」四种入库方式，「手动、扫码、BOM 配料、批量」四种出库方式，以及多格式导入导出、可追溯的流水与审计、基于 Git 私有仓库的端到端加密同步，整合进同一套软件，并提供 **Web/PWA** 与 **Windows、Linux、Android 独立软件**。

- **本地优先**：库存、流水、单据保存在当前设备本地，不经过中心数据库；由你掌控备份与同步仓库。
- **多端同步**：使用 GitHub、Gitee 或 GitLab 的专用私有仓库交换 AES-256-GCM 加密快照；GitHub / GitLab 支持 OAuth 2.0 设备授权直接登录。
- **独立软件**：桌面端为 Electron 应用（内嵌本地代理 + 稳定 `lanstock://app` 数据源）；Android 端为 Capacitor 应用（原生 HTTP 桥接，不依赖 Node 服务）。
- **面向硬件工作流**：原生解析立创小包标签，支持 BOM 缺料分析、跨批次 FIFO 分配与可撤销冲正。
- **开箱即用**：内置可一键载入 / 清除的演示工作区，桌面、移动端与浏览器均有响应式界面。

> **版本与发布状态（0.1.0）**：应用版本为 `0.1.0`。`release/0.1.0/` 与 `v0.1.0` 标签对应较早的发布构建，不包含 GitHub / GitLab OAuth 直接登录授权；当前 `main` 已包含该功能（从源码构建或运行即可使用），但尚未重新打包发布产物。两种验证口径见[文档中心](docs/README.md#版本与验证口径)。

## 目录

- [快速开始](#快速开始)
- [核心能力](#核心能力)
- [界面预览](#界面预览)
- [独立软件与发布归档](#独立软件与发布归档)
- [多端同步与直接登录授权](#多端同步与直接登录授权)
- [从源码构建与发布](#从源码构建与发布)
- [测试与验证](#测试与验证)
- [文档导航](#文档导航)
- [已知边界与注意事项](#已知边界与注意事项)

## 快速开始

### 环境要求

- **Node.js 22 或更高版本**（Web 服务与构建；Android 构建使用 Capacitor 9 CLI，需 **Node.js 24+**；验证使用 Node.js 26.14.0）。
- **pnpm 10+**（验证使用 pnpm 12.31.0；仓库包含 pnpm 12 生成的 `pnpm-workspace.yaml`）。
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
| `LANSTOCK_GITHUB_OAUTH_CLIENT_ID` | 空（未启用） | 可选。GitHub OAuth App 的公开 Client ID；配置后启用 GitHub 直接登录授权，无需 Client Secret |
| `LANSTOCK_GITLAB_OAUTH_CLIENT_ID` | 空（未启用） | 可选。GitLab OAuth Application 的公开 Application ID（GitLab 17.1+）；无需 Client Secret |

- **Android 构建的 OAuth Client ID**：在 `.env.android.local`（已被忽略，不提交）中设置 `VITE_GITHUB_OAUTH_CLIENT_ID` / `VITE_GITLAB_OAUTH_CLIENT_ID`。
- **设备本机配置**：未在部署环境或构建时配置时，可在同步页展开「管理员：配置 OAuth Client ID」填写；Client ID 仅保存在当前设备本地，部署 / 构建级配置优先。
- Client ID 是公开信息而不是密钥；**不要**把 Client Secret 写入项目或提交到仓库。详细配置与授权步骤见[用户指南 §7](docs/USER_GUIDE.md#7-多端同步操作)与[架构说明](docs/ARCHITECTURE.md#3-同步协议)。

### 可选：Docker 部署

```bash
docker compose up -d --build
# 访问 http://localhost:8787
```

> 本机验收环境未安装 Docker，`Dockerfile` 与 `docker-compose.yml` 已按多阶段构建编写，但尚未在本机实际执行 `docker build`。

## 核心能力

| 模块 | 能力 |
| --- | --- |
| 工作台 | 库存健康度、估值与分类构成、14 天出入库节奏、需补货清单、最近动态、今日入库 / 出库与低库存提醒 |
| 库存管理 | 按物料 × 库位 × 批次管理；关键词 / 状态 / 分类 / 库位筛选与排序；桌面表格与移动端卡片；详情抽屉、参数与规格书链接；安全库存、MOQ、移动加权成本、盘点、归档恢复与标签打印 |
| 入库 | ① 立创 / 嘉立创订单文件或粘贴文本导入（自动识别列、优先发货数量、防重复）② 包装二维码扫码（摄像头 / 图片 / 扫码枪 / 粘贴，`pdi` 去重，自动补全）③ 立创商城在线搜索（阶梯价、库存、参数，一键入库）④ 手动录入（可按 C 编号带出资料） |
| 出库 | ① 手动出库（含比例快捷填数）② 扫码出库（LanStock 标签直达、立创包装码找库存、多批次候选）③ BOM 配料（缺料分析、FIFO 分配、手动改选、允许部分出库）④ 批量出库（CSV / Excel / 粘贴） |
| 流水与数据中心 | 单据级时间线、筛选与明细；撤销以冲正单表达，原单保留；CSV / Excel / JSON 导入导出、列映射、完整备份恢复与模板下载 |
| 多端同步 | GitHub / GitLab OAuth 2.0 设备授权直接登录或手动访问令牌；Gitee 访问令牌；专用私有仓库；拒绝公开仓库；端到端加密（默认）或明文；自动 / 手动同步、设备列表、同步日志、安全设置与口令更正、断开同步 |
| 多端体验 | Windows / Linux / Android 独立软件与 Web/PWA；`Ctrl+K` 全局搜索、Toast、确认对话框、响应式布局与 PWA 离线外壳 |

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

更多截图（含多端同步已连接、移动端工作台、桌面独立版同步面板等）见[文档中心 · 界面截图](docs/README.md#界面截图)。

## 独立软件与发布归档

`release/` 目录按版本归档可直接分发的独立软件。**该目录不纳入 Git，仅存在于包含发布产物的本地工作区**；在仓库网页上看不到其中文件时，可按[发布说明](docs/RELEASE.md)从源码构建。版本索引见 [release/README.md](release/README.md)，最新版本记录在 `release/LATEST`；`0.1.0` 的产物、校验值与安装步骤见 [release/0.1.0/README.md](release/0.1.0/README.md)、[manifest.json](release/0.1.0/manifest.json) 与 [SHA256SUMS.txt](release/0.1.0/SHA256SUMS.txt)。

应用名统一为 **LanStock**，版本 **0.1.0**（Android `versionCode=1`）。

| 平台 | 架构 | 启动方式（0.1.0 发布包） | 验证范围 |
| --- | --- | --- | --- |
| Windows | x64 | 解压便携 ZIP，双击 `LanStock.exe` | **最终 ZIP 实测**：解压启动、在线立创搜索、写入 13 条演示库存、关闭重启后数据保留 |
| Windows | arm64 | 同上 | 已构建并校验 PE `ARM64` 架构；验证机为 x64，未实际运行 arm64 二进制 |
| Linux | x64 | 解压 `tar.gz`，运行 `./LanStock`（可选 `./install-desktop.sh`） | 已校验 ELF `x86-64`、可执行位、`chrome-sandbox` SUID 位与归档内容；无 Linux 实机运行环境 |
| Linux | arm64 | 同上 | 已校验 ELF `AArch64` 与归档；未实机运行 |
| Linux | armv7l（32 位 ARM） | 同上 | 已校验 ELF `ARM` 与归档；使用仍提供 armv7l 预编译包的 Electron 40.10.6，未实机运行 |
| Android | universal（arm64-v8a / armeabi-v7a / x86 / x86_64） | 安装 APK（Android 8.0+，需允许未知来源） | **Android 16 x86_64 模拟器实测**：安装、启动、本地库存与重启持久化；正式包的签名与安全配置另行核验；未在物理机 / 真实相机上实测 |

- 详细产物、签名指纹、安装说明、验证记录与未覆盖项见[独立软件发布说明](docs/RELEASE.md)；从源码构建命令见[从源码构建与发布](#从源码构建与发布)。
- 当前发布包均为本地自签名 / 未签名构建：Windows 可能触发 SmartScreen 提示，Android 需允许“未知来源”；不包含应用商店上架、商业代码签名证书或自动更新服务。
- **0.1.0 发布二进制构建于 OAuth 直接登录授权加入之前**；如需该功能，请从当前源码运行或重新构建。

## 多端同步与直接登录授权

每台设备独立运行 LanStock，数据保存在**当前设备本地**的 IndexedDB（Web/PWA 为浏览器站点存储，Windows / Linux / Android 独立软件为应用存储）。同步时，各端通过同一个 **Git 专用私有仓库**根目录下的 `lanstock-sync.json` 交换数据：

1. 启用端到端加密（默认）时，快照使用 AES-256-GCM 加密，密钥由同步口令经 PBKDF2-HMAC-SHA256（310,000 次迭代、随机盐）派生；访问令牌与同步口令只保存在当前设备本地，不写入仓库，也不上传到 LanStock 服务端存储。
2. GitHub / GitLab 支持 **OAuth 2.0 设备授权（Device Authorization Grant）** 直接登录：在同步页点击「使用 GitHub / GitLab 授权登录」，在系统浏览器确认一次性代码后自动换取令牌、验证账号并进入仓库设置；Gitee 暂不支持设备授权，使用个人访问令牌。GitHub / GitLab 同样保留手动访问令牌回退。
3. **首次连接**：选择平台并登录 → 创建新私有仓库（默认 `lanstock-sync`）或绑定已有仓库 → 设置至少 8 位同步口令 → 开始同步。
4. **其他设备加入**：使用同一 Git 账号授权登录或验证访问令牌，绑定同一个 `owner/repo` 并输入相同口令；首次同步会拉取全部数据。合并采用追加式流水并集 + 元数据 HLC 最新修改优先 + 按流水重算库存，多台设备可离线使用后合并。
5. **同步是并集合并，不是删除同步**：清空当前设备数据或清除演示数据不会传播删除；若云端或其他设备仍有记录，后续同步会合并回来。需要从零开始时，请断开同步并新建同步仓库。

OAuth 首次使用需要一个公开的 Client ID：GitHub 在 OAuth App 设置中勾选 **Enable Device Flow**，GitLab（17.1+）创建包含 `api` 权限的 OAuth Application（Redirect URI 可填 `http://localhost`）。配置方式见[环境变量](#环境变量)或同步页的本机配置入口。当前不自动刷新令牌，过期后需重新授权或改用访问令牌。**验收环境未注册真实 OAuth App，OAuth 授权通过模拟上游的单元、路由、桥接与端到端测试验证，未使用真实 GitHub / GitLab 账号完成在线授权。**

操作步骤、安全设置与常见问题见[用户指南 §7](docs/USER_GUIDE.md#7-多端同步操作)；协议、错误映射与安全边界见[架构说明 §3](docs/ARCHITECTURE.md#3-同步协议)。

## 从源码构建与发布

桌面端使用 `@electron/packager` 打包，Android 端使用 Capacitor 9 + Gradle。构建脚本会下载并校验所需 Electron ZIP（默认镜像 npmmirror，可用 `ELECTRON_MIRROR` 覆盖）；Android 构建需要 JDK 25、Android SDK Platform 37、Build-Tools 37.0.0，并在首次运行时生成发布密钥。

```powershell
# 桌面：Windows x64 / arm64 + Linux x64 / arm64 / armv7l
pnpm run build:desktop

# Android：构建 dist-android → cap sync → Gradle assembleRelease → 签名 APK 与校验
pnpm run build:android

# 校验当前版本发布产物（SHA-256、PE/ELF 架构、权限位、APK 正式配置与索引）
pnpm run verify:release

# 校验清单、检查遗留文件并重新生成 release/<version>/README.md 等索引
pnpm run release:organize
```

- 只构建部分桌面目标可加参数：`node scripts/build-desktop.mjs --platform linux --arch arm64 --skip-build`。
- 在新的开发机上首次执行 `pnpm run desktop:dev` 前，需先运行一次 `pnpm run electron:install`（Electron 45 不再通过 postinstall 自动下载本地开发用可执行文件）。
- **保护签名密钥**：Android 首次构建会在 `android/keystore/lanstock-release.jks` 生成发布密钥，并在 `android/keystore.properties` 保存随机口令（两者均被 Git 忽略，不要提交）。后续升级 APK 必须使用同一签名，请务必自行备份。
- **联调测试包**：`pnpm run build:android:e2e` 会在 `build/android-e2e/` 生成仅供自动化测试的 APK（开启 WebView 调试、允许本地明文访问、指向本机模拟 Git 上游，完成后自动恢复临时改动，不进入 `release/`）；配合 Android 模拟器运行 `pnpm run test:cross-device`，可复现 Windows Electron ↔ Android 双端加密同步演练。
- 构建配置、目标矩阵、归档目录与详细说明见[发布说明](docs/RELEASE.md)；运行时与安全设计见[架构说明](docs/ARCHITECTURE.md)。

## 测试与验证

```powershell
pnpm run typecheck   # TypeScript 类型检查
pnpm test            # 单元 + 服务端路由 / 代理测试（不依赖网络）
pnpm test:e2e        # Playwright 端到端测试（本机 Chrome，自动构建并启动 / 复用 8787）
pnpm run smoke:api   # API 健康检查 + 真实立创搜索冒烟
pnpm run verify:release
```

E2E 覆盖工作台、库存、入库、出库、数据中心、流水与撤销、全局搜索、标签打印、PWA 离线、移动端布局、模拟双端加密同步、在线立创搜索，以及 GitHub OAuth 直登与本机 Client ID 配置。在线立创用例依赖外部网络，离线时可单独跳过 `tests/e2e/live-lcsc.spec.ts`。

截至 **2026-12-28**，两套验证基线如下（测试总数以实际命令输出为准）：

| 基线 | 单元 / 服务端测试 | Web E2E | 说明 |
| --- | --- | --- | --- |
| **当前 `main`** | 15 个文件、352 个用例通过 | 17 个场景通过 | 含 OAuth 直登、本机 Client ID 配置；`typecheck`、`build`、`smoke:api` 通过。该基线尚未重新打包发布二进制 |
| **`v0.1.0` 发布构建** | 13 个文件、329 个用例通过 | 15 个场景通过 | 对应 tag `v0.1.0` 与 `release/0.1.0/`；另通过 9 步 Windows ↔ Android 跨端演练与 6 个发布产物校验；不含 OAuth 直登 |

详细测试分层与覆盖范围见[架构说明 §7](docs/ARCHITECTURE.md#7-测试分层)；本地证据文件与逐项结论见[验证证据索引](docs/verification/README.md)。

## 文档导航

完整阅读路径、版本口径与文档维护约定见[文档中心](docs/README.md)。常用入口：

| 文档 | 适合 | 内容 |
| --- | --- | --- |
| [用户指南](docs/USER_GUIDE.md) | 使用者 | 启动与访问、PWA / 手机使用、入库、库存维护、出库、撤销、导入导出与备份、多端同步与 OAuth 直登、设置、常见问题 |
| [架构与同步协议](docs/ARCHITECTURE.md) | 开发者 / 维护者 | 系统结构、数据模型、库存规则、同步协议、Git 代理与 OAuth、服务端 API、安全模型、独立软件封装、测试分层 |
| [独立软件发布说明](docs/RELEASE.md) | 使用者 / 发布者 | 0.1.0 产物清单、安装与签名、多端同步互通、从源码复现、验证记录、未覆盖项与已知边界 |
| [验证证据索引](docs/verification/README.md) | 验收 / 维护者 | 当前 `main` 与 `v0.1.0` 发布构建的验证结果与本地日志文件名 |
| [文档中心](docs/README.md) | 所有人 | 阅读路径、文档清单、版本与验证口径、截图索引、维护约定、术语表 |
| [发布归档说明](release/README.md) | 下载者 / 发布者 | 本地 `release/` 版本索引与产物入口（不纳入 Git） |
| [立创搜索页测试夹具说明](tests/fixtures/lcsc/README.md) | 开发者 | 离线 HTML 夹具的来源、结构与字段说明 |

## 已知边界与注意事项

1. **数据存储与备份**：所有库存、流水、设置、同步令牌与口令都在各端本地，没有中心数据库。Web 为浏览器站点 IndexedDB（换浏览器、清除站点数据或隐私模式会得到新工作区）；Windows 桌面为 `%APPDATA%\LanStock`，Linux 桌面为 `~/.config/LanStock`；Android 为应用私有 WebView 存储（`allowBackup=false`，卸载或清除应用数据会删除）。请定期在「数据中心」导出完整备份；备份不包含同步令牌与口令，恢复后再同步可能与云端历史流水合并。详见[用户指南 §1](docs/USER_GUIDE.md#1-开始之前)与 [§6](docs/USER_GUIDE.md#6-数据中心)。
2. **立创数据来源**：搜索接口与商品详情页是公开页面 / 接口，不是官方开放平台 API，可能调整、限流或变更字段；应用已做 5 分钟缓存、输入校验与中文错误提示，数据仅供参考，价格 / 库存 / 参数以立创官方页面为准，不提供历史价格趋势。旧版 HTML 搜索页会间歇性 302 到登录中心，默认不启用。
3. **Git 平台与 OAuth 验证边界**：GitHub、Gitee、GitLab 的请求形状与错误映射由服务端测试覆盖；跨端与端到端演练使用本机模拟 Git 上游，**未使用真实账号完成在线写入或真实 GitHub / GitLab OAuth 在线授权**。企业自建 GitLab、Gitee 企业版未支持；Gitee 不支持设备授权；当前不自动刷新 OAuth 令牌。`v0.1.0` 发布二进制不含 OAuth 直登。
4. **独立软件验证范围**：Windows x64 最终 ZIP 已实际运行；Windows arm64 与 Linux 各架构仅完成构建与架构 / 归档 / 权限校验（无 Linux 环境）；Android 在 Android 16 x86_64 模拟器完成启动、持久化与跨端同步，未在物理机、真实摄像头、系统打印或厂商 WebView 差异上逐一实测；未交付 macOS / iOS 构建。详见[发布说明 §6](docs/RELEASE.md#6-未覆盖项与已知边界)。
5. **签名、分发与更新**：Windows / Linux 桌面包未做商业代码签名（可能触发 SmartScreen）；Android 正式 APK 使用本地自动生成的发布密钥自签名（证书 SHA-256 见[发布说明](docs/RELEASE.md)），仅可安装 / 升级同签名包，未上架应用商店；不提供自动更新。升级 Android 前请妥善保管 `android/keystore/` 与 `android/keystore.properties`。
6. **安全与部署**：本地优先意味着设备本身的安全决定数据安全；桌面内嵌服务仅绑定 `127.0.0.1` 随机端口并使用每次启动随机生成的访问令牌，Renderer 开启 `contextIsolation` 与沙箱。若将 Web 服务部署到公网，应置于 HTTPS 反向代理与访问控制之后；Docker 配置尚未在本机验证。详见[架构说明 §5](docs/ARCHITECTURE.md#5-安全与威胁模型)。
7. **规模与非目标**：订单单次最多 500 行，BOM / 批量出库最多 1,000 行，库存导入最多 10,000 行；数万条流水的极大工作区会明显增加加解密与推送耗时。应用不执行采购下单、支付、收货、发票动作，不保存立创账号密码，也不抓取个人订单接口（订单通过导出文件 / 粘贴导入）。

---

LanStock · 为电子工程师与小团队打造的本地优先库存工作台。
