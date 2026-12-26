# 编辑器操作和装配文件核对

适用于本仓库源码启动的 MCP。在已有进程中更新源码后，重新连接并确认工具列表里有 `sch_wire_batch_status` 和 `pcb_export_ibom`，且 `pcb_export_fab` 有 `assembly` / `ibom` / `includeGerber` 参数。丝印规划和导出核对使用 Python 3.10 以上版本的标准库，解释器由 `PYTHON` 指定，默认用 `python`。

## 工程创建与连接超时

先调用 `project_info {}`。当前没有加载工程时返回 `null`。如需核对指定工程，传入 `projectUuid`。这个参数只校验当前工程，不会打开或切换工程。默认等待 30 秒。支持就绪接口的编辑器会先检查[工程加载状态](https://prodocs.lceda.cn/cn/api/reference/pro-api.edmt_projectreadystate.html)，再[等待工程树构建完成](https://prodocs.lceda.cn/cn/api/reference/pro-api.dmt_project.waitforready.html)。

`project_create` 默认等待 45 秒。成功时仍返回 `{ projectUuid, current }`，其中 `current.uuid` 必须与新工程的 UUID 相同。这两个工具均接受可选的 `timeoutMs`，整数范围 1–50000 毫秒。该参数控制等待预算，连接和调试器清理也会耗时。

| 收到的结果 | 建议操作 |
|---|---|
| `EDITOR_BUSY` | 在占用方释放调试器。若是 Chrome Tabs，调用其 `detach_tab`，保留共享标签页。 |
| `EDITOR_TIMEOUT` | 浏览器调试指令未及时返回。先核实共享页面和连接，保留错误原文。 |
| `PROJECT_TIMEOUT`、`PROJECT_NOT_READY` | 查看报错中的阶段。已有 UUID 时用 `project_info` 核对，检查页面是否仍在加载。 |
| `PROJECT_PENDING` | 用原来的 `name`、`friendlyName`、`description` 查询同一任务，可调整等待时间。 |
| `PROJECT_UNKNOWN`、`PROJECT_FAILED` | 先查最近工程和报错中的 UUID。工程可能已创建，打开或查询仍可能失败。 |
| `PROJECT_CONFLICT`、`PROJECT_MISMATCH` | 分别检查创建参数或当前工程，停止后续写入。 |

同一服务进程按工程名记住已经发出的请求，编辑器页面也保留创建任务。同名同参数的重试会继续查询原任务或按 UUID 回读。若只丢失页面任务且服务仍运行，结果不明确时会停止。**服务重启且页面重载后，两份记录都可能丢失。** 此时先检查最近工程，避免重复创建。终止一个 MCP 请求不会取消已发到页面的任务。

## 批量接线超时后查进度

在目标原理图页调用 `sch_wire_batch`。以下坐标仅用于示例。

```json
{
  "batchId": "sheet1-uart-01",
  "waitMs": 35000,
  "items": [
    { "px": 100, "py": 100, "ex": 150, "ey": 100, "net": "TX" }
  ]
}
```

收到 `jobId` 后，在原编辑器标签页调用 `sch_wire_batch_status`，传入该 `jobId` 和可选的 `waitMs`。状态查询默认立即返回，最长等待 45000 ms。执行中保持原理图页打开。

| 返回状态 | 如何处理 |
| --- | --- |
| `pending` | 编辑器仍在工作或轮询超时。继续用同一编号查询。 |
| `done` | 核对 `created`、`errors` 和 `completed`。有避让失败项时仍会返回 MCP 错误。 |
| `error` | 核对 `current.idx`、`segments` 和 `stage`。若停在 `label`，线段可能已存在。 |
| `unknown` 或 `missing` | 先查状态。任务丢失时回读原理图并核对线段和网络标签，避免重复画线。 |

`completed` 记录输入数组的零基索引。创建顺序会优先处理端口。进度表示编辑器调用已返回，电气连接需再用网表和 DRC 验收。

去重范围是当前工程、图页和批次。省略 `batchId` 时按规范化请求内容识别。重复请求会复用执行中、已完成或出错的结果。同一编号搭配不同内容会报错。确认需要再次绘制时，核对已有图元并仅为剩余工作指定新编号。任务留在编辑器页面中，MCP 进程另记已派发的编号。页面刷新且 MCP 同时重启后，两边记录都可能丢失。

## 区分空脚与 NC 冲突

`sch_build_netlist` 保留 `floatingPins` 的原统计口径，即未命名的单引脚集合。它可能包含主动标空和接了无名短线的脚。各分类不可简单相加。

- `ncPins` 为主动标空且没有连线或网络的脚。
- `unresolvedPins` 为没有 NC 标记的未命名单脚，需要检查。
- `ncConflicts` 为标了 NC 又接到线段节点、其他脚或已命名网络的脚。

`includePins: false` 只返回计数和网络规模。`sch_nc_audit` 汇总同一位号下各子单元的 NC 标记。连接重建依据图元坐标和线段节点，交叉线及异常图元仍需用编辑器 DRC 核验。

## 回读网络类

`pcb_setup_board` 接受 `#RGB`、`#RRGGBB` 或 `{r,g,b,alpha}`。传给编辑器的颜色遵循[嘉立创 EDA 的网络类接口](https://prodocs.lceda.cn/cn/api/reference/pro-api.pcb_drc.createnetclass.html)。对已经存在的类仅补入缺失成员，保留其他成员及原颜色。

```json
{ "netClasses": [{ "name": "USB_FS", "nets": ["DP", "DM"], "color": "#4EA8DE" }] }
```

检查 `netClassesVerified`、每类的 `action`、`missing` 和 `error`。接口未明确成功或第一次回读不符时，工具跳过保存并报错。先前操作可能仍留在编辑器中。默认保存后再次回读，`saved: true` 与 `netClassesVerified: false` 可以同时出现。指定 `save: false` 只校验当前编辑器状态。回读没有关闭并重开文档。

## 先预览丝印

用同一个 `workDir` 运行 `pcb_flow_silk`，先设 `dryRun: true`。工具会保存源文件备份和本地计划，保持 PCB 原样。查看 `planFile`、`planned`、`failed` 和 `overBody`。后者按平方 mil 报告与其他器件本体的重叠，计划中的 `score` 是单独的选址评分。

默认 `dryRun: false` 会重新计算计划并应用。仅处理可确定锚点和水平尺寸的文字。新版 DSN 按每个放置实例解析圆、矩形和多行多边形，支持先镜像再旋转的背面器件，并用编辑器焊盘中心逐一核对。旧版无 placement 的 DSN 沿用绝对坐标。解析失败、焊盘不符、存在未放置标签或设计指纹变化时停止写入。

写入后检查位置、旋转和实际边界框。中途出错时按相反顺序恢复已触及的文字。若文档切换或恢复未能确认，检查错误中列出的图元和源文件备份。CDP 超时后先查看实际状态。完成后仍需检查实际丝印并重新跑 DRC。

## 轻量离线 2D 交互式 BOM（`pcb_export_ibom`）

EasyEDA Pro 原生 `getInteractiveBomFile()` 会内嵌所有器件的 ASCII STEP/OBJ 3D 模型和约 25 MB WebAssembly 引擎，实测一块 75 器件 4 层板输出高达 **`92,801,822 B`（88.5 MiB / 92.8 MB）**，且经 CDP 分块导出耗时约 24 s（355 块）。本仓库自研零依赖的 `src/ibom-lite.mjs` 只读取 2D 几何（板框、焊盘、孔、丝印、可选走线/过孔），并自动修复含孔 `ELLIPSE/OVAL` 焊盘 `pad[1]` 误返回 mm 的接口怪癖，同一块板子实测仅 **`112,809 B`（110.2 KB）**，缩小 **823 倍**，离线秒开。

单独生成（无需导出 Gerber）：

```json
{
  "outDir": "fab/rev2",
  "prefix": "Rev2",
  "dnp": ["U6"],
  "includeTracks": true,
  "includeSilk": true
}
```

嘉立创直通打板推荐直接走 `pcb_order_jlc`（无需导出 Gerber），手焊清单用 `pcb_export_ibom`。`pcb_export_fab` 新增两个可选参数：

- `ibom`：`"lite"`（默认，输出 `<150 KB` 离线 2D HTML）｜`"native"`（回退立创原生 90+ MB 3D/WASM HTML）｜`"none"`（不导出 iBOM）。
- `includeGerber`：`true`（默认）｜`false`（未传 `assembly` 时跳过 Gerber，仅导出所需文件，此时 `audit.status` 为 `"skipped"`）。

## 先核对，再派生装配文件

`pcb_export_fab` 保留原有原始输出文件名。重新导出同一目录、同一前缀会覆盖上一次原始导出，建议不同修订使用不同目录或前缀。

1. 只传 `outDir` 和可选 `prefix`。查看 `errors` 和 `audit`。默认只核对，`review` 提示存在 PCB 位号未进入 BOM，`blocked` 包含无法核对的原因。原始导出成功不代表核对通过。
2. 对照 `pcbOutsideBom`、`cplOutsideBom`、`bomOutsideCpl`、`throughHoleOnly`、`mixed` 和各面 `paste.*.outsideBom`。确认哪些件不装、哪些件手焊。工具不会自行把缺席 BOM 的器件当成不贴装。
3. 要派生装配包时再传 `assembly`。例如下例要求 R19 不装、J2 在 BOM 内并由人工焊接。

```json
{
  "outDir": "fab/rev2",
  "prefix": "Rev2",
  "assembly": { "dnp": ["R19"], "manual": ["J2"] }
}
```

`dnp` 必须恰好等于此次 PCB 减去 BOM 的位号集合，纯手焊方案可用空数组。`manual` 可省略。两类都从派生 CPL 和钢网移除，手焊件仍保留在 BOM。纯通孔、混装件单列，未显式声明的件保留原 CPL 记录。带锡膏开口的通孔脚需人工审核。

只有 `audit.status` 为 `derived` 时才使用 `audit.bundle`。该独立 ZIP 内有原始 BOM、派生 CPL、对应面的 GTP 或 GBP 以及带文件哈希和删除位置的 `audit.json`。**此包仅用于装配和钢网核对。** PCB 制板使用原始 Gerber ZIP。原始 ZIP 内仍有未过滤的锡膏层。提交钢网时明确选择派生层，在 CAM 中叠加焊盘检查。工具不会替换下单链接中的文件。

核对只接受本次成功导出的文件。显式派生时还核对导出前后的设计指纹。支持 EasyEDA Pro 4.1 导出的带位号列的 BOM 和毫米 CPL、mil 单位的 FlyingProbeTesting.json、绝对 4.5 格式毫米坐标的 GTP/GBP、显式 D03 闪孔和单轮廓直线 G36/G37 区域。开口中心须在同面唯一物理焊盘中心 0.10 mm 以内。重复编号的不同物理焊盘分开处理。单焊盘多窗口、偏心超限、负极性、未知指令、缺失或歧义映射均会阻止派生。

## 离线验收

`npm run test:unit` 包含 stdio 模拟编辑器、超时与断线、原图恢复、DSN 坐标转换、双面钢网以及错误输入的测试。测试使用生成的最小样例。另用两套本地 4.1.128 存档离线核对过下列结果，存档不随仓库分发。

| 样例 | 原始 PCB / BOM / CPL | 派生 CPL | 顶层开口变化 |
| --- | --- | --- | --- |
| A | 73 / 67 / 73 | 67 | 250 → 231 |
| B | 84 / 83 / 84 | 83 | 346 → 344 |

两份派生 GTP 均与各自独立审核的文件逐字节一致。样例 A 的 268 个焊盘中心全部吻合，73 个位号均有位置。原理图按存档重建出 50 个网络、232 个连接脚、25 个主动标空脚。在线修改、实际打样和装配仍需独立验收。
