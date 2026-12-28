# LanStock 文档中心

本目录集中维护 LanStock 的用户指南、架构说明、发布说明与验证索引。根目录 [README](../README.md) 是项目入口，本页帮助不同读者快速找到需要的文档，并说明各文档的职责与验证口径。

## 按角色阅读

| 你是 | 建议阅读顺序 |
| --- | --- |
| 第一次使用 | [README 快速开始](../README.md#快速开始) → [用户指南](USER_GUIDE.md) §1～§4（开始、入库、库存、出库） |
| 准备多端同步 | [用户指南](USER_GUIDE.md) §7（多端同步与 OAuth 直登）→ [架构说明](ARCHITECTURE.md) §3（同步协议与安全边界） |
| 下载或分发独立软件 | [独立软件发布说明](RELEASE.md) → [0.1.0 发布包说明](../release/0.1.0/README.md) → [验证证据索引](verification/README.md) |
| 开发、构建或排查问题 | [架构说明](ARCHITECTURE.md) → [发布说明 §4](RELEASE.md)（构建与联调）→ [验证证据索引](verification/README.md) |
| 维护文档或发布 | 本页「[文档维护约定](#文档维护约定)」与「[版本与验证口径](#版本与验证口径)」 |

## 文档清单

| 文档 | 读者 | 主要内容 |
| --- | --- | --- |
| [README](../README.md) | 所有人 | 项目定位、亮点、快速开始、环境变量、核心能力、截图、发布归档摘要、构建与测试入口、文档导航、已知边界摘要 |
| [用户指南](USER_GUIDE.md) | 使用者 | 启动与访问、PWA 与手机使用、入库、库存维护、出库、流水与撤销、数据中心、多端同步与 OAuth 直登、设置、常见问题 |
| [架构与同步协议](ARCHITECTURE.md) | 开发者 / 维护者 | 总体架构、数据模型、库存规则、同步协议、Git 代理与 OAuth、服务端 API、安全模型、独立软件封装、测试分层 |
| [独立软件发布说明](RELEASE.md) | 使用者 / 发布者 | `v0.1.0` 交付物、安装与签名、多端同步互通、从源码复现、验证记录、未覆盖项与边界 |
| [验证证据索引](verification/README.md) | 验收 / 维护者 | 当前 `main` 与 `v0.1.0` 发布构建的验证结果、对应命令与本地日志文件名 |
| [发布归档说明](../release/README.md) | 下载者 / 发布者 | 本地 `release/` 的版本索引与产物入口（自动生成，不纳入 Git） |
| [0.1.0 发布包说明](../release/0.1.0/README.md) | 下载者 | 0.1.0 六个产物的文件、大小、SHA-256、安装与校验（自动生成，不纳入 Git） |
| [立创搜索页测试夹具说明](../tests/fixtures/lcsc/README.md) | 开发者 | 离线 HTML 夹具的来源、结构、记录数与用途 |

> `release/` 已列入 `.gitignore`，只存在于包含发布产物的本地工作区；仓库网页中看不到该目录及其中的链接时，请按[发布说明](RELEASE.md)在本地构建。`release/README.md`、`release/<version>/README.md`、`SHA256SUMS.txt` 与 `LATEST` 由 `pnpm run release:organize` 生成，**不要手工修改**。

## 版本与验证口径

当前应用版本为 **0.1.0**。仓库中存在两套需要区分的基线：

| 基线 | 对应内容 | 单元 / 服务端测试 | Web E2E | 其他验证 | 证据 |
| --- | --- | --- | --- | --- | --- |
| **当前 `main`** | 在 0.1.0 基础上加入 GitHub / GitLab OAuth 直接登录授权与文案更新；尚未重新打包 release 二进制 | 15 个文件、352 个用例通过 | 17 个场景通过 | `typecheck`、`build`、`smoke:api` 通过 | [README · 测试与验证](../README.md#测试与验证)、[验证证据索引](verification/README.md#当前-main未重新打包) |
| **`v0.1.0` 发布构建** | tag `v0.1.0` 与 `release/0.1.0/` 中的 6 个独立软件产物；不含 OAuth 直登 | 13 个文件、329 个用例通过 | 15 个场景通过 | 9 步 Windows ↔ Android 跨端演练通过；6 个发布产物校验通过；Windows x64 ZIP 与 Android 正式包实机 / 模拟器核验 | [发布说明 §5](RELEASE.md#5-验证记录v0102026-12-28)、[验证证据索引](verification/README.md#v010-发布构建) |

口径说明：

- 以上结果截至 **2026-12-28**，测试总数以实际命令输出为准；`main` 后续提交可能使计数继续变化。
- 发布文档（[RELEASE.md](RELEASE.md)、[release/0.1.0/README.md](../release/0.1.0/README.md)）与验证索引中的发布记录描述的是 **`v0.1.0` 发布构建**，不是当前 `main` 的最新状态。
- 功能说明（[用户指南](USER_GUIDE.md)、[架构说明](ARCHITECTURE.md)）以当前 `main` 为准；涉及仅发布包具备或缺失的能力时会单独标注「0.1.0 发布二进制」。

## 文档维护约定

| 变更类型 | 需要同步更新的文档 |
| --- | --- |
| 新增 / 调整用户可见功能或界面文案 | [用户指南](USER_GUIDE.md)；必要时更新 [README](../README.md) 的亮点、核心能力或边界摘要；涉及截图时更新对应图片 |
| 环境变量、启动方式、依赖版本 | [README](../README.md) 的快速开始 / 环境变量；[发布说明](RELEASE.md) 的工具链与构建命令；必要时更新 `.env.example` 注释 |
| 服务端路由、数据模型、同步协议、安全策略 | [架构说明](ARCHITECTURE.md)；若影响使用步骤，同步[用户指南](USER_GUIDE.md) |
| 截图替换 | 按下方「界面截图」中的文件名覆盖，保持 README 与文档中心引用有效 |
| 独立软件发布或重新打包 | 运行 `pnpm run release:organize` 重新生成 `release/` 索引；更新 [RELEASE.md](RELEASE.md) 的范围、验证记录与 [验证证据索引](verification/README.md)；核对 README 的版本与发布状态说明 |
| 新增验证并保存日志 | 将日志放入被忽略的本地 `build/verification/`，只在 [验证证据索引](verification/README.md) 登记文件名、命令与结论，不提交原始日志 |
| 调整 `main` 的测试或行为 | 更新 [README](../README.md)「测试与验证」与[验证证据索引](verification/README.md)中的当前 `main` 计数，并与 `v0.1.0` 发布构建口径分开记录 |

文档本身的约定：

- 统一使用中文与简体中文标点；应用名仅写作 **LanStock**，产品版本保持 `0.1.0`。
- 「当前设备本地」指 Web 的浏览器站点存储或桌面 / Android 的应用存储；只有确实限定 Web 时才写「浏览器」。
- 相对路径使用仓库相对链接；跨文档链接到具体章节时须先核对标题与锚点。
- `docs/verification/` 不提交 `.log` / `.json` 原始日志，只提交索引说明。

## 界面截图

截图位于 `docs/screenshots/`，主要界面如下。部分截图截取自较早的 0.1.0 构建，仅用于展示界面形态；当前文案与功能以本文档和用户指南为准。

| 截图 | 内容 |
| --- | --- |
| [dashboard.png](screenshots/dashboard.png) | 工作台总览 |
| [inventory.png](screenshots/inventory.png) | 库存管理列表 |
| [lcsc-search.png](screenshots/lcsc-search.png) | 立创商城在线搜索 |
| [bom-outbound.png](screenshots/bom-outbound.png) | BOM 配料出库与缺料分析 |
| [oauth-login.png](screenshots/oauth-login.png) | GitHub OAuth 设备授权直接登录 |
| [sync-connected.png](screenshots/sync-connected.png) | 多端同步已连接面板 |
| [windows-desktop.png](screenshots/windows-desktop.png) | Windows 桌面独立版 |
| [desktop-sync-connected.png](screenshots/desktop-sync-connected.png) | 桌面独立版的同步面板 |
| [android-release-home.png](screenshots/android-release-home.png) | Android 独立版启动后的首页 |
| [android-inventory.png](screenshots/android-inventory.png) | Android 独立版库存页 |
| [android-sync-connected.png](screenshots/android-sync-connected.png) | Android 独立版多端同步 |
| [mobile-dashboard.png](screenshots/mobile-dashboard.png) | 移动端浏览器工作台 |
| [mobile-inventory.png](screenshots/mobile-inventory.png) | 移动端浏览器库存页 |

## 术语表

| 术语 | 含义 |
| --- | --- |
| 库存条目 | 物料 × 库位 × 批次；库存数量、移动加权均价与安全库存按条目维护 |
| 流水 / 单据 | 流水是追加式数量变动；单据是一次入库、出库、盘点或撤销的聚合，可包含多条流水 |
| 冲正 | 撤销不删除原记录，而是追加一张方向相反的新单据，并引用原单 |
| 独立软件 | Windows / Linux 桌面版（Electron）与 Android 版（Capacitor）安装包；可脱离 Web 服务和浏览器独立运行 |
| PWA | 渐进式 Web 应用；与普通 Web 版共用同一构建，支持安装与离线外壳 |
| OAuth 设备授权 | OAuth 2.0 Device Authorization Grant：在系统浏览器确认一次性代码，应用轮询换取访问令牌；当前支持 GitHub 与 GitLab |
| 同步口令 | 用户设定的端到端加密口令（至少 8 位）；仅保存在当前设备本地，用于派生 AES-256-GCM 密钥，遗失不可恢复 |
| HLC | Hybrid Logical Clock，混合逻辑时钟；用于同步时判断物料元数据的修改先后 |
| 端到端加密（E2E） | 数据在本地加密后再写入 Git 仓库；远端只见 AES-256-GCM 密文与必要 KDF / 加密元数据 |
| `main` 基线 / `v0.1.0` 发布基线 | 前者是当前源码及其测试结果；后者是 `v0.1.0` 标签与 `release/0.1.0/` 的固定发布产物及历史验证记录 |
