# LanStock 文档中心

本目录集中维护 LanStock 的用户指南、架构说明与独立软件构建发布说明。根目录 [README](../README.md) 是项目入口，本页帮助不同读者快速找到需要的文档。

## 按角色阅读

| 你是 | 建议阅读顺序 |
| --- | --- |
| 第一次使用 | [README 快速开始](../README.md#快速开始) → [用户指南](USER_GUIDE.md) §1～§4（开始、入库、库存、出库） |
| 准备多端同步 | [用户指南](USER_GUIDE.md) §7（多端同步与 OAuth 直登）→ [架构说明](ARCHITECTURE.md) §3（同步协议与安全边界） |
| 小型团队共享库存 | [README · 团队服务器存储](../README.md#团队服务器存储) → [用户指南](USER_GUIDE.md) §8（部署、连接、本地清除后恢复）→ [架构说明](ARCHITECTURE.md) §3.8（API、并发与安全） |
| 安装或构建独立软件 | [独立软件发布说明](RELEASE.md) |
| 开发或排查问题 | [架构说明](ARCHITECTURE.md) → [发布说明](RELEASE.md) → [README · 测试与验证](../README.md#测试与验证) |

## 文档清单

| 文档 | 读者 | 主要内容 |
| --- | --- | --- |
| [README](../README.md) | 所有人 | 项目定位、亮点、快速开始、环境变量、核心能力、截图、独立软件、团队服务器存储、Git 同步与 OAuth、构建与测试、文档导航、已知限制 |
| [用户指南](USER_GUIDE.md) | 使用者 | 启动与访问、PWA 与手机使用、入库、库存维护、出库、流水与撤销、数据中心、多端同步与 OAuth 直登、团队服务器、设置、常见问题 |
| [架构与同步协议](ARCHITECTURE.md) | 开发者 / 维护者 | 总体架构、数据模型、库存规则、Git 同步协议、团队服务器存储、服务端 API、安全模型、独立软件封装、测试分层 |
| [独立软件发布说明](RELEASE.md) | 使用者 / 发布者 | 平台与运行时、安装与启动、签名与分发、从源码构建、团队服务器部署、联调测试包、已知限制 |
| [立创搜索页测试夹具说明](../tests/fixtures/lcsc/README.md) | 开发者 | 离线 HTML 夹具的来源、结构、记录数与用途 |

## 界面截图

截图位于 `docs/screenshots/`，主要界面如下。截图用于展示界面布局，具体内容以软件当前界面为准。

| 截图 | 内容 |
| --- | --- |
| [dashboard.png](screenshots/dashboard.png) | 工作台总览 |
| [inventory.png](screenshots/inventory.png) | 库存管理列表 |
| [lcsc-search.png](screenshots/lcsc-search.png) | 立创商城在线搜索 |
| [bom-outbound.png](screenshots/bom-outbound.png) | BOM 配料出库与缺料分析 |
| [oauth-login.png](screenshots/oauth-login.png) | GitHub OAuth 设备授权直接登录 |
| [sync-connected.png](screenshots/sync-connected.png) | 多端同步已连接面板 |
| [team-server.png](screenshots/team-server.png) | 团队服务器（集中存储）已连接面板 |
| [windows-desktop.png](screenshots/windows-desktop.png) | Windows 桌面独立版 |
| [desktop-sync-connected.png](screenshots/desktop-sync-connected.png) | 桌面独立版的同步面板 |
| [android-release-home.png](screenshots/android-release-home.png) | Android 独立版首页 |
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
| 本地模式 | 默认存储模式：库存保存在当前设备本地 IndexedDB，可单独使用或搭配 Git 多端同步 |
| 团队服务器存储 | 将库存、流水、单据与设备列表集中保存在自定义 LanStock 服务器，成员共享；本地仅作缓存，本地数据被清除后可重新连接恢复 |
| OAuth 设备授权 | OAuth 2.0 Device Authorization Grant：在系统浏览器确认一次性代码，应用轮询换取访问令牌；当前支持 GitHub 与 GitLab |
| 同步口令 | 用户设定的端到端加密口令（至少 8 位）；仅保存在当前设备本地，用于派生 AES-256-GCM 密钥，遗失不可恢复 |
| HLC | Hybrid Logical Clock，混合逻辑时钟；用于同步时判断物料元数据的修改先后 |
| 端到端加密（E2E） | 数据在本地加密后再写入 Git 仓库；远端只见 AES-256-GCM 密文与必要 KDF / 加密元数据 |
