# 独立软件验证证据

本文件记录 2026-12-28 对 **LanStock 0.1.0** 独立软件交付的可复核结果（应用名仅 `LanStock`，初始版本 `0.1.0`）。完整说明见 [发布说明](../RELEASE.md) 与 [项目 README](../../README.md)。

原始验证日志与机器可读 JSON 输出保存在本地 `build/verification/`（被 `.gitignore` 忽略，**不纳入 Git**），以避免把本机绝对路径、用户名、临时设备信息等提交到版本库。下表列出对应的本地文件名与结论；重新执行相应命令即可复现。仓库仅跟踪本索引文件。

> 本页记录 **v0.1.0 发布构建**的验证结果。主分支后续功能（如 OAuth 直接登录授权）的测试与日志另行运行；最新测试计数见 [README](../../README.md#测试与质量)。

| 文件 | 对应命令 / 场景 | 结论 |
| --- | --- | --- |
| `unit-final.log` | `pnpm test` | 13 个测试文件、329 个用例通过（领域、解析、仓储、同步、服务端代理、桌面令牌、Android 原生桥接） |
| `web-e2e-final.log` | `pnpm test:e2e`（Playwright + 本机 Chrome） | 15 个 Web/PWA 场景通过。末行 `[ELIFECYCLE] Command failed with exit code 1` 是 Playwright 回收 `webServer` 子进程时 pnpm 打印的退出状态，发生在 15 个场景全部通过之后；命令退出码为 0 |
| `cross-device.log` | `pnpm run test:cross-device`（Windows Electron + Android 16 x86_64 模拟器 + 本机模拟 GitHub 上游） | 9 个跨端步骤全部通过，含 `CROSS_DEVICE_SYNC_PASS`。日志中的 `dismissed Android ANR dialog (tap 等待)` 是冷启动模拟器时测试脚本自动处理系统“应用无响应”提示，不是产品 ANR |
| `cross-sync-summary.json` | 本次跨端演练的结构化摘要 | `pass: true`；最终远端文件 37,532 字节且 `encrypted: true`，模拟上游请求数 14 |
| `release-verify.log` / `release-verify.json` | `pnpm run verify:release` | 6 个发布产物（Windows x64/arm64、Linux x64/arm64/armv7l、Android universal）的 SHA-256、大小、PE/ELF 架构、归档权限位与 APK 正式配置全部通过 |
| `smoke-api.log` | `pnpm run smoke:api` | 健康检查返回 `version=0.1.0`，真实立创搜索与商品详情在线冒烟通过 |
| `android-release-build.log` | `pnpm run build:android` | Gradle Release 构建成功、生成 Android 0.1.0 正式 APK 并由 `apksigner` 校验 v2 签名 |
| `windows-release-smoke.log` | 解压最终 Windows x64 0.1.0 ZIP 后运行 `LanStock.exe` | 应用名 `LanStock`、版本 `0.1.0`、窗口标题 `LanStock`、界面品牌均为 `LanStock`；在线立创搜索、载入 13 条演示库存、重启后仍为 13 条 |

补充（未单独保存日志的验收项）：

- 最终 `release/0.1.0/desktop/LanStock-0.1.0-windows-x64-portable.zip` 解压后运行 `LanStock.exe`（Electron 45.8.2 打包模式）成功；应用名、窗口标题与页面品牌均为 `LanStock`，界面版本显示 `v0.1.0`；在线立创搜索返回结果；写入 13 条演示库存后关闭再启动仍为 13 条。
- Android 正式 APK：`aapt2` 显示应用标签 `LanStock`、`versionName='0.1.0'`、`versionCode='1'`；通过 `apksigner` v2 签名校验；内嵌 `capacitor.config.json` 无 WebView 调试开关，Manifest 无 `usesCleartextTraffic`，JS 包无 `127.0.0.1:19555` 联调地址；在 Android 16 模拟器启动后显示既有 15 条库存。
- 测试包（`build/android-e2e/lanstock-e2e-debug.apk`）与正式包使用同一份业务 JS/桥接代码；测试包额外开启 WebView 调试、允许本地明文访问并指向本机模拟 Git 上游，只用于自动化联调，不进入 `release/`。
