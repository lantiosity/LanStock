# 立创搜索页测试夹具

这些 HTML 夹具来自 2026-12-28 对 `https://so.szlcsc.com/global.html?k=<关键词>&page=1` 的真实抓取，
仅保留 `server/lcsc.ts` 解析所需的结构，供 `tests/server/lcsc.test.ts` 离线使用（测试不访问真实网络）。

所有夹具的共同结构：`<script id="__NEXT_DATA__" type="application/json" crossorigin="anonymous">{...}</script>`，
其中 `props.pageProps.soData.searchResult.productRecordList` 为商品记录，`props.pageProps.paginationInfo` 为分页信息。
注意：真实站点在该 script 标签上还带有 `crossorigin="anonymous"` 属性，所以 `extractNextData` 不能写死属性顺序。

| 文件 | 关键词 | 记录数 | 说明 |
| --- | --- | --- | --- |
| `c8734-page1.html` | `C8734` | 14（全部） | 第 1 条保留完整原始记录（STM32F103C8T6）；其余记录裁剪为映射所需字段。第 1 条规格书为相对路径（`.../pdf_property` + `fileUrl`），第 2 条为绝对 `linkAddress`，第 5 条没有可用 PDF 地址。`total=14, countPage=1, pageSize=30` |
| `stm32-page1.html` | `STM32F103C8T6` | 4（真实为 30，裁剪） | 验证真实分页信息：`total=48, countPage=2, pageSize=30, currentPage=1`，并裁剪为 4 条记录 |
| `empty-page1.html` | `zzzqqqxxxnonexistent9999` | 0 | 真实空结果：`total=0, countPage=0, pageSize=30, currentPage=1` |
| `mro-page1.html` | `螺丝刀` | 2（真实为 30，裁剪） | MRO 工业品记录：`isMro=true`、无 `fileTypeVOList`（规格书为空）、封装为 `-`；`total=1500, countPage=50` |

夹具中 `buildId` 等无关字段已省略或替换为 `lanstock-fixture`；`</` 在 JSON 中按 Next.js 习惯转义为 `<\/`。
