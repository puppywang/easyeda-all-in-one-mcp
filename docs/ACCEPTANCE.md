# 目标验收表与多模型兼容性验证记录

> **`#嘉立创EDA AI生态热身赛`** · 工具生态赛道目标验收文档

## 一、 功能目标验收表

| 编号 | 验收指标 | 预期行为 | 实测结果 | 备注 / 限制 |
|---|---|---|---|---|
| **A1** | 标准 MCP stdio 握手与工具注册 | 正常响应 `initialize` 与 `tools/list` | **通过**：共暴露 `54` 个结构化工具（`npm run test:case1` → `tools/list: 54 tools verified`） | 支持 Node >= 20；支持 `SIGINT`/`SIGTERM` 优雅释放共享标签页 |
| **A2** | 空工作区调用 `project_info` | 不得抛出 Schema `-32602` | **通过**：`undefined` 安全序列化为 `"null"` | — |
| **A3** | 立创个人库存同步与参数归一化检索 | 识别 `R/Ω`、`k/kΩ`、`nF/uF/104` 等价搜索 | **通过**：Case 1 全部断言 `[PASS]`；在真实 86 器件板上达到 `77.9%` 现货复用 | 抓取真实订单需用户自备有效 `.szlcsc.com` Cookie |
| **A4** | `.elibu` 符号实时解包与极性检测 | 返回真实引脚坐标并识别二脚二极管/LED 阴极 | **通过**：准确识别 `SS54`、`SMF16A`、`CT-1608UWC-P4` 的 Pin 1 为阴极 | 依赖已打开的 EasyEDA Pro 编辑器上下文 |
| **A5** | 原理图防碰撞直连、分区框与网表审计 | 同线段/异网碰撞前预拦截；模块内正交直连 + 可读标注 + `0` 短路校验 | **通过**：Case 2 重构为 6 大分区框，完成 `39` 条母线 + `45` 组直连（网络标签降至 `153`）、朝左 `NetPort` 自动正字朝向与无重影导线标号、`320 / 320` 引脚→网络绑定与 `0` 重叠/`0` DRC error | 已修复 `getAllPinsByPrimitiveId` 引脚方向属性名 `rotation`、合并导线步长 `4` 解析、网格 5 对齐与 `showWireNet` 去重 |
| **A6** | 结构化原理图 DRC 与无头转 PCB | `sch_run_drc` 返回详细规则分组；`sch_update_to_pcb` 自动点击确认模态框并落盘 | **通过**：`RC4` 工程转入 `PCB1` 实测 `86` 封装、`59` 网络、`Netlist Error: 0` | 依赖浏览器中 EasyEDA Pro 中文/英文确认按钮文本 |
| **A7** | 一键 4 层板参数与规则配置（`pcb_setup_board`） | 完成 4 层切换、Layer 11 倒角板框、网络类、差分对与 V4.1 DRC 规则更新 | **通过**：`95×65 mm` 板框 + `Inner1/Inner2` + 3 网络类 + 5 差分对（`120 mm` 等长容差实读生效 `120.0 mm`） | 采用 V4.1 `overwriteCurrentRuleConfiguration`（兼容 tables 校验架构） |
| **A8** | `pcb-flow` 矩形板 SA 布局、4 层自动布线与全 `0` DRC | 支持 `0` 焊盘重叠对齐、NPTH 槽孔避让、4 层全网布线、`Inner1/Inner2` 铺铜、缝合过孔、丝印与严格 DRC + 制造文件导出 | **通过**：Case 2 方案 B `placer.py` 贴边豁免 `overlap=0`、`apply_place.js` `0` 错位/重叠；Freerouting 2.1.0（验收时版本，现已换为 2.6）完成 4 层 0 飞线布通（`1251` 条走线 / `3599.0 mm` / `vias: 103 == sesVias: 103` + 缝合过孔，`29/5` 铜皮填充），`pcb_flow_silk` `86/86`、**`pcb_Drc.check(true,true,true)` 全检返回 `[]`（0 错误/警告）**，并经 `pcb_export_fab` 导出 `Gerber.zip` / `BOM.csv` / `CPL.csv` 后保存 | （当时通过已移除的 `RunFreerouting.java` 绕开 Freerouting 2.1.0 CLI 的 SES 导出问题；2.6 原生 CLI 已无此问题）`dsn_prep.py` 自动外扩无网络圆形 NPTH `+13 mil`，`silk_placer.py` 动态读取 DSN 边界中心供 `stitch.py` 避让；`pcb_export_fab` 按产物分批转换避免大尺寸单次超限 |
| **A9** | 一键生成嘉立创下单链接（`pcb_order_jlc`） | 在已打开的 PCB 上返回 PCB 打样、SMT 贴片、立创元器件配单三个下单链接；默认不打开下单页 | **通过**（2026-12-08，Case 3 板 `MCP-Demo-Video-Case3-202612080330`）：`errors: []`，返回 `www.jlc.com/newOrder/#/pcb/edaOrderTransfer?...`、`www.jlc-smt.com/bom?...`、`bom.szlcsc.com/member/eda/search.html?...` 三个链接，`openedPcbOrder: false` | 生成链接时 EasyEDA 会把设计数据上传到嘉立创；是否可用免费打样券以嘉立创当期规则为准；`openPcbOrder: true`（打开原生下单对话框）未实测 |

---

## 二、 跨模型厂商兼容性测试记录（同版本同测试集模板）

> 验证方法：使用同一版 `easyeda-all-in-one-mcp v0.6.0` 与统一测试案例，通过各平台的 MCP 接入分别运行。模型名称取自宿主运行记录，不写未实际使用的型号。

### 测试样例、运行命令与预期结果

| 用例 | 运行命令 | 预期结果 | 前置条件 |
|---|---|---|---|
| **Case 1** 离线库存选型 | `npm install && npm run test:case1` | 输出 `initialize`、`tools/list: 54 tools verified`、`inventory_check`、`inventory_search` 单位归一化（`22R→C22356629`、`4.7k→C25900`、`0.1uF→C6119867`）、`inventory_check_bom` 共 5 项 `[PASS]`，结尾 `CASE 1 ALL PASSED.` | 仅需 Node ≥ 20，无需浏览器 |
| **Case 2** RC4 4 层车规板 | 见 `examples/case2-rc4-red-panda-4layer/README.md` | 原理图 0 DRC error → PCB 4 层配置 → 布局布线 → 严格 DRC `[]` → 导出 Gerber / BOM / CPL | 已打开的 EasyEDA Pro 编辑器 + Freerouting 2.6 |
| **Case 3** USB-C/LED 最小板 | `npm run test:case3` | 自动新建工程 → `lib_inspect_pinout` 识别 LED 极性 → `sch_wire_batch` 连线 → `sch_build_netlist` → `sch_run_drc` → `sch_update_to_pcb` → `pcb_setup_board`（30×20 mm 2 层）并保存，共 6 项 `[PASS]`，结尾 `CASE 3 ALL PASSED.`；布线、PCB DRC、导出与下单另用 `pcb_flow_*`、`pcb_export_fab`、`pcb_order_jlc` 完成 | 已打开的 EasyEDA Pro 编辑器（Chrome `--remote-debugging-port=9222`，或设置 `EASYEDA_CHROME_TABS_MCP` / `EASYEDA_PROFILE_ID` / `EASYEDA_SHARED_TAB_ID`） |

### 实测记录

54 工具版本的 Case 1 + Case 3 同题通过记录覆盖 Anthropic、OpenAI、DeepSeek 和智谱。Google 的通过记录来自早期版本，54 工具版本待复测。

| 模型厂商 | 验证宿主 / 接入方式 | 模型名称与版本 | 测试用例 | 实测状态 | 运行记录 |
|---|---|---|---|---|---|
| **Google** | Antigravity | `gemini-4-hydrogen`（宿主记录的运行模型） | Case 1 + Case 2 + Case 3 | **已实测通过** | 2026-12-07～08：Case 1 `CASE 1 ALL PASSED.`（当时 42～45 个工具）；完成 86 器件 4 层板建图、4 层配置、SA 布局与 0 DRC 出图；Case 3 工程 `MCP-Demo-Video-Case3-202612080330` |
| **Anthropic** | Claude Code 2.1.339（`stdio MCP`） | `claude-opus-5-5`（Claude Opus 5.5） | Case 1；Case 3（全程模型调工具，不跑脚本）；附加布局 + 自动布线 + DRC；A9 `pcb_order_jlc`（在 Case 3 板上） | **已实测通过** | 2026-12-09（03:46–03:56，与 DeepSeek / 智谱同一份验收 prompt）：Case 1 5/5；Case 3 8/8，`lib_inspect_pinout` 给出 `diodeHint {anodePin:"2", cathodePin:"1", source:"pinName"}`，`sch_wire_batch` 一次连好 16 段，原理图 5 网络 / `localNets 0` / DRC 0 错误；`sch_update_to_pcb` 一次成功（打开 PCB 3.2 s、导入 2.6 s，5 器件 / 24 焊盘，自动确认并保存）；30×20 mm 双层板。附加步骤一次收敛：`pcb_flow_place_optimize` 自动生成 `floorplan.json` 并布局（最优候选 0 交叉 / 0 重叠）→ Freerouting 2.6 布线 `incomplete 0`（1.2 s）→ **`pcb_flow_drc` 返回 `[]`**，39 段走线 / 4 过孔，已保存（工程 `MCP-Accept-Claude-Opus-5.5-202612090348`）。工具调用 0 次重试；开跑时 Chrome 里先是没有、后是有两个共享的编辑器标签，`project_info` 报 `Expected one shared pro.lceda.cn/editor tab, found 0/2`，关掉多余标签后恢复。2026-12-08：Case 1 `npm run test:case1` 全部 `[PASS]`（`54 tools verified`）；在 Case 3 板上调用 `pcb_order_jlc` 返回 3 个真实下单链接（见 A9） |
| **OpenAI** | Codex 0.173.0-alpha.4.1（`stdio MCP`） | `gpt-6.2-sol`（GPT-6.2-Sol） | Case 1；Case 3；附加布局 + 自动布线 + DRC；另有 CL2-AFE 三电极电化学前端 | **已实测通过** | 2026-12-09：54 工具，Case 1 5/5，Case 3 接续完成 8/8（工程 `MCP-Accept-Codex-202612090356`）。初次创建后共享编辑器标签页数量降为 0，放置 J1 中断。恢复共享并重新打开同一个工程后，放置 5 个器件并连线 16 段，网表 5 个网络、`localNets=0`、原理图 `errorCount=0`。转入 PCB 后核对 5 个器件、24 个焊盘，30×20 mm 双层板已保存。附加步骤使用 `pcb_flow_place_optimize` 的候选 6 和 Freerouting 2.6.0，`incomplete=0`、`pcb_flow_drc` 返回 `[]`，39 段走线、4 个过孔，已保存。2026-12-07～08：CL2-AFE（ADA4528-2 + ADS1115，外接 ESP32）原理图核对 17 个网络、71 个引脚，初版及 Rev 0.2、Rev 0.3 均复检为 0 飞线、0 DRC，未打样实测 |
| **DeepSeek** | WorkBuddy 5.12.3（`stdio MCP`） | DeepSeek V4.1 Flash | Case 1；Case 3（全程模型调工具，不跑脚本）；附加布局 + 自动布线 + DRC | **已实测通过** | 2026-12-09 第四轮（02:37–02:44，加入页面任务与自动重连后的版本）：Case 1 5/5；Case 3 8/8，`sch_update_to_pcb` 首次调用即成功（打开 PCB 3.5 s、导入 3 s，5 器件 / 24 焊盘 / 5 网络，自动确认弹窗并保存）。附加步骤：`pcb_flow_place_optimize {seeds:8}` 第 1 次返回 `placer.py failed: `（布局进程被同机另一个 agent 清理 Python 进程时误杀，与工具无关；同一 board.json 复现 3 次均正常），模型重试 1 次（seeds:2）即得到无交叉候选 → Freerouting 2.6 布线 `incomplete 0` → **`pcb_flow_drc` 返回 `[]`**，37 段走线 / 2 过孔，已保存（工程 `MCP-Accept-DeepSeek-V4.1-Flash-202612090237`，已独立复核）。此后 Python 辅助程序的失败信息会给出退出码、运行时长与最后输出，并注明编辑器未被改动、可安全重试。第三轮（23:20–23:36，修复后的 54 工具版本）：Case 1 5/5；Case 3 `lib_inspect_pinout` 直接给出 `diodeHint {anodePin:"2", cathodePin:"1", source:"pinName"}`，原理图 5 网络 / `localNets 0` / DRC 0 错误；`sch_update_to_pcb` 前 3 次在首次打开新工程 PCB 时 `Runtime.evaluate timed out`（编辑器 55 s 内未返回，未导入任何器件），模型用只读工具确认 PCB 为空后第 4 次成功，按“最多重试 2 次”严格计为第 2 步 7/8。附加步骤一次收敛：`floorplan.json` 由 `pcb_flow_place_optimize` 自动生成 → SA 布局 → Freerouting 2.6 布线 `incomplete 0` → **`pcb_flow_drc` 返回 `[]`**，37 段走线 / 2 过孔，已保存（工程 `MCP-Accept-DeepSeek-V4.1-Flash-202612082320`，已独立复核）。第二轮（20:58–21:31）：Case 1 5/5（用作者的真实库存，非仓库样例）；Case 3 8/8，`sch_build_netlist` 5 网络、`localNets 0`，`sch_run_drc` 0 错误，PCB 5 器件，30×20 mm 双层板。附加步骤：`pcb_flow_place_optimize` SA 布局 → Freerouting 2.6 布线（6/9 mil）→ **`pcb_flow_drc` 返回 `[]`（0 错误）**，42 段走线 / 1 过孔，已保存（工程 `MCP-Accept-DeepSeek-V4.1-Flash-202612082058`，已独立复核）。模型自行补写了 `floorplan.json`，并在 7 轮调参后定位到「重复布线未清空旧铜箔导致 DRC 累积」，清空后一次通过。第一轮（19:41）因宿主运行在独立 Windows 用户下无权访问 Python，只能用 EasyEDA 内置布线器，余 2 条槽孔区间距错误；改为共享 Python 环境后重跑即通过 |
| **智谱** | WorkBuddy 5.12.3（`stdio MCP`） | GLM 5.3 Flash | Case 1；Case 3（全程模型调工具，不跑脚本）；附加布局 + 自动布线 + DRC | **已实测通过** | 2026-12-09（03:06–03:13）：Case 1 5/5；Case 3 8/8，`lib_inspect_pinout` 给出 `diodeHint {anodePin:"2", cathodePin:"1", source:"pinName"}`，`sch_wire_batch` 一次连好 16 段，原理图 5 网络 / `localNets 0` / DRC 0 错误；`sch_update_to_pcb` 一次成功（5 器件 / 24 焊盘，自动确认并保存）；30×20 mm 双层板。附加步骤一次收敛：`pcb_flow_place_optimize` 自动生成 `floorplan.json` 并布局 → Freerouting 2.6 布线 `incomplete 0`（1.4 s）→ **`pcb_flow_drc` 返回 `[]`**，37 段走线 / 2 过孔，已保存（工程 `MCP-Accept-GLM-5.3-202612090306`，已独立复核）。全程 0 次重试、无人工提示，开跑前未读取任何既有验收记录 |
