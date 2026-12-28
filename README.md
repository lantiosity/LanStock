# LanStock · 多端同步元器件库存管理软件

> 把每一颗元件，放在看得见的地方。

LanStock 是一套**本地优先、多端同步**的电子元器件库存工作台。它把「立创订单导入 → 包装二维码扫码 → 立创商城选料 → 手动补录」四种入库方式，「手动 / 扫码 / BOM 配料 / 批量」四种出库方式，以及多格式库存导入导出、完整审计流水和基于 Git 私有仓库的端到端加密同步，整合进一个可安装的 PWA，并基于同一套代码交付 **Windows（x64 / arm64）、Linux（x64 / arm64 / armv7l）、Android 独立软件**。

- **本地优先**：库存、流水、单据全部保存在浏览器 IndexedDB 中，不经过任何中心服务器；
- **多端同步**：登录 GitHub、Gitee 或 GitLab，在专用私有仓库中交换 AES-256-GCM 加密快照；
- **独立软件**：桌面端为自带运行时的 Electron 应用（内嵌无状态代理 + 稳定 `lanstock://app` 数据源）；Android 端为 Capacitor 应用（原生 HTTP 桥接，不依赖任何本地或远程 Node 服务）；
- **面向硬件工作流**：立创小包标签 `{on,pc,pm,qty,pdi,...}` 原生解析，BOM 缺料分析 + FIFO 跨批次分配，可撤销冲正；
- **开箱即用**：内置可一键载入 / 一键清除的演示工作区，桌面与手机端均有完整响应式界面。

![工作台](docs/screenshots/dashboard.png)

## 目录

- [功能总览](#功能总览)
- [独立软件（Windows / Linux / Android）](#独立软件windows--linux--android)
- [界面预览](#界面预览)
- [快速开始](#快速开始)
- [构建独立软件](#构建独立软件)
- [入库：四种方式](#入库四种方式)
- [出库：四种方式](#出库四种方式)
- [多格式导入、导出与备份](#多格式导入导出与备份)
- [多端同步](#多端同步)
- [安装为 PWA 与手机使用](#安装为-pwa-与手机使用)
- [技术架构](#技术架构)
- [测试与质量](#测试与质量)
- [已知边界与注意事项](#已知边界与注意事项)
- [文档](#文档)

## 功能总览

| 模块 | 能力 |
| --- | --- |
| 工作台 | 库存健康度、估值与分类构成、14 天出入库节奏、需补货清单、最近动态、今日入库/出库、低库存提醒 |
| 库存管理 | 按物料 × 库位 × 批次管理；关键词/状态/分类/库位筛选；多种排序；移动端卡片与桌面表格；详情抽屉；参数、规格书与商品页链接；安全库存、MOQ、移动加权成本；盘点；归档/恢复；标签打印 |
| 入库 | ① 立创 / 嘉立创订单文件或粘贴文本导入（列自动识别、发货数量优先、防重复）② 包装二维码扫码（摄像头 / 图片 / 扫码枪 / 粘贴，pdi 去重，自动补全立创资料）③ 立创商城在线搜索（人民币阶梯价、库存、参数，一键入库）④ 手动录入（可按 C 编号带出资料） |
| 出库 | ① 手动出库（按比例快捷填数、实时预览）② 扫码出库（LanStock 标签直达，立创包装码找库存，多批次可选）③ BOM 配料（缺料分析、FIFO、手动改选、允许部分出库）④ 批量出库（CSV/Excel/粘贴） |
| 流水 | 单据级时间线、按类型/日期/关键词筛选、展开明细、CSV / Excel 导出；撤销入库/出库/调整时追加冲正单，不删除原记录 |
| 数据中心 | CSV / Excel / JSON 库存导入（列映射、三种导入方式、逐行校验预览）；CSV / Excel / JSON 导出；四类模板下载；完整本地备份与恢复 |
| 多端同步 | GitHub / GitLab OAuth 设备授权直接登录（可选，无需手动令牌）或访问令牌；Gitee 访问令牌；创建私有仓库或绑定已有私有仓库；拒绝公开仓库；端到端加密或明文模式；手动同步 + 自动同步；设备列表；同步日志；安全设置与口令更正；断开同步 |
| 全局体验 | `Ctrl+K` 全局搜索（物料与功能）、Toast、确认对话框、响应式适配、PWA 离线外壳、深色侧栏 + 纸张质感视觉系统 |
| 独立软件 | Windows x64/arm64 与 Linux x64/arm64/armv7l 便携桌面软件；Android 通用 APK；桌面与 Android 共用本地优先引擎和同一 AES-256-GCM 同步协议 |

## 独立软件（Windows / Linux / Android）

`release/` 目录按版本归档可直接分发的独立软件：总入口见 [release/README.md](release/README.md)，当前最新版本记录在 `release/LATEST`。`0.1.0` 版本说明、清单与校验值见 [release/0.1.0/README.md](release/0.1.0/README.md)、[release/0.1.0/manifest.json](release/0.1.0/manifest.json) 与 [release/0.1.0/SHA256SUMS.txt](release/0.1.0/SHA256SUMS.txt)；完整发布说明与验证范围见 [docs/RELEASE.md](docs/RELEASE.md)。

> 应用名统一为 **LanStock**，当前初始版本为 **0.1.0**（Android `versionCode=1`）。

| 平台 | 架构 | 发布文件 | 使用方式 | 验证范围 |
| --- | --- | --- | --- | --- |
| Windows | x64 | `release/0.1.0/desktop/LanStock-0.1.0-windows-x64-portable.zip` | 解压后双击 `LanStock.exe` | **最终 ZIP 实测**：解压启动、在线立创搜索、写入 13 条演示库存、关闭重启后数据保留 |
| Windows | arm64 | `release/0.1.0/desktop/LanStock-0.1.0-windows-arm64-portable.zip` | 解压后双击 `LanStock.exe` | 已构建并校验 PE 架构 `ARM64`；本机为 x64，未实际运行 arm64 二进制 |
| Linux | x64 | `release/0.1.0/desktop/LanStock-0.1.0-linux-x64.tar.gz` | 解压后 `./LanStock`（可选 `./install-desktop.sh`） | 已校验 ELF `x86-64`、可执行位、`chrome-sandbox` SUID 位与归档内容；无 Linux 实机未运行 |
| Linux | arm64 | `release/0.1.0/desktop/LanStock-0.1.0-linux-arm64.tar.gz` | 同上 | 已校验 ELF `AArch64` 与归档；未实机运行 |
| Linux | armv7l（32 位 ARM） | `release/0.1.0/desktop/LanStock-0.1.0-linux-armv7l.tar.gz` | 同上 | 已校验 ELF `ARM` 与归档；该目标使用仍提供 armv7l 预编译包的 Electron 40.10.6 LTS 分支，未实机运行 |
| Android | 通用（arm64-v8a / armeabi-v7a / x86 / x86_64） | `release/0.1.0/android/LanStock-0.1.0-android-universal.apk` | 传输到 Android 8.0+ 设备安装（需允许未知来源应用） | **Android 16 模拟器实测**：安装、启动、本地库存、重启持久化；桥接的在线立创/Git 请求经测试包验证；最终正式包另行安装启动与安全配置核验 |

所有桌面与 Android 端都可以作为同步设备加入**同一个** Git 私有仓库：使用相同的仓库与同步口令即可。验证时使用本机模拟 GitHub REST 上游完成了 **Windows 桌面（Electron）↔ Android 模拟器** 的真实双端流程：创建私有仓库 → 端到端加密上传 → 第二设备绑定拉取 13 条库存 → 两端离线各自新增 → 双向合并到 15 条 → 远端全程保持密文 → Android 强制停止重启后数据与同步配置保留。

> 当前发布包均为本地自签名/未签名构建（Windows SmartScreen 或 Android“未知来源”会有提示）；不含应用商店上架、代码签名证书或自动更新服务。Linux 与 Windows arm64 未在目标机器上实际运行，详见 [已知边界与注意事项](#已知边界与注意事项)。

## 界面预览

| 库存管理 | 立创商城搜索 |
| --- | --- |
| ![库存管理](docs/screenshots/inventory.png) | ![立创商城搜索](docs/screenshots/lcsc-search.png) |

| BOM 配料出库（缺料分析） | 直接登录授权（OAuth 设备授权） |
| --- | --- |
| ![BOM 配料](docs/screenshots/bom-outbound.png) | ![直接登录授权](docs/screenshots/oauth-login.png) |

| Windows 桌面独立版 | Android 独立版（多端同步） |
| --- | --- |
| ![Windows 桌面版](docs/screenshots/windows-desktop.png) | ![Android 多端同步](docs/screenshots/android-sync-connected.png) |

| 移动端工作台 | 移动端库存 |
| --- | --- |
| ![移动端工作台](docs/screenshots/mobile-dashboard.png) | ![移动端库存](docs/screenshots/mobile-inventory.png) |

## 快速开始

### 环境要求

- Node.js **22 LTS 或更高版本**（开发与验证使用 Node 26）；构建 Android 使用 Capacitor 9 CLI，需 **Node.js 24+**
- pnpm **10+**（开发与验证使用 pnpm 12.31；`package.json` 中含 pnpm 12 生成的 `pnpm-workspace.yaml`）
- 推荐使用最新版 Chrome / Edge；Safari（iOS 16.4+）与 Firefox 也可使用基础功能

### 启动

```powershell
# 1. 安装依赖
pnpm install

# 2. 构建并启动生产版本（前端静态资源 + API 代理，端口 8787）
pnpm run build
pnpm start

# 浏览器打开
http://localhost:8787
```

Windows 用户也可以直接双击 `start-lanstock.bat`，或运行：

```powershell
.\start-lanstock.ps1
```

首次启动自动安装依赖并构建，随后打开 <http://localhost:8787>。

### 开发模式

```powershell
pnpm run dev
# 前端：http://localhost:5173 （/api 代理到 8787）
# API ：http://localhost:8787
```

### 环境变量

服务端无需任何密钥。复制 `.env.example` 为 `.env` 可按需修改（`pnpm start`、开发模式 API 与 Vite 的 `/api` 代理以及快捷启动脚本都会读取；命令行中已设置的环境变量优先于 `.env`）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 服务监听端口 |
| `HOST` | `0.0.0.0` | 监听地址；设为 `127.0.0.1` 可仅允许本机访问 |
| `LANSTOCK_GITHUB_OAUTH_CLIENT_ID` | 空（未启用） | 可选。GitHub OAuth App 的公开 Client ID；配置后启用 GitHub 直接登录授权。无需 Client Secret；Android 构建对应 `.env.android.local` 中的 `VITE_GITHUB_OAUTH_CLIENT_ID` |
| `LANSTOCK_GITLAB_OAUTH_CLIENT_ID` | 空（未启用） | 可选。GitLab OAuth Application 的公开 Application ID（需要 GitLab 17.1+）；Android 构建对应 `.env.android.local` 中的 `VITE_GITLAB_OAUTH_CLIENT_ID` |

> OAuth Client ID 是公开信息而不是密钥，**不要**把 Client Secret 写入项目或提交到仓库。未在部署环境配置时，也可在同步中心的本机配置入口填写 Client ID（仅保存在当前设备）；部署级配置优先。详见下方[直接登录授权](#直接登录授权github--gitlab)。

### 可选：Docker 部署

```bash
docker compose up -d --build
# 访问 http://localhost:8787
```

> 说明：本机验收环境未安装 Docker，`Dockerfile` 与 `docker-compose.yml` 已按标准多阶段构建编写，但未在本机实际执行 `docker build`。

### 构建独立软件

桌面端使用 `@electron/packager` 打包；打包脚本会按目标架构从镜像下载 Electron ZIP（默认 npmmirror，可用环境变量 `ELECTRON_MIRROR` 覆盖）并校验官方校验和，因此打包过程不依赖本机已安装对应平台的 Electron。Android 端使用 Capacitor 9 + Gradle；本机验证环境为 JDK 25、Android SDK Platform 37、Build-Tools 37.0.0，Capacitor CLI 要求 Node.js 24+。在新的开发机上首次执行 `pnpm install` 后，如需运行 `pnpm run desktop:dev`，先执行一次 `pnpm run electron:install`（Electron 45 不再通过 postinstall 自动下载本地开发用可执行文件）。

```powershell
# 桌面：Windows x64 / arm64 + Linux x64 / arm64 / armv7l（无需管理员权限）
pnpm run build:desktop

# 可选：只构建部分目标，复用已构建的界面与主进程
node scripts/build-desktop.mjs --platform linux --arch arm64 --skip-build

# Android：构建 dist-android → cap sync → Gradle assembleRelease → 正式签名 APK + 签名校验
pnpm run build:android

# 校验当前版本产物的 SHA-256、PE/ELF 架构、归档权限、APK 正式配置与发布索引
pnpm run verify:release

# 校验清单、检查遗留文件并重新生成 release/<version>/README.md 等索引文件
pnpm run release:organize
```

- **桌面签名说明**：Windows 与 Linux 桌面二进制当前未使用商业代码签名证书；Windows 首次运行可能出现 SmartScreen 提示。
- **Android 签名说明**：`build:android` 会在首次运行时于 `android/keystore/lanstock-release.jks` 生成发布密钥，并在 `android/keystore.properties` 保存本地随机口令（两者均被 `.gitignore` 忽略）。**请备份这两个文件**，后续升级 APK 需要同一签名；它们不应提交到公共仓库。当前 APK 为本地自签名，未上架应用商店。
- **发布目录**：桌面与 Android 产物统一归档到 `release/0.1.0/desktop/` 与 `release/0.1.0/android/`；构建脚本会更新 `release/0.1.0/manifest.json`、`SHA256SUMS.txt`、版本 `README.md` 以及顶层 `release/README.md` 与 `release/LATEST`。
- **跨端联调自动化**：`pnpm run build:android:e2e` 会临时构建一个仅供自动化测试的 APK（开启 WebView 调试、允许本地 `http://127.0.0.1:19555` 明文访问、把 Git 上游指向本机模拟 GitHub 服务；完成后自动恢复所有临时改动，产物放在 `build/android-e2e/`，不进入 `release/`）。启动 Android 模拟器后运行 `pnpm run test:cross-device`，即可复现 Windows Electron ↔ Android 的双端加密同步演练（脚本会自动启动/关闭模拟 Git 上游、安装测试包、使用 `adb reverse` 并校验两端库存、重启持久化与远端的密文）。
- **清理与重构建**：`cache/`、`build/` 为可再生的中间产物；`release/` 为按版本归档的发布产物；`android/app/build/` 为 Gradle 输出；以上均已在 `.gitignore` 中忽略。

### 第一次打开

1. 空工作台会显示引导页，点击 **「载入演示数据，先逛一圈」** 可立即生成一套完整示例：13 个库存条目、订单 / 扫码 / 商城入库、BOM 出库、批量出库、盘点与今日动态。
2. 演示数据全部带有演示标记，可在工作台顶部横幅或「设置」中一键清除，不影响你录入的真实数据。
3. 点击顶部搜索框或按 `Ctrl+K` 可以搜索物料与功能页面。

## 入库：四种方式

所有入库方式都会先经过校验或预览，并在确认后写入一张可撤销的入库单与库存流水。同一物料 + 库位 + 批次会自动合并，成本按移动加权平均计算。

### 1. 导入嘉立创 / 立创订单

入口：**入库 → 导入嘉立创 / 立创订单**（`/inbound/order`）

- 支持上传 `.xlsx` / `.xlsm` / `.csv` / `.tsv` / `.txt`，或直接粘贴表格 / 文本；
- 自动识别表头，兼容常见列名：`商品编号`、`厂家型号`、`商品名称`、`品牌`、`封装`、`订购数量(修改后)`、`发货数量`、`单价`、`订单编号`、`下单时间` 等；
- 数量取值优先 `发货数量`（>0 时），否则取订购数量；你可以在预览中逐行修改数量与单价；
- 识别订单号元数据与文件名中的订单号；有订单号时，重复导入整张订单会被拦截；逐行 `sourceKey` 在服务端写入时再次校验；
- 行内可点击「从立创补全缺项」按 C 编号补齐型号、品牌、封装、描述与参考价（失败不影响导入）；
- 单次最多 500 行；旧版 `.xls` 请在 Excel / WPS 中另存为 `.xlsx` 或 CSV。

### 2. 扫描立创元件包装二维码

入口：**入库 → 扫描立创元件包装码**（`/inbound/scan`）

- 支持摄像头连续扫码（ZXing，优先后置摄像头）、从二维码图片识别、USB 扫码枪（回车提交）、直接粘贴内容；
- 原生解析立创小包标签的非标准 JSON 键值格式，例如：

```text
{on:SO20261228002,pc:C7420365,pm:SS34,qty:100,mc:12,cc:34,pdi:DEMO-SCAN-0001,hp:01}
```

  - `on` 订单号；`pc` 立创编号；`pm` 型号；`qty` 数量；`pdi` 包装唯一码（用于防重复入库）；
  - 同时支持标准 JSON、纯 C 编号、立创商品链接（包含编号时）与 LanStock 自己的物料标签（自动跳转扫码出库）。
- 识别后按 `pc` 自动向立创数据源补全品牌、封装、分类、规格参数、参考库存与**当前数量档**的人民币参考价；
- 同一 `pdi` 已入库时自动拦截并禁用确认按钮；撤销原入库单后会释放该 `pdi`，可重新扫码；
- 补全失败（网络 / 上游不可用）时仍允许使用码内信息手动继续入库；
- 演示：填入示例包装码 `{on:SO20261228002,pc:C7420365,pm:SS34,qty:100,mc:12,cc:34,pdi:DEMO-SCAN-0001,hp:01}` 点击「识别内容」，确认入库后可再次扫描同一码观察防重复效果。

### 3. 搜索立创商城

入口：**入库 → 搜索立创商城并入库**（`/inbound/lcsc`）

- 默认数据源为立创中国站公开商品搜索接口（`lceda.cn/api/eda/product/search`），返回人民币阶梯价、库存、品牌、封装、分类、参考图片与规格书链接；每页 30 条，支持真实分页（最多 50 页）；
- 查询单号可查看商品页与数据手册；打开「入库」弹窗后，数量变化会自动匹配对应阶梯价，也可手动修改单价；
- 支持按「本页有货」筛选、按价格或库存排序；每条结果可跳转立创商品页核对实时信息；
- 通过 C 编号精确查询单个商品（用于手动入库的「带出资料」、扫码补全、订单缺项补全）时，会额外抓取商品详情页参数表（最多 80 项）；
- 服务端对搜索结果缓存 5 分钟（最多 100 条，附近似 LRU 淘汰）并对同 key 并发请求去重；
- 旧版 `so.szlcsc.com/global.html?...&page=N` 页面解析器保留为兼容实现（`createLcscService({ upstream: 'html' })`）；由于该页面会间歇性 302 到登录中心，默认不启用。

> 数据说明：以上为公开页面 / 接口的参考数据，不代表立创商城官方 API 或实时报价承诺；价格、库存、参数与规格书请以立创商城官方页面为准。本项目与立创商城、嘉立创、GitHub、Gitee、GitLab 均无隶属或背书关系。

### 4. 手动录入

入口：**入库 → 手动录入物料**（`/inbound/manual`）

- 型号与立创编号至少填一项；分类留空时自动推断（也可手动选择）；
- 支持填写品牌、封装、描述、数量、采购单价、库位、批次、安全库存、MOQ、供应商、数据手册链接、商品页链接、备注；
- 输入 C 编号并点击「带出资料」可从立创数据源补全型号、品牌、封装、描述、参考单价、起订量、链接与参数；
- 右侧实时预览：合并到已有条目 / 新建条目、入库前后库存、加权均价变化、金额与低库存状态。

## 出库：四种方式

所有出库按**移动加权平均成本**记账，写入出库单与明细流水；同一物料的多批次按入库时间 FIFO 分配。撤销出库单会按原批次返还库存并恢复加权均价。

### 1. 手动出库

`/outbound/quick`：搜索并选择某个具体库存条目（库位 + 批次）→ 输入数量或使用 25% / 50% / 全部出库快捷按钮 → 填写项目与备注 → 预览出库后库存与成本 → 确认。超出可用库存时按钮禁用并给出原因。

### 2. 扫码出库

`/outbound/scan`：

- 扫 LanStock 物料标签（`lanstock://item/<id>`）→ 直接进入该条目的出库表单；
- 扫立创包装码 / 输入 C 编号或型号 → 在库存中寻找有货条目；若同一物料有多个库位 / 批次，会列出候选供你选择；预填数量取二维码数量与该条目库存的较小值；
- 未匹配 / 库存为 0 时给出明确提示以及「去立创搜索并入库」「手动录入物料」入口。

### 3. BOM 配料出库

`/outbound/bom`：

- 支持上传 `.xlsx` / `.xlsm` / `.csv` / `.tsv` / `.txt`，或粘贴带表头的表格（含从 Excel / WPS 直接复制）；单次最多 1,000 行；
- 自动识别立创 EDA、Altium、KiCad 与常见供应链 BOM 的以下列（中英文均可）：

  | 语义 | 可识别列名示例 |
  | --- | --- |
  | 位号 | 位号 / Designator / RefDes / Reference |
  | 数量 | 数量 / Quantity / Qty / 单板用量 |
  | 值 / 规格 | Comment / Value / 值 / 备注 / 规格 |
  | 封装 | Footprint / Package / 封装 |
  | 制造商型号 | Manufacturer Part / MPN / 厂家型号 / 型号 |
  | 立创编号 | Supplier Part / 立创编号 / 商品编号 / 编号 / LCSC Part |
  | 描述 | Description / 描述 / 名称 |

- 相同物料自动合并（优先按立创编号，其次按型号或「值 + 封装」），位号合并展示；
- 项目名称默认识别 BOM 中的 `项目名称: …`，否则取文件名（粘贴时可手动填写）；
- 需求 = 每套用量 × 计划生产套数；匹配顺序：立创编号 → 型号 → 「值 / 备注」；匹配错误或未匹配的行可在表格最后一列手动改选库存条目；
- 缺料时整单拦截（默认安全模式）；开启「允许部分出库」后仅出库有货部分，缺料行不会生成出库流水；
- 确认前只做规划，不修改库存；确认后按每个物料的批次分配明细写入出库单。

### 4. 批量出库

`/outbound/bulk`：上传或粘贴领料清单（`立创编号, 型号, 出库数量, 备注` 或对应英文/别名列），按立创编号优先、型号其次匹配，缺料处理方式同 BOM。适合教学套件、维修包与备料清单。

## 多格式导入、导出与备份

入口：**数据中心**（`/data`），部分导出入口也位于库存管理工具栏。

### 库存导入

- 支持 `.xlsx` / `.xlsm` / `.csv` / `.tsv` / `.txt` / `.json`，单次最多 10,000 行；
- CSV 自动识别 UTF-8 / UTF-16 BOM 与 GB18030（中文 Excel 另存的 CSV）；
- 自动映射中英文列名，进入预览后可逐列修改映射，至少映射「立创编号」或「型号」之一；
- 支持的字段：立创编号、型号、品牌、封装、分类、描述、库存数量、库存单价(¥)、库位、批次、安全库存、供应商、最小起订量、数据手册、商品链接、备注；
- 三种导入方式：

  | 方式 | 行为 |
  | --- | --- |
  | **合并累加库存** | 按「物料 + 库位 + 批次」匹配已有条目并累加数量、重算均价；数量为 0 的行只创建 / 更新物料档案 |
  | **盘点覆盖库存** | 用表格数量覆盖匹配条目的库存并写入差额调整流水；表格中未出现的现有条目不处理；新物料直接新建 |
  | **仅更新物料信息** | 只创建或更新档案字段，忽略数量，不产生库存流水 |

- 导入前逐行校验：无效行标红并说明原因，有效行仍可导入；最终确认前会再次弹出摘要；
- JSON 支持 `lanstock-inventory` 导出文件、纯数组、`{ items: [...] }` 或完整同步快照。

### 库存导出

- **Excel（.xlsx）**：带品牌色表头、冻结首行、自动筛选、列宽与数字格式；
- **CSV（.csv）**：UTF-8 带 BOM，可直接用 Excel / WPS 打开；
- **JSON（.json）**：结构化数据，可被本应用再次导入；
- 库存页可导出当前筛选结果（包括已归档、待补货等视图）；数据中心导出全部在库条目；
- 流水页可将当前筛选的流水导出为 CSV / Excel 明细。

### 完整本地备份与恢复

- 「导出完整备份」生成 `lanstock-backup-*.json`，包含所有物料（含归档）、流水与单据，不包含同步令牌与口令；
- 「从备份恢复」会用备份替换本机库存、流水与单据（设置和同步绑定保留）；恢复时先校验结构并经由流水重算库存；建议恢复前先导出当前备份；
- 若已连接多端同步，下次同步仍会与云端合并（不会删除已同步到其他设备的历史流水）；需要彻底重开时请断开同步并新建同步仓库。

### 模板下载

数据中心提供库存导入、订单导入、BOM 配料、批量出库四类 CSV 模板；订单、BOM、批量出库页面也有对应下载按钮。

## 多端同步

入口：**多端同步**（`/sync`）

### 工作原理

1. 每台设备独立运行 LanStock（数据保存在当前设备本地的 IndexedDB：Web 为浏览器站点存储，Windows / Linux / Android 独立软件为应用存储），不需要公网 IP、NAS 或中心服务器；
2. 在一个 Git 平台创建**专用私有仓库**，数据交换文件为仓库根目录下的 `lanstock-sync.json`；
3. 启用端到端加密时，文件内容为 AES-256-GCM 密文；密钥由同步口令经 PBKDF2-HMAC-SHA256（310,000 次迭代、随机盐）派生；
4. 每次同步：读取远端 → 用口令解密 → 与本地合并（并集 + HLC LWW + 流水重算库存）→ 写回本地 → 重新加密 / 打包并提交远端；若提交冲突，自动重读远端并重试，最多 3 次；
5. 访问令牌与同步口令仅保存在当前设备本地的 IndexedDB（meta 表）中，不写入仓库，不发送给 LanStock 服务端存储；服务端代理仅转发当前请求；
6. 仓库必须为 **Private（私有）**；公开仓库会被拒绝绑定。

### 直接登录授权（GitHub / GitLab）

GitHub 与 GitLab（17.1+）支持 **OAuth 2.0 设备授权（Device Authorization Grant）** 直接登录，无需手动创建/粘贴访问令牌，也不需要 Client Secret：

1. 在“多端同步 → 选择平台并登录”中点击「使用 GitHub / GitLab 授权登录」；
2. 浏览器会打开平台授权页面（GitLab 的链接可自动带出用户码）；页面内显示一次性代码与倒计时，可在应用内复制代码、重新打开授权页或取消；
3. 在浏览器中确认授权后，应用自动轮询并换取访问令牌，验证账号后进入下一步（创建 / 绑定私有仓库）。授权被拒绝、代码过期或网络异常时会给出中文提示并可重新发起。

首次使用需要一个 OAuth App 的公开 Client ID，可任选一种方式配置：

- **部署级配置（推荐）**：GitHub 在 [OAuth Apps](https://github.com/settings/developers) 新建应用并勾选 **Enable Device Flow**；GitLab 在 [Applications](https://gitlab.com/-/user_settings/applications) 新建应用（Redirect URI 可填 `http://localhost`，scopes 选择 `api`）。Web/桌面端将 Client ID 写入 `.env` 的 `LANSTOCK_GITHUB_OAUTH_CLIENT_ID` / `LANSTOCK_GITLAB_OAUTH_CLIENT_ID`；Android 构建时写入 `.env.android.local`（已忽略、不提交）的 `VITE_GITHUB_OAUTH_CLIENT_ID` / `VITE_GITLAB_OAUTH_CLIENT_ID`。部署/构建级配置优先于本机配置。
- **设备级配置（无需重启服务或重构建 Android）**：在同步页展开「管理员：配置 OAuth Client ID」，粘贴公开的 Client ID 并保存；它只保存在当前设备的 `localStorage`，随 start / poll 请求传给本地服务或 Android 桥接。可随时在面板中移除。
- 未配置时直接登录按钮保持禁用并显示配置入口，仍可使用访问令牌；**Gitee 暂不支持设备授权，请继续使用个人访问令牌**。
- **权限与安全**：GitHub 请求 `repo`，GitLab 请求 `api`；Client Secret 不参与也不应存放在应用或仓库中。访问令牌通过本地代理/Android 原生桥接换取后与手动令牌保存在同一本地位置（IndexedDB），不写入仓库、不记录日志。GitHub/GitLab 令牌有效期由平台及 OAuth App 设置决定，过期后需重新授权或使用访问令牌（当前不自动刷新令牌）。

### 三步开启（第一台设备）

1. **选择平台并登录**：GitHub / GitLab 可直接点击「使用 … 授权登录」完成 OAuth 设备授权，或填写访问令牌；Gitee 请填写访问令牌；
   - GitHub：推荐 Classic Personal Access Token，勾选 `repo`；[创建令牌](https://github.com/settings/tokens/new?scopes=repo&description=LanStock%20Sync)
   - Gitee：私人令牌，勾选 `projects`；[创建令牌](https://gitee.com/profile/personal_access_tokens)
   - GitLab：Personal Access Token，勾选 `api`；[创建令牌](https://gitlab.com/-/user_settings/personal_access_tokens)
2. **创建新仓库**（默认 `lanstock-sync`，也可改名）或选择「绑定已有仓库」并填写 `owner/repo`；
3. **设置同步口令**（至少 8 位，启用端到端加密时）→ 点击「创建私有仓库并开始同步」/「绑定仓库并开始同步」。

### 接入其他设备

在新设备（电脑、手机或平板）打开同一个 LanStock 地址，或安装 Windows / Linux / Android 独立软件：

1. 多端同步 → 用**同一个 Git 账号**直接授权登录（GitHub / GitLab）或验证访问令牌；
2. 选择「绑定已有仓库」，填写 `owner/repo`（例如 `lan-dev/lanstock-sync`）；
3. 输入**完全相同的同步口令** → 开始同步，即可拉取全部物料、流水与单据。

> 新设备首次绑定远端加密数据时如果口令输错：会显示「上次同步失败」。点击「安全设置」，输入正确口令并保存，即可无需断开重连完成更正。

### 合并与冲突策略

| 数据 | 合并策略 |
| --- | --- |
| 物料条目（`items`） | 元数据（名称、库位、安全库存、备注等）按 HLC（混合逻辑时钟）做 Last-Write-Wins；归档是软删除并会传播 |
| 库存流水（`movements`） | 只追加（append-only），按 UUID 取并集，不丢操作 |
| 单据（`operations`） | 只追加，撤销通过新增冲正单表达，原单保留 |
| 库存与成本 | 合并后按流水时间顺序重新计算库存数量与移动加权均价，两端结果确定一致 |
| 并发出库超卖 | 若两台设备离线把同一批库存出成负数，合并时为每项生成确定性 ID 的「同步冲突校正」调整单补足差额并保留说明，两端生成同一张校正单 |
| 撤销入库后重扫 | 去重检查只考虑未被冲正的有效入库单；撤销后对应 pdi / 订单行可重新入库 |

**重要语义**：同步是“并集合并”，不是删除同步。你清空本机数据或清除演示数据后，如果云端 / 其他设备仍有这些流水，下次同步会重新合并回来。若要从零开始一个全新工作区，请断开同步并创建一个新的同步仓库（或使用新工作区）。

### 自动同步与安全设置

- 默认开启「自动同步」：启动后约 1.5 秒自动拉取一次；本地数据变化后延迟约 8 秒自动同步；也可随时点击「立即同步」；
- 安全设置中可关闭端到端加密（明文模式，不推荐）或更换口令；更换口令时当前设备会用旧口令读取远端、用新口令重新加密写入，**其他设备也必须改为相同新口令**才能继续同步；
- 忘记口令无法从仓库恢复，只能新建同步仓库重新开始；
- 断开同步会删除本机保存的令牌、口令与同步记录，但保留本机库存数据与云端仓库文件。

> 实测范围说明：GitHub / Gitee / GitLab 的 REST 请求形状、错误映射与重试由服务端单元测试覆盖；多设备完整同步流程在端到端测试中通过模拟 Git 代理验证。由于验收环境不持有三个平台的真实账号令牌，未对真实私有仓库做真人在线写入实测；如平台接口或权限策略变更，页面会显示对应的中文错误提示。

## 安装为 PWA 与手机使用

- 桌面 Chrome / Edge：地址栏右侧「安装」图标，或浏览器菜单 →「安装 LanStock」；
- Android Chrome：菜单 →「安装应用 / 添加到主屏幕」；
- iOS Safari：分享 →「添加到主屏幕」；
- Service Worker 会预缓存应用外壳与静态资源；已验证断网重载后仍可查看、操作本地库存（立创搜索、同步与在线补全需要网络）。

### 手机访问与摄像头 / HTTPS

- 同一局域网内，手机可访问启动日志里打印的 `http://<电脑局域网 IP>:8787`；
- **浏览器只在 HTTPS 或 localhost 下允许调用摄像头**（PWA 安装通常也要求 HTTPS，localhost 除外）。手机通过局域网 HTTP 打开时，扫码页会提示无法调用摄像头，但仍可用「从图片识别」、扫码枪或粘贴内容完成扫码；
- 要在手机上使用摄像头与安装 PWA，请通过带 HTTPS 的反向代理（Caddy、Nginx、Cloudflare Tunnel、Tailscale Serve 等）暴露 8787 端口，或仅在电脑本机 `http://localhost:8787` 使用；
- 每台设备的本地数据互相独立（Web 为浏览器站点存储，桌面与 Android 为各自应用数据）；请通过多端同步保持一致，不要清除浏览器站点数据、删除桌面用户数据目录或清除 Android 应用数据（会同时清除本地库存、令牌与口令）。

## 技术架构

```text
┌──────────────────────────── 浏览器 / PWA ────────────────────────────┐
│  React 19 + Vite 8 + TypeScript（严格模式）                            │
│  ├─ 页面与组件（响应式 + Radix 无障碍浮层 + 自研设计系统 CSS）            │
│  ├─ 领域层：FIFO 出库规划、移动加权成本、JSON/CSV/XLSX 解析、HLC/合并/加密 │
│  ├─ Dexie / IndexedDB（lanstock）：items / movements / operations / …   │
│  └─ 同步引擎：只追加流水并集 + HLC LWW + AES-256-GCM + 冲突重试          │
└───────────────┬──────────────────────────────┬────────────────────────┘
                │ /api/lcsc/*                  │ /api/git/*
                ▼                              ▼
┌──────────────────────────── Express 5 代理（无状态、无数据库）───────────┐
│  立创中国站公开商品搜索接口（LCEDA）→ 映射 / 缓存 / 错误归一化             │
│  GitHub / Gitee / GitLab REST 代理（不记录令牌、错误脱敏、超时控制）       │
│  静态托管 dist + Service Worker + SPA 回退 + 安全响应头                    │
└─────────────────────────────────────────────────────────────────────────┘
```

### 目录结构

```text
.
├─ src/
│  ├─ App.tsx / main.tsx           路由、Provider 装配、PWA 注册
│  ├─ components/                  布局外壳、UI 基元、库存抽屉、扫码器、文件拖放等
│  ├─ context/                     App / Sync / Toast / Confirm 上下文
│  ├─ db/                          Dexie 数据库、仓储（全部库存规则入口）、演示数据
│  ├─ lib/                         成本、库存规划、解析器、导出、标签、同步引擎
│  │  └─ native/                   Android 原生 HTTP 适配与 /api 桥接
│  ├─ pages/                       工作台、库存、入库/出库子页、流水、数据中心、同步、设置
│  ├─ styles/                      设计令牌、外壳、页面与响应式样式
│  └─ types.ts                     领域模型
├─ server/                         Express 应用、立创代理、Git 平台代理
├─ desktop/main.ts                 Electron 主进程（自定义协议、内嵌服务、安全策略）
├─ android/                        Capacitor Android 原生工程（图标、Manifest、Gradle）
├─ shared/contracts.ts             前后端 API 契约与立创 / Git 类型
├─ capacitor.config.json           Android 应用配置
├─ build-resources/                自动生成的桌面 icon.ico / icon.png
├─ release/                        按版本归档的发布产物（README/LATEST + <version>/）
├─ tests/
│  ├─ unit/                        领域、解析、仓储、同步合并/加密、演示数据
│  ├─ server/                      立创 HTML 兼容解析、LCEDA 映射、三平台 Git 请求形状
│  └─ e2e/                         Playwright 端到端（含模拟双端同步、PWA 离线、在线立创搜索）
├─ scripts/                        构建、模拟 Git 上游、跨端联调、发布校验与 API 冒烟
├─ docs/                           用户指南、架构文档、截图
├─ Dockerfile / docker-compose.yml
└─ start-lanstock.ps1 / .bat / .sh
```

### 独立软件封装（同一套代码，多种运行时）

| 端 | 界面与路由 | 数据存储 | 立创 / Git 请求路径 |
| --- | --- | --- | --- |
| Web / PWA | Vite 静态包，`BrowserRouter`，注册 Service Worker | 浏览器 IndexedDB | 同源 `/api/*` → `pnpm start` 的 Express 服务 |
| Windows / Linux 桌面 | Electron 内置 Chromium 加载 `lanstock://app/`，`HashRouter`，不注册 SW | Chromium IndexedDB，位于系统用户数据目录（稳定协议来源保证跨重启不丢失） | `lanstock://app/api/*` → 主进程协议处理器 → 内嵌 Express（仅 `127.0.0.1` 随机端口 + 每次启动随机访问令牌） |
| Android | Capacitor WebView 加载 `https://localhost/`，`HashRouter`，不注册 SW | WebView IndexedDB，应用私有数据目录（`allowBackup=false`） | 应用内 `fetch` 拦截同源 `/api/*` → `src/lib/native/android-bridge.ts` → `CapacitorHttp` 原生请求 → 直接访问 LCEDA / Git 平台 |

- **桌面端**（[desktop/main.ts](desktop/main.ts)）：`desktop/main.ts` 与 `server/app.ts` / `server/git.ts` / `server/lcsc.ts` 被打包为单个 `main.cjs`（仅 `electron` 为外部依赖），因此安装包不需要携带 `node_modules`。渲染进程关闭 Node 集成，启用 `contextIsolation`、沙箱与 `webSecurity`；外部链接交给系统浏览器；导出文件弹出系统“另存为”；摄像头权限仅授予 `lanstock://app` 来源。
- **Android 端**（[src/lib/native/android-bridge.ts](src/lib/native/android-bridge.ts) 与 [android](android)）：WebView 内直接复用服务端同一份 `createGitService` / `createLcscService` 与 `shared/contracts`，只把底层 `fetch` 替换为 `CapacitorHttp` 原生实现；`/api` 路由的输入校验、中文错误映射与桌面/Web 保持一致。`server/git.ts` 的 Base64 解码已改为标准 Web API（`atob` + `TextDecoder`），不再依赖 Node `Buffer`。Android 硬件返回键接入 WebView 历史；清单声明 `CAMERA`（`required=false`）与 `INTERNET`，正式包不开启 WebView 调试、不允许明文流量。
- **联调开关**：`createGitService({ baseUrls })` 与 Android 桥接的 `gitBaseUrls` 仅用于把 Git 上游指向本地模拟服务；生产构建不设置任何覆盖，始终使用 GitHub / Gitee / GitLab 官方 API。完整协议与安全模型见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

### 核心数据模型

- **Item（库存条目）** = 物料 × 库位 × 批次；包含立创编号、型号、品牌、封装、分类、描述、参数、链接、供应商、库存数量（缓存）、安全库存、移动加权均价、MOQ、备注、`deletedAt` 软删除、HLC `lww`；
- **Movement（流水）**：只追加，包含正负 `delta`、成本单价、来源、去重 `sourceKey`（如 `pdi:…`、`order:…`）、冲正标记；
- **Operation（单据）**：只追加，聚合多条流水，记录类型、方式、标题、单号 / 项目、操作人、来源文件、被冲正的原单 ID；
- 更完整的模型、同步协议与 API 列表见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 测试与质量

```powershell
# 类型检查
pnpm run typecheck

# 单元测试 + 服务端路由 / 代理测试（不依赖网络）
pnpm test

# 端到端测试（使用本机 Chrome；Playwright 会自动构建并启动 / 复用 8787 服务）
pnpm test:e2e

# API 冒烟脚本（健康检查 + 真实立创搜索）
pnpm run smoke:api

# 校验当前版本独立软件（SHA-256、PE/ELF 架构、归档权限、APK 正式配置与发布索引）
pnpm run verify:release

# 整理当前版本发布目录并重新生成版本 README、SHA256SUMS 与顶层索引
pnpm run release:organize

# Windows Electron ↔ Android 模拟器真实双端同步演练（需先准备联调 APK 与模拟器）
pnpm run build:android:e2e
pnpm run test:cross-device
```

当前覆盖：

- **单元与服务端测试**：15 个文件、352 个用例，覆盖二维码 / 订单 / BOM / 表格解析、加权成本、FIFO 分配、缺货与部分出库、撤销冲正、仓储集成、HLC、AES-GCM 加解密、合并与并发超卖校正、同步引擎冲突重试、LCEDA 映射与参数补全、旧版搜索页解析兼容、三平台 Git 请求 / 错误映射、GitHub/GitLab OAuth 设备授权（开始、轮询、错误/过期/拒绝、配置优先级、超时与脱敏）、OAuth 路由与桌面访问令牌、Express 路由与静态托管、安全头与错误脱敏、`.env` 加载、Android 原生 HTTP 适配与 OAuth/Git/立创桥接路由/校验/错误映射/Base64 解码/Git 基址覆盖；
- **Web 端到端测试**：17 个 Playwright 场景，覆盖工作台 / 库存筛选 / 详情、手动入库→编辑→盘点→手动出库→撤销→归档恢复、订单导入与防重复（含 CSV 上传）、扫码入库 / 重复扫码 / 撤销重扫、BOM 缺料与部分出库 / 撤销、批量出库、数据中心列映射 / 三种导入方式 / 三格式导出 / 备份恢复、全局搜索、标签打印、PWA 离线重载、移动端布局与无横向溢出、模拟双端加密同步（创建 / 加入 / 离线双向合并 / 设备列表 / 错误口令更正）、在线立创 NE555 搜索 / 翻页 / 阶梯价入库、GitHub OAuth 直登（一次性代码/轮询/账户登录）与本机 Client ID 配置；
- **跨端真实同步演练**：`scripts/e2e-cross-device.mjs` 在本机模拟 GitHub REST 上游上驱动 Windows Electron 与 Android 16 模拟器，9 个检查步骤全部通过（两端最终 15 条库存、离线新增互相同步、远端加密长度 34–38 KB 且全程不含明文型号/口令、Android 强制停止重启后仍保留 15 条库存与同步配置）；
- **桌面成品实测**：最终 `windows-x64` 发布 ZIP 解压后运行通过（Electron 45.8.2、在线立创搜索、写入 13 条库存后关闭重启仍保留）；其余架构见发布校验与[发布说明](docs/RELEASE.md)；
- **发布校验**：`verify:release` 通过 6 个独立软件产物的 SHA-256、大小、架构（PE `x86-64`/`ARM64`、ELF `x86-64`/`AArch64`/`ARM`、Android 通用 APK）、Linux 可执行/SUID 权限位、APK 正式配置与桥接路由完整性检查。

> 在线立创搜索用例依赖外部网络，若上游接口临时不可用，可在离线环境单独跳过 `tests/e2e/live-lcsc.spec.ts`。

## 已知边界与注意事项

1. **数据存储位置**：没有中心数据库，所有库存、流水、设置、同步令牌与口令都在各端本地：Web 为浏览器站点的 IndexedDB（换浏览器、清除站点数据或隐私模式会得到新工作区）；Windows 桌面为 `%APPDATA%\LanStock`，Linux 桌面为 `~/.config/LanStock`；Android 为应用私有 WebView 数据（清除应用数据或卸载会删除，且 `allowBackup=false`）。请定期在数据中心导出完整备份；请勿删除桌面用户数据目录或 Android 应用数据后期待数据仍在。
2. **立创数据来源**：默认搜索接口与商品详情页是公开页面 / 接口，不是官方开放平台 API，可能调整、限流或变更字段；应用已做 5 分钟缓存、输入校验与错误提示。数据为参考信息，价格 / 库存 / 参数以立创官方页面为准；不提供历史价格趋势。
3. **旧版 HTML 搜索页**：`so.szlcsc.com/global.html` 在频繁访问后可能跳转到登录页，因此默认不使用；如遇外部接口不可用，可直接到立创官方页面查询后用手动入库 / 订单 / 扫码方式录入。
4. **Git 平台请求**：三平台均按各官方 REST API 实现；未在本环境使用真实账号令牌做在线写入实测，跨端演练使用本机模拟 GitHub REST 上游完成，三平台请求形状 / 错误映射由服务端单测覆盖。曾用无效令牌实测 GitHub 返回 401 并正确映射为中文 `AUTH` 错误；企业自建 GitLab、Gitee 企业版等未支持。
5. **同步仓库唯一性**：一个工作区建议使用一个专用私有仓库；不要把 LanStock 与其他工具的同步文件混用。同步文件更新依赖文件的 `sha` / `last_commit_id` 乐观锁；极端并发时最多自动重试 3 次。
6. **删除与归档**：流水与单据不会被删除（除清除演示数据 / 恢复备份 / 清空本机数据），撤销通过冲正单表达；归档物料会同步到其他设备。
7. **文件规模**：订单单次 500 行、BOM / 批量出库 1,000 行、库存导入 10,000 行；极大工作区（数万条流水）下每次同步的 JSON 加密与推送耗时将增加，建议按项目定期归档或使用新仓库。
8. **浏览器与设备兼容**：摄像头扫码依赖 `getUserMedia` 与 ZXing，需要安全上下文；Android 正式应用为 `https://localhost` 安全上下文并声明了相机权限（`required=false`），但模拟器未进行真实摄像头/条码扫描实测；系统文件选择、打印和导出已在桌面/Web 路径实现，Android 物理机上的打印、相机对焦与厂商 WebView 差异未逐一实测。iOS 浏览器对 PWA 安装、摄像头与后台行为有系统限制；Android 应用最低 API 26（Android 8.0）。
9. **独立软件的验证范围**：Windows x64 最终发布包已实际运行；Windows arm64 仅完成构建与 PE 架构校验（开发机为 x64）；Linux x64/arm64/armv7l 仅完成构建、ELF 架构、归档结构与权限校验（无 Linux 运行环境），其中 armv7l 使用 Electron 40.10.6（Electron 45 不再发布 Linux armv7l 预编译包）；Android 在 Android 16 x86_64 模拟器完成运行、重启持久化与跨端同步验证，其中跨端同步使用开启 WebView 调试与本地模拟 Git 上游的联调测试包，正式包另行核验了关闭调试、禁用明文、签名与启动。未交付 macOS/iOS 构建。
10. **签名、分发与更新**：Windows/Linux 桌面包未做商业代码签名（Windows SmartScreen 会提示）；Android 正式 APK 由本机自动生成的发布密钥自签名（证书 SHA-256 `ce55f9d5d2c79e6f7c38643a6971c3c990c01f1ed9b566b52eb437faa988d607`，仅可安装/升级同签名包），未上架任何应用商店；不包含自动更新。升级 Android 需妥善保管 `android/keystore/` 与 `android/keystore.properties`（已被 Git 忽略），丢失后无法覆盖升级已安装版本。
11. **桌面安全模型**：内嵌 HTTP 服务仅绑定 `127.0.0.1` 随机端口，全部请求需携带每次启动随机生成、仅保存在主进程内存中的 `X-LanStock-Client` 令牌；界面通过 `lanstock://app` 稳定来源加载，启用 `contextIsolation`、沙箱并关闭 Node 集成。桌面端不提供 Web 服务的接管入口；Git 账号登录由同步中心自行发起并只保存于本地。
12. **直接登录授权（OAuth）**：GitHub / GitLab 设备授权需要先在对应平台注册 OAuth App/Application 并配置公开的 Client ID（GitHub 需启用 Device Flow，GitLab 需 17.1+）；Gitee 暂不支持设备授权。本环境未注册真实 OAuth App，因此上游授权交互通过单元测试和模拟上游端到端场景验证，**未使用真实 GitHub/GitLab 账号完成在线 OAuth 授权**。授权得到的访问令牌与手动令牌保存在同一本地位置，当前不会自动刷新；令牌过期后需重新授权或改用访问令牌。当前 `release/` 中的 0.1.0 发布二进制构建于本功能加入之前，不包含直接登录授权界面；从源码运行或重新构建后可用。
13. **不做的事**：不执行采购下单、支付、收货、发票动作；不保存立创账号密码，也不抓取用户个人订单接口（订单通过导出文件 / 粘贴导入）。
14. **Docker**：配置已提供但未在本机验证（本机无 Docker）。

## 文档

- [用户指南：从入库到多端同步的完整操作与 FAQ](docs/USER_GUIDE.md)
- [架构与同步协议说明](docs/ARCHITECTURE.md)
- [独立软件发布说明：产物、验证记录、安装与签名](docs/RELEASE.md)

---

LanStock · 为电子工程师与小团队打造的本地优先库存工作台。
