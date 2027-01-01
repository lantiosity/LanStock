# LanStock · 多端同步元器件库存管理软件

> 把每一颗元件，放在看得见的地方。

LanStock 是一套**本地优先、多端同步**的电子元器件库存工作台，面向电子工程师、硬件团队与小型实验室。它将立创 / 嘉立创订单导入、包装二维码扫码、立创商城选料、手动录入，以及手动、扫码、BOM 配料、批量出库和数据导入导出整合在同一套软件中，并提供 **Web/PWA** 与 **Windows、Linux、Android 独立软件**。

- **本地优先**：默认数据保存在当前设备本地，可离线使用，由你掌控备份与同步仓库。
- **多端同步**：支持 GitHub、Gitee、GitLab 私有仓库端到端加密同步，GitHub / GitLab 支持 OAuth 设备授权直接登录。
- **完整库存工作流**：入库、库存、盘点、出库、可撤销冲正流水、标签打印、备份恢复与多格式导入导出。
- **独立软件**：Windows / Linux 桌面版基于 Electron，Android 版基于 Capacitor；支持应用内自动更新与 OTA 增量更新。
- **团队服务器**：可自托管 LanStock 服务器，将库存集中保存在团队自己的服务器上。

## 界面预览

| 工作台 | 库存管理 |
| --- | --- |
| ![工作台](docs/screenshots/dashboard.png) | ![库存管理](docs/screenshots/inventory.png) |

| BOM 配料出库 | Android 多端同步 |
| --- | --- |
| ![BOM 配料出库](docs/screenshots/bom-outbound.png) | ![Android 多端同步](docs/screenshots/android-sync-connected.png) |

更多界面见[文档中心 · 界面截图](docs/README.md#界面截图)。

## 快速开始

### 环境要求

- **Node.js 22 或更高版本**（构建 Android 需要 Node.js 24+）
- **pnpm 10+**
- 推荐使用最新版 Chrome / Edge

### 启动

```powershell
# 安装依赖
pnpm install

# 构建并启动生产版本（前端静态资源 + 本地 API，端口 8787）
pnpm run build
pnpm start
```

浏览器打开 <http://localhost:8787>。Windows 也可以双击 `start-lanstock.bat`，或运行 `.\start-lanstock.ps1`；首次运行会自动安装依赖、构建并打开页面。

### 开发模式

```powershell
pnpm run dev
# 前端：http://localhost:5173（/api 代理到 8787）
# API ：http://localhost:8787
```

### Docker 部署

```bash
docker compose up -d --build
# 访问 http://localhost:8787
```

默认情况下 Web 版库存保存在浏览器本地 IndexedDB。服务端环境变量、Docker 数据卷与团队服务器部署说明见[用户指南 §8](docs/USER_GUIDE.md#8-团队服务器团队集中存储)；可参考 `.env.example`。

## 主要能力

- **入库**：立创 / 嘉立创订单导入、包装二维码扫码、立创商城在线搜索、手动录入；自动补全立创主图、规格参数、类目与商品信息。
- **库存**：按物料 × 库位 × 批次管理，支持安全库存、移动加权成本、分类筛选、类目排序、每页 10/20/30/50 的分页显示、标签打印、归档恢复与立创资料补全。
- **出库**：手动出库、扫码出库、BOM 配料（缺料分析、FIFO 分配、部分出库）、批量出库。
- **流水与数据**：可追溯的入库 / 出库 / 盘点 / 调价流水，撤销使用冲正单保留审计记录；支持 CSV / Excel / JSON 导入导出、库存备份与完整备份恢复。
- **多端同步**：Git 私有仓库端到端加密同步；全部文本字段、成本与主图资产跨设备同步；合并支持去重、成本重算与离线并发编辑。
- **立创资料与更新**：立创主图、参数与价格按需补全；桌面与 Android 应用支持按 Alpha / RC / Release 渠道自动检查、下载并校验更新。

各流程的详细操作与注意事项见[用户指南](docs/USER_GUIDE.md)，数据模型、同步协议与安全设计见[架构说明](docs/ARCHITECTURE.md)。

## 独立软件

除 Web/PWA 外，LanStock 提供 Windows、Linux 与 Android 独立软件，共用同一套库存引擎、界面与同步协议，无需在目标设备预装 Node.js。

| 平台 | 架构 | 运行方式 |
| --- | --- | --- |
| Windows 桌面 | x64 / arm64 | 解压便携 `.zip` 后运行 `LanStock.exe` |
| Linux 桌面 | x64 / arm64 / armv7l | 解压 `.tar.xz` 后运行 `./LanStock` |
| Android | universal | 安装 APK（Android 8.0+） |

安装包可从 [GitHub Releases](https://github.com/lantiosity/LanStock/releases) 获取。桌面端未做商业代码签名，Windows 可能显示 SmartScreen 提示；Android 为本地发布密钥自签名，首次安装需允许未知来源。

## 团队服务器存储

LanStock 支持把库存集中保存在自定义服务器上，成员共享同一套库存；本地只保留缓存，清除本地数据后重新连接服务器即可恢复。启用方式是在服务端配置 `LANSTOCK_STORAGE_TOKEN`，并按需设置 `LANSTOCK_STORAGE_DIR`、`LANSTOCK_STORAGE_NAME` 等环境变量；成员在「团队服务器」页面填写服务器地址与访问令牌后连接。

该模式不提供端到端加密，请将服务置于 HTTPS / VPN 或可信内网，并限制存储目录访问权限。部署与使用步骤见[用户指南 §8](docs/USER_GUIDE.md#8-团队服务器团队集中存储)。

## Git 多端同步与直接登录授权

不想维护服务器时，可以通过 GitHub、Gitee 或 GitLab 的专用私有仓库同步库存。各设备数据保存在本地 IndexedDB，同步时交换 `lanstock-sync.json`；启用端到端加密时，同步快照使用 AES-256-GCM 加密，口令仅保存在本机。合并采用并集策略，支持离线编辑、跨端去重与成本重算；主图通过 `lanstock-images/` 独立资产文件同步。同步是并集合并，不会传播删除；如需从零开始，请断开同步并新建仓库。

GitHub 与 GitLab 支持 OAuth 2.0 设备授权直接登录，Gitee 使用个人访问令牌。配置与操作说明见[用户指南 §7](docs/USER_GUIDE.md#7-多端同步操作)，协议细节见[架构说明 §3](docs/ARCHITECTURE.md#3-同步协议)。

## 测试与验证

```powershell
pnpm run typecheck   # TypeScript 类型检查
pnpm run lint        # ESLint 检查
pnpm test            # 单元与服务端测试（不依赖网络）
pnpm test:e2e        # Playwright 端到端测试（本机 Chrome）
pnpm run test:e2e:core # 离线核心 E2E（CI 使用；不含真实立创联网用例）
pnpm run build       # Web 生产构建
```

GitHub Actions 的 CI 还会执行 Electron Linux x64 打包 smoke 与 Android 调试包构建 smoke；在线立创及真机跨端用例仍依赖外部网络、模拟器或本机工具链。

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [用户指南](docs/USER_GUIDE.md) | 安装使用、入库出库、库存维护、备份、多端同步、团队服务器与常见问题 |
| [架构与同步协议](docs/ARCHITECTURE.md) | 系统结构、数据模型、库存规则、同步协议、服务端 API 与安全模型 |
| [文档中心](docs/README.md) | 阅读路径、文档清单、界面截图与术语表 |

## 注意事项

- 请定期通过「数据中心」导出完整备份；本地数据可能随浏览器站点数据、应用数据清除或设备更换而丢失。
- 团队服务器模式不提供端到端加密；如需要端到端加密，请使用 Git 多端同步。
- 部分立创数据来自公开页面 / 接口，可能受上游调整或限流影响；价格、库存与参数请以立创官方页面为准。
- 当前版本全量加载数据并按追加式流水保存；建议规模、25 MiB 同步请求体上限、GitHub/GitLab 主图批量提交与历史流水压缩的边界见[用户指南 §9.1](docs/USER_GUIDE.md#91-数据规模与容量边界)，可在「设置 → 演示数据与本机数据」查看实时数据规模评估并手动执行期初结转。
