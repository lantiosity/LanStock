# LanStock 架构与同步协议

本文档面向开发与维护者，说明 LanStock 的总体架构、数据模型、库存规则、Git 同步协议、团队服务器存储、服务端 API、安全模型、独立软件封装与测试分层。使用步骤见[用户指南](USER_GUIDE.md)，独立软件安装与构建见[发布说明](RELEASE.md)，完整文档导航见[文档中心](README.md)。

## 目录

- [1. 总体架构](#1-总体架构)
- [2. 前端工程](#2-前端工程)
- [3. 同步协议](#3-同步协议)
- [4. 服务端 API](#4-服务端-api)
- [5. 安全与威胁模型](#5-安全与威胁模型)
- [6. 独立软件封装](#6-独立软件封装)
- [7. 测试分层](#7-测试分层)

## 1. 总体架构

LanStock 是**本地优先（local-first）**应用：库存数据只存在当前运行时的 IndexedDB，Node 逻辑只做静态资源托管与外部 API 代理。同一套前端与服务逻辑可运行在 Web 服务、Electron 桌面壳（Windows / Linux）与 Capacitor Android WebView 中；桌面内嵌 Node 服务，Android 通过原生 HTTP 桥接直连上游。

```text
Web / PWA / 桌面 / Android（共用 React 前端与领域层）
  React UI  ──►  Contexts (App / Sync / Toast / Confirm)
       │
       ▼
  InventoryRepository (src/db/repository.ts)
       │  dataWriteMutex ← 所有写操作 + 同步“读取→合并→落库”共用
       ▼
  Dexie / IndexedDB: items · movements · operations · devices · meta · images（主图本机缓存）
       │
        ├──► /api/lcsc/*   ──► LCEDA 搜索 + query/product 快速价格 + 移动端详情 + 主图同源代理
        ├──► /api/git/*    ──► GitHub / Gitee / GitLab REST API（私有仓库）
        └──► /api/update/* ──► GitHub / Gitee Releases + 官方校验清单（下载经 Gitee / GitHub / 镜像）
```

渲染进程负责：解析（订单 / BOM / 二维码 / 表格）、FIFO 规划、成本计算、加密合并、IndexedDB 读写。
服务端只负责：网络抓取与解析（LCSC）、令牌转发、错误归一化、静态文件与 PWA 资源、安全响应头、按路由区分的请求体上限、按来源 IP 的分桶限流与团队存储配额。

运行时拓扑（详见第 6 节）：

```text
Web/PWA ──► 独立 Node/Express (pnpm start) ──► LCEDA / Git 平台
Desktop  ──► Electron 主进程 lanstock:// 协议 ──► 进程内 Express（127.0.0.1 随机端口 + 随机令牌）──► 上游
Android  ──► Capacitor WebView ──► fetch 拦截 /api/* ──► CapacitorHttp 原生请求 ──► 上游
```

## 2. 前端工程

| 层 | 位置 | 说明 |
| --- | --- | --- |
| 路由 / 装配 | `src/App.tsx`, `src/main.tsx` | React Router，页面级懒加载；Provider 顺序：Theme → Router → Toast → Confirm → App → ServerStorage → Sync |
| 数据与状态 | `src/context/*` | `AppContext` 读取全部实体并订阅仓储变更；`SyncContext` 管理手动 / 自动同步与互斥 |
| 外观主题 | `src/lib/theme.ts`, `src/context/ThemeContext.tsx`, `src/styles/themes.css` | 四套配色风格 × 浅色 / 深色 / 跟随系统；当前设备持久化、系统外观监听与 Android SystemBars 同步 |
| 持久化 | `src/db/db.ts`, `src/db/repository.ts`, `src/lib/lock.ts` | 进程内互斥 + 浏览器跨标签 Web Locks（`navigator.locks`）写锁、`BroadcastChannel` 数据变更通知、事务内聚合、输入规范化、HLC 生成、撤销与导入等业务 |
| 领域核心 | `src/lib/inventory.ts`, `src/lib/cost.ts`, `src/lib/selectors.ts` | 纯函数：条目匹配、FIFO 规划、成本、撤销判断、统计口径 |
| 解析 / 导出 | `src/lib/parsers/*`, `src/lib/exporters.ts` | 二维码、订单、BOM、批量出库、库存导入、CSV / XLSX / JSON 导出 |
| 立创补全 | `src/lib/lcsc-enrichment.ts`, `src/lib/lcsc-inventory-enrichment.ts`, `src/lib/lcsc-enrichment-runtime.ts`, `src/components/LcscInfoSyncHost.tsx` | 主图 / 参数 / 价格补全、现有库存立创信息补全与成本补全、后台空闲任务与全局任务互斥 |
| 自动更新 | `shared/update.ts`, `server/update.ts`, `desktop/update-install.ts`, `src/lib/update-client.ts`, `src/components/UpdateHost.tsx`, `src/components/settings/UpdateSettingsCard.tsx` | GitHub / Gitee Releases 合并与版本选择、按 Electron 版本优先选择 OTA 增量包并回退完整包、新归档格式（7z / tar.xz）与旧格式兼容解压、Gitee / GitHub 镜像下载源测速（可用 → 未返回 → 失败）与失败回退、官方校验清单补全 SHA-256、URL 安全校验与逐跳重定向白名单、下载体积上限、后台下载、下载失败重试、桌面自替换 / Android 安装、安装失败日志、设置页与全局更新提示 |
| 同步引擎 | `src/lib/sync/*` | HLC、AES-GCM + PBKDF2 与信封参数校验、同步数据严格校验、合并（重复冲正 / 重复扫码去重、归档自动恢复、真实成本优先的确定性重放）、负库存校正、冲突重试、上传期间 pending 检测、Git 代理客户端 |
| PWA | `vite.config.ts`, `public/`, `src/lib/pwa-register-stub.ts` | 仅 Web 目标由 vite-plugin-pwa 生成 Service Worker / Manifest（`autoUpdate`）；Electron / Android 目标跳过 PWA 插件并把 `virtual:pwa-register` 替换为空实现，产物不包含 `sw.js`、`workbox-*.js`、`manifest.webmanifest` |

### 2.1 数据模型（IndexedDB `lanstock` v2）

**items**（库存条目 = 物料 × 库位 × 批次）

| 字段 | 说明 |
| --- | --- |
| `id` | UUID；离线新增时生成，跨设备唯一 |
| `lcscCode`, `mpn`, `brand`, `pkg`, `category`, `description`, `params`, `datasheetUrl`, `productUrl`, `imageUrl`, `supplier` | 物料档案；`imageUrl` 保存立创主图，`params` 保存立创规格参数 |
| `iconMode` | 可选图标偏好：缺省 / `auto` 优先显示立创主图，`builtin` 强制显示内置类目图标；旧数据缺省视为 `auto` |
| `location`, `batch` | 库位与批次；与物料共同构成入库匹配键 |
| `stock`, `unitCost` | 缓存：库存数量与移动加权均价；同步后由流水重算 |
| `minStock`, `moq` | 安全库存、最小起订量 |
| `notes` | 备注 |
| `createdAt`, `updatedAt`, `deletedAt` | 创建 / 最近信息修改 / 归档时间 |
| `lww` | HLC 字符串；用于同步时物料元数据的新旧比较 |
| `isDemo` | 演示数据标记（本地规则，清除演示数据时按此删除） |

**movements**（只追加流水）

| 字段 | 说明 |
| --- | --- |
| `id`, `operationId`, `itemId` | UUID 及关联 |
| `itemLabel`, `itemMeta` | 物料与库位 / 批次的快照，用于历史展示 |
| `type` | `in` / `out` / `adjust` |
| `delta` | 有符号整数（入库 +，出库 −，调整 ±）；`0` 表示只调整移动均价、不改变库存数量的成本调整（如立创价格补全） |
| `unitCost` | 该笔变动的成本单价（人民币）；成本调整流水为调整后的移动均价 |
| `costBefore?` | 仅 `delta = 0` 的成本调整流水使用：调整前的移动均价，撤销时用于恢复原成本 |
| `source` | `order` / `scan` / `lcsc` / `manual` / `import` / `quick` / `bom` / `bulk` / `count` / `system` |
| `sourceKey` | 入库去重键：`pdi:<pdi>` 或 `order:<orderKey>:<lineNo>:<part>` |
| `isReversal`, `reversesOperationId` | 冲正标记及被冲正原单 |
| `project`, `note`, `actor`, `createdAt` | 用途与审计信息 |

**operations**（只追加单据）

| 字段 | 说明 |
| --- | --- |
| `id`, `kind` (`inbound` / `outbound` / `adjust` / `reversal`), `method`, `title` | 单据头 |
| `ref`, `project`, `actor`, `note`, `sourceFile`, `createdAt` | 关联单号 / 项目 / 人员 / 备注 / 来源 |
| `reversesOperationId` | 冲正单指向原单；判断「已冲正」仅需检查是否存在此引用 |

**devices**：设备 ID、名称、首次登记与最近同步时间（同步快照的一部分，用于设备列表）。
**meta**（仅本地，不同步）：`settings`、`syncConfig`（含令牌 / 口令）、`syncLogs`、`hlcLast`。
**images**（仅本机缓存，不进入库存同步快照与完整备份）：`url`（规范化后的立创主图地址，主键）、`id`（由 URL 派生的 128 位资产 ID，索引）、`dataUrl`、`contentType`、`bytes`、`cachedAt`、`syncedStore?`、`syncedAt?`。数据库从 v1 升级到 v2 时新增该表；缓存可随时从立创或远端图片资产仓库重建。

### 2.2 库存规则

- 入库匹配：`findExistingItem` = 有效条目中，同库位、同批次，优先立创编号相同；其次型号相同且双方编号不冲突；否则新建条目。
- 移动加权平均：`applyStockCost(stock, avg, delta, cost)`；冲减时按原成本扣减并修正剩余均价；清零后保留最后均价。实现位于 `src/lib/cost.ts`。
- 入库元数据：立创主图以本次随入库传入的有效 URL 为准（未传入时保留原值）；规格参数与已有参数合并，已有键值优先；品牌 / 封装 / 描述 / 链接只补空字段；分类按 `mergeCategory` 合并。只有元数据真正变化时才推进 `lww` 与 `updatedAt`。库存 / 成本变化不推进 `lww`（由流水重算）。
- 演示数据隔离：入库 / 出库 / 盘点 / 撤销在读写条目、有效 `sourceKey` 与单据时都按 `isDemo` 分流；演示操作只消耗演示条目，真实操作只匹配真实条目，不会合并到演示批次。清除演示数据只删除演示记录，并重算受影响条目、保留真实流水。
- 批量资料补全：`updateItemMetadataBatch` 在单个事务内更新品牌 / 封装 / 分类 / 描述 / 参数 / 数据手册 / 商品链接 / 主图 / 供应商等非标识元数据，跳过不存在或归档条目，不修改库存数量、单价、库位与批次；仅实际变化才推进 `lww` / `updatedAt` 并只触发一次刷新。
- 零价格成本补全：`applyCostBasisUpdates` 只接受当前 `unitCost === 0` 未归档条目的正数新成本（其余计入 `skipped`，已有非 0 单价绝不覆盖），写入 `delta: 0`、`type: 'adjust'`、`costBefore: 0`、`source: 'import'` 的流水并同步更新 `item.unitCost`，同批变更汇总为一张 `kind: 'adjust'`、`method: 'import'`、标题「立创价格补全」的可撤销调整单；不改变库存、不推进 `lww`。
- 零库存改价：`upsertItemsMetadata`（“仅更新物料信息”导入）只在条目当前 `stock === 0` 且表格给出正数单价时改写 `unitCost`，并汇总生成一张标题「库存单价更新」的 `kind: 'adjust'` 调整单，每个条目对应一条 `delta: 0`、`costBefore: 原均价` 的成本调整流水；非零库存条目在元数据导入中不改价，也不产生流水。这样清零后的改价可撤销，并能在同步重放后保持。
- 出库规划：`planOutbound(items, requirements)`（`src/lib/inventory.ts`）
  1. 对需求行确定候选：首选手动 `preferredItemId`；否则立创编号；编号无有货条目时回退型号（需求行没有编号时直接用型号）。
  2. 候选按 `createdAt`（再按 id）FIFO 排序；同一批需求顺序占用库存，不会重复分配。
  3. 每条需求生成 `allocations[]`、`available`、`fulfilled`、`shortage`、`status`（`full` / `partial` / `shortage` / `unmatched`）。
  4. 提交时校验：全部无货 / 有缺料且未开启部分出库时抛错，不写入任何数据。
- 撤销：`undoOperation` 校验是否已冲正、是否冲正单、逐条反向应用 `applyStockCost`；入库冲正需库存足够扣回，归档物料不可冲正；`delta = 0` 的成本调整流水冲正时按 `costBefore` 恢复移动均价，并写入 `delta: 0`、`isReversal: true`、`unitCost: costBefore`、`costBefore: 当前均价` 的反向流水；生成新冲正单与反向流水，原单和原流水不变。冲正单 ID 与冲正流水 ID 由原单 / 原流水 ID 确定性派生（`undo-op-<hash>` / `undo-mv-<hash>`），重复撤销会因冲正单已存在而被拒绝。
- 盘点：`adjustStock` 计算差额并写入 `adjust` 流水；盘点导入（`stocktakeRows`）对已有条目写差额、新条目按表格数量建账并写 `in` 流水，汇总为一张调整单，可整体撤销。

### 2.3 入库来源

- 立创类目标签：`server/lcsc.ts` 将立创搜索接口的 `catalogName` 写入 `LcscProduct.category`（旧 HTML 上游使用 `productType`）；`src/lib/lcsc.ts` 的 `lcscCategoryOf` 直接返回该原始类目并限制为 60 字，仅当上游缺失类目时才回退 `inferCategory`。手动入库（带出资料）与扫码入库（`runLookup`）都把结果写入 `category`，搜索卡片、详情、库存筛选、移动卡片与标签打印统一显示该标签。
- 立创资料补全：`src/lib/lcsc-enrichment.ts` 统一提取主图、参数、类目、品牌、封装、描述与链接。主图 / 完整参数优先走立创移动端商品详情接口（`getLcscDetail` / `getLcscItem`：`/api/lcsc/detail/:code` 先通过 `/phone/product/id/by/code` 解析 ID，再取 `/phone/p/:id` 的完整 `param`、主图、类目、品牌、封装、数据手册等；`/api/lcsc/item/:id` 直接按商品 ID 查询）。接口返回的 `source` 主图会转换为体积更小的 `middle` 主图用于列表图标（与搜索接口的主图一致）。该接口支持批量快速访问且不受搜索接口突发限流影响，结果单独缓存 30 分钟（最多 500 条，并发同 ID 合并请求）；搜索接口仅作为详情接口不可用时的兜底。`lookupLcscMetadata` 对编号 / 商品链接去重、限制并发（默认 6）、逐条隔离失败并在连续失败达到阈值时跳过剩余查询；`applyLcscMetadata` 负责合并：立创主图覆盖旧图，参数保留已有键值并补入新键，品牌 / 封装 / 描述 / 链接只补空，分类按 `mergeCategory` 合并。手动入库提交、立创搜索入库、订单导入确认与库存导入均自动执行，扫码入库在 `runLookup` 中执行；单个编号查询失败不会阻断入库。
- 库存导入补全：`enrichInventoryRows` 在写入前为含立创编号或商品链接的行拉取资料并补充 `ParsedInventoryRow.params / imageUrl`；仓储的 `inbound`、`stocktakeRows` 与 `upsertItemsMetadata` 分别保存到新建或已有条目（已有条目参数保留旧值、补充新键；主图更新为立创主图）。纯函数仍保留可选 `importPrice` 路径（按行数量匹配阶梯价写入 `unitCost`，仅处理导入行及匹配现有条目均为 0 的行，未查到保留原价），但数据中心生产流程不再在导入前等待价格：先仅补全资料并调用 `repo.importRows` 落库保存，立即完成导入并展示结果；勾选价格时，再按“导入行原单价为 0 且导入后匹配条目当前 `unitCost === 0`”收集目标条目 ID，调用全局队列 `enqueueLcscPriceBackfill` 安排后台补价。这样切换页面或刷新不会丢失已保存库存。
- 导入后后台补价：`src/lib/lcsc-price-backfill.ts` 维护应用级内存队列（入队去重、取出与失败重排）；`LcscInfoSyncHost` 订阅队列并立即尝试取得 `background` 执行权，读取最新库存，仅对非归档、非演示、有效 C 编号且当前 `unitCost === 0` 的目标条目调用 `enrichInventoryLcscInfo({ importPrice: true })`，按当前库存数量匹配阶梯价，由 `applyCostBasisUpdates` 写入可撤销的成本调整流水，完成后以 Toast 汇总写入与未获取数量。队列不依赖数据页面组件，切换页面会继续执行；刷新页面后库存已落库，启动后的常规后台补全会继续处理零单价条目。后台补价被主动补全 / 新导入抢占时，将未完成 ID 重新入队，待前台任务结束后重试；已成功处理的条目计入本次会话已尝试集合。库存导入期间仍持有 `import` 执行权直到落库完成，避免后台任务并发写同一批库存。
- 快速价格接口（`query/product`）：`server/lcsc.ts` 的 `getLcscPrice` / `GET /api/lcsc/price/:code` 调用立创搜索页的 `POST https://so.szlcsc.com/query/product`（返回 `productVO`，含人民币 `productPriceList`），按编号精确匹配。`productPriceList` 的起止数量是包装单位，映射到 `LcscPriceTier` 时 `start/end` 乘以 `convesionRatio`（缺失时回退 `theRatio` 或 1），`productPrice` 已是元/个保持不变；按“个”换算后与旧搜索接口 `priceList` 一致。结果缓存 5 分钟、最多 1000 条，同编号并发请求单飞；快速接口异常或业务码非 200 时回退旧搜索接口（若快速接口限流 418 而旧接口报普通错误，则保留 418 供客户端冷却）。`src/lib/lcsc.ts` 的 `lookupLcscPrice` 调用 `/api/lcsc/price/:code`，`lookupLcscPrices` 默认使用它并默认并发 4；旧搜索接口约每 20 次触发 HTTP 418 限流，仅在回退时出现，客户端仍保留共享冷却（默认 55 秒）、等待回调与跳过机制。Android 原生桥接同步支持 `/api/lcsc/price/:code`。
- 库存立创信息补全：`src/lib/lcsc-inventory-enrichment.ts` 的 `enrichInventoryLcscInfo` 对非归档、非演示、含有效 C 编号的现有物料，先经 `lookupLcscMetadata` 批量拉取详情并只生成缺失字段补丁，由 `updateItemMetadataBatch` 一次写入（保留备注、库存、成本、库位与批次；已有参数 / 品牌 / 封装 / 描述优先，主图以立创主图为准）；当 `importPrice` 开启时，仅对 `unitCost === 0` 的条目按当前库存数量匹配阶梯价，经 `applyCostBasisUpdates` 写成可撤销的「立创价格补全」调整单。已有非 0 单价条目计入 `priceSkippedExisting`，不进入价格查询；写入时仓储再次校验 `unitCost === 0`。返回资料候选 / 更新 / 缺失、价格候选 / 更新 / 缺失 / 跳过与是否中止统计，并支持进度与限流等待回调。`missingLcscFields` / `findLcscEnrichmentCandidates` / `summarizeLcscEnrichment` 供后台任务与库存页确认框复用。
- 补全任务调度：`src/lib/lcsc-enrichment-runtime.ts` 以单进程全局互斥管理 `background` / `active` / `import` 三种任务；`beginLcscEnrichment` 启动并返回 `shouldStop` / `cancel` / `finish`，`preemptForForeground` 在前台任务开始前取消后台任务并等待其 `finish`，数据导入还可打断主动补全，同为前台的任务互斥。`LcscInfoSyncHost` 挂载在 `SyncProvider` 内：它订阅导入后补价队列并在入队后立即调度后台补价（跨页面继续，支持抢占重排）；同时保留常规空闲任务，在应用就绪且主同步空闲后先静默等待约 2.5 秒，再在 `requestIdleCallback`（回退 setTimeout）中处理本会话尚未尝试的真实条目，无网络或任务锁被占用时稍后重试，失败条目标记本次会话已尝试、下次启动再试。库存页「补全立创信息」调用同一服务并展示实时进度、取消 / 跳过剩余价格与结果 Toast。
- 图标渲染与偏好：`ItemGlyph` 接收 `imageUrl` 与 `iconMode`，优先渲染立创主图 `img`（`object-fit: contain`），加载失败自动回退内置类目图标；`ItemDrawer` 在存在主图时提供「用类目图标 / 用立创主图」切换，通过 `updateItem({ iconMode })` 持久化并随同步 / 备份保留。
- 分类家族与图标：`src/lib/category.ts` 定义 `categoryFamily`（电阻 / 电容 / 电感 / 二极管 / 三极管 / 集成电路 / 连接器 / 传感器 / 电源 / 晶振 / 开发板 / 结构件 / 其他）以及 `normalizeCategory`、`mergeCategory`；`ItemGlyph` 与仪表盘 `categoryColor` 按家族匹配真实立创类目（如「单片机(MCU/MPU/SOC)」「555定时器/计时器」→ IC，「NTC热敏电阻」→ 电阻，「隔离电源模块」→ 电源，「WiFi模块」→ 开发板）。仓储写入时把分类限制为 60 字；`mergeCategory` 允许立创细分类目替换旧粗分类，同时阻止粗分类覆盖已有细分类目。
- 订单解析（`src/lib/parsers/orders.ts`）：在表头前 40 行内按别名计分定位表头；支持中文 / 英文列名、元数据行中的订单号与日期、金额 ÷ 数量反推单价、忽略小计 / 合计行；无表头时逐行文本兜底。
- 二维码解析（`src/lib/parsers/qr.ts`）：`lanstock://item/<id>`、`LANSTOCK:ITEM:<id>`、立创 URL、纯 C 编号、标准 JSON、`{key:value,...}`（兼容值内含逗号）、`pc=…;qty=…` 键值文本。扫码出库另用 `extractPlainMpn` 识别单个不含空白、同时含字母与数字的纯型号 token（排除 URL、域名、键值文本与 JSON），按型号兜底匹配有库存条目。
- 订单去重：`orderKey = 订单号 || "FILE-" + shortHash(源文件字节/粘贴文本)`；`sourceKey = order:<orderKey>:<行号>:<编号或型号>`。有效入库单（未被冲正）的 `sourceKey` 集合用于预览标记与写入时拦截。
- 扫码去重：`sourceKey = pdi:<pdi>`；本地仅统计未撤销入库的 `sourceKey`，合并时对同一 `sourceKey` 的重复有效入库再做一次规范化去重（见 §3.3）。

### 2.4 导入 / 导出

- 表格读取：`papaparse` 解析 CSV / TSV（UTF-8 / UTF-16 BOM / GB18030 自动解码）；`exceljs` 动态加载读取与生成 `.xlsx`。`readXlsxSheets` 保留每个非空工作表名与清洗后的矩阵，供多表格式识别；通用导入仍使用首个非空工作表。
- 多表库存备份：`inventory-backup.ts` 在 `components`（物料）、`inventory_items`（库存明细）与 `storage_locations`（库位）等关联工作表之间按物料 ID、库位 ID 建立映射并展平为标准 16 列库存导入表；`meta` 等工作表忽略。支持工作表/列名中英文变体、表头前标题行、一个物料对应多条库存记录、缺少库存明细（数量按 0）或库位表（使用导入默认库位）、可选单价/安全库存/MOQ/供应商/批次/数据手册/备注字段。`specJson` 转为“规格参数：键: 值；…”写入备注，`sourceUrl` 写入商品链接。缺少单价的来源会提示按 0 成本处理及对合并加权均价的影响；不存在的物料引用跳过并提示，重复物料 ID 保留首条，缺失库位 ID 落到默认库位。
- 已展平衍生格式：CSV / TSV 与单工作表 Excel 若含 `partNumber`、`packageName`、`specJson`、`sourceUrl`、`componentId`、`locationId`、`displayName` 等备份特征列，同样走备份解析并自动映射 16 列；普通中文库存表仍走通用解析。
- 库存导入：支持 raw table（自动 / 手动列映射）、JSON 与库存备份格式（`sourceKind` 为 `table` / `json` / `backup`）；三种模式（`merge` / `stocktake` / `metadata`）。导入前由 `enrichInventoryRows` 自动补全含立创编号 / 商品链接行的主图、参数与类目（移动端详情接口），确认条仅显示资料补全进度；随后立即调用 `repo.importRows` 保存库存并完成导入（合并模式数量 >0 走统一 `inbound`，=0 只更新物料档案；盘点模式写调整流水；元数据模式不改库存），不会因等待价格而阻塞或丢失数据。合并模式下数量 >0 与 =0 的行在同一个 IndexedDB 事务内完成（库存入库 + 元数据写入），中途异常整体回滚。盘点覆盖模式要求每行都有数量：未映射数量列或数量单元格为空的行在解析时标记 `qtyProvided=false` 并产生警告，页面通过 `stocktakeQtyErrors` / `filterRowsForImportMode` 标为行错误并在导入时跳过，不会当作实盘 0；显式填写 0 才按清零处理。勾选「从立创商城导入价格」时，保存后按导入行原单价为 0 且匹配到的条目当前移动均价为 0 收集目标条目，由全局后台队列在库存落地后补全；导入行或现有条目已有非 0 单价时不查询、不导入，未查到价格保留原价；价格补全不改变库存数量，写入可撤销的「立创价格补全」成本调整流水。成功横幅提示已保存及后台待补价条目数量，后台完成后再以 Toast 汇总写入 / 未获取情况。
- 导出：所有导出复用列定义 `ExportColumn<T>`；CSV 带 BOM，并对文本单元格做公式注入防护——以 `=`、`+`、`-`、`@` 开头（允许前置空白 / 控制字符）或以制表 / 回车 / 换行开头的字符串前置一个单引号，数值列保持原样；流水导出的方向列把 `delta === 0` 的调整标为「调价」，冲正流水优先标为「冲正」；Excel 带表头样式、冻结首行、自动筛选、列宽与数字格式；JSON 为可再导入结构。
- 完整备份：`{format:'lanstock-backup', version:1, data:{items, movements, operations}}`，不包含本地配置与凭据；恢复前由 `normalizeBackupData` 在事务外完成全部校验与规范化（字段类型 / 必填、时间字符串、重复 ID、数值边界，`datasheetUrl` / `productUrl` / `imageUrl` 经 `safeUrl` 清洗为仅 `http(s)`）；任何校验失败都不会替换现有数据。校验通过后在单个事务内替换并调用合并引擎重算库存 / 成本。

### 2.5 外观主题与关于页面

- **偏好模型**：`ThemePreference = { palette: 'forest' | 'ocean' | 'violet' | 'terracotta', mode: 'light' | 'dark' | 'system' }`，默认 `forest / light`。偏好保存在当前设备 `localStorage` 的 `lanstock.theme.v1`，不写入 IndexedDB 设置，不参与多端同步、完整备份与团队服务器存储；损坏或非法值会回退为默认值。
- **生效方式**：`ThemeProvider` 包裹路由，在首次渲染前通过 `applyThemePreference` 将 `data-theme`、`data-mode`、`data-theme-mode` 写到 `<html>`，并同步 `color-scheme` 与 `<meta name="theme-color">`。「跟随系统」通过 `matchMedia('(prefers-color-scheme: dark)')` 监听变化，并跨标签页监听 `storage` 事件；Android 构建额外通过 `@capacitor/core` 的 `SystemBars.setStyle` 切换状态栏 / 手势区图标深浅。由于服务端 CSP 禁止内联脚本，主题在模块脚本加载时同步应用（无内联 bootstrap）。
- **主题样式**：`themes.css` 集中定义基础语义变量；`[data-theme]` 覆盖四套配色的品牌、背景、表面、文字、边框、输入控件与图表颜色，`[data-mode="dark"]` 覆盖公共深色语义及每套配色的深色中性色、卡片与浮层；组件样式不再硬编码浅色表面，特殊品牌插画 / 二维码相机区域保持固定。主题切换仅对 body、卡片、顶栏、侧栏与底部导航启用短过渡，并遵守 `prefers-reduced-motion`。
- **设置与关于**：`ThemeSettingsCard` 在设置页提供配色卡片、显示模式、跟随系统状态、即时生效与恢复默认；偏好绝对不影响库存数据。关于页面为独立懒加载路由 `/about`，展示 `shared/version.ts` 的版本、运行形态（Web/PWA、桌面、Android）、当前主题、工作区与存储模式、核心能力、技术栈、数据隐私及快速入口；入口覆盖设置页、侧栏、移动端「更多」面板与全局搜索，Android 返回键按顶层页面返回工作台。

### 2.6 仓库目录

```text
.
├─ src/                        React 前端（pages、components、context、db、lib、lib/storage、styles、native；含 themes.css 与 About 页面）
├─ server/                     Express 应用、立创代理、Git 平台代理、OAuth 设备授权、团队服务器存储
├─ desktop/main.ts             Electron 主进程（自定义协议、内嵌服务、安全策略）
├─ android/                    Capacitor Android 工程（图标、Manifest、Gradle）
├─ shared/contracts.ts         前后端共享契约与类型
├─ tests/                      unit / server / e2e 测试与夹具
├─ scripts/                    构建、模拟 Git 上游、跨端演练、发布校验与 API 冒烟
├─ docs/                       文档中心、用户指南、架构、发布说明与截图
├─ release/                    本地按版本归档的发布产物（Git 忽略）
├─ public/、build-resources/   PWA 静态资源与生成的桌面图标
├─ start-lanstock.*            一键启动脚本（Windows / PowerShell / Shell）
└─ Dockerfile、docker-compose.yml
```

### 2.7 标签打印

- 文档生成：`src/lib/labels.ts` 的 `buildItemLabelsHtml` 生成自包含 HTML（`@page { size: A4 portrait; margin: 8mm; }`，两列 95 × 40 mm 标签）；二维码以 `lanstock://item/<id>` 生成 PNG data URL 内嵌；字段全部经 `escapeHtml` 转义。标签右上角类目标签最多 2 行自适应换行，型号最多 2 行，打印样式隐藏预览工具栏与页眉并禁止标签跨页拆分。
- Web / 桌面：`printItemLabels` 在用户点击时同步调用 `window.open('', '_blank', ...)` 打开标签预览窗口（Electron 主进程允许该 `about:blank` 本地窗体）。预览文档不包含内联 `<script>`（生产 CSP 为 `script-src 'self'`，`about:blank` 继承 opener 的 CSP，内联脚本会被拦截）；文档加载完成后由 opener 通过同源引用绑定「打印 / 另存为 PDF」按钮的点击事件，并在开启自动打印时调用 `focus()` + `print()`；关闭自动打印时仍可手动点击打印；弹窗被拦截时返回中文错误。
- Android：`printItemLabels` 针对 `VITE_TARGET=android` 生成 `native-print` 文档，通过动态注册的 `@capacitor/core` 插件 `LabelPrinter.printHtml` 传入 `android/app/src/main/java/cn/lanstock/app/LabelPrinterPlugin.java`。原生插件在离屏 WebView（禁用 JS，A4 可打印区域宽度 733 CSS px）加载 HTML，等待 `onPageFinished` 后调用 `PrintManager.print` 与 `WebView.createPrintDocumentAdapter`，以 ISO A4、彩色模式打开系统打印预览（可另存为 PDF），不依赖 WebView 不支持的多窗口 / `window.print`；插件在 `MainActivity` 注册并在销毁时清理 WebView。
- 测试：`tests/unit/labels.test.ts` 覆盖 A4 双列文档、类目与 HTML 转义、native-print 模式、空列表 / 二维码数量校验、Android 原生分支、Web 预览顺序，以及文档不含内联脚本、opener 侧绑定按钮与自动打印时序；`tests/e2e/ux.spec.ts` 在生产 CSP 下验证弹窗二维码、型号、类目标签、尺寸工具栏、打印媒体隐藏、自动打印调用、点击预览窗口按钮再次触发打印，并断言无 CSP 违规；Android 联调包在模拟器上验证点击打印会进入 `com.android.printspooler/.ui.PrintActivity` 并生成打印任务。

## 3. 同步协议

### 3.1 HLC

`ppppppppppppp:cccccc:<deviceId>`：13 位十六进制毫秒 + 6 位十六进制逻辑计数 + 设备 ID；字典序即时间先后。`observe()` 吸收远端最大值，本地 `tick()` 在物理时间不前进时递增计数。文件位于 `src/lib/sync/hlc.ts`。

### 3.2 快照信封 `lanstock-sync.json`

同步文件固定为 `lanstock-sync.json`，放在专用私有仓库默认分支根目录。

**明文模式**

```json
{
  "format": "lanstock-sync",
  "version": 1,
  "encrypted": false,
  "updatedAt": "2026-01-01T00:00:00.000Z",
  "deviceId": "…",
  "data": {
    "schemaVersion": 1,
    "generatedAt": "…",
    "items": [],
    "movements": [],
    "operations": [],
    "devices": []
  }
}
```

**加密模式（默认）**

```json
{
  "format": "lanstock-sync",
  "version": 1,
  "encrypted": true,
  "updatedAt": "…",
  "deviceId": "…",
  "kdf": { "name": "PBKDF2", "hash": "SHA-256", "iterations": 310000, "salt": "base64(16B)" },
  "cipher": { "name": "AES-GCM", "iv": "base64(12B)", "tagLength": 128 },
  "payload": "base64(ciphertext || 16-byte GCM tag)"
}
```

口令不存储于快照中，通过 `PBKDF2-SHA256` 派生 256 位 AES-GCM 密钥；每次写入使用新的随机盐与 IV。`kdf` / `cipher` 元数据不包含明文业务信息。

解密前强制校验信封参数：`kdf.name === 'PBKDF2'`、`kdf.hash === 'SHA-256'`、`iterations` 为 100,000–1,000,000 的整数（写入默认 310,000）、`cipher.name === 'AES-GCM'`、`tagLength === 128`、`salt` 解码后至少 16 字节、`iv` 解码后恰好 12 字节，`payload` 必须为非空 Base64；任一不满足即在派生密钥 / 解密前抛 `INVALID_ENVELOPE`，非法参数不会进入 WebCrypto。解密后的 `SyncData`（以及明文同步、团队服务器快照、备份导入）统一经 `validateSyncData` 校验：`schemaVersion === 1`、四个数组、各记录的 ID / 类型 / 数值与必填文本、`createdAt` / `updatedAt` / `deletedAt` / `generatedAt` / `lastSeenAt` 等时间字符串，以及 `datasheetUrl` / `productUrl` / `imageUrl` 仅可为空或 `http(s)` 链接（与仓储 `safeUrl` 同口径），非法数据整包拒绝。

### 3.3 合并算法（`src/lib/sync/merge.ts`）

输入本地与远端 `SyncData`：

1. **items**：同 id 比较 `lww`，较大者胜；完全相同 `lww` 时以稳定 JSON 字符串较大者作为确定性 tie-break；
2. **movements / operations**：按 id 取并集；同 id 内容不同时选择稳定 JSON 字典序较大者（仅异常情况）；
3. **devices**：同 id 取 `lastSeenAt` 较新者；
4. **并集规范化（在负库存校正之前）**：
   - **重复冲正去重（R05）**：以原单（`reversesOperationId`）分组，同一原单存在多个冲正操作时按 `(createdAt, id)` 只保留最新一套（优先带流水的冲正单），整套保留其冲正流水，其余冲正操作 / 流水移除；缺少冲正操作时按 `operationId` 成套选最新一套，连 `operationId` 也没有的极端情况按 `itemId|type|delta|unitCost` 语义签名逐行取最新。撤销时确定性派生的冲正 ID（`undo-op-*` / `undo-mv-*`）也会让两端的冲正自然同 ID。
   - **重复扫码入库去重（R06）**：对非冲正、`type='in'`、`delta > 0`、`sourceKey` 非空且原单未被冲正的有效入库流水，按 `sourceKey` 分组只保留 `(createdAt, id)` 最新一条；若某张入库单因此没有任何剩余流水则删除该单（同一单还有其他明细时保留）。被移除流水涉及的条目在后续重放中重算；已完全没有流水的条目保留记录、库存归零。
   - **同自然键条目归并**：对 `isDemo` 相同且自然键 `(lcscCode, mpn, location, batch)` 规范化后相同的条目（`lcscCode` 与 `mpn` 均为空的条目不参与），按“active 优先 → `lww` 较新 → `updatedAt` 较新 → `id` 较小”确定性选主条目，合并字段并将重复条目的流水 `itemId/itemMeta` 重定向到主条目，重复条目从结果移除；主条目 `lww` 追加确定性 `~merged` 后缀，保证与仍持有旧副本的快照再次合并时收敛且幂等。`applyMergedUnlocked` 在同一事务内清理本机已不在合并结果中的 items/movements/operations（保留 devices），因此离线两端新建的同自然键物料合并后只保留一个活跃条目，库存与流水汇总到该条目。
5. **负库存校正**：按 item 汇总流水 delta；若为负：
   - 取该物料现有流水 id 排序 + 负余额计算稳定哈希，生成确定性 `syncfix-op-…` / `syncfix-mv-…`；
   - 生成 `adjust` 类型、`source:'system'`、数量为补足数量的校正流水与单据，说明文字记录负余额；校正成本取当前重放均价，保证成本不被扰动；
   - 因为校正 id 仅依赖规范化后的流水集合，两端独立合并会生成同一张校正单；再次合并具有幂等性。
6. **重放库存 / 成本（真实成本优先）**：按 `(createdAt, id)` 对所有流水排序，使用 `replayStockCost` 从 0 重放。`delta !== 0` 的流水同时驱动展示成本与「真实业务成本」两条轨迹；`delta = 0` 的纯调价流水（立创价格补全及其冲正、零库存元数据改价）不改变库存，只有当当前库存成本尚不含非零真实成本（`hasRealCost === false`）时才把展示成本设为该流水 `unitCost`。因此真实采购 / 业务成本无论出现在补价前后都不会被补价覆盖；库存被数量变动清零或变为负后真实成本基础重置，之后的 `delta = 0` 改价可以生效，再次入库时按新入库成本重新建立两条轨迹。有流水的条目以重放结果覆盖 `stock` 与 `unitCost`，无流水的条目保留其值。
7. **归档恢复（R07）**：重放后 `stock > 0` 的条目若仍带 `deletedAt`（另一端离线归档、此端补货），自动清除 `deletedAt` 恢复为在库；库存为 0 的归档保持原样。
8. 统计 `itemsAdded / itemsUpdated / itemsKeptLocal / movementsAdded / operationsAdded / devicesUpdated / corrections` 供同步日志使用。

### 3.4 一次同步（`src/lib/sync/engine.ts`）

```text
for attempt in 1..3:
  file = gitClient.getFile(repo, "lanstock-sync.json")
  remote = file.exists ? decodeSyncEnvelope(parseSyncEnvelope(file.content), passphrase) : null
  withLock:                                  # 与所有本地库存写操作共用互斥锁（浏览器跨标签页为 Web Locks）
    local = touchDevice(loadLocal(), currentDevice, now)
    {merged, stats} = remote ? mergeSyncData(local, remote) : {merged: local, stats: 0}
    applyMerged(merged)                      # 事务写入 items/movements/operations/devices + 推进时钟
  envelope = encodeSyncData(merged, encryption, newPassphrase)
  try:
    gitClient.putFile(path, base64(envelope), version=file.version, revision=file.revision)
    latestLocal = withLock(loadLocal)        # R08：上传等待期间本机可能又有写入
    if latestLocal != merged and attempt < 3: continue   # 重新读取远端、合并并再次上传
    return { pending: latestLocal != merged, uploadedSignature: signature(merged), ... }
  catch CONFLICT:
    if attempt < 3: continue               # 重读远端后重新合并，避免覆盖其他设备
    throw
```

- 先落本地再推远端：若推送失败，本地已包含合并结果并保留待推送状态；下次同步会再次尝试。
- 并发保护：`withLock` 使用与库存写入相同的异步互斥队列（浏览器中叠加 `navigator.locks` 跨标签独占锁）；读取远端网络请求在锁外进行，重新读取本地、合并、落库在锁内完成。
- 口令修改：`decodePassphrase` 可独立于 `passphrase`。已成功同步过的配置在安全设置改口令时用旧口令解码、新口令编码；尚未成功同步的首次绑定（输错口令）可用新输入口令解码。
- 冲突识别：后端将 409 / 422 / 400 冲突响应归一化为 `CONFLICT`，引擎只对该类错误重试。
- **R08 上传期间新增数据**：上传成功后重新加锁读取本地，并与本次实际上传的 `merged` 做业务内容比较（忽略 `generatedAt` 与数组顺序）；若不同且仍有重试次数则立即开始下一轮（重新 GET、合并、PUT），否则返回 `pending: true` 与 `uploadedSignature`（实际上传快照的界面数据签名）。调用方只把 `uploadedSignature` 记为已同步基线；`pending` 时保持未同步状态并安排后续同步，摘要显示“上传期间本机又有新改动，稍后会继续同步”。
- 成功后 `SyncContext` 更新 `syncConfig`（最近同步时间、状态、摘要、远端版本 / 修订）并追加本地同步日志（最多 30 条）；同步日志与设备信息不参与业务内容比较。

### 3.5 自动同步

- 启动：首次进入应用且已连接并开启自动同步时，1.5 秒后执行一次同步；
- 变更：`computeDataSignature(items, movements, operations)` 对每个物料条目的**全部字段**（含 `params` 规格参数、`unitCost` 移动均价、`stock` 库存、`imageUrl` 主图地址、`iconMode` 图标偏好、备注、分类、链接等）做稳定序列化并哈希，同时纳入流水 / 单据 / 设备数量与操作 / 设备摘要；签名与上次同步完成时不同则延迟 8 秒自动同步。团队服务器模式复用同一签名，本地变化后约 250ms 防抖自动保存；
- 同步成功后会刷新签名，避免由自己同步引起的二次触发；`lastSyncedSigRef` 只记录上次**实际上传**快照的签名（`result.uploadedSignature`），不使用刷新后的本地数据签名；
- 上传期间有新写入返回 `pending` 时，同步结束（`syncing` 变回 `false`）后自动同步 effect 会重新评估签名并安排下一次同步；`syncNow` 每次执行都通过 `repo.getServerStorageConfig()` 读取最新持久化的团队配置，退出团队服务器或跨标签页切换后无需刷新即可恢复 Git 同步；
- 所有手动与自动同步共用 `runningRef` 互斥，不会并发写远端。

**文本与库存价值**：`items` 数组完整进入 Git 快照 `lanstock-sync.json`（加密模式下为密文）与团队服务器快照 `inventory.json`，不裁剪任何文本字段。库存数量与移动均价在同步合并后由流水并集通过 `replayStockCost` 确定性重放（含 `delta = 0` 的调价流水）；无流水的条目保留自身 `unitCost`。因此库存价值（`stock × unitCost`）在两端一致，不需要也不保存为单独字段。合并时物料元数据按 HLC 取较新版本，其他文本字段随所属 Item 整体保留。

### 3.5.1 立创主图空闲同步

主图图片本身不进入 `lanstock-sync.json` / `inventory.json` 文本快照；随物料立即同步的是 `imageUrl` 文本地址，图片二进制由独立资产通道与本地缓存处理：

- **资产格式**（`src/lib/image-assets.ts`）：仅接受 `https://alimg.szlcsc.com/...`；由规范化 URL 经 4 组 FNV token 派生 32 位十六进制资产 ID；远端格式为 `{ format: 'lanstock-image', version: 1, id, url, dataUrl, contentType, bytes, updatedAt }`。
- **同源图片代理**：`GET /api/lcsc/image?url=…`（`server/lcsc.ts` 的 `fetchLcscImage`）仅允许 `https://alimg.szlcsc.com`（默认端口、无内嵌凭据）地址；只接受位图白名单 `image/jpeg`、`image/png`、`image/webp`、`image/gif`、`image/avif`（忽略大小写与参数，`image/svg+xml` 等一律拒绝并映射为 502）。上游请求使用 `redirect: 'manual'`，最多跟随 5 次 301/302/303/307/308 重定向，逐跳校验目标仍为同一主机、HTTPS、默认端口且无凭据；响应体流式读取并累计字节，`Content-Length` 或实际读取超过 2 MB 立即取消 reader 并中止上游请求。成功时返回原始字节、规范化 `Content-Type` 与 `Cache-Control: private, max-age=86400`；响应（含错误）带独立 CSP `default-src 'none'; sandbox` 与 `nosniff`。Android 桥接使用相同逻辑，`createCapacitorFetch` 对 `Accept: image/*` 请求使用 `arraybuffer` 并把原生 Base64 还原为字节；其他 JSON / 文本请求保持 `text`。
- **本机缓存**（`src/lib/image-cache.ts`）：IndexedDB `images` 表持久化图片 data URL。内存只常驻轻量元数据（`url` / `id` / `bytes` 等，不含 dataUrl），图片 dataUrl 在 `ItemGlyph` 显示或上传需要时按需从 IndexedDB 读取，并保存在有界 LRU（默认最多 **128 张 / 64 MB**，可由 `configureImageCacheLru` 调整；同一 URL 的并发加载合并为一次请求）。通过 `useSyncExternalStore` 通知 `ItemGlyph`；`ItemGlyph` 优先使用缓存 data URL，其次远程主图地址，加载失败回退内置类目图标。`ImageSyncHost`（挂载于 `main.tsx` 的 SyncProvider 内）在应用就绪后 hydrate 元数据，并在没有主同步、网络可用时通过 `requestIdleCallback`（回退 setTimeout 1.5s）逐张处理。
- **本机空闲下载**：未配置同步时，缺少本机缓存的立创主图经 `/api/lcsc/image` 下载并写入 `images` 表，之后离线刷新仍可显示。
- **跨设备资产通道**：已配置同步时按当前模式建立 `ImageAssetStore`（`src/lib/image-sync.ts`）：
  - **Git**：每张主图单独写为私有仓库 `lanstock-images/<id>.json`（体积小，满足 Contents API 单文件限制，按 ID 幂等）；上传前先 GET，已有有效资产则跳过；PUT 冲突时重新读取重试。安卓 / Web / 桌面共用现有 `/api/git/file/get` 与 `/api/git/file/put`。
  - **团队服务器**：`GET/PUT /api/storage/assets/:id`（Bearer 令牌），资产持久化到 `LANSTOCK_STORAGE_DIR/images/<id>.json`，与 `inventory.json` 独立，使用临时文件 + 原子重命名；客户端使用 `getServerImageAsset` / `putServerImageAsset`。资产接口继承 `/api/storage` 的 CORS 头。
  - **状态机**：本地记录带 `syncedStore`（`git:provider:owner/repo@branch` 或 `server:url`）。当前远端已有资产则拉取到本机并缓存；远端没有则复用本机缓存（或先从立创下载）再上传并标记 `syncedStore`；当前远端已确认则跳过。旧仓库 / 旧服务器的记录在切换后自动重新检查。
- **调度、凭据与退避**（`ImageSyncHost.tsx` / `image-sync.ts`）：主图空闲任务在 Git 主同步 **或** 团队服务器同步进行时都会暂停；连接依赖只取真正影响连接 / 凭据的字段（provider、token、repo、branch、url、serverStorage 的 enabled / serverUrl / token），同步状态与时间戳刷新不会重建绑定或打断空闲队列。Git 模式下上传前通过 `prepareImageSyncGitConfig` 读取最新配置并在 GitHub App 令牌临期时刷新 OAuth（刷新失败则本轮降级为仅本机缓存下载，避免持续 401）；主图 Git 上传至少间隔 **1.5 秒/张**，本机下载与团队服务器上传保持约 80 ms/张。失败分类：401 / 403 / 429 会立即暂停整批请求（401 默认暂停 5 分钟，403 / 429 从 60 秒指数退避到 15 分钟，并尊重 `Retry-After`，最长 6 小时）；单张失败按 60 秒起指数退避到 15 分钟；网络恢复后清除网络类失败并重试；被主同步 / 团队同步抢占记为暂停，不计失败、不触发退避。
- **边界与限制**：图片资产为公开的立创商品缩略图，存于私有同步仓库 / 团队服务器时不参与文本加密；本机缓存不进入完整备份，可重新下载或从资产通道拉取；删除物料不会自动清理远端历史资产文件，避免误删其他物料的共享图片。Git 模式仍是**每张主图一个提交**（仅通过 1.5 秒最小间隔降低提交频率与触发限流的概率），大批量首次同步会较慢并产生较多提交，这是已知限制。

### 3.6 Git 代理（`server/git.ts`）

| 动作 | GitHub | Gitee | GitLab |
| --- | --- | --- | --- |
| 验证账号 | `GET /user` | `GET /user?access_token=…` | `GET /user`（`PRIVATE-TOKEN`） |
| 创建私有仓库 | `POST /user/repos` `{private:true, auto_init:true}` | `POST /user/repos` 表单 `private=true&auto_init=true` | `POST /projects` `{visibility:'private', initialize_with_readme:true}` |
| 获取仓库 | `GET /repos/{owner}/{repo}` | 同左 + token 查询 | `GET /projects/{id 或 encoded path}` |
| 读取文件 | `GET /repos/{owner}/{repo}/contents/{path}?ref={branch}`；JSON 未携带正文时以 `raw` 媒体类型重试 | 同左 + token 查询 | `GET /projects/{id}/repository/files/{encodedPath}?ref={branch}` |
| 写入文件 | `PUT /contents/{path}` JSON（含 `sha` 时更新） | 首次 `POST`，更新 `PUT` 表单（含 `sha`） | 首次 `POST`，更新 `PUT` JSON（含 `last_commit_id`，并声明 `encoding: "base64"`） |

统一行为：

- `resolvePath` 使用 `encodeURIComponent` 处理各路径段；GitLab 文件路径整体 URL 编码；
- 响应错误提取上游 `message` / `error` 并脱敏（不包含令牌或带令牌 URL）；映射到中文可操作的 `GitServiceError`（`AUTH` / `FORBIDDEN` / `NOT_FOUND` / `CONFLICT` / `VALIDATION` / `RATE_LIMIT` / `UPSTREAM`）；
- 用户端只能通过本机代理访问平台，代理不存储任何请求数据；
- 客户端仅接受 `private === true` 的仓库，公开仓库拒绝绑定；
- 客户端在创建前允许指定仓库名；同名仓库存在时返回「同名仓库已存在，可直接绑定已有仓库」提示，引导切换绑定已有仓库。
- **GitHub 大文件回退（R13）**：读取文件时先按默认 JSON 请求；若正文未随 JSON 返回（`encoding` 不是 `base64`、`content` 为空且 `size > 0`，或 JSON 媒体类型被 403 / 415 拒绝），保留已拿到的 `sha` 并改用 `Accept: application/vnd.github.raw+json` 重试同一 Contents URL。若 raw 响应仍被忽略并返回 JSON 信封，只接受可解码的 Base64 正文，否则报 502 `UPSTREAM`，绝不把信封 JSON 当文件正文；原始响应仍缺少 `sha` 时补取 `application/vnd.github.object+json` 元数据（失败不影响正文，仅 `version` / `revision` 为空）。404 仍表示文件不存在；401 等非大小 / 媒体类型相关错误不触发重试。
- **GitLab Base64 写入（R10）**：新建（`POST`）与更新（`PUT`）的 Repository Files 请求体都显式声明 `encoding: 'base64'`，读取接口返回一次解码后的原文，避免首次上传成功后第二次同步读到 Base64 文本而无法解析快照；`getFile` 按 `encoding: 'base64'` 解码一次。

**提交身份（设备名）**：`putFile` 支持可选 `identity: { name, email }`。客户端 `gitCommitIdentityForDevice` 用当前设备的 `DeviceInfo` 生成：`name` 为设置中的「本机设备名称」（去除控制字符、空白归一化、最多 80 字符，空值回退「LanStock 设备」）；`email` 为 `lanstock+<设备ID>@lanstock.local`（设备 ID 仅保留安全字符，最多 64 字符），稳定且不暴露真实邮箱。`runSync` 的同步提交与 `createGitImageAssetStore` 的主图资产提交都携带该身份。服务端校验 `identity`（名称 1–80 字符且无控制字符、邮箱为非空合法单地址）后：

- GitHub Contents API：JSON 体同时加入 `author` 与 `committer`（已实测自定义名称与本地邮箱可成功提交并写入 commit 元数据）；
- Gitee Contents API：表单加入 `author[name]`、`author[email]`、`committer[name]`、`committer[email]`；
- GitLab Repository Files API：JSON 体加入 `author_name` 与 `author_email`（该接口不支持自定义 committer，提交者仍为令牌账号）。

历史提交不会被改写；用户修改设备名称后，后续同步与主图资产提交使用新名称，设备 ID 与派生邮箱不变。未携带 `identity` 的旧客户端保持平台默认（令牌账号）身份。Android 原生桥接同样透传 `identity`。

### 3.7 直接登录授权（GitHub App / OAuth 2.0 设备授权，`server/oauth.ts`）

- **支持平台与权限模型**：GitHub 使用内置公开 GitHub App **LanStock Sync**（slug `lanstock-sync`）的 Device Flow；GitLab 使用 OAuth Application 的 Device Authorization Grant（GitLab 17.1+）。Gitee 无设备授权流程，继续使用访问令牌。两端都只使用公开 Client ID，不发送也不接收 Client Secret，适用于桌面、Android 与浏览器等公共客户端。
  - GitHub App 的仓库权限配置为 **Contents 读写**、**Repository creation 读写**、**Metadata 只读（必选）**，不设置 Administration，也不请求经典 OAuth 的 `repo` scope。用户访问令牌只能访问「用户可访问」与「App 安装范围」交集内的仓库；首次使用需在安装页选择要授权的仓库，App 创建的仓库由 GitHub 自动纳入访问范围。创建私有仓库调用 `POST /user/repos`，由 Repository creation 权限满足。
  - GitLab 仍请求 `api`：现有 OAuth scope 中 `read_api` 只读，`write_repository` 仅支持 Git-over-HTTP 而不支持 API 认证，无法同时满足创建私有项目与 Repository Files API 写入。文档明确提示 `api` 覆盖账号可见项目，单项目最小权限建议改用 Fine-grained Personal Access Token。
- **一次性代码与令牌流程**：
  1. 前端 `GET /api/git/oauth/status` 获取各平台 `{ enabled, customizable, installUrl? }`，不返回任何 Client ID。`installUrl` 仅在 GitHub 使用内置默认 App 且未被显式配置覆盖时返回。
  2. `POST /api/git/oauth/start` 携带 `{ provider: 'github' | 'gitlab', clientId? }`；Client ID 选择优先级为**部署配置（环境变量 / 构建注入）> 请求中的本机自定义 > 内置默认**。向上游请求设备码：GitHub `POST https://github.com/login/device/code`（仅发送 `client_id`，GitHub App 不使用 OAuth scope），GitLab `POST https://gitlab.com/oauth/authorize_device`（`scope=api`）。响应规范化为 `{ provider, deviceCode, userCode, verificationUri, verificationUriComplete, expiresIn, interval }`。
  3. 前端打开授权页面并显示一次性代码。桌面 / Web 自动打开外部页面（Web/桌面使用 `window.open`，Electron 由协议窗口的 `setWindowOpenHandler` 交给系统浏览器）；Android 与移动浏览器不自动打开，用户先查看并复制设备码，再手动点击「打开授权页面」调用 `@capacitor/browser` 的 `Browser.open` 或 `window.open`，避免浏览器遮挡设备码。授权页地址只接受对应平台 `https://github.com` / `https://gitlab.com` 域名。
  4. 前端按 `interval` 秒调用 `POST /api/git/oauth/poll`（`{ provider, deviceCode, clientId? }`）；服务向上游令牌端点发送 `client_id`、`device_code`、`grant_type=urn:ietf:params:oauth:grant-type:device_code`：GitHub `POST https://github.com/login/oauth/access_token`，GitLab `POST https://gitlab.com/oauth/token`。
  5. 上游 `authorization_pending` → `{status:'pending'}`；`slow_down` → `{status:'slow_down', interval}`（前端在当前间隔上再加 5 秒并重排定时器）；`expired_token` → `expired`；`access_denied` → `denied`；成功返回 `{status:'success', token, refreshToken?, expiresIn?, refreshTokenExpiresIn?}`（仅在此时返回访问令牌与可选的续期元数据）。未知 OAuth 错误统一映射为 `502 UPSTREAM` 中文提示；网络/超时映射为 `502 NETWORK`；错误中不透传上游响应体、令牌、刷新令牌或设备码。
  6. 前端拿到令牌后调用既有 `POST /api/git/verify` 完成账号验证，并在绑定仓库时把访问令牌与可选的刷新令牌、到期时间、自定义 Client ID 写入 `syncConfig`，与手动令牌流程共用后续创建/绑定仓库与加密同步逻辑。取消、切换平台、一次码过期或组件卸载会清理轮询定时器。
  7. GitHub App 的访问令牌过期前（提前 5 分钟）由 `src/lib/sync/oauth-token.ts` 在每次同步前检查并调用 `POST /api/git/oauth/refresh`；服务以上游 `grant_type=refresh_token`、`refresh_token`、`client_id` 刷新（设备流获得的令牌无需也不发送 Client Secret），返回轮换后的 `token`、`refreshToken` 与新的有效期并立即保存。刷新令牌过期或被撤销时返回 `401 AUTH`，用户需重新授权；GitLab 不做过期自动续期。
- **Client ID 配置与发布内置**：`server/oauth.ts` 的 `BUILT_IN_OAUTH_CLIENT_IDS` 保存公开的 GitHub App Client ID 与 GitLab Application ID，随 `dist-server`、桌面主进程与 Android 桥接 chunk 编入发布二进制，不通过状态接口返回，也不在界面展示。显式覆盖：Node 入口读取 `LANSTOCK_GITHUB_OAUTH_CLIENT_ID` / `LANSTOCK_GITLAB_OAUTH_CLIENT_ID`（`server/index.ts`、`desktop/main.ts`）；Android 构建时 Vite 从 `.env.android.local`（已忽略）读取 `VITE_GITHUB_OAUTH_CLIENT_ID` / `VITE_GITLAB_OAUTH_CLIENT_ID` 作为显式覆盖并注入桥接。设备级自定义入口始终保留，保存在当前设备 `localStorage`（`lanstock.oauth.clientId.<provider>`），经请求 `clientId` 传入；显式部署配置存在时 `customizable=false`，本机自定义不会覆盖。Client ID 校验为 8–128 位字母/数字/点/下划线/短横线；不写入日志，不出现在 status 响应或内置输入框中。
- **错误处理**：未配置且无内置默认 → `503 OAUTH_NOT_CONFIGURED`；请求校验失败 / Gitee → `400 BAD_REQUEST`；刷新令牌失效 → `401 AUTH`；429 → `RATE_LIMIT`；其他上游错误 → `UPSTREAM`；超时 20 秒。`GitErrorCode` 增加 `OAUTH_NOT_CONFIGURED`，由既有 `GitServiceError` 中间件统一输出 `{ error: { code, message } }`。
- **边界**：GitLab OAuth 保持 `api` 范围；企业自建 GitLab、Gitee 企业版不支持。Android 桥接复用同一 `server/oauth.ts`，经 `CapacitorHttp` 直接请求上游，路由、Client ID 优先级与校验与桌面/Web 一致。

### 3.8 团队服务器存储

除本地模式（IndexedDB + 可选 Git 同步）外，LanStock 支持把库存集中保存在团队自己的 LanStock 服务器上；本地 IndexedDB 退化为缓存与离线工作副本。实现分为服务端 `server/storage.ts`、客户端协议封装 `src/lib/storage/*`、状态上下文 `src/context/ServerStorageContext.tsx` 与页面 `src/pages/ServerStorage.tsx`。

**服务端（`server/storage.ts`）**

- **启用与配置**：Node 入口读取 `LANSTOCK_STORAGE_TOKEN`（共享访问令牌，未设置则禁用）、`LANSTOCK_STORAGE_DIR`（默认 `process.cwd()/data`）、`LANSTOCK_STORAGE_NAME`（默认「团队库存服务器」），`server/storage.ts` 另读取 `LANSTOCK_IMAGE_MAX_FILES`（默认 10000）与 `LANSTOCK_IMAGE_MAX_TOTAL_BYTES`（默认 512 MiB = 536870912 字节）；`createApp({ storage })` 可注入存储服务，便于测试。桌面内嵌服务不启用团队存储（客户端直接连接远程团队服务器）。
- **持久化与磁盘感知**：目录下固定文件 `inventory.json`，格式 `{ format: 'lanstock-server-storage', version: 1, revision, updatedAt, data }`；立创主图资产独立保存于 `images/<id>.json`。写入先写同目录临时文件（`0o600`）再原子重命名；同一进程内用 Promises 链串行化全部读写，保证修订号比较与写入的原子性。每次读取都用同一文件句柄 `stat` + 读取，比对大小 / `mtime` / `ctime` / inode，与缓存签名不同则重新解析，因此管理员在外部热恢复或替换 `inventory.json` 后无需重启即可生效；首次读取失败或主快照损坏返回 `500 INTERNAL`，不会覆盖为空快照。要求单进程运行；一个存储目录对应一个团队工作区。
- **认证**：`GET /api/storage/status` 公开返回 `{ enabled, name }`；`GET / PUT /api/storage/data` 与 `GET / PUT /api/storage/assets/:id` 需要 `Authorization: Bearer <token>`，用 `timingSafeEqual` 做恒定时间比较。未启用返回 `503 STORAGE_NOT_CONFIGURED`，令牌缺失或错误返回 `401 UNAUTHORIZED`。
- **乐观并发**：`PUT` 请求携带 `baseRevision`（首次为 `null`），必须与服务器当前修订号相同才接受；成功后生成新的 `randomUUID()` 修订号与 `updatedAt`。不匹配返回 `409 CONFLICT`，由客户端重新读取、合并后再提交。
- **数据校验**：服务端校验 `SyncData` 的最小结构（`schemaVersion === 1`、四个数组以及各记录合并规则所依赖的字段），拒绝包含 `isDemo: true` 的条目 / 流水 / 单据（`400 DEMO_NOT_ALLOWED`），防止演示数据进入团队库存；客户端在 `PUT` 前与读取服务器数据时还会用 `validateSyncData` 做完整的字段 / 时间 / URL 校验，非法响应不落库。
- **主图资产校验与配额**：资产只接受 `https://alimg.szlcsc.com/...`（默认端口、无凭据）、位图类型（JPEG / PNG / WebP / GIF / AVIF；与 `contentType` 一致、拒绝 SVG）、`data:image/...;base64,` 严格 Base64（无空白、规范化填充，解码后重新编码必须与原文一致）、解码长度 ≤ 2 MB 且与声明的 `bytes` 完全相等。`images/` 目录默认最多 10,000 个资产文件、合计 512 MiB（按资产 JSON 的磁盘字节计算，覆盖同一资产只计算增量），超限返回 `413 STORAGE_QUOTA_EXCEEDED` 并提示管理员清理。
- **限流与请求体**：`/api/storage/*` 与其余路由共享按来源 IP 的分桶限流（storage 桶默认 600 次/分，含资产接口；`/api/storage/*` 的 429 响应保留 CORS 头）；JSON 请求体在 `/api/storage/*` 放宽到 25 MB，其余默认 1 MB（详见 §4.2）。
- **CORS 与 CSP**：`/api/storage/*`（含主图资产接口）返回 `Access-Control-Allow-Origin: *` 与允许 `Authorization, Content-Type` 的预检响应，供桌面 / Android 独立客户端跨源访问（Bearer 令牌认证、不使用 Cookie）。默认 Web 页面仍为 `connect-src 'self'`，因此 Web 版要求由团队服务器自身同时提供页面与存储接口；桌面壳通过 `createApp({ cspConnectSrc: "'self' https: http:" })` 允许连接远程 HTTPS / HTTP 团队服务器；Android 正式包禁止明文 HTTP，客户端校验为仅允许 HTTPS。

**客户端（`src/lib/storage/*`）**

- **地址与请求**（`client.ts`）：规范化团队服务器根地址（仅 http/https 的 origin，不允许路径、查询或内嵌凭据）；`GET /status`、`GET /data`、`PUT /data`、`GET /assets/:id`、`PUT /assets/:id` 统一超时、错误映射与中文提示；网络错误、超时、401、409、503 与非法响应分别映射为可读错误。`assertRuntimeAllowsServerUrl` 先执行 Web 同源检查：Web 端必须与团队服务器同源，填写跨源地址（即使是 HTTPS）会直接提示打开团队服务器页面，不再被 `https://` 提前放行；HTTPS 页面不得连接 HTTP 团队服务器；桌面 / Android 允许跨源 HTTPS，Android 正式版拒绝明文 HTTP。
- **合并与冲突重试**（`engine.ts`）：`runServerSync` 先 `GET` 当前快照，在本地写锁内 `loadLocal → touchDevice → mergeSyncData(local, remote) → applyMerged`，再以读取到的修订号 `PUT` 合并结果；修订号冲突时重读并重试，最多 3 次。合并复用与 Git 同步相同的并集 / HLC / 重复冲正与重复扫码去重 / 归档恢复 / 负库存校正 / 重放库存成本规则，因此多人并发修改保持确定性一致。提交前按当前持久化配置执行 `assertServerStorageActive` 复核（退出或切换连接后旧任务以 `SYNC_ABORTED` 取消）；上传成功后重新读取本地，若上传等待期间又有新写入则返回 `pending: true`。`runServerPull` 只读取并合并远端新增内容，不 `PUT`，且不会丢弃本地未推送的修改；合并结果包含服务器快照没有的本地改动时同样返回 `pending: true`。
- **启动、自动保存与拉取**（`ServerStorageContext.tsx`）：应用启动在首次加载数据前执行一次 `syncServerStorageOnBoot`（失败只记录错误，不阻断使用本地缓存）；之后通过数据签名监听本地变化，约 250 ms 防抖后自动执行完整同步。页面打开且本地干净时每 20 秒执行一次拉取，窗口获得焦点、网络恢复（`online`）或手动「立即同步」时也触发。失败状态记录在本地配置中，按 5s / 15s / 30s 退避重试；顶部横幅显示失败与重试按钮。**已保存基线**：完整同步只把本次实际上传的合并快照记为已保存；只读拉取通过 `resolveServerPullState` 判断——`pending` 为真或最新本地签名与合并结果不一致时不更新基线（或保持原基线）并安排 150 ms 后推送，`pending` 为真时 `syncedSig` 保持原值，后续轮询仍能看到待上传差异。
- **配置与保护**：团队服务器配置保存在 IndexedDB `meta.serverStorage`（`enabled/serverUrl/token/serverName/lastSyncAt/lastStatus/lastError/lastRevision`），仅存在当前设备。`ServerStorageProvider` 负责连接（先校验状态与令牌，再合并当前设备数据到服务器）、退出（移除地址与令牌，本地缓存保留为本地库存）、手动同步与「从服务器重新载入本机缓存」（`replaceLocalWithServerData` 清空本地库存表并写入服务器快照，保留本地设置与配置）。**会话代次（R01）**：连接、退出与切换连接都会递增 `sessionEpochRef`；进行中的同步 / 轮询 / 重载在合并、提交、重载与写回状态 / 配置前都检查代次与 `saveConfigIfCurrent`，旧任务不能上传数据、替换本地缓存或把旧配置写回，退出团队模式后旧标签页的等待任务会失效；`syncing` 状态同时暴露给后台补全 Host 作为暂停条件。
- **模式互斥与保护**：团队服务器与 Git 多端同步不能同时启用——连接前检查 `syncConfig`，Git 侧 `SyncContext` 在每次 `syncNow` 时重新读取 `repo.getServerStorageConfig()` 判断是否处于团队模式（不依赖过期闭包），退出团队模式后无需刷新即可恢复 Git 同步；`SyncCenter` 显示提示而非配置向导。启用团队模式后，`clearDemoData` / `clearAllInventory` / `restoreBackup` 在仓储层拒绝执行，`seedDemoData` 拒绝载入演示数据；设置页、工作台、库存空状态与数据中心对应按钮禁用。页眉同步徽标、侧栏卡片、移动端「更多」与命令面板均增加团队服务器入口。

### 3.9 默认设备名与操作人名称（系统身份）

- **探测来源**：`server/system-identity.ts` 使用 Node `os.hostname()` 与 `os.userInfo().username`（失败时回退 `USERNAME` / `USER` / `LOGNAME`）；`server/index.ts` 与 `desktop/main.ts` 将其注入 `createApp({ systemIdentity })`。Android 通过 `SystemIdentityPlugin`（`android/app/src/main/java/cn/lanstock/app/SystemIdentityPlugin.java`）读取用户可见设备名（`Settings.Global.DEVICE_NAME`，缺失时回退厂商 + 型号）与 `UserManager.getUserName()`，经原生桥接的 `GET /api/system/identity` 返回。前端统一由 `src/lib/system-identity.ts` 请求同源接口并清洗、截断（设备名 40 字符、用户名 30 字符）。
- **隐私边界**：`GET /api/system/identity` 只在请求来自回环地址、`Host` 为 `localhost` / `127.0.0.1` / `[::1]` 且不存在 `forwarded`、`x-forwarded-*`、`x-real-ip`、`via` 等代理转发头时返回 `{ available:true, deviceName, username }`；远程或经反向代理访问一律返回 `{ available:false, deviceName:'', username:'' }`。桌面内嵌服务仍受 `X-LanStock-Client` 随机令牌保护。浏览器/远程客户端回退到 User-Agent 平台名称与“我”。
- **默认值与迁移**：`InventoryRepository` 在 `meta.identityDefaultsVersion` 中记录版本 1。首次初始化写入自动获取的设备名和用户名；旧版本数据库中该标记缺失时，仅将仍是旧自动默认值（用户名“我”、设备名“Windows 电脑”/“Linux 电脑”/“Mac 电脑”/“手机端”/“我的设备”）的字段替换为探测值，手动自定义名称保持不变；迁移完成后用户主动改回旧名称也不会再次被覆盖。设置页显示的名称可继续手动修改。

### 3.10 应用自动更新

源码与 GitHub Releases 位于公开仓库 `lantiosity/LanStock`，Gitee 镜像仓库为 `ytisoitnal/lanstock`；自动更新只读取两端官方公开元数据与校验清单，不需要也不嵌入任何访问令牌。GitHub 镜像只作为安装包下载加速器，不参与可信元数据与摘要来源。

- **更新源与版本选择**（`shared/update.ts`）：并行读取 GitHub `GET https://api.github.com/repos/lantiosity/LanStock/releases?per_page=30` 与 Gitee `GET https://gitee.com/api/v5/repos/ytisoitnal/lanstock/releases?page=1&per_page=30`。两端 Releases 按版本与资产名合并：同版本安装包的可用来源包括 Gitee 附件、GitHub 官方与内置 GitHub 镜像（`gh-proxy.com`、`gh-proxy.org`、`ghproxy.net`）；仅接受白名单 HTTPS 地址（GitHub 官方下载前缀、Gitee 仓库发行版 / `attach_files` 前缀、镜像前缀 + GitHub 官方下载前缀）。URL 校验基于原始字符串与规范化 URI 组件：拒绝 userinfo、非 HTTPS、非默认端口、反斜杠、`.` / `..` 路径段（含多层编码与无法解码的百分号序列）；GitHub 资产必须落在 `https://github.com/lantiosity/LanStock/releases/download/` 下且带资产名，Gitee 必须落在 `https://gitee.com/ytisoitnal/lanstock/releases/download/` 或 `/attach_files/` 下，镜像必须命中内置前缀且内嵌的官方 GitHub 地址通过同样校验。`parseUpdateVersion` / `compareUpdateVersions` 实现 SemVer 比较（预发布标识按数字 / 字典序比较）；`selectUpdateReleaseFromChannels` 忽略草稿与非法标签，按语义化版本取最新（不按时间或接口顺序）：当前版本为预发布（含 `-alpha` 等）时接受预发布与正式版本，当前为正式版时只接受正式版本。只选择包含当前平台 / 架构可接受资产的版本，匹配按优先级进行、不依赖接口返回的资产顺序：传入与当前运行时精确匹配的 `electronVersion` 时，桌面端优先匹配 `LanStock-<version>-<platform>-<arch>-ota-electron<electronVersion>.tar.xz`（仅含 `resources/app`，要求 Electron 版本完全一致）；否则回退完整包——Windows 优先 `windows-x64|arm64-portable.7z`、其次旧版 `-portable.zip` 兼容格式，Linux 优先 `linux-x64|arm64|armv7l.tar.xz`（Node `arm` 映射为 `armv7l`）、其次旧版 `.tar.gz`，Android 仍为 `android-universal.apk`。选中资产以 `AppUpdateAsset.packageKind` 标记 `'ota'` 或 `'full'`（旧协议缺失该字段时按完整包处理）；新版本只发布 7z / tar.xz 与 OTA，旧 zip / tar.gz 仅用于兼容历史版本。SHA-256 优先取 GitHub 资产 `digest`；若 Gitee 也提供摘要 / 大小且冲突，则丢弃该 Gitee 下载源；两端均无摘要时，从两端官方 Release 的 `SHA256SUMS.txt` 获取（同样只访问官方白名单地址），仍缺失则仍可发现更新但下载前拒绝。Gitee 当前发行版 API 的附件不含 size / digest，Gitee-only 版本通过校验清单补全摘要，大小可为 0。发布说明链接 `htmlUrl` 只接受对应平台官方域名（`github.com/lantiosity/LanStock/...` 或 `gitee.com/ytisoitnal/lanstock/...`）的 HTTPS 地址，其余（`javascript:`、任意域、非 https、带穿越路径等）一律回退到本仓库 tag 页地址。对旧协议只有单 `url` 的资产，仍可按白名单还原为单一来源。
- **更新控制器**（`server/update.ts`）：`createUpdateController` 持有进程内状态 `{ platform, currentVersion, supported, installSupported, phase, update, progress, message, error, checkedAt }`，阶段为 `idle / checking / available / downloading / ready / installing / up-to-date / error`。选项同时接收 `electronVersion`；桌面主进程在启动内嵌服务时传入 `process.versions.electron`，`check()` 在候选筛选与宽限期判定中将其传给 `selectUpdateReleaseFromChannels`，从而以当前运行时版本决定是否优先选择匹配的 OTA 增量包。`check()` 并行请求两端官方元数据：首个成功后最多再等待 `metadataGraceMs`（默认 2000 ms）让另一来源补充下载源与摘要；若当前尚未能给出适配平台的新版本，则继续等待剩余来源，避免 Gitee 缺少桌面安装包时过早判定无更新。单源失败 / 超时不影响其他来源；已能确定结果时，宽限期结束后仍未返回的元数据请求会被中止，仅使用已返回的官方来源。只有全部来源失败时返回 `phase: 'error'` 并汇总中文提示（超时、网络、403/429、404、非法 JSON），部分来源失败且无更新时提示「部分更新源暂不可用」。不回传上游原始响应体或令牌。`download()` 启动后台下载并立即返回 `downloading`，由适配器回调更新进度；阶段守卫允许在 `available` 与 `error`（下载失败并保留 `update` / `asset`）时进入，重试前中止上一次残留的下载信号并新建 `AbortController`，因此下载失败后可原地重试；`install()` 调用适配器，失败时保留 `ready` 与 `error` 字段，允许用户修正权限 / 文件占用后重试；Android 安装成功后回到 `ready` 并提示已打开系统安装程序。Web 服务默认创建 `platform: 'web'` 控制器：`supported=false`，不访问更新源。
- **桌面适配器**（`desktop/update-install.ts`，由 `desktop/main.ts` 注入内嵌服务）：`downloadUpdateAsset` 先对全部可信候选源并发发起小样本 `Range: bytes=0-65535` 测速（安装包更小时取较小值），首个成功后最多再等短暂宽限期即中止其余探测；`probeUpdateSources` 的输出顺序为 `[...okOrder, ...missingOrder, ...failOrder]`（可用 → 宽限期结束仍未返回 → 已确认失败），随后按此顺序完整流式下载，遇到 HTTP 错误、SHA-256 不匹配或大小不一致时删除文件并自动切换下一来源，全部失败时汇总各来源标签与错误。每个来源都必须通过来源白名单（Gitee / GitHub 官方 / 内置 GitHub 镜像）、资产大小与 SHA-256 校验；Gitee 忽略 Range 返回完整 200 时只读取样本并立即取消响应体。下载前校验格式：`.tar.xz` / `.7z` 需先确认 `sevenZipPath` 存在且可执行（缺失 / 不可执行在发起网络请求前失败）；单个下载包绝对上限 **512 MiB**（资产声明了 >0 的大小则取两者较小值），流式写盘过程中超限立即取消流并删除半成品。下载请求使用 `redirect: 'manual'` 逐跳跟随（最多 5 跳），每一跳必须是 HTTPS，且仅允许 `github.com`、`gitee.com`、`*.githubusercontent.com`、`*.gitee.com` 与内置镜像主机；缺少 Location 或超过跳数直接失败。`userData/updates/<version>/` 下保存下载包并解压到独立目录，按扩展名分派 `.zip` / `.tar.gz` / `.tar.xz` / `.7z`：`.zip` 用 `yauzl`、`.tar.gz` 用 `gunzip` + `tar-stream` 兼容解码；`.tar.xz` 由 `extractTarXzArchive` 调用随包 `7za x -so` 流式输出 tar 数据，再交给与 tar.gz 共用的安全 tar 解压逻辑；`.7z` 由 `extract7zArchive` 先用 `7za l -slt` 解析并校验条目，经 `7za x` 解压到临时目录，再递归 `lstat` 复核。新格式所需的 `7za(.exe)` 来自构建 devDependency `7zip-bin`，随桌面包放在 `resources/updater/`，并附带 `7zip-LICENSE.txt`（7za 本体，LGPL-2.1+，含 unRAR 限制）与 `7zip-bin-LICENSE.txt`（包装层，MIT）等第三方许可说明；由桌面主进程通过 `sevenZipPath` 选项传入适配器，仅用于本机解压、不联网，缺失时在下载前报错。`7za` 的 `stderr` 通过 `attachBoundedStderrTail` 持续排空并只保留末尾 8192 字符，避免输出较多警告 / 错误时写满管道缓冲区导致 `tar.xz` / `7z` 解压或列表死锁；诊断信息只取截断后的尾部。解压流程拒绝绝对路径、`..` 穿越、非法 / 控制字符路径、符号链接 / 硬链接 / 联接点 / 非常规类型与超过 1 GB 的解压体积并保留 Linux 权限位；7z 额外校验加密 / 反条目、链接属性与条目数量，且解压在临时目录完成后才原子替换目标目录，失败时清理临时目录。完整包定位包含 `LanStock.exe` / `LanStock` 与 `resources/app/package.json` 的应用根目录，并校验 `package.json.version` 与发布版本一致。
- **安装与 OTA 增量更新**（`desktop/update-install.ts`）：选择阶段已按当前 Electron 版本精确匹配 OTA，版本不匹配时控制器回退完整包。适配器将 `packageKind: 'ota'`（或文件名带 `-ota-electron`）的 `.tar.xz` 识别为 OTA，其归档根为 `resources/app/...`：解压后校验 `resources/app/package.json` 的版本与发布版本一致且存在 `main.cjs`，仅替换当前安装目录下的 `resources/app`。安装前用 `probeDirectoryWritable` 在目标目录执行实际临时文件写删探针（OTA 检查 `targetDir/resources`，完整包检查 `dirname(targetDir)`；比 `fs.access(W_OK)` 在 Windows ACL 下可靠）；自替换脚本写入用户数据目录并作为独立进程启动，等待当前应用退出后执行：完整包沿用整目录替换（Windows PowerShell 先把旧目录移为备份，`Move-Item` 暂存目录失败时先清理残缺目标再以 `Copy-Item -Recurse` 回退并删除暂存目录，`Start-Process` 启动；Linux `/bin/sh` 使用 `mv` 或跨文件系统 `cp -a`，恢复可执行权限后 `nohup` 启动；两端回滚前都先清理残缺目标目录，再把备份移回原启动路径）；OTA 使用专用脚本，Windows 先备份 `resources/app` 到 `resources/app.old-<时间戳>`，以 `Move-Item`（失败时 `Copy-Item -Recurse`）替换，替换异常时先清理残缺目录再回滚备份并终止；Linux 用 `mv` 备份并以 `mv` / `cp -a` 替换，失败时回滚备份并退出。替换成功后再启动新版本（Windows `Start-Process`，Linux `nohup`）并清理备份。自替换脚本的任何未捕获失败都会把简要原因写入 `userData/updates/last-install-error.log`（截断到有限长度）；桌面主进程在下次启动时调用 `consumeInstallErrorLog` 读取并删除日志，通过对话框提示一次“上次更新未完成”及失败原因，读取失败不影响启动。平台映射 `resolveDesktopUpdatePlatform` 只接受 `win32` / `linux`，其他平台（如 macOS）返回不支持控制器，不再误映射为 Linux。OTA 方式不触碰 Electron 运行时、可执行文件及 README、桌面快捷脚本等运行时外文件；启动脚本后调用 `app.quit()`。仅 `app.isPackaged` 且 `win32` / `linux` 时 `installSupported=true`。桌面安装包未做商业代码签名，因此安全边界依赖 GitHub / Gitee 发布权限、HTTPS 官方摘要或 `SHA256SUMS.txt` 与包内版本校验；镜像只转发下载内容且无法改变官方元数据 / 摘要，仓库维护者需保护两端发布权限。
- **Android 原生适配器**（`android/.../AppUpdaterPlugin.java` + `src/lib/native/android-bridge.ts`）：桥接内的控制器使用 `platform: 'android'`、`arch: 'universal'`，通过 Capacitor 插件 `AppUpdater` 下载 / 安装。下载前桥接通过原生 HTTP（`CapacitorHttp`，`application/octet-stream` 按二进制解码）以 `HEAD` 并发测量各候选来源延迟：原生适配会缓冲完整响应且 Gitee 附件忽略 Range，因此避免用 Range GET 探测整个 APK；排序后的完整 `urls` 交给 `AppUpdater.downloadApk`（兼容旧 `url` 参数）。插件要求所有初始地址通过 HTTPS 白名单（GitHub 官方下载前缀、Gitee 发行版 / `attach_files` 前缀、内置 GitHub 镜像前缀），校验基于严格解析后的 URI 组件：拒绝非 HTTPS、userinfo、非默认端口、反斜杠、控制字符、`.` / `..` 路径段（含多层编码）与镜像内嵌非官方地址；按顺序逐个尝试，失败时自动切换下一来源；手动处理最多 6 次重定向（`setInstanceFollowRedirects(false)`），重定向仅允许 GitHub / Gitee 官方及其 CDN（`*.githubusercontent.com`、`*.gitee.com`、`*.giteeusercontent.com`）与镜像主机的 HTTPS 地址且路径无穿越，限制 150 MB，边下载边计算 SHA-256 并与资产摘要比对，失败删除临时文件。下载过程通过 `downloadProgress` 事件约每 150 ms 上报已收字节 / 百分比，插件提供 `cancelDownload` 取消当前下载（终止活动连接并递增代际）；**当前前端界面尚无取消按钮**。`installApk` 仅接受缓存 `updates/` 内（规范化父目录必须等于 `cache/updates`）的 APK，校验 `REQUEST_INSTALL_PACKAGES` 权限（未授权时打开系统“安装未知应用”设置页，控制器保持 `ready` 供再次点击），通过既有 `FileProvider`（`${applicationId}.fileprovider`，`res/xml/file_paths.xml` 只暴露 `<cache-path name="updates" path="updates/" />`，即 `cache/updates/`）以 `application/vnd.android.package-archive` 打开系统安装程序。Android 系统强制同包名、同签名覆盖安装；不执行静默安装，用户需在系统界面确认。OTA 增量包仅面向桌面端，Android 每次更新均下载完整 APK。Android 控制器路由与桌面一致：`GET /api/update/status`、`POST /api/update/check`、`/api/update/download`、`/api/update/install`。
- **前端自动更新**（`src/lib/update-client.ts`、`src/components/UpdateHost.tsx`、`src/components/settings/UpdateSettingsCard.tsx`）：模块级外部 store 封装 `/api/update/*` 与下载轮询（每 500ms，直到 `ready` / `error`）。`UpdateHost` 挂载于 `SyncProvider` 内，应用启动执行一次 `runAutoUpdateOnce`：读取状态 → 若支持安装且本机偏好开启（`localStorage['lanstock.update.auto.v1']`，默认开启）则检查更新 → 发现可用版本后自动调用下载；下载完成后 Toast 提示并显示右下角悬浮条（显示版本与“立即更新”，窄屏避开底部导航）。任何安装操作都必须经过确认对话框；`UpdateSettingsCard` 显示平台、当前版本、状态、可用下载源徽标（Gitee / GitHub 官方 / 镜像）、发布说明、资产大小、下载进度、检查 / 下载 / 安装按钮与自动更新开关；Web/PWA 显示部署更新说明与 GitHub Releases 链接；外部链接（发布说明、Releases 页）通过 `openExternalPage` 打开（Android 使用系统浏览器）。服务端安装失败保留 `phase='ready'` 并设置 `error`，界面以 `result?.error || result?.phase === 'error'` 判定失败并提示，Android 不再误报“系统安装程序已启动”；当 `phase === 'error'` 且存在可下载资产（含 `sha256`）时显示「重试下载」按钮，直接调用 `/api/update/download` 重试而无需重新检查更新。自动下载不会自动安装或重启。
- **发布约定**：GitHub Release 资产必须包含 Windows / Linux 完整包（新格式 `.7z` / `.tar.xz`，旧 `.zip` / `.tar.gz` 仅历史版本保留）、各 Windows / Linux 架构的 OTA 增量包（`LanStock-<version>-<platform>-<arch>-ota-electron<electronVersion>.tar.xz`，归档内为 `resources/app/...`，不含 Electron 运行时）、Android 通用 APK，以及 `manifest.json`、`SHA256SUMS.txt`；GitHub 为每个资产提供 `digest`（`sha256:`）。`manifest.json` 的 `kind` 区分 `portable-7z`、`portable-tar-xz`、`ota-tar-xz`（历史版本为 `portable-zip`、`portable-tar-gz`）与 `signed-release-apk`，OTA 条目另记录 `electronVersion`；`pnpm run verify:release` 校验 SHA-256 / 大小、完整包 PE/ELF 架构与 Linux 权限位、随包的 `7za(.exe)` 与两份第三方许可文件、OTA 内容（仅应用代码、无链接 / 路径穿越、`package.json` 版本与 `electronVersion` 和文件名一致），以及 APK 正式配置与桥接路由；未知 `kind` 直接判失败。Android 使用同一发布签名密钥签名；预发布 Release 需勾选 Pre-release；客户端根据版本标签而非 Latest 标记选择候选版本。当前发布流程把资产上传到公开仓库 `lantiosity/LanStock`（原 `LanStock_Dev` 已重命名并公开）。Gitee 仓库内置的 GitHub 同步只覆盖代码与标签；发行版说明与附件由 `.github/workflows/sync-gitee-release.yml`（`release: published` 或手动触发，需仓库 Secret `GITEE_TOKEN`）调用 `scripts/sync-gitee-release.mjs` 同步，也可本地运行 `pnpm run release:sync-gitee -- --tag vX.Y.Z`（优先 `GITEE_TOKEN`，否则读取本机 `gitee.com` Git 凭据）。受 Gitee 单个附件 100 MB 限制（同步脚本按 100 MiB 阈值筛选），Windows 完整包（约 110 MiB）会被跳过并由 GitHub 官方 / 镜像提供；Linux 完整包（约 81–96 MiB）、OTA 增量包与 Android APK 小于阈值，可由 Gitee 同步提供（0.2.0-alpha.3 已同步）；被跳过的资产及 GitHub 下载指引会写入 Gitee 发行版说明。Gitee 同步脚本以 GitHub 元数据中的大小与 SHA-256 为准（缺失摘要时仅从 GitHub 官方 `SHA256SUMS.txt` 补全），本地同名文件必须校验通过才会被上传，否则重新从 GitHub 下载并校验；GitHub API 不可用时回退本地 `manifest.json` / `SHA256SUMS.txt`，缺少可信校验值的文件拒绝上传；Gitee 已有同名附件按摘要 / 大小核对，摘要未知时流式下载计算 SHA-256 后再决定跳过或删除重传，下载缓存使用系统临时目录并在结束时清理。当前源码版本为 `0.2.0-alpha.4`（预发布，准备发布中，**尚未创建 GitHub Release / tag 或上传任何 Gitee 资产**；Android `versionName` `0.2.0-alpha.4` / `versionCode` 9，沿用同一签名）；历史 `v0.2.0-alpha.2` 的 Gitee 发行版仅同步了 Android APK、`manifest.json` 与 `SHA256SUMS.txt`，`v0.2.0-alpha.3` 的 Gitee 发行版已同步 Linux 完整包、5 个 OTA 增量包、Android APK、`manifest.json` 与 `SHA256SUMS.txt`（2 个 Windows 完整包因超过 100 MiB 未上传）。

## 4. 服务端 API

所有 API 返回 JSON；错误统一为 `{ "error": { "code": "...", "message": "中文消息" } }`。

通用约束：

- **分桶限流**：默认启用按来源 IP + 路由桶的固定窗口限流（`createApp({ rateLimit: { enabled, rules, now } })` 可调整阈值、注入时钟或通过 `enabled: false` 关闭）：`lcsc` 300 次/分（除图片外的 `/api/lcsc/*`）、`lcscImage` 600 次/分（`/api/lcsc/image`）、`git` 600 次/分（`/api/git/*`，含 OAuth）、`storage` 600 次/分（`/api/storage/*`）；`/api/health` 与 CORS 预检不在任何桶内。超限返回 429 `{ error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后重试' } }` 与 `Retry-After`，并始终带 `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset` 头。来源键只取 Express 的 `req.ip`（未开启 `trust proxy`，不采信 `X-Forwarded-For`）；计数为每个 `createApp()` 实例独立的内存状态，窗口到期自动归零并惰性清理，最多跟踪 10000 个 key。
- **请求体上限**：JSON 请求体默认 **1 MB**；`/api/storage/*` 与 `/api/git/file/put` 放宽到 **25 MB**；超过返回 413 `PAYLOAD_TOO_LARGE`，JSON 解析失败返回 400 `BAD_REQUEST`。

下文各接口均受以上约束。

| 方法 | 路径 | 请求 / 参数 | 响应 |
| --- | --- | --- | --- |
| GET | `/api/health` | — | `{ ok, version, time }` |
| GET | `/api/system/identity` | — | `{ available, deviceName, username }`；仅回环直连且无代理转发头时 `available:true`，否则字段为空 |
| GET | `/api/storage/status` | — | `{ enabled: boolean, name: string }`（不返回令牌；未配置时为 `enabled:false`） |
| GET | `/api/storage/data` | `Authorization: Bearer <token>` | `{ exists, revision, updatedAt, data }`；不存在时 `{ exists:false, revision:null, updatedAt:null, data:null }`；401 / 503 |
| PUT | `/api/storage/data` | `Authorization: Bearer <token>`；`{ baseRevision: string \| null, data: SyncData }` | `{ revision, updatedAt }`；修订号不匹配 409 `CONFLICT`；格式错误 400；含演示数据 400 `DEMO_NOT_ALLOWED` |
| GET | `/api/storage/assets/:id` | `Authorization: Bearer <token>` | `{ asset: ImageAsset \| null }`；ID 非法 400；令牌错误 401 |
| PUT | `/api/storage/assets/:id` | `Authorization: Bearer <token>`；`{ asset: ImageAsset }` | `{ saved: true, updatedAt }`；校验 ID / URL / 位图 data URL / 严格 Base64 / 实际字节数与声明 `bytes`，非法 400；超出主图配额 413 `STORAGE_QUOTA_EXCEEDED` |
| GET | `/api/lcsc/search` | `q`（1–80 字符）、`page`（1–50，默认 1） | `LcscSearchResponse`（`items/page/pageSize/total/totalPages/fetchedAt/source`） |
| GET | `/api/lcsc/product/:code` | C 编号 | `{ item: LcscProduct }`；无匹配 404；非法编号 400 |
| GET | `/api/lcsc/price/:code` | C 编号 | `{ item: LcscProduct }`：`query/product` 快速人民币阶梯价（已按包装倍数换算为“个”）；无匹配 404；非法编号 400；快速接口异常自动回退旧搜索接口 |
| GET | `/api/lcsc/detail/:code` | C 编号 | `{ item: LcscProduct }`：移动端主图 / 完整参数（价格留空），无匹配 404；非法编号 400 |
| GET | `/api/lcsc/item/:id` | 立创数字商品 ID | `{ item: LcscProduct }`：移动端主图 / 完整参数（价格留空），无匹配 404；非法 ID 400 |
| GET | `/api/lcsc/image` | `url`（仅 `https://alimg.szlcsc.com/...`，默认端口、无凭据） | 位图白名单（JPEG / PNG / WebP / GIF / AVIF，拒绝 SVG）的二进制与规范化 `Content-Type`；逐跳校验同主机 HTTPS 重定向（最多 5 跳）并流式限制 2 MB；成功与错误响应均带 `Content-Security-Policy: default-src 'none'; sandbox`；非法地址 400；上游失败 / 非位图 / 超 2 MB / 非法重定向 502 |
| POST | `/api/git/verify` | `{ provider, token }` | `{ account }` |
| POST | `/api/git/repo/create` | `{ provider, token, name, description? }` | `{ repo }` |
| POST | `/api/git/repo/get` | `{ provider, token, owner, repo, repoId? }` | `{ repo }` |
| POST | `/api/git/file/get` | `{ provider, token, repo, path }` | `{ file: { exists, content, version, revision } }`；GitHub 大于 1 MB 的文件在 JSON 无正文时自动以 `raw` 媒体类型回退读取 |
| POST | `/api/git/file/put` | `{ provider, token, repo, path, message, contentBase64, version?, revision?, identity?: { name, email } }` | `{ version, revision, commit }`；`identity` 用于自定义提交作者 / 提交者；GitLab 写入声明 `encoding=base64` |
| GET | `/api/git/oauth/status` | — | `{ providers: { github: { enabled, customizable, installUrl? }, gitee: { enabled:false, customizable:false }, gitlab: { enabled, customizable } } }`；不返回 Client ID |
| POST | `/api/git/oauth/start` | `{ provider: 'github' \| 'gitlab', clientId? }` | `{ provider, deviceCode, userCode, verificationUri, verificationUriComplete, expiresIn, interval }`；优先级为部署配置 > 本机自定义 > 内置默认；未配置 503 `OAUTH_NOT_CONFIGURED` |
| POST | `/api/git/oauth/poll` | `{ provider, deviceCode, clientId? }` | `{ status: 'pending' \| 'slow_down' \| 'success' \| 'expired' \| 'denied', token?, refreshToken?, expiresIn?, refreshTokenExpiresIn?, interval? }` |
| POST | `/api/git/oauth/refresh` | `{ provider: 'github', refreshToken, clientId? }` | `{ token, refreshToken?, expiresIn?, refreshTokenExpiresIn? }`；刷新令牌失效 401 `AUTH`；仅 GitHub App |
| GET | `/api/update/status` | — | `AppUpdateStatus`：平台、当前版本、支持标记、阶段、更新信息、下载进度、提示 / 错误、检查时间 |
| POST | `/api/update/check` | — | 并行检查 GitHub / Gitee 官方发布，合并下载源并在缺失摘要时读取官方 `SHA256SUMS.txt`，返回更新后的 `AppUpdateStatus`；全部来源失败时 `phase: 'error'` |
| POST | `/api/update/download` | — | 启动后台下载与校验并立即返回 `phase: 'downloading'`；在 `available` 或下载失败的 `error` 状态都可调用（重试）；通过 status 查询进度与 `ready` / `error` |
| POST | `/api/update/install` | — | 启动桌面重启替换或 Android 系统安装程序，返回更新后的 `AppUpdateStatus`；失败时保留 `phase: 'ready'` 并设置 `error`；桌面 Web 服务默认 `supported:false` |

### 4.1 立创代理实现

- 默认上游：`POST https://lceda.cn/api/eda/product/search`，`application/x-www-form-urlencoded`：
  `keyword`、`currPage`、`pageSize=30`；请求头附带桌面 UA、中文 `Accept-Language`、`Origin/Referer: https://lceda.cn`，超时 15 秒。
- 映射字段：`code → lcscCode`、`model → mpn`、`brandName → brand`、`standard → pkg`、`catalogName → category`、`name → description`、`stockNumber → stock`、`priceList → priceTiers`、`splitRatio` 与首档起订量 → `moq/minBuy`、`stockUnit → unit`、`packageNumber/packageUnit → minPackage*`、`pdfFileUrl → datasheetUrl`（相对地址补 `https://atta.szlcsc.com`）、`image` 取 `<$>` 分隔的首图、`id → productUrl`。
- 单 SKU 查询（`/api/lcsc/product/:code`）在精确匹配后额外 GET 商品详情页（仅 `https://item.szlcsc.com/<id>.html`），解析 `props.pageProps.webData.paramList` 补全参数表（最多 80 项）；详情失败静默忽略，参数缓存上限 200 条。
- 移动端详情接口（批量主图 / 参数补全）：`GET https://item.szlcsc.com/phone/product/id/by/code?productCode=…` 解析商品 ID，再 `GET https://item.szlcsc.com/phone/p/<id>` 取 `code/model/brandName/catalogName/encapsulationModel/image/param/pdfUrl` 等；`image` 按 `<$>` 取首图并把 `/source/` 转为 `/middle/` 主图，`param` 映射为规格参数，`price=0 / priceTiers=[]`，不用于价格。上游业务码非 200（如 402 编号不存在）返回 null；HTTP / 网络 / JSON 异常映射 502。详情缓存 30 分钟、最多 500 条，同 ID 并发请求共享 Promise；按编号的 ID 映射缓存 30 分钟。
- 立创 query/product 快速价格接口：`POST https://so.szlcsc.com/query/product`，JSON 请求体含 `keyword=C 编号`、`currentPage:1`、`pageSize:10`、`sortNumber:0`、`spotFilter:1`、`discountFilter:1`、`hasDataFile:false`，附带桌面 UA、`Origin/Referer: https://so.szlcsc.com`；只对响应 `result.searchResult.productRecordList[].productVO` 中 `productCode` 精确匹配的记录映射。`productPriceList[].startPurchasedNumber/endPurchasedNumber` 是包装单位，需乘以 `convesionRatio`（缺失回退 `theRatio`/1）换算为“个”，`productPrice` 为元/个；结果缓存 5 分钟、最多 1000 条，同编号并发单飞；HTTP 非 200、网络错误、业务码非 200 或结构异常时回退旧搜索接口。实测约 20 个编号 4 并发约 1–2 秒返回且未触发旧接口的 418 限流。
- 旧立创搜索接口限流：连续或突发约 20 个请求后返回 HTTP 418（CloudWAF），约 50 秒后恢复。价格查询主走 query/product，仅在快速接口异常时回退旧搜索接口；客户端 `lookupLcscPrices` 仍保留共享冷却（默认 55 秒）、自动等待重试、等待回调与可中止机制，主动补全的价格阶段可跳过剩余价格；不用于主图 / 参数批量补全。
- 上游价格梯度的非正 `endNumber`（如 -5、-100）归一化为 -1（无上限）。
- 缓存：解析后的搜索响应缓存 5 分钟，最多 100 条（Map 插入序模拟 LRU）；同 `(page, query)` 正在进行中的请求共享一个 Promise；失败不缓存。缓存 key 中查询词保持原始大小写（trim 后）。
- 兼容上游：`upstream:'html'` 时 GET `https://so.szlcsc.com/global.html?k=…&page=…`，解析 `__NEXT_DATA__`，字段映射在 `parseLcscSearchData` / `mapLcscRecord`。因该页面会 302 到登录中心，默认不启用。
- 错误归一化：参数错误 400 `BAD_REQUEST`；上游超时 / 非 200 / 非 JSON / 结构异常 / 业务码非 200 统一 502 `LCSC_UPSTREAM` 中文错误。

### 4.2 静态资源与安全

- Express 5 `createApp({ lcsc?, git?, oauth?, storage?, systemIdentity?, fetchImpl?, staticDir?, apiToken?, cspConnectSrc?, oauthClientIds?, updater?, rateLimit? })` 可注入服务、系统身份、更新控制器与限流配置，用于测试；`apiToken` 仅桌面壳使用，非空时所有请求必须携带匹配的 `X-LanStock-Client` 才能通过（恒定时间比较，不匹配返回 403）；`cspConnectSrc` 缺省为 `'self'`，桌面壳设为 `'self' https: http:` 以允许连接远程团队服务器。
- `/api/storage/*` 设置跨源响应头（`Access-Control-Allow-Origin: *`、允许 `GET, PUT, OPTIONS` 与 `Authorization, Content-Type`，`OPTIONS` 返回 204），只依赖 Bearer 令牌而不使用 Cookie；服务端存储未启用时数据接口返回 503。
- 分桶限流由 `server/rate-limit.ts` 实现并在挂载各业务路由前应用（`/api/lcsc` 按子路径区分 `lcsc` 与 `lcscImage`，`/api/git`、`/api/storage` 各自独立），`/api/health` 豁免；429 响应 `RATE_LIMITED` 的固定窗口、内存计数与 `req.ip` 口径见 §4 开头。存储路由的 429 / 错误响应仍带 CORS 头，便于桌面 / Android 读取错误。
- JSON 请求体按路由解析：`/api/storage/*` 25 MB，`/api/git/file/put` 25 MB，其余 `/api/*` 默认 1 MB；超过限制返回 413 `PAYLOAD_TOO_LARGE` 与中文限制说明，解析失败返回 400；禁用 `x-powered-by`；
- 安全头：`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy: camera=(self), microphone=(), geolocation=()`；
- 仅静态资源（非 `/api`）响应设置页面 CSP：`default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; worker-src 'self' blob:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'`；`/api/lcsc/image` 单独设置 `Content-Security-Policy: default-src 'none'; sandbox`（成功与错误响应均带），其他 API 响应不下发页面 CSP；标签打印预览不再写入内联脚本，以兼容 `script-src 'self'`；
- 静态缓存：`assets/*` 一年 immutable；`index.html` / Service Worker / manifest 不缓存；其它 1 小时；
- 非 `/api` 的 HTML 导航请求回落 `index.html`（要求 GET/HEAD 且 `Accept` 包含 `text/html`，带扩展名路径不回落）；API 未匹配始终 JSON 404。

### 4.3 Docker 部署（`Dockerfile` / `docker-compose.yml` / `.dockerignore`）

- **多阶段构建**：`build` 阶段（`node:24-bookworm-slim`）启用 corepack 固定 pnpm 12.31.0，安装完整依赖并执行 `pnpm run build` 产出 `dist` 与 `dist-server`；`prod-deps` 阶段只执行 `pnpm install --prod --frozen-lockfile --ignore-scripts`；最终 `runtime` 阶段只复制 `package.json`、生产 `node_modules`、`dist` 与 `dist-server`，不携带 Electron、Playwright、`7zip-bin` 等开发依赖。
- **非 root 运行**：镜像预创建 `/data` 并 `chown -R node:node /data`，以 Node 镜像内置的非 root 用户 `node`（uid/gid 1000）运行；环境变量默认 `NODE_ENV=production`、`PORT=8787`、`HOST=0.0.0.0`、`LANSTOCK_STORAGE_DIR=/data`、`LANSTOCK_IMAGE_MAX_FILES=10000`、`LANSTOCK_IMAGE_MAX_TOTAL_BYTES=536870912`。
- **健康检查**：`HEALTHCHECK` 通过 Node 的 `fetch` 读取运行时 `process.env.PORT || 8787` 请求 `/api/health`，自定义 `PORT` 时不会误判；`EXPOSE 8787`、`VOLUME ["/data"]`。
- **持久化与属主**：`docker-compose.yml` 使用命名卷 `lanstock-data:/data`（首次挂载继承镜像中 `/data` 的 `node` 属主），并把 `LANSTOCK_STORAGE_TOKEN`、`LANSTOCK_STORAGE_NAME`、`LANSTOCK_IMAGE_MAX_FILES`、`LANSTOCK_IMAGE_MAX_TOTAL_BYTES` 传入容器。若改为宿主机目录 bind mount（如 `./data:/data`），需先在宿主机执行 `chown -R 1000:1000 ./data`。`Dockerfile` 镜像内安装阶段使用 `--ignore-scripts` 避免执行依赖安装脚本。
- **构建上下文**：`.dockerignore` 排除 `node_modules`、`dist*`、`build*`、`release`、`cache`、`coverage`、测试报告、`.git`、`.github`、`android`、`docs`、`third_party`、`research`、`.env*`、各类证书 / 密钥 / 凭据文件、`data`、日志及本地启动脚本，避免把开发产物与密钥带入镜像。
- **未验证**：本轮未实际执行镜像构建与容器运行，首次部署请在目标环境执行 `docker compose up -d --build` 并核对健康检查与 `/data` 写入。

## 5. 安全与威胁模型

| 资产 | 存储位置 | 保护 |
| --- | --- | --- |
| 库存、流水、单据、设置 | 当前设备本地 IndexedDB（Web 为浏览器站点存储，桌面 / Android 为应用数据目录） | 同源策略；本地设备安全 |
| 同步口令 | 当前设备本地 IndexedDB `meta.syncConfig` | 不上传；仅用于本地派生密钥；遗失不可恢复 |
| Git 访问令牌、GitHub App 刷新令牌 | 当前设备本地 IndexedDB `meta.syncConfig` | 不上传至 LanStock 服务端存储；经本地代理转发给对应 Git 平台；错误与日志脱敏；刷新令牌使用后轮换，不写入仓库或备份 |
| OAuth 授权访问令牌 / 一次性设备码 | 设备码仅在当前页面内存与本地请求中短期存在；换取后的访问令牌与刷新令牌写入 IndexedDB `meta.syncConfig` | 设备流不发送 Client Secret；GitHub 使用细粒度 App 权限与安装仓库范围，不申请 `repo`；授权页仅允许对应平台 HTTPS 域名；上游错误体不回传；令牌保存方式与手动令牌相同 |
| 远端同步快照 | Git 私有仓库 `lanstock-sync.json` | 私有仓库 + 可选（默认）AES-256-GCM 加密；密文含完整性校验 |
| 团队服务器库存快照 | 服务器 `LANSTOCK_STORAGE_DIR/inventory.json`（单进程、原子写、外部变更感知） | `LANSTOCK_STORAGE_TOKEN` Bearer 认证（恒定时间比较）；CORS 供独立客户端访问；分桶限流（storage 600 次/分）与 25 MB 请求体上限；**不提供端到端加密**，依赖 HTTPS / VPN、服务器与备份目录访问控制 |
| 立创主图本机缓存 | 当前设备 IndexedDB `images` 表（data URL） | 同源策略与本地设备安全；均为可重建的公开商品图片，不进入完整备份 |
| 立创主图远端资产 | Git 私有仓库 `lanstock-images/<id>.json` 或团队服务器 `LANSTOCK_STORAGE_DIR/images/<id>.json` | 私有仓库权限或团队 Bearer 令牌；公开商品主图，不参与文本快照加密；代理仅允许 `alimg.szlcsc.com` 的位图白名单（拒绝 SVG）、逐跳校验重定向、流式限制 2 MB 并带 `default-src 'none'; sandbox` CSP；团队资产另受严格 Base64 / 字节数与默认 10,000 文件 / 512 MiB 配额限制 |
| 团队服务器访问令牌 | 当前设备本地 IndexedDB `meta.serverStorage` | 与服务器地址一起仅保存在当前设备；退出团队服务器时移除；不写入同步仓库或日志 |
| 桌面端运行时 | Electron 用户数据目录（Windows `%APPDATA%\LanStock` / Linux `~/.config/LanStock`） | 稳定 `lanstock://app` 来源的 IndexedDB；渲染进程关闭 Node 集成、开启 `contextIsolation` 与沙箱；`nodeIntegration: false`、`webSecurity: true` |
| Android 端运行时 | 应用私有 WebView 存储（`allowBackup=false`） | `https://localhost` 安全来源；正式包关闭 WebView 调试、不允许明文 HTTP；申请 INTERNET、CAMERA（`required=false`）与 REQUEST_INSTALL_PACKAGES；APK 使用本地自签名发布密钥 |
| 更新包与更新器 | 桌面：用户数据目录 `updates/<version>/` 与暂存目录；Android：应用私有缓存 `cache/updates/` | 仅 HTTPS 白名单来源与逐跳重定向主机校验；SHA-256 与包内版本 / 应用 ID 校验；桌面单包 512 MiB、Android 150 MB 上限；`7za` 仅本机解压；Android FileProvider 只暴露 `cache/updates/`；安装失败日志只记录截断后的失败原因，不含令牌 |

注意：

- 本地模式意味着**设备本身的安全决定数据安全**；任何能使用当前设备上的浏览器配置文件或桌面 / Android 应用数据目录的人都能读取本地库存。团队服务器模式下，服务器与访问令牌的安全决定团队库存安全；服务器管理员可直接读取快照文件。
- 明文模式仅依赖 Git 私有仓库权限，不建议在真实工作区使用。
- 未启用团队服务器存储时，服务端只是自托管代理；启用后还提供团队库存快照接口。无论哪种部署，都应置于 HTTPS 反向代理与访问控制之后，并妥善保护 `LANSTOCK_STORAGE_TOKEN`；团队服务器模式不提供端到端加密。
- 应用不收集遥测，不向任何第三方发送库存内容（立创搜索请求只包含查询关键词；同步请求只发给用户选定平台）。
- OAuth Client ID 为公开信息，发布构建内置默认，可在部署环境或设备本地覆盖；不要配置 Client Secret。设备码、访问令牌与刷新令牌只在授权/续期请求中使用，不写入日志或同步仓库。
- 不可信输入均先校验再使用：同步信封（算法 / 迭代次数 / 标签长度 / 盐与 IV 长度）、明文或解密后的 `SyncData`、团队服务器 `PUT` / 响应与备份恢复都做结构、时间与 URL 校验，非法数据整包拒绝；CSV 导出对公式前缀加单引号，避免表格软件把型号或备注当公式执行。
- 分桶限流与请求体上限是纵深防御的一部分，不替代访问令牌与 HTTPS：限流为单进程内存计数、按 `req.ip` 区分来源，置于反向代理后所有请求共享代理地址（更严格，但无法按终端用户区分），多实例部署需在上层网关统一限流。
- Electron 主进程统一加固所有 `webContents`（主窗口与 `window.open` 子窗口）：`will-navigate` / `will-redirect` 只放行 `lanstock://app` 与 `about:blank`，外部 `http` / `https` / `mailto` 链接交给 `shell.openExternal`；子窗口同样启用 `contextIsolation` / `sandbox` 并关闭 Node 集成。

## 6. 独立软件封装

### 6.1 桌面（Electron：`desktop/main.ts`、`scripts/build-desktop.mjs`）

- **打包**：`esbuild` 将 `desktop/main.ts`、`server/app.ts`、`server/git.ts`、`server/lcsc.ts` 及 Express 依赖打成单个 `main.cjs`（仅 `electron` 外部化）；`@electron/packager` 以非 ASAR 目录方式放入 `resources/app/{main.cjs,package.json,dist,icon.png}`，无需在安装包中携带 `node_modules`。构建 devDependency `7zip-bin` 提供 `7za` 用于生成 7z 高压缩归档，并把 `7za(.exe)` 及相应第三方许可说明（`7zip-LICENSE.txt`、`7zip-bin-LICENSE.txt`）放入 `resources/updater/`，供客户端自动更新在本机解压（第三方解压组件仅本机使用、不联网）。`electron-builder` 已从依赖中移除；非 Web 目标不再打包 PWA 产物（见下文“路由与 PWA”）。
- **发布归档与 OTA**：Windows 完整包使用 `7za` 生成 `LanStock-<version>-windows-<arch>-portable.7z`（原生 7z，LZMA2 最高档），Linux 完整包生成 `LanStock-<version>-linux-<arch>.tar.xz`（LZMA2）；各 Windows / Linux 架构另生成 `LanStock-<version>-<platform>-<arch>-ota-electron<electronVersion>.tar.xz`，仅包含 `resources/app` 应用代码（约 10 MiB），仅供应用内自动更新。历史 `.zip` / `.tar.gz` 不再作为新版本发布格式，但旧版本资产与客户端解码兼容保留。
- **稳定来源与数据持久化**：Electron 启动时在 `127.0.0.1:0` 启动内嵌 Express；界面不直接访问随机端口，而是加载 `lanstock://app/`（注册为 `standard/secure/supportFetchAPI/corsEnabled/stream`）。协议处理器把 `lanstock://app/*` 转发到内嵌服务并附加进程级随机令牌。来源不随端口变化，因此 Chromium IndexedDB 在多次启动间保持同一 origin，库存/同步配置自然持久。
- **系统身份默认值**：主进程启动内嵌服务时传入 `systemIdentity: getLocalSystemIdentity()`；渲染页通过同源 `GET /api/system/identity`（经协议处理器附带随机令牌）读取当前计算机名与系统用户名，用于首次默认设置。
- **安全**：内嵌端口只监听回环地址，且所有路径（含静态与 API）均要求 `X-LanStock-Client`；令牌仅保存在主进程闭包与发起转发的请求头中，不暴露给渲染进程。自定义协议只接受 host `app`。页面加载禁用 Node 集成、开启 `contextIsolation` 与 `sandbox`。主窗口、`window.open` 子窗口及后续创建的 `webContents` 统一由 `configureWebContents` 加固：外部 `http/https/mailto` 链接由 `shell.openExternal` 交给系统浏览器；`will-navigate` 与 `will-redirect` 同时拦截主框架与子窗口离开应用来源的导航；应用内只允许 `lanstock://app` 与 `about:blank`（标签打印本地弹窗），子窗口同样启用 `contextIsolation` / `sandbox` 并关闭 Node 集成。
- **权限与导出**：权限请求只对 `lanstock://app` 来源放行相机（`media`）与剪贴板净化写入；下载通过 `will-download` 弹出系统“另存为”；应用菜单提供复制/粘贴/缩放/全屏/退出等角色。
- **单实例**：`requestSingleInstanceLock()` 保证同一用户数据目录只运行一个实例，第二次启动会聚焦已有窗口；退出时优雅关闭内嵌 HTTP 服务。`LANSTOCK_USER_DATA_DIR` 可用于测试隔离用户数据。
- **路由与 PWA**：Electron/Android 构建通过 `.env.electron` / `.env.android` 设置 `VITE_TARGET`，`src/main.tsx` 在这两种目标下改用 `HashRouter`，并跳过 Service Worker 注册；`vite.config.ts` 仅在非 `electron` / `android` 模式启用 `VitePWA`，并把 `virtual:pwa-register` 别名到空实现 `src/lib/pwa-register-stub.ts`，因此壳产物不包含 `sw.js`、`workbox-*.js` 与 `manifest.webmanifest`；Web/PWA 仍使用 `BrowserRouter` 与 SW。
- **目标矩阵**：Windows x64/arm64、Linux x64/arm64 使用 Electron 45.8.2；Linux armv7l 使用仍提供预编译包的 Electron 40.10.6。打包脚本从镜像下载 ZIP（`ELECTRON_MIRROR` 可替换镜像），校验和只从 GitHub 官方 Releases 的 `SHASUMS256.txt` 获取；`armv7l` 使用的 `electron-v40.10.6-linux-armv7l.zip` 另在脚本中固化 SHA-256，不信任镜像提供的校验清单。

### 6.2 Android（Capacitor 9：`android/`、`src/lib/native/`）

- **WebView 外壳**：`android/` 为 Capacitor 9.2.1 生成的原生工程（正式 applicationId `cn.lanstock.app`，联调构建 `cn.lanstock.app.e2e`，minSdk 26 / compileSdk 37 / targetSdk 37）。`dist-android` 由 `vite build --mode android` 生成并同步进 `android/app/src/main/assets/public`，非 Web 目标不包含 PWA 产物。`MainActivity` 继承 `BridgeActivity`，在 `super.onCreate` 前注册 `SystemIdentityPlugin`、`LabelPrinterPlugin`、`AppUpdaterPlugin` 并开启 Edge-to-Edge；`@capacitor/app` 负责硬件返回键。`android/app/src/androidTest` 的仪表测试包名已改为 `cn.lanstock.app`（包含 `AppUpdaterUrlPolicyTest`，在 JVM 上验证下载地址与重定向白名单）。
- **原生 HTTP 适配**（`src/lib/native/native-http.ts`）：`createCapacitorFetch` 把 `CapacitorHttp.request` 包装成标准 `fetch`（支持 GET/POST/PUT、表单与 JSON 字符串请求体、超时、`AbortSignal`、状态码与响应头；原生层把 JSON 自动解析为对象时重新序列化为 `Response` 文本，供服务端逻辑继续用 `.text()` / `.json()` 解析）。`connectTimeout`/`readTimeout` 设为 25 秒兜底，上层服务（Git 20 秒、立创 15 秒）自带 `AbortController` 超时。
- **API 桥接**（`src/lib/native/android-bridge.ts`）：`createAndroidBridge` 直接在 WebView 内实例化与桌面相同的 `createGitService` / `createGitOAuthService` / `createLcscService`，并复刻 `server/app.ts` 的请求校验与错误映射：
  - `GET /api/health`、`GET /api/system/identity`、`GET /api/lcsc/search`、`GET /api/lcsc/product/:code`、`/api/lcsc/detail/:code`、`/api/lcsc/price/:code`、`/api/lcsc/item/:id`、`/api/lcsc/image`；
  - `POST /api/git/verify`、`/api/git/repo/create`、`/api/git/repo/get`、`/api/git/file/get`、`/api/git/file/put`。
  - `GET /api/git/oauth/status`、`POST /api/git/oauth/start`、`POST /api/git/oauth/poll`、`POST /api/git/oauth/refresh`。
  - `GET /api/update/status`、`POST /api/update/check`、`POST /api/update/download`、`POST /api/update/install`（控制器使用 `platform: 'android'`，由 `AppUpdater` 插件下载并打开系统安装程序）。
  `GET /api/system/identity` 调用 `SystemIdentity` 原生插件返回设备名与系统用户名，插件不可用时静默返回 `available:false`，不影响启动。`installAndroidBridge()` 在渲染 React 前替换 `window.fetch`，只接管同源 `/api`（`https://localhost/api/*`），其它请求原样交给 WebView。错误统一为 `{ error: { code, message } }`，不泄露令牌。因直接复用 `server/git.ts`，三平台协议、加密前合并、冲突重试与桌面/Web 完全一致。
- **浏览器授权页**：Android 发起设备授权后先展示设备码并提示复制，不自动拉起浏览器；用户手动点击「打开授权页面」后才通过 `@capacitor/browser` 的 `Browser.open` 打开 GitHub/GitLab 官方授权页（不用 WebView 内嵌登录），移动浏览器同样不自动打开新页面。Web/桌面保持自动使用 `window.open` / Electron 外部浏览器；授权完成后回到应用自动轮询换令牌。Android 发布构建把内置 Client ID 编入延迟加载的桥接 chunk，界面不读取也不展示该值。
- **外部链接**：`src/lib/external-browser.ts` 的 `openExternalPage` 统一打开外部页面并校验仅允许 HTTP(S) URL：Android 使用 `@capacitor/browser` 的 `Browser.open`，Web / 桌面使用 `window.open`（桌面再由 Electron 主进程 `setWindowOpenHandler` 交给系统浏览器）。同步页的 GitHub App 安装链接、OAuth 帮助 / 授权页链接、访问令牌创建链接与已连接仓库链接、库存详情的规格书 / 商品链接、立创搜索外链以及软件更新卡片的发布说明 / Releases 链接均通过该函数打开；Android 点击外链会直接拉起系统浏览器而不是在应用 WebView 内导航，打开失败时提示用户复制链接。Capacitor 插件代理会把任意属性访问（包括 `then`）当作原生方法调用，因此必须先 `await import('@capacitor/browser')` 取得模块，再读取 `Browser` 并调用 `open`；不能把 `Browser` 代理本身作为 Promise 链的返回值 `await`（否则触发 `Browser.then() is not implemented on android`，点击表现为无响应）。
- **移动端安全区**：`index.html` 使用 `viewport-fit=cover`；`capacitor.config.json` 配置 `SystemBars` 采用 `native` 安全区处理、`initialViewportFitValueHint: cover` 与 `LIGHT` 深色状态栏图标，兼容 WebView 140+ 的边到边 `env(safe-area-inset-*)` 与旧版 WebView 的原生内边距。全局样式以 `--safe-top / --safe-bottom` 映射安全区：`.app-shell` 顶部避让，`.app-status-bar-scrim` 固定遮住状态栏区域防止滚动内容透出；顶栏、侧栏、Toast、抽屉、弹窗、全局搜索面板、移动端底部导航与更多面板分别避让安全区，Web / 桌面无安全区时变量为 `0px`，不改变原布局。
- **硬件返回键**：`src/main.tsx` 监听 `@capacitor/app` 的 `backButton` 并派发 `lanstock:android-back` 事件；`AndroidBackHandler` 与 `src/lib/android-back.ts` 统一决策：存在打开的 Radix 对话框/抽屉/菜单时派发 `Escape` 关闭最上层；否则按路由层级导航——`/inbound/*` → `/inbound`、`/outbound/*` → `/outbound`，其余非首页页面 → `/`，首页再返回则派发 `lanstock:android-back-exit` 并调用 `App.exitApp()`。该逻辑不读取 `window.history`，因此不会回到任意上一访问页面。
- **系统打印**：`LabelPrinterPlugin` 在 `MainActivity` 注册；标签打印走 `PrintManager` 系统服务，不使用弹窗或 `@capacitor/browser`。
- **应用更新插件**：`AppUpdaterPlugin` 提供 `getInstallPermission`、`openInstallPermissionSettings`、`downloadApk`、`cancelDownload`、`installApk`。`UrlPolicy` 基于严格解析后的 URI 组件校验初始下载地址：仅 HTTPS、默认端口、无 userinfo、无反斜杠 / 控制字符、无 `.` / `..` 路径段（含多层编码），只允许 GitHub / Gitee 官方仓库对应资产路径与内置镜像（镜像内嵌官方地址也复核）；重定向手动处理最多 6 次且只允许官方主机、官方 CDN（`*.githubusercontent.com`、`*.gitee.com`、`*.giteeusercontent.com`）与镜像主机。下载流式累计受限 150 MB，边下载边计算 SHA-256 并与资产摘要比对；约每 150 ms 触发 `downloadProgress` 事件，`cancelDownload` 可终止当前连接并取消本次下载（**前端界面尚未提供取消按钮**）。文件只写入应用私有缓存 `updates/`，`res/xml/file_paths.xml` 仅暴露 `<cache-path name="updates" path="updates/" />`；`installApk` 校验文件规范化父目录为 `cache/updates` 后经 `${applicationId}.fileprovider` 打开系统安装程序，不执行静默安装。
- **可移植性改造**：`server/git.ts` 的 `decodeBase64Utf8` 改为 `atob` + `TextDecoder`，不再依赖 Node `Buffer`；`server/lcsc.ts` 本就只依赖标准 `fetch` / `AbortController` / `URL` 与注入的 `fetchImpl`。Android 生产构建不设置任何 Git 基址覆盖，所有请求直连官方 API。
- **权限与清单**：`INTERNET`、`CAMERA`、`REQUEST_INSTALL_PACKAGES`，`android.hardware.camera` 声明为 `required=false`；`allowBackup=false`；正式包不含 `usesCleartextTraffic`，不开启 `webContentsDebuggingEnabled`；原生层默认拒绝从 `http://` 访问上游。安装未知应用权限由用户在系统设置中授予，首次未授权时更新卡片会引导打开设置页并保留已下载的更新包。
- **构建与签名**：`scripts/build-android.mjs` 串联图标生成 → Vite（android 模式）→ `cap sync android` → `./gradlew assembleRelease` → 复制并 `apksigner` 校验。首次构建用 `keytool` 生成 RSA 2048 / PKCS12 发布密钥与随机口令，保存在被 Git 忽略的 `android/keystore/` 与 `android/keystore.properties`；随机口令只通过环境变量传给 `keytool`（`-storepass:env` / `-keypass:env`），不出现在命令行参数或日志中，`keystore.properties` 以 `0600` 权限写入（仍保存口令供 Gradle 读取）。正式构建前断言未开启 WebView 调试与明文流量，并检查 `.env.android.local` 只包含允许的 OAuth Client ID 覆盖键（`VITE_GITHUB_OAUTH_CLIENT_ID` / `VITE_GITLAB_OAUTH_CLIENT_ID`），出现联调上游键即拒绝构建；构建后用 `aapt2` 校验 APK `applicationId` 为 `cn.lanstock.app`。联调构建（`--e2e`，Gradle 属性 `-PlanstockE2e=true`）使用 `applicationId cn.lanstock.app.e2e`，临时写入测试配置并在结束后恢复（包括原有的 `.env.android.local` 内容），产物输出到 `build/android-e2e/lanstock-e2e-debug.apk`，不进入 `release/`。R8 开启。
- **品牌资源**：`scripts/generate-android-assets.mjs` 从 `public/icons/icon-512.png` 生成各密度 launcher / round / adaptive foreground 图标与各方向启动屏，并覆盖 Capacitor 默认模板资源；启动屏背景与主题色为品牌深绿 / 琥珀。

### 6.3 测试专用开关

`createGitService({ baseUrls })` 与 Android 桥接的 `gitBaseUrls` 允许把 Git REST 上游指向本地 `scripts/fake-git-server.mjs`（GitHub 兼容最小实现）。桌面打包测试通过环境变量 `LANSTOCK_GIT_API_BASE_GITHUB` 注入；Android 联调测试包通过 Vite `VITE_GIT_API_BASE_GITHUB` 注入。**生产构建不设置这些值**；`scripts/build-android.mjs --e2e` 会临时开启 WebView 调试与本地明文 HTTP 并写入 `.env.android.local`（原始文件若存在则在构建后恢复原内容），构建后同时恢复 `capacitor.config.json` 与 `AndroidManifest.xml`；正式脚本在打包前断言这些测试配置均未生效且 `.env.android.local` 只含允许的 OAuth 覆盖键。`scripts/e2e-cross-device.mjs` 使用这些开关完成 Windows Electron ↔ Android 的双端加密同步演练：联调 APK 的 `applicationId` 为 `cn.lanstock.app.e2e`，脚本安装前校验 APK 包名、安装后确认目标包存在，之后只对 `cn.lanstock.app.e2e` 执行安装 / `pm clear` / 启动 / 强制停止，不触碰正式包 `cn.lanstock.app`；默认要求 adb 目标为模拟器，物理机必须显式设置 `LANSTOCK_E2E_ALLOW_PHYSICAL=1`。

## 7. 测试分层

| 层 | 工具 | 位置 | 覆盖重点 |
| --- | --- | --- | --- |
| 领域 / 解析 / 仓储 / 同步单元 | Vitest + fake-indexeddb | `tests/unit/*` | 成本、FIFO、撤销、去重、CSV/XLSX 解析、HTML 兼容、LCEDA 映射、加解密与信封参数边界（KDF / GCM / 盐 / IV）、同步数据字段 / 时间 / URL 校验、合并与 R05 重复冲正 / R06 重复扫码去重、R07 归档后补货自动恢复、真实成本优先的零差额重放、零库存元数据改价写 `delta: 0` 流水、合并导入单事务、盘点缺数量跳过、演示数据隔离、备份恢复先校验后替换、CSV 公式注入转义、`delta = 0` 调价展示、纯型号扫码出库、多标签页写锁与跨标签广播、同步上传期间 pending、演示数据、系统身份回退/旧默认迁移/自定义保留、批量资料补全、零价格成本调整与重放撤销、补全任务互斥与抢占、同步提交设备身份、主图缓存 LRU / 惰性加载、主图同步 OAuth 续期与 401/403/429 退避、自动更新版本选择 / OTA 与新完整包及旧完整包优先级 / 多源元数据合并 / 校验清单 / 测速排序 / URL 与路径穿越防护 / 控制器状态机 / 下载失败重试与 `error` 字段、7z / tar.xz / 旧格式安全解压与 `stderr` 排空、OTA 替换与回滚、Windows 跨盘复制回退、安装写探针与失败日志、自替换脚本、Gitee 同步校验 |
| 服务端路由 / 代理单元 | Vitest + 注入 fetch + 临时 HTTP 监听 | `tests/server/*` | LCEDA 与 HTML 两套解析、输入校验、缓存 / LRU / 并发、立创主图位图白名单 / 流式 2 MB 上限 / 逐跳重定向校验 / 独立 CSP、Git 三平台请求 / 错误 / 冲突 / GitLab `encoding=base64` 往返 / GitHub 大文件 raw 回退、OAuth 设备授权开始/轮询/刷新/错误映射/Client ID 优先级/内置默认/超时、分桶限流（429、Retry-After、分桶隔离、health 豁免、可关闭）、按路由请求体上限（1 MB / 25 MB）、团队存储配额与严格 Base64 / 字节校验、快照外部变更感知、系统身份接口与本机回环/代理防护、OAuth 路由与桌面令牌、静态托管、CSP、脱敏 |
| 端到端 | Playwright（本机 Chrome） | `tests/e2e/*` | 全部主要用户路径、默认设备名/用户名自动获取与手动修改保留、Android 返回键层级导航与覆盖层关闭、模拟双端同步（创建 / 加入 / 离线合并 / 口令错误 / 更正）、GitHub OAuth 直登界面（内置默认、自定义 Client ID、一次性代码、轮询、登录、手机端手动打开授权页）、PWA 离线、移动端、在线立创搜索、库存立创资料后台 / 主动补全、跳过剩余价格与成本调整撤销、设置页软件更新状态 / 自动检查下载 / 手动更新 / 安装失败提示与重试下载入口、生产 CSP 下标签预览自动打印与按钮点击（断言无 CSP 违规） |
| 团队服务器存储 | Vitest（临时文件目录 / 内存传输）与 Playwright（独立临时服务器） | `tests/server/storage.test.ts`、`tests/server/review-storage-hardening.test.ts`、`tests/unit/server-storage.test.ts`、`tests/e2e/serverStorage.spec.ts` | 服务端持久化、令牌认证、乐观锁并发冲突、原子写与损坏保护、格式 / 演示数据校验、快照外部替换感知、主图配额与严格校验、路由与 CORS；客户端合并重试、拉取不丢失本地改动、拉取等待期间本机新增数据的 pending 判定、上传等待期间新增数据的 pending 判定、会话代次 / 退出后旧任务失效、Web 跨源 HTTPS 拒绝、清除本地数据后从服务器恢复、本地破坏性操作保护、与 Git 同步互斥、退出回本地模式 |
| 桌面内嵌 / Android 桥接 | Vitest + 注入假 HTTP 客户端 | `tests/unit/android-bridge.test.ts`、`tests/server/app-token.test.ts` | 原生 `fetch` 适配（JSON/表单/HTML/204/Abort / octet-stream 二进制）、同源 `/api` 拦截、系统身份桥接与失败回退、立创搜索/详情/快速价格参数、立创图片代理 CSP、Git 验证与文件读取、OAuth 状态/开始/轮询/刷新、内置默认与显式覆盖、令牌自动续期、手机端手动打开策略、Base64 UTF-8、401 脱敏、校验错误、`gitBaseUrls` 覆盖、桌面令牌拒绝/放行、Android 自动更新插件路由与接口、多源测速顺序、下载进度事件、安装权限流程 |
| 桌面打包后运行 | Electron 打包应用 / 解压产物运行 | 人工与脚本检查（流程见 `docs/RELEASE.md`） | 打包应用启动、在线立创搜索、演示数据写入与重启持久化；其他架构检查二进制与归档结构（含 OTA 增量包仅包含 `resources/app`） |
| 跨端真实同步 | Playwright Electron + CDP(Android WebView) + 模拟 GitHub 上游 | `scripts/e2e-cross-device.mjs` | Windows ↔ Android：创建仓库、加密上传、第二设备拉取、离线各自新增、双向合并、远端密文、设备列表、Android 强制重启持久化；仅操作独立联调包 `cn.lanstock.app.e2e`，默认只面向模拟器（物理机需 `LANSTOCK_E2E_ALLOW_PHYSICAL=1`） |
| 发布产物 | Node（`7za`、yauzl / tar-stream 等）+ `apksigner` | `scripts/verify-release.mjs`、`scripts/build-android.mjs` | SHA-256/大小、完整包 PE/ELF 架构与 Linux 权限位、新归档格式（7z / tar.xz）、OTA 内容（仅应用代码、版本一致）、APK 签名与正式配置、桥接路由完整性 |

静态检查与自动化命令：

```powershell
pnpm run typecheck   # tsc --noEmit
pnpm run lint        # ESLint 10（flat config：eslint.config.mjs）
pnpm test            # Vitest：单元 + 服务端
pnpm test:e2e        # Playwright 端到端（本机 Chrome）
pnpm run build       # Web 构建（tsc + vite build + tsup server）
```

`pnpm run typecheck`、`pnpm run lint`、`pnpm test` 与 `pnpm run build` 会由 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 在 `push` / `pull_request` 时以 Node.js 24、pnpm 12.31.0 自动执行。测试数量与结果以实际命令输出为准；在线立创与跨端演练依赖外网、模拟器或本地工具链，开发与测试命令见 [README · 测试与验证](../README.md#测试与验证)。

已知限制与未验证事项：

- 已验证：GitHub Actions Linux CI（typecheck、lint、全量单元测试、Web 构建）、Windows 本机全量单元测试与 Playwright E2E、Windows Electron ↔ Android 16（API 36，x86_64）模拟器的跨端加密同步演练，以及正式签名 APK 在同款模拟器上的安装、冷启动与关于页版本显示（`v0.2.0-alpha.4`）。
- 尚未验证：Docker 多阶段镜像未实际构建 / 运行；Android 真机安装、应用内更新与打印未在物理设备上验证（跨端演练默认仅操作模拟器上的 E2E 包）；GitHub 大于 1 MB 文件的 raw 回退与 GitLab `encoding=base64` 由模拟请求 / 单元测试覆盖，尚未连接真实大文件仓库或真实 GitLab 实例验证。
- 主图 Git 同步仍为每张图片一个提交（1.5 秒节流仅为缓解限流与历史膨胀）；Android 原生插件已有 `cancelDownload` 能力，但设置页暂无取消按钮。
- 限流状态为单进程内存计数，多实例部署需在上层网关统一限流；置于反向代理后按代理地址计数。
- `tsconfig.json` 已开启 `noUnusedLocals` / `noUnusedParameters`（未使用项与参数会阻断 `typecheck`）；ESLint 的 `no-unused-vars` 保持关闭以避免与 TypeScript 重复报告，Lint 侧重高价值正确性规则并在 CI 中以 `--max-warnings=0` 语义执行（`pnpm run lint` 当前为 0 error / 0 warning）。

---

相关文档：[项目 README](../README.md) · [用户指南](USER_GUIDE.md) · [独立软件发布说明](RELEASE.md) · [文档中心](README.md)
