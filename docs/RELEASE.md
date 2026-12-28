# LanStock 独立软件发布说明

> 应用名：**LanStock**　发布版本：**0.1.0**（2026-12-28，Android `versionCode=1`）

本说明对应 `release/<version>/` 下的可分发独立软件。它们是同一套 LanStock 源码的原生封装：Windows / Linux 桌面端使用 Electron，Android 端使用 Capacitor WebView + 原生 HTTP 桥接。各端数据仍保存在本地（IndexedDB），通过同一个 Git 私有仓库中的 `lanstock-sync.json` 使用 AES-256-GCM 端到端加密同步。

> **文档范围（重要）**：本说明及第 5 节验证记录对应 **v0.1.0 发布构建**（tag `v0.1.0`、`release/0.1.0/` 中的 6 个产物）。该构建**不包含**主分支后续加入的 GitHub / GitLab OAuth 直接登录授权与相关文案更新。当前 `main` 的能力与测试状态见[文档中心](README.md)与[验证证据索引](verification/README.md)；从当前 `main` 构建会得到包含 OAuth 直登的新构建，版本号仍为 `0.1.0`，但与已发布的 0.1.0 包内容不同。

## 目录

- [1. 交付物](#1-交付物)
- [2. 安装与启动](#2-安装与启动)
- [3. 多端同步互通](#3-多端同步互通)
- [4. 从源码复现（v0.1.0）](#4-从源码复现v010)
- [5. 验证记录（v0.1.0，2026-12-28）](#5-验证记录v0102026-12-28)
- [6. 未覆盖项与已知边界](#6-未覆盖项与已知边界)
- [7. 相关文档](#7-相关文档)

## 1. 交付物

发布目录按版本归档：顶层 [release/README.md](../release/README.md) 是版本索引，`release/LATEST` 标记最新版本；当前 `0.1.0` 的入口是 [release/0.1.0/README.md](../release/0.1.0/README.md)，机器可读清单见 [release/0.1.0/manifest.json](../release/0.1.0/manifest.json)，校验值汇总见 [release/0.1.0/SHA256SUMS.txt](../release/0.1.0/SHA256SUMS.txt)。

> `release/` 不纳入 Git，仅存在于包含发布产物的本地工作区；在仓库网页上无法访问这些文件时，请按第 4 节在本地构建。

```text
release/
├─ README.md                 版本索引（自动生成）
├─ LATEST                    当前最新版本号（自动生成）
└─ 0.1.0/
   ├─ README.md              版本发布说明、校验命令与安装指引（自动生成）
   ├─ manifest.json          产物清单（平台、架构、运行时、大小、SHA-256）
   ├─ SHA256SUMS.txt         校验值汇总（sha256sum -c 格式）
   ├─ desktop/               Windows / Linux 五个桌面产物
   └─ android/               Android 通用签名 APK
```

| 平台 | 架构 | 文件 | 运行时 | 大小 | SHA-256 |
| --- | --- | --- | --- | --- | --- |
| Windows | x64 | [LanStock-0.1.0-windows-x64-portable.zip](../release/0.1.0/desktop/LanStock-0.1.0-windows-x64-portable.zip) | Electron 45.8.2 | 164.55 MB | `16b4d6a4e87f5ebfb3db4061d8d98537f7c6e6ff77aa59d6f98be161de7052a7` |
| Windows | arm64 | [LanStock-0.1.0-windows-arm64-portable.zip](../release/0.1.0/desktop/LanStock-0.1.0-windows-arm64-portable.zip) | Electron 45.8.2 | 163.61 MB | `45372c6e2c4b8e50e8a4fe7c6cfeb1eba94367de9adb99a984f5f22b6a918cc6` |
| Linux | x64 | [LanStock-0.1.0-linux-x64.tar.gz](../release/0.1.0/desktop/LanStock-0.1.0-linux-x64.tar.gz) | Electron 45.8.2 | 135.46 MB | `d6b28ac17520bef8569c732b4ab1f9ca7e0f1df330ec4bde269edea9f46274ab` |
| Linux | arm64 | [LanStock-0.1.0-linux-arm64.tar.gz](../release/0.1.0/desktop/LanStock-0.1.0-linux-arm64.tar.gz) | Electron 45.8.2 | 137.84 MB | `2ecf516ff93b09fc5bcac8c0e3f526bbb07537792cf6c8d2892fede6edcf358b` |
| Linux | armv7l（32 位 ARM） | [LanStock-0.1.0-linux-armv7l.tar.gz](../release/0.1.0/desktop/LanStock-0.1.0-linux-armv7l.tar.gz) | Electron 40.10.6 | 117.21 MB | `3c9090522b40da81e247ff524a2d5ce3f9d795d77119ca1fea77e3a76338dc95` |
| Android | universal（arm64-v8a / armeabi-v7a / x86 / x86_64） | [LanStock-0.1.0-android-universal.apk](../release/0.1.0/android/LanStock-0.1.0-android-universal.apk) | Capacitor 9.2.1 / Android WebView | 11.22 MB | `77be1a2cf587757f2ef191db055aabaaaccaa717f83879cc8af98f31b9e37af4` |

> 各桌面包内均包含完整 Electron 运行时、`resources/app/main.cjs`（内嵌 Express 代理与主进程）和 `resources/app/dist`（界面），不需要目标机器预装 Node.js。Android APK 为经 R8 压缩并使用本地发布密钥签名的 Release 包。

## 2. 安装与启动

### 2.1 Windows（x64 / arm64）

1. 确认系统架构：`设置 → 系统 → 关于` 中的“系统类型”；x64 选择 `windows-x64`，Windows on ARM 选择 `windows-arm64`。
2. 解压 ZIP 到任意可写目录（保持整个文件夹完整），双击 `LanStock.exe`。
3. 首次运行可能出现 SmartScreen“Windows 已保护你的电脑”：当前构建未购买商业代码签名证书，可点击“更多信息 → 仍要运行”，或先核对第 1 节的 SHA-256。
4. 本机数据目录为 `%APPDATA%\LanStock`（包含 IndexedDB、缓存与设置）。卸载/删除该目录会清空本机库存，请定期在“数据中心”导出备份。

### 2.2 Linux（x64 / arm64 / armv7l）

```bash
tar -xzf LanStock-0.1.0-linux-x64.tar.gz      # arm64 或 armv7l 替换文件名
cd LanStock-linux-x64                           # 对应解压目录
./LanStock
```

- 可选桌面集成（当前用户，无需 root）：`./install-desktop.sh`，会把应用复制到 `~/.local/opt/lanstock`，在 `~/.local/bin/lanstock` 建立命令，并写入 `~/.local/share/applications/lanstock.desktop`。
- 系统需要 GTK3、NSS、libasound2 等常见桌面库；适合带图形会话的 Linux 发行版，无界面服务器请继续使用 Web 服务模式。
- 归档保留可执行权限：`LanStock` 与 `install-desktop.sh` 为 `755`，`chrome-sandbox` 记录为 `4755`。若解压工具丢失执行位，可执行 `chmod +x LanStock chrome-sandbox chrome_crashpad_handler install-desktop.sh`。
- 若系统禁用非特权用户命名空间并报 `chrome-sandbox` 权限错误：推荐执行 `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`；或在可信本机临时使用 `./LanStock --no-sandbox`。
- 本机数据目录为 `~/.config/LanStock`。

### 2.3 Android

1. 要求 Android 8.0+（API 26，targetSdk 37）且 Android System WebView 为较新版本；应用为通用 APK，不区分 CPU 架构。
2. 将 `LanStock-0.1.0-android-universal.apk` 传到手机/平板，允许“安装未知应用”后安装；首次启动会显示 LanStock 品牌启动屏。
3. 需授予“相机”权限才能使用摄像头扫码；可从“从图片识别”、扫码枪/粘贴或手动录入代替。应用不申请存储、位置、通讯录、麦克风权限，且 `allowBackup=false`。
4. 数据保存在应用私有 WebView 存储（`/data/data/cn.lanstock.app` 内）；清除应用数据或卸载会删除本机库存与同步令牌。请在“数据中心”导出备份。
5. APK 使用本地自签名发布密钥签名，正式包关闭 WebView 调试、禁止明文 HTTP 流量；Android 硬件返回键优先回退页面历史，位于根页面时退出应用。

**签名证书**（仅在继续分发升级包时核对）：`CN=LanStock, OU=LanStock, O=LanStock, L=Local, ST=Local, C=CN`；证书 SHA-256：`ce55f9d5d2c79e6f7c38643a6971c3c990c01f1ed9b566b52eb437faa988d607`。签名密钥位于本机 `android/keystore/lanstock-release.jks`（口令在 `android/keystore.properties`，均被 `.gitignore` 忽略）。请妥善备份；丢失后无法覆盖安装已发布的同签名应用。

## 3. 多端同步互通

Windows、Linux、Android 与 Web/PWA 使用**同一份同步协议、同一 `lanstock-sync.json` 文件名与同一仓库格式**，可以任意组合：

1. 在任意一台设备打开「多端同步」，选择 GitHub / Gitee / GitLab，填写个人访问令牌并验证。
2. 第一台设备创建专用私有仓库（或绑定已有私有仓库），设置至少 8 位的同步口令（开启端到端加密时）。
3. 其他桌面端或 Android 端在「多端同步」中选择“绑定已有仓库”，填入 `所有者/仓库名` 与完全相同的同步口令，首次同步会拉取已有库存。
4. 之后各端可关闭自动同步离线使用，再点击“立即同步”做双向合并。

> 0.1.0 发布包使用访问令牌登录，不含 OAuth 直登；当前 `main` 已支持 GitHub / GitLab 直接登录授权，见[用户指南 §7.2](USER_GUIDE.md#72-直接登录授权github--gitlab推荐)。

**连接方式差异**：

- 桌面端：内嵌 Express 服务只监听 `127.0.0.1` 随机端口；界面使用稳定来源 `lanstock://app/`，协议处理器把 `/api/*` 转发给内嵌服务并附加仅存在于主进程内存的随机访问令牌。数据来源稳定，所以 IndexedDB 跨重启持久；本机其他进程无法直接调用内嵌 API。关闭窗口即退出，不常驻后台服务。
- Android 端：不运行 Node 服务。WebView 内直接复用 `server/git.ts`、`server/lcsc.ts` 的服务逻辑，将 `fetch` 换成 Capacitor 原生 HTTP 请求并拦截同源 `/api/*`；立创/Git 请求由 Android 原生网络栈直接发往上游，因此不需要任何中心代理，也不存在明文 HTTP 依赖（正式包）。

**已实际验证的跨端流程（Windows ↔ Android）**：

- 两端：Windows Electron 45.8.2 开发构建（win32-x64，与最终桌面包同一份主进程/界面代码）与 Android 签名 APK（x86_64 模拟器，Android 16，联调测试构建开启 WebView 调试并允许经 `adb reverse` 访问本机模拟 GitHub 上游）。
- 步骤：Windows 载入演示数据 13 条 → 登录模拟 GitHub 并创建私有仓库 `lanstock-cross-sync` → 加密上传（远端 34,396 字节，含 `"encrypted":true`，不含 `STM32F103C8T6` 或口令）→ Android 全新设备绑定并拉取 13 条 → 两端关闭自动同步后分别新增 `OFFLINE-A-01`（5 件）与 `OFFLINE-B-02`（7 件）→ Android 先拉取 Windows 新增并上传自己的新增 → Windows 再拉取 Android 新增 → 两端均达到 15 条且库存/库位一致 → 远端始终为密文（最终 37,532 字节；加密每次随机盐/IV，最新一轮密文 SHA-256 为 `e80f10375719d8cc632b6f362700a4fa798194b87e4920e922aaeb43280d07ea`，每轮会变化）→ Android 强制停止并重启后仍为 15 条库存且同步配置保留。
- 模拟 GitHub 上游只实现 `/user`、`/user/repos`、`/repos/{owner}/{repo}`、`contents/{path}` 读写接口，共处理 14 个请求。真实平台侧的请求形状/错误映射/权限边界由 `tests/server/git.test.ts`（120 个用例）覆盖；GitHub 无效令牌在 Android 原生桥接中实测返回 401 并映射为中文 `AUTH` 错误。**未使用真实 GitHub/Gitee/GitLab 令牌做在线写入实测。**

## 4. 从源码复现（v0.1.0）

> 本节用于复现或重建发布产物。若要与 `v0.1.0` 发布包保持同一源码基线，请先检出 tag `v0.1.0`（`git checkout v0.1.0`）。在当前 `main` 上执行会包含 OAuth 直登等后续更新，产物与已发布的 0.1.0 包不一致。

### 4.1 工具链

- Node.js 24+（验证使用 26.14.0；Capacitor 9 CLI 要求 ≥24；Web/PWA 本身支持 Node 22+）
- pnpm 12（验证使用 12.31.0）
- 桌面打包：无额外原生编译工具；`@electron/packager` 会从镜像下载并校验 Electron ZIP
- Android：JDK 25（验证）、Android SDK Platform 37、Build-Tools 37.0.0、Gradle Wrapper 9.8.2（首次构建自动下载；需网络访问 Google Maven / Maven Central）

### 4.2 命令

```powershell
pnpm install

# 可选：仅运行 pnpm run desktop:dev 前需要本地 Electron 可执行文件
pnpm run electron:install

# 桌面全部 5 个架构（首次约需下载 5 个 Electron ZIP，默认缓存于 cache/electron）
pnpm run build:desktop

# 只构建指定目标
node scripts/build-desktop.mjs --platform windows --arch arm64 --skip-build
node scripts/build-desktop.mjs --platform linux --arch armv7l --skip-build

# Android 正式签名包（首次会自动生成发布密钥并写入 android/keystore*）
pnpm run build:android

# 发布校验
pnpm run verify:release

# 按 manifest 校验产物、检查遗留文件，并重新生成版本 README、校验汇总与顶层索引
pnpm run release:organize
```

构建输出：`release/0.1.0/desktop/`、`release/0.1.0/android/`、`release/0.1.0/manifest.json`、`release/0.1.0/SHA256SUMS.txt`、`release/0.1.0/README.md`，以及顶层 `release/README.md` 与 `release/LATEST`。每次登记产物时，发布脚本会自动重写版本说明、校验汇总和顶层索引；`pnpm run release:organize` 可在不重新构建的情况下校验清单与文件一致性并重新生成这些索引。下载镜像默认为 `https://registry.npmmirror.com/-/binary/electron/`，可用 `ELECTRON_MIRROR` 环境变量改为其他 Electron 镜像；每个 ZIP 都按官方 `checksums.json` / `SHASUMS256.txt` 校验。Linux armv7l 由于 Electron 45 不再发布该架构预编译包，固定使用仍提供预编译包的 **Electron 40.10.6**（可用 `LANSTOCK_ARMHF_ELECTRON_VERSION` 覆盖，但需自行确认该版本存在 armv7l 资产）。

### 4.3 联调测试包与跨端自动化

```powershell
# 1. 构建仅用于自动化的 Android 测试 APK 到 build/android-e2e/lanstock-e2e-debug.apk
pnpm run build:android:e2e

# 2. 启动一个 Android 模拟器（示例 AVD 名 LanStock_Test，请按本机实际 AVD 替换）
emulator -avd LanStock_Test -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect

# 3. 运行双端同步演练（脚本启动本地模拟 GitHub 上游、安装测试 APK、使用 adb reverse 与 CDP）
pnpm run test:cross-device
```

`build:android:e2e` 临时改动 `capacitor.config.json`（开启 WebView 调试）、`AndroidManifest.xml`（允许明文流量以访问 `adb reverse` 的 `http://127.0.0.1:19555`）并写入 `.env.android.local`（仅把 GitHub API 基址指向本机模拟服务）；构建完成后自动恢复三处文件。该测试 APK **不得分发**，也不会写入 `release/`。演练脚本依赖 Playwright（`@playwright/test`）与本机 Chrome/Electron；本机需有可用的 `adb`（来自 `ANDROID_HOME/platform-tools` 或 PATH，可用 `ADB_PATH` 覆盖路径），并通过 `ANDROID_HOME` 或 `ADB_PATH` 指定 Android SDK 工具。

## 5. 验证记录（v0.1.0，2026-12-28）

> 下表是 **v0.1.0 发布构建**的历史验证记录，不代表当前 `main` 的最新测试计数。`main` 当前基线（15 个文件 / 352 个用例、17 个 Web E2E 场景）见[文档中心](README.md#版本与验证口径)。

| 检查 | 结果 | 说明 |
| --- | --- | --- |
| `pnpm run typecheck` | 通过 | TypeScript strict，无错误 |
| `pnpm test` | **13 个文件 / 329 个用例通过** | 领域、解析、仓储、同步、服务端三平台代理、`.env`、桌面令牌、Android 桥接（含 CapacitorHttp 适配、错误映射、Base64、基址覆盖） |
| `pnpm test:e2e` | **15 个场景通过** | Web/PWA 全流程回归（含在线立创搜索、离线重载、模拟双端同步、移动端布局） |
| `node scripts/e2e-cross-device.mjs` | **9 个步骤通过** | Windows Electron ↔ Android 模拟器，模拟 GitHub 上游；见第 3 节 |
| `pnpm run verify:release` | **6 个产物通过** | SHA-256 / 大小 / PE 与 ELF 架构 / Linux 权限位 / APK 配置与桥接路由 |
| Windows x64 发布 ZIP 实际运行 | 通过 | 解压最终 ZIP → 启动 `LanStock.exe`（Electron 45.8.2 打包模式）→ 在线立创搜索 → 载入 13 条演示库存 → 关闭重启仍为 13 条且演示横幅保留 |
| Android 正式 APK | 通过 | `apksigner` v2 签名验证通过（证书 SHA-256 见第 2.3 节）；Android 16 模拟器安装启动；无 WebView 调试开关、无 `usesCleartextTraffic`、无联调地址；沿用测试阶段数据启动后显示 15 条库存 |
| `pnpm run smoke:api` | 通过 | 健康检查、真实 LCEDA 搜索与商品详情（参数/阶梯价）在线冒烟 |

最终发布清单 6 个产物（位于 `release/0.1.0/`，括号内为字节数）：

- `android/LanStock-0.1.0-android-universal.apk`（11,766,815）
- `desktop/LanStock-0.1.0-linux-arm64.tar.gz`（144,532,915）
- `desktop/LanStock-0.1.0-linux-armv7l.tar.gz`（122,899,239）
- `desktop/LanStock-0.1.0-linux-x64.tar.gz`（142,038,692）
- `desktop/LanStock-0.1.0-windows-arm64-portable.zip`（171,560,135）
- `desktop/LanStock-0.1.0-windows-x64-portable.zip`（172,541,601）

> 验证结果索引保存在 [docs/verification/README.md](verification/README.md)。原始运行日志与机器可读输出可能含本机绝对路径，保存在本地 `build/verification/`（被 `.gitignore` 忽略，不纳入 Git）：`unit-final.log`、`web-e2e-final.log`、`cross-device.log`、`cross-sync-summary.json`、`release-verify.log`/`.json`、`smoke-api.log`、`android-release-build.log`、`windows-release-smoke.log`。Playwright 运行时会清理 `test-results/`，因此不要把唯一日志留在该目录。

## 6. 未覆盖项与已知边界

- **Linux 未实机运行**：本机为 Windows 11 x64，无 WSL/Docker；Linux x64、arm64、armv7l 的验证限于 ELF 架构与归档结构/权限/安装脚本语法，未在 Linux 桌面实际启动。Linux 首次启动可能需要按第 2.2 节处理 `chrome-sandbox` 权限。
- **Windows arm64 未实机运行**：构建机为 x64；已验证包内 `LanStock.exe` 为 `ARM64` PE。Windows on ARM 的实际启动、SmartScreen 与原生依赖表现未实测。
- **Android 物理机/相机未实测**：只在 Android 16 x86_64 模拟器（API 36）运行；未覆盖真实 ARM 手机、厂商 WebView、摄像头扫描、系统打印、文件保存对话框与 `adb reverse` 以外的局域网环境。相机权限已声明并由 Capacitor 权限桥处理，但未在实体相机上验证条码识别。
- **Linux armv7l 运行时较旧**：使用 Electron 40.10.6（而非 45.8.2）以保留 32 位 ARM 预编译支持；未在 32 位 ARM Linux 实机验证。
- **跨端同步使用模拟 Git 上游**：未用真实 GitHub/Gitee/GitLab 账号令牌完成在线写入；三平台真实端点的最终验证仍需用户自行提供令牌测试。跨端测试的 Android 包为调试/明文/本地基址版本，正式包仅验证了关闭调试、签名和安全配置与启动，两者共用同一份业务与同步代码。
- **未构建 macOS / iOS**：本次交付范围为 Windows、Linux、Android 与 Web/PWA。
- **签名与商店**：桌面未做商业代码签名；Android 为本地自签名，未上架 Google Play 等商店；不包含自动更新、静默升级或崩溃上报。
- **数据备份责任**：数据为本地存储，不提供云端备份（除用户自选的 Git 私有仓库同步外）；同步为并集合并，清空/删除不会作为删除传播；切换端或重新安装前请导出完整备份。
- **立创数据**：来自公开商品接口与详情页，不是官方开放 API；价格 / 库存 / 字段可能变化或限流。详见 [README 已知边界与注意事项](../README.md#已知边界与注意事项)。
- **Docker**：仓库提供的 Docker 配置未在本机执行；与本发布包无关。

## 7. 相关文档

- [文档中心](README.md) — 阅读路径、版本与验证口径、文档维护约定
- [项目 README](../README.md) — 项目概览、快速开始、环境变量与文档导航
- [用户指南](USER_GUIDE.md) — 从入库到多端同步的完整操作与常见问题
- [架构与同步协议](ARCHITECTURE.md) — 实现、协议、API 与安全模型
- [验证证据索引](verification/README.md) — 当前 `main` 与 `v0.1.0` 发布构建的本地验证日志索引
