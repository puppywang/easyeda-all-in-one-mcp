# EasyEDA-AllInOne-MCP（嘉立创 EDA 专业版全流程与库存协同 MCP）

> **`#嘉立创EDA AI生态热身赛`** · 工具生态赛道（MCP / CLI / SDK / 工作流）

演示视频：[EasyEDA All-in-One MCP · 嘉立创 EDA 自动画 PCB](https://www.bilibili.com/video/BV1PmChz9EDZ)

面向 **嘉立创 EDA 专业版（EasyEDA Pro V3.2 – V4.1+）** 的开源多合一 Model Context Protocol（MCP）服务，将 **个人立创商城现货库存检索 → 器件符号解包极性校验 → 批量原理图绘制与零短路审计 → 无头一键转 PCB → 4 层叠层/板框/网络类/差分对参数化 → 引擎驱动 Layout（`pcb-flow` SA 布局 + Freerouting 自动布线 + 多内电层铺铜 + 过孔 + 丝印避让 + DRC 出图）→ 生产文件导出 → 一键直通嘉立创下单** 打通为可编程闭环。

---

批量接线超时、网络类回读、NC 分类、丝印预览及装配文件核对见[操作与验收说明](docs/editor-and-assembly-checks.md)。

## 1. 核心架构与解决的痛点

```text
┌──────────────────────┐   stdio JSON-RPC   ┌─────────────────────────────────────┐
│ Claude Code / Codex  │ ◄────────────────► │      easyeda-all-in-one-mcp         │
│ Antigravity / Client │     (63 tools)     │  ├─ src/index.js     (eda.* 封装 & 防护) │
└──────────────────────┘                    │  ├─ src/ibom-lite.mjs (轻量 2D 离线 iBOM) │
                                            │  ├─ inventory/       (立创订单 & 现货库) │
                                            │  └─ pcb-flow/        (SA布局 + 布线引擎) │
                                            └─────────┬─────────────────┬─────────┘
                                      CDP WebSocket   │                 │ chrome-tabs
                                   (--remote-debug)   ▼                 ▼ (共享标签页)
                                            ┌─────────────────────────────────────┐
                                            │ Chrome ── https://pro.lceda.cn/editor │
                                            │    window._EXTAPI_ROOT_ (eda.* API)  │
                                            └─────────────────────────────────────┘
```

针对原生接口与传统桥接方案在实际画板中的痛点做了工程化加固：
1. **双通道零插件直连**：支持 `--remote-debugging-port=9222` CDP 与无调试端口的 `chrome-tabs` 共享标签页直连网页主世界 `eda.*` API，免除 8787 WS 单端口抢占问题。连接目标页后先启用 CDP `Emulation.setFocusEmulationEnabled`，让隐藏标签页的 SDK 回调正常推进；不会调用 `Page.bringToFront` 或移动用户标签页。关闭、续租或异常断开时先关闭焦点模拟，再断开连接；若启用失败，尚未发送 SDK 请求。
2. **个人库存协同选型**。用 `inventory_refresh_from_chrome` 从已共享、已登录的商城页同步订单，无需导出 Cookie。默认只预览，发布时先备份，再更新原目录的 `inventory.html` 和库存数据。`inventory_status` 可直接返回库存页链接。`inventory_search` 和 `inventory_check_bom` 支持电子参数单位归一化（如 `22R ↔ 22Ω`、`4.7k ↔ 4.7kΩ`、`100nF ↔ 0.1uF`），可按 SO 发货盒号查找器件。详见[库存模块说明](inventory/README.md)。
3. **原理图防坑与批处理**：
   - `lib_inspect_pinout`：在线解包 `.elibu` 符号 ZIP 并通过二极管三角形图元方向自动识别阴/阳极脚位，符号里没有三角形时按引脚名（`+`/`-`、`A`/`K`、`Anode`/`Cathode`）判定，`diodeHint.source` 注明依据；
   - `sch_wire_batch`、`sch_connect_pins` & `sch_draw_section`：支持正交点对点直连、共享电源/地轨（双遍同网去重 + T 型交汇拆分）、显式 `rotation`/`mirror` 与朝左 `NetPort` 自动 `180°` 正字排布、`showWireNet` 控制、步长为 `4` 的合并导线包围盒防重影/邻脚碰撞预检，兼顾“零短路”与“人类可读的模块化图纸”；
   - `sch_build_netlist` & 结构化 `sch_run_drc`：绕过原生返回空的接口，直接由图元重建网表，并返回带 `rule / type / samples` 的 DRC 摘要；
   - `sch_delete` 的 `primitiveId` 支持单个字符串或非空字符串数组，例如 `{"kind":"wire","primitiveId":["wire-a","wire-b"]}`。同类 ID 数组交给一次原生 SDK 删除调用，减少逐个删除导致的反复重算；`component` 也用于网络旗标与端口。作用范围是当前激活的原理图页。导线必须使用 `getAll()` / `getState_PrimitiveId()` 返回的聚合 `WIRE` ID；文档源中的 `LINE` ID 只用于独立验收，不能作为此接口的删除 ID。`Runtime.evaluate` 超时不会取消页面内仍运行的异步任务；需要先核对原任务是否已结束及剩余几何，再决定后续操作，不能重放可能已执行的删除。
   - `sch_update_to_pcb`：自动触发 `importChanges` 并点击「确认导入信息 → 应用修改」模态弹窗，完成无头转 PCB 与保存。打开 PCB 和导入都在页面里作为后台任务运行，由服务端短轮询等待（每步默认最多 45 s，`openTimeoutMs` 可调）。新工程第一次打开 PCB 可能要几十秒，超时时返回“仍在进行”的明确说明，编辑器继续加载；再次调用会接上同一个任务，不会重复打开或重复导入。`open_document` 同样如此。
4. **4 层 PCB 一键配置与引擎 Layout**：新增 `pcb_setup_board` 一键配置铜层数、Layer 11 倒角板框、网络类、差分对及 V4.1 差分对长度容差激活（`overwriteCurrentRuleConfiguration`）；`pcb-flow` 包含 `apply_place.js` 按位号优先对齐防同封装互换、`dsn_prep.py` 无网络 NPTH/槽孔焊盘安全外扩、`silk_placer.py` 动态读取 DSN 边界中心供丝印避让，回流过孔采用实际编辑器坐标、封装/孔/铜/真实铺铜几何校验的 `stitch-*` 计划与执行器，以及内置的 Freerouting 2.6 自动布线（首次使用自动下载并校验，DSN 中声明电源/地平面），支持 4 层内电层铺铜、缝合过孔、严格 DRC 与截图导出。
5. **自研超轻量离线 2D 交互式 BOM（`pcb_export_ibom`，体积压缩 ~800×）**：EasyEDA Pro 原生 `getInteractiveBomFile()` 会把所有器件的原始 ASCII STEP/OBJ 3D 模型与 25 MB WebAssembly 渲染引擎全塞进单个 HTML（实测 75 器件 4 层板高达 **92.8 MB**，经 CDP 需分 355 块拉取且浏览器打开慢）。自研 `src/ibom-lite.mjs` 零第三方依赖，单次提取 2D 焊盘/板框/钻孔/丝印/走线并自动修复含孔 `ELLIPSE/OVAL` 焊盘的 mm/mil 混用怪癖；同一块 75 器件板子实测仅 **`110.2 KB`**（缩小 **823 倍**），毫秒级生成、零外链离线秒开。内置 `正面 F / 双面 FB / 背面 B`（背面自动水平镜像）、滚轮缩放与拖拽、`备料/已焊` 打卡（`localStorage` 按板名+哈希持久化）、搜索与 `隐藏已焊 / 仅 DNP / 合并或逐颗` 过滤、点击复制 LCSC 编号、双向联动高亮与焊盘网络浮窗、亮/暗主题与快捷键（`R`/`F`/`B`/`↑↓`/`Space`）。
6. **免导 Gerber 直通嘉立创打板（`pcb_order_jlc`）与按需归档**：嘉立创直通打板无需手动导出或上传 Gerber，直接调用 `pcb_order_jlc` 生成三条原生直通链接——**嘉立创 PCB 下单**（自动带上当前板的生产数据，可使用嘉立创每月免费打样券，以嘉立创活动规则为准）、**嘉立创 SMT 贴片**（BOM + 坐标导入）、**立创商城 BOM 配单**；传 `openPcbOrder: true` 时直接在编辑器里弹出原生下单页，提交订单与付款仍由用户本人在嘉立创页面确认。结果最前面附 `freeCheck`，列出可能加钱的项目。典型顺序：`pcb_flow_drc_gate`（通过）→ `pcb_free_check` → `pcb_flow_save` → `pcb_order_jlc`（+ 可选 `pcb_export_ibom` 生成轻量手焊清单）。仅在归档、外部板厂或钢网 DNP 审计时调用 `pcb_export_fab`（默认使用 `ibom: "lite"`，可选 `ibom: "native" | "none"` 与 `includeGerber: false`）。
7. **免费打样优先（[说明](docs/FREE_PROTOTYPE.md)）**：“能做”和“免费”分开判断。`pcb_free_check` 只读检查板子大小、层数和孔径是否在嘉立创免费打样范围内；`pcb_setup_board` 的 `costTarget: "jlc_free"` 把过孔规则收紧到 0.30/0.50 mm；通过 `eda_call` 把过孔放宽到这条线以下时，没有用户同意就不执行。工具读不到报价，最终价格以嘉立创下单页为准。

---

## 2. 安装与环境配置

### 前置依赖
- **Node.js `>= 20`**
- **Python `>= 3.10`**（仅用标准库运行 `pcb-flow` 布局/铺铜计算；运行 `inventory/sync_orders.py` 在线拉取订单时额外需要 `pip install requests`）
- **自动布线引擎（内置，无需安装 Java）**：`pcb_flow_autoroute` / `pcb_flow_explore` / `pcb_flow_route_dsn` 默认使用 [Freerouting 2.6 原生 CLI](https://github.com/freerouting/freerouting)。首次使用时从官方 GitHub 发布页下载固定版本、校验 SHA256，装到 `%LOCALAPPDATA%\easyeda-mcp\routers\`（Linux/macOS：`~/.local/share/easyeda-mcp/routers/`），之后离线可用；也可以先调 `pcb_flow_router_setup` 预装和查看版本。支持 Windows x64、Linux x64/arm64、macOS arm64/x64。Freerouting 为 GPL-3.0，作为独立进程调用，不随本仓库分发。
  - 可选引擎 [fastroute](https://github.com/parisxmas/fastroute)（Rust 移植版，`engine: "fastroute"`，同样按需下载）。用自己的二进制：设置 `FREEROUTING_CLI` / `FASTROUTE`。旧的 Freerouting 2.1.0 jar 与 Java 运行器已移除，`FREEROUTING_JAR` / `FREEROUTING_JAVA` / `JAVA21_HOME` 不再生效（设置了会在结果的 `warnings` 里提示）。
  - 重复布线：`pcb_flow_autoroute` 在导出前备份完整的当前 PCB 文档源及原始 DSN 到 `work/backups/`，只有未布通为 0、无新增间距违规且评分门槛没有失败时才允许导入。导入前在页面里复核工程 UUID、PCB UUID 和版本化设计指纹；策略 `easyeda-pcb-dochead-v1` 仅排除 DOCHEAD 顶层随导出变化的 `client` / `updateTime` / `version` 三字段，保留其他原文、未知字段、docType、UUID 和全部几何。完整源备份及 `sha256` / `rawSha256` 保留原始字节的哈希，`fingerprint` 单独记录设计指纹；本地与页面两端复算一致后才使用。旧的原始 SHA 不能直接代替新指纹，须重新获取快照。若用户切到另一块板或在布线期间修改了板子，停止导入。成功导入替换顶层独立铜层走线、圆弧、过孔、Fill 与 `POLY NORMAL` 折线，`imported.cleared` 分类型返回数量；`keepExisting: true` 保留旧铜。铺铜定义、全部 Region、元件封装原语、板框和丝印保留；用过 `pcb_flow_stitch` 的话，最终布线导入并重建铺铜后必须重新计划和执行回流过孔。
  - 回流过孔：`pcb_flow_stitch` 默认 `dryRun:true`，以显式 `ref/pad` 或当前信号 `nearViaId` 为目标，验证真实焊盘网络、板框、封装机械孔、现有铜和内层实际填充；表层 GND 焊盘可生成短连接至过孔，默认线宽至少 10 mil，允许逐目标指定。经审核的裸露 GND 焊盘可通过逐目标 `throughPad` 配合明确候选点共享回流过孔，仅豁免指定焊盘及显式许可的所属器件外形，其余障碍与原生规则全部保留。计划返回 `planPath/planSha256`，应用前重新核对完整源指纹、封装/规则/铺铜与几何计划。异步执行只以 `state:applied, pass:true` 为完成，使用同一 `transactionId` 只读轮询；未知写入结果不重放，失败只回滚自身新增 ID 并复核。旧的 `count/x_range` 配置须迁移，参数、状态与恢复边界见 [回流过孔说明](docs/STITCHING.md)。
  - 布线完成状态：`routed` 要求进程正常退出、存在 SES，且内核未报告超时或异常终态；退出码 0 本身不能证明路由完成。`processExitCode` / `processSignal` / `processError` 记录外层进程，`processTimedOut` 只表示外层硬期限触发；`kernelState` / `kernelStatusReported` / `kernelTimedOut` 记录内核日志中的终态或明确超时消息，`timedOut` 为两种超时的并集。旧引擎不输出终态时，`kernelState: null`、`kernelStatusReported: false`，仍需最终未连数与违规证据通过；不会虚构 `COMPLETED`。`importGate.reasons` 提供稳定的代码、说明及相关计数，例如 `KERNEL_TIMEOUT` 和 `UNROUTED_CONNECTIONS` 可同时出现。超时 SES 及证据只作为诊断保留；新建不可变 job 保存本次状态，加载已有 job 不重读日志推断成功、不升级或改写历史结果。
  - 可选 USB 路径验收：新 job 可通过 `floorplan.route_validation` 冻结 20 对差分/21 组端点/5 条跨 AC TX 的策略及 board/sch/floorplan/mapping 快照。普通路由门通过后仍须用原 job、DSN、SES 和两份独立报告 SHA 构建 sidecar，`pcb_flow_import_routing` 通过 `validationPath` / `validationSha256` 复核真实路径数值后才允许导入；不把外部 `pass:true` 或整网总铜长当作依据，也不新增 HSD0 A/B 跨插向绝对长度门。无该策略的旧调用保持兼容，历史 job 不会事后升级。完整契约见 [docs/ROUTE_VALIDATION.md](docs/ROUTE_VALIDATION.md)。
  - 布线违规证据：支持该协议的引擎在 `<输出.ses>.violations.json` 写入 `freerouting-clearance-diff/v1`，绑定 `inputDsnSha256` / `outputSesSha256`，完整记录 `baseline` / `output` 的 `{type, layer, identity}`。identity 包含排序参与对象的类型、网络和几何以及违规区域、要求/实际间距；MCP 对三元组做集合差集，任何新增都阻断，不能用“总数没变”代替。输入/输出计数还与日志交叉核对，重复记录、缺失字段或不匹配的哈希都拒绝。只兼容无 sidecar 且原始输入/输出违规均为零的旧引擎；已存在但损坏的证据不会回退该路径。每次启动先清旧 sidecar，多种子保留胜出 SES 对应的证据。`doImport:false` / `pcb_flow_route_dsn` 返回 `importGate`、原始 `clearanceViolationsTotal`、已验证新增 `clearanceViolations` 和 `evidence`（schema/hashVerified/baselineCount/outputCount/newCount/evidenceFile）；仍有未布通或证据未知时仅供诊断。实际导入前重读 DSN/SES/证据，并与本次 runRouter 已捕获的两文件哈希再次比较，整套换成另一组自洽文件也会拒绝；页面在清铜前再次校验 SES 文本 SHA，完整设计指纹保护仍适用。此差集检查之外，最终编辑器验收使用 `pcb_flow_drc_gate` 的 `baseline: "none"`。
  - 先验收再导入：`pcb_flow_autoroute({workDir, doImport:false})` 返回 `job.file` / `job.sha256`；其中保留原目标 PCB 的完整源备份/设计指纹，以及唯一备份目录中的 prepared DSN、SES、sidecar 和原 router evidence。随后调用 `pcb_flow_import_routing({jobPath: job.file, jobSha256: job.sha256})` 复用该次结果，不重新布线。job SHA 必须来自原返回值；重新计算被改写文件的 SHA 不能替代原值。导入核对 job 和源备份未变、原两文件哈希、差集及当前 PCB 指纹；即便把当前三文件全部换成另一组自洽文件也无法通过。`doImport:true` 使用同一导入流程；每次引擎启动前还会捕获输入 DSN SHA，避免作业期间换入另一输入。纯 `pcb_flow_route_dsn` 没有 PCB 快照，不能凭其 SES 临时构造这个导入 job。
  - 清除旧布线：`pcb_flow_clear_routing` 要求显式 `projectUuid` / `documentUuid`，或 `floorplan.target` 中同名字段。先保存完整源备份及原始 SHA，再调用上述公共清理逻辑。默认保留铺铜定义；`removePours: true` 同时删除它们。SES 导入和布局应用复用同一套清理，布局应用保留其原有的清除铺铜行为。候选只来自顶层源记录与相应公开 API 返回 ID 的交集，铜层只含 1、2、15–46；层 12 的机械孔 Fill、封装内铜和任何 Region 均不自动删除。清理后重新导出 source，确认候选已消失，并按 `(type,id)` 比较其余原语 body（忽略会重编号的 header.ticket）；允许编辑器移除陈旧 NET / RULE_SELECTOR 以及随所删走线/铺铜消失的 TEARDROP / POURED。元件、焊盘网络、禁布区或板框发生其他变化都会阻止下一步导入/移动，报告备份位置，不自动重放。
  - `floorplan.json` 缺失时，布局/布线/铺铜等步骤按当前板框生成默认配置，保留 `board_center_x/y`，并由编辑器板框与 DSN boundary 的一致外形推导 `dsn_offset_x/y`（编辑器坐标加上该值得到 DSN 坐标）。已有的非原点板可显式填写这四项，铺铜的显式 `x0/x1/y0/y1` 保持绝对编辑器坐标；旧的中心原点配置兼容。偏移无法确认时不会猜测非原点板的变换。目前 SA 布局器仍只支持中心原点，会拒绝非原点板，不会自动移动板框。可在 `target` 中写 `{projectUuid, documentUuid}` 固定该工作目录的目标 PCB。
  - `work/board.json` 保持最新：`pcb_flow_place_optimize` 先从编辑器重读（读不到时沿用旧文件并给出 `warning`），`pcb_flow_apply_placement` 应用布局后也会重读，所以新增或重新导入的器件不会漏掉，后续分析读到的也是新坐标。
  - `pcb_flow_drc` 的示例消息带实测值：对象和网络、实际间距与要求值、位置（mil）、层和图元 ID，例如 `Track(+5V): e188 to Slot Region: e1e40 distance is 0.5mil, should be >= 11.8mil @ (-397.2, 51.4) mil`。
  - `pcb_flow_drc_gate` 把编辑器 DRC 当成通过 / 不通过的门槛：先重建铺铜，再跑 DRC，和基线比。布线前对原板跑一次 `baseline: "save"`，把已有的错误（例如复制工程带来的网表不一致）记进 `work/drc_baseline.json`；之后默认 `compare`，没有哪一类错误比基线多就算通过，返回新增的类别和示例。同时把编辑器当前的 DRC 规则存到 `work/drc_rules.json`，用 free-router `fab check` 和工厂参数逐项比：`rules.limits` 是布线要守的下限（两者取严），编辑器比工厂松的项目会在 `warning` 里列出。之后 `free-router rules gen --work` 会自动按这份规则取下限。
  - 选择引擎：`engine` 参数（`freerouting` | `fastroute`），或 `floorplan.json` 的 `"router"`，或环境变量 `PCB_FLOW_ROUTER`。`optimize: false` 只布线不优化（RC4 约 1 分钟，结果确定），适合快速试布和 `pcb_flow_explore` 排序；`timeoutSec` 是时间预算，到时布线器停下并写出当前最好结果。
  - 平面：`dsn_prep.py` 把 `floorplan.json` 的 `pours` 声明为 DSN 平面，默认 `"dsn_planes": "solid"`（只放铺铜的内层标为电源层，不走信号线），电源/地网络改为「短线 + 过孔进平面」。`"shared"` 只声明平面，`"off"` 恢复旧行为。
  - 差分对：`floorplan.json` 的 `"diff_pairs"` 条目带 `width_mil` 时，`dsn_prep.py` 把两条网络的线宽设成它；`net_rules` 里单独写了的网络以 `net_rules` 为准。带 `gap_mil` 且和普通间距不同时，加一条 `(class_class (classes P N) (rule (clearance gap (type wire_wire))))`，只管 P、N 两条走线之间的最小间距。Freerouting 2.6 读这条规则，但不会把差分对并排布线。每对还写一条 `(pair <名> (nets "P" "N") (gap <gap_mil>) (max_skew <max_skew_mm 换成 mil>))`，`gap`、`max_skew` 有才写。原版 Freerouting 跳过这一段，布线结果不变；free-router 的 Freerouting 分支读它，按对拉近、绕线等长。这些字段可以用 free-router 的 `rules gen --apply` 生成。没有 `diff_pairs` 时，输出和以前完全一样。
  - 多次试布取最好：`seeds: N`（Freerouting）用 N 种布线顺序试布，默认逐个执行（`jobs: 1`），每个优化器也默认 `optimizerThreads: 1`，布线器固定单线程。只有显式增大 `jobs` / `optimizerThreads` 才增加 CPU 预算；返回的 `execution` 和 `routerParams` 记录实际预算。布线结果随布线顺序变化，结果中的 `runs` 可逐个比较。
    - `pcb_flow_autoroute` / `pcb_flow_explore` 用 free-router 的质量分比较（越低越好，指标与 `free-router bench` 相同），需要安装 free-router；没装时按未布通 / 违规 / 过孔数比较。
    - `pcb_flow_route_dsn` 没有板子数据，始终按未布通 / 违规 / 过孔数比较。
    - 结果里的 `runs` 列出每一次的数据。
  - 开发中的本地 Freerouting fork 可设置 `FREEROUTING_LOCAL_JAR`，以及可选的 `FREEROUTING_LOCAL_JAVA`（否则使用 PATH 中的 `java`）。调用使用独立参数数组，固定 `-XX:ActiveProcessorCount=1`；不覆盖已安装的原生二进制，也不修改用户的共享 `freerouting.json`。未设此变量仍用原生 CLI；旧 `FREEROUTING_JAR` 等变量继续只报告为忽略。`pcb_flow_router_setup` 会显示所选 JAR 和 Java 路径。
  - Freerouting 参数：默认 `scoring.default_undesired_direction_trace_cost=1.25`（Freerouting 自带的默认值为 2.5）。
    - 在 free-router 评测集（RC4 / H723，4 层带平面）上，换了多种布线顺序都比 2.5 少 16–18% 信号过孔、线长短 3–5%。
    - 默认关掉 `automatic_neckdown`。开着时 Freerouting 会把小引脚附近的线收窄到 3 mil，低于嘉立创的最小线宽；导入后线宽又被改回网络规则，会撞上相邻焊盘，DRC 报间距错误。关掉后评测分数没有可测的变化。
    - SES 导入保留每段原始线宽，不再按网络统一改宽；同一网络的合法短扇出与主干可以保持不同宽度，返回 `imported.widthPolicy="ses"`。实际编辑器导入后仍需读回几何并做 DRC。
    - `sch_update_to_pcb` 支持显式 `projectUuid` / `pcbUuid`，核对当前原理图与目标 PCB 同属一个 board，并在导入、确认和保存前检查身份。真实库存器件替换及工程 UUID 重映射验证见 [component-replacement.md](docs/component-replacement.md)。
    - 可用 `floorplan.json` 的 `"router_params"` 或调用参数 `routerParams` 覆盖或追加，例如 `{"autorouter.priority_net_classes": "USB_DP,USB_DM"}` 让关键网络先布、不被拆线（`dsn_prep.py` 给每个网络单独建了同名网络类）。
    - 可用的设置见 Freerouting 的 [settings.md](https://github.com/freerouting/freerouting/blob/v2.6.0/docs/settings.md)。
- **可选（使用 `pcb_flow_analyze` 布局反馈、`pcb_flow_optimize` / `pcb_flow_verify_moves` 布局优化与验证，以及 `seeds` 多次试布打分时需要）**：[free-router](https://github.com/puppywang/free-router) 分析器（Python 包，依赖 `numpy`、`Pillow`）。可用 `pip install -e <free-router 目录>` 安装，或设置环境变量 `FREE_ROUTER_HOME` 指向其目录。

已有布线的板可以用 `pcb_flow_analyze` 自动生成去耦、晶振和差分接口布局候选，再用 `pcb_flow_verify_moves` 按记录编号重布线，逐轮复核回流路径、时钟铜长和差分总长差。两步都能离线运行。参数和判读方式见[布局与回流复核](docs/LAYOUT_QUALITY.md)。

### 安装步骤

```bash
git clone https://github.com/puppywang/easyeda-all-in-one-mcp.git
cd easyeda-all-in-one-mcp
npm install
```

### MCP 客户端配置示例（Claude Code / Codex / Antigravity）

```json
{
  "mcpServers": {
    "easyeda-all-in-one": {
      "command": "node",
      "args": ["/abs/path/to/easyeda-all-in-one-mcp/src/index.js"],
      "env": {
        "EASYEDA_CDP_PORT": "9222",
        "LCSC_INVENTORY": "/abs/path/to/inventory.json"
      }
    }
  }
}
```

> 若通过共享浏览器标签页接入（无需开启 Chrome 9222 调试端口），设置 `EASYEDA_CHROME_TABS_MCP`（以及可选的 `EASYEDA_PROFILE_ID`、`EASYEDA_SHARED_TAB_ID`）即可。标签页租约默认 600 s（`EASYEDA_ATTACH_TTL`，30–1800），每次调用续期；空闲接近到期时会自动换新租约，租约已失效（`idle_timeout` 等，命令未发出）时自动重新连接并重发一次；超时这类不确定命令是否已执行的错误则不重发。未配置 `LCSC_INVENTORY` 时将自动回退加载仓库自带的脱敏样例 [`inventory/inventory.sample.json`](./inventory/inventory.sample.json)。

---

## 3. MCP 工具一览（63 Tools）

| 分类 | 工具名 | 核心能力 |
|---|---|---|
| **工程与底层反射** | `project_info`, `project_create`, `open_document`, `eda_call`, `eda_list_api` | 新建/查询工程、切换文档、覆盖 ~700+ 原生 `eda.*` API |
| **器件库与极性审计** | `lib_search`, `lib_get_by_lcsc`, `lib_inspect_pinout` | 搜库、查描述、实时解包 `.elibu` 获取引脚坐标及二极管阴/阳极方向 |
| **原理图构建与检验** | `sch_place_component`, `sch_get_components`, `sch_get_pins`, `sch_modify_component`, `sch_create_wire`, `sch_create_net_flag`, `sch_create_net_port`, `sch_wire_batch`, `sch_wire_batch_status`, `sch_connect_pins`, `sch_draw_section`, `sch_delete`, `sch_nc_audit`, `sch_build_netlist`, `sch_run_drc`, `sch_save`, `sch_update_to_pcb` | 安全合并改参、分区框架绘制、共享母线与正交直连、全线段防碰撞批量连线、图元重构网表、结构化 DRC、无头转 PCB |
| **个人库存管理** | `inventory_status`, `inventory_refresh_from_chrome`, `inventory_check`, `inventory_search`, `inventory_check_bom`, `inventory_import_snapshot`, `inventory_sync` | 本地库存页和更新时间、共享商城页同步、数量与盒号、单位归一化、BOM 覆盖率、完整快照导入、旧版同步 |
| **PCB 配置与流式引擎** | `pcb_setup_board`, `pcb_modify_component`, `pcb_net_summary`, `pcb_flow_read_board`, `pcb_flow_place_optimize`, `pcb_flow_apply_placement`, `pcb_flow_clear_routing`, `pcb_flow_router_setup`, `pcb_flow_route_dsn`, `pcb_flow_autoroute`, `pcb_flow_import_routing`, `pcb_flow_native_autoroute`, `pcb_flow_explore`, `pcb_flow_pours`, `pcb_flow_rebuild_pours`, `pcb_flow_silk`, `pcb_flow_stitch`, `pcb_flow_drc`, `pcb_flow_drc_gate`, `pcb_free_check`, `pcb_flow_metrics`, `pcb_flow_snapshot`, `pcb_flow_save`, `pcb_flow_analyze`, `pcb_flow_optimize`, `pcb_flow_verify_moves`, `pcb_flow_accept_rules`, `pcb_flow_apply_moves`, `pcb_export_ibom`, `pcb_export_fab`, `pcb_order_jlc` | 2/4/6 层与板框/网络类/差分对一键配置、矩形/隔离带 SA 布局、内置 Freerouting 2.6（按需下载）/ 立创EDA原生双引擎自动布线、free-router 可布性反馈（带归因的问题、经 what-if 验证的移动建议、可持久化布局规则、轮次对比）与布局优化（搜索后用 Freerouting 多种子实测验证）、V4.1 内电层铺铜、过孔与丝印、**`<150 KB` 轻量离线 2D iBOM**、Gerber/BOM/CPL 导出与审计、**一键直通嘉立创打板/SMT/立创商城配单** |

---

## 4. 3 个可运行测试案例与预期结果

### 案例 1：离线 MCP 握手与单位归一化库存检核（零浏览器依赖，立即可跑）

```bash
npm run test:case1
# 等价命令: node examples/case1-inventory-offline/run.mjs
```

- **预期输出**：
  - `tools/list` 返回 63 个工具，包含 `inventory_status`、`inventory_refresh_from_chrome`、`sch_wire_batch_status`、`pcb_export_ibom`、`pcb_export_fab` 和 `pcb_order_jlc`。
  - `inventory_search("0603 22R")` 命中 `C22356629`、`inventory_search("0402 4.7k")` 命中 `C25900`、`inventory_search("0603 0.1uF")` 命中 `C6119867`；
  - `inventory_check_bom` 正确标注 3 件拥有 / 1 件缺货，以 `CASE 1 ALL PASSED.`（exit `0`）退出。

### 案例 2：2022 本田奥德赛 RC4 144 脚 STM32H725 4 层车规一体化板（复杂真实工程）

见 [`examples/case2-rc4-red-panda-4layer/README.md`](./examples/case2-rc4-red-panda-4layer/README.md)：

```bash
node examples/case2-rc4-red-panda-4layer/push_schematic.mjs --build
node examples/case2-rc4-red-panda-4layer/setup_pcb_4layer.mjs
```

- **预期输出**：`86` 颗器件按 6 大功能分区框架摆放，通过 `sch_connect_pins` 与 `sch_draw_section` 完成同区直连/共享电源地轨与 `J1 ↔ J2` 直通排线（网络标签由 `320` 精简至 `153`，朝左 `NetPort` 自动正字旋转、零导线重复标号/碰撞），`320 / 320` 引脚→网络绑定零短路验证（`59` 网络、`0` 重叠、`0` DRC error）；PCB 自动建立 `95 × 65 mm` 4 层板框、3 个网络类与 5 对差分对（差分等长容差激活为 `120 mm`），Freerouting 2.1.0（当时版本，现已换为 2.6）在 **59.1 s** 内完成 4 层 100% 自动布线（`incomplete: 0`、`1301` 条走线 / `4069.1 mm` / `126` 个过孔含 `12` 个缝合过孔），`Inner1 (GND)` / `Inner2 (+3V3)` 铺铜填充 `2/2`，**严格 DRC 返回 `0` 报错（Clearance / Connection / Netlist / Differential Pair 全 `0`）**并保存。

### 案例 3：USB-C 5V + LED 最小板从零出图（评委在线快速端到端验证）

```bash
npm run test:case3
# 等价命令: node examples/case3-minimal-usbc-led/run.mjs
```

- **预期输出**：自动新建工程 `MCP-Demo-USBC-LED-*`，经 `lib_inspect_pinout` 识别 LED 极性并完成 5 器件批量连线、网表校验、`sch_run_drc` `0` error、自动确认 `sch_update_to_pcb`（5 封装全部落入 PCB）及 `30 × 20 mm` 2 层板框保存，以 `CASE 3 ALL PASSED.` 退出。

---

## 5. 目标验收表与多模型验证

详见 [`docs/ACCEPTANCE.md`](./docs/ACCEPTANCE.md) 与 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)。

| 目标编号 | 验收项 | 当前状态 | 复现与核验途径 |
|---|---|---|---|
| G1 | 双通道连接 EasyEDA Pro（CDP + `chrome-tabs`）与空工程安全防崩 | **已完成** | Case 1 / Case 3、`project_info` |
| G2 | 立创个人订单库存打通与电子参数单位归一化选型 | **已完成** | Case 1（`inventory_search` / `inventory_check_bom` / `inventory_sync`） |
| G3 | `.elibu` 符号引脚/极性解析与全线段防碰撞批量连线 | **已完成** | `lib_inspect_pinout` + `sch_wire_batch`（Case 2 & Case 3） |
| G4 | 图元级网表重建、结构化 DRC 与带弹窗自动确认的无头转 PCB | **已完成** | `sch_build_netlist` + `sch_run_drc` + `sch_update_to_pcb` |
| G5 | 4 层叠层 / 板框 / 网络类 / 差分对配置及矩形板 `pcb-flow` | **已完成** | `pcb_setup_board` + `pcb_flow_*`（Case 2 经 Freerouting 2.1.0（当时版本）59.1 s 完成 4 层全网布线、`Inner1/Inner2` 铺铜、严格 DRC `0` 错误并保存；同时支持立创原生引擎备选） |
| G6 | 超轻量离线 2D 交互式 BOM 与免导 Gerber 直通嘉立创下单 | **已完成** | `pcb_export_ibom` + `pcb_order_jlc`（单测 `test/ibom-lite.test.mjs`；真实 75 器件 4 层板实测 `92.8 MB → 110.2 KB`，缩小 823×） |

---

## License

[MIT](./LICENSE)
