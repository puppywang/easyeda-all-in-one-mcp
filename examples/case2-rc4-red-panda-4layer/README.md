# Case 2：2022 本田奥德赛 RC4 一体化 Red Panda 4 层车规板

本案例验证本 MCP 在**真实高密度、跨总线隔离、86 颗器件（含 144 脚 LQFP MCU `STM32H725ZGT6` + 3 路 CAN-FD + 2 路 `DG419` 固态断电直通开关 + 双 JAE 20P 车规连接器）**工程中的完整端到端能力。

## 已实测通过的工程指标（EasyEDA Pro `V4.1.126`）

- **库存协同选型**：结合个人库存数据，**67 / 86 颗（77.9%，24 种料号）**直接复用已有现货（例如用现有 `K7805M-1000R3` 替代分立 Buck、`USBLC6-4SC6Y-ES` 并联替代 ESD 等），仅 11 种专用器件需采购。
- **原理图自动化、人类可读 6 分区重构与零视觉重叠审计**：
  - `86` 颗器件按 **6 大带标题方框的功能分区**（去耦/晶振/复位/LED、STM32H725+SMPS、车载电源链、USB-C+ESD、3×CAN-FD、DG419+IGN/SBU+双 20P 直通线束）自动布局与归一化方向；
  - 通过升级后的 `sch_connect_pins`、`sch_wire_batch`、`sch_create_net_flag` 与 `sch_create_net_port`（支持显式 `rotation`/`mirror`、朝左 `NetPort` 自动 `180°` 正字排布、`showWireNet` 单段去重、`Power/Ground` 顺时针方向映射及步长为 `4` 的合并导线碰撞盒检测，避免网络标签与导线/邻脚重叠）；
  - 完成 `39` 条共享电源/地/直通母线 + `45` 组正交点对点直连（`153` 个网络标签），`sch_build_netlist` 校验 `59` 个网络、`320 / 320` 精确连通、**`0` 短路 / `0` 局部孤网**；`checkComponentOverlaps` **`0` 重叠**；`sch_Drc.check` **`0` error**（无任何 `ONENETNAME` 或离格警告）。
- **4 层 PCB 一键构建与 `0` DRC 全闭环**：
  - `sch_update_to_pcb`：`86` 个封装、`59` 个网络无头导入 `PCB1`；
  - `pcb_setup_board`：一键设置 **4 层铜箔**、`95 × 65 mm`（2 mm 倒角）Layer 11 板框、`POWER / CAN_DIFF / USB_DIFF` 3 个网络类、5 对差分对，并通过 V4.1 `overwriteCurrentRuleConfiguration` 将差分对长度容差激活为 `120 mm`（适配 CAN-FD ≤5 Mbps / USB-FS）；
  - `pcb-flow`：`apply_place.js` 按位号优先对齐防封装互换（`0` 焊盘重叠）、`dsn_prep.py` 自动识别并外扩无网络圆形 NPTH/槽孔焊盘 `+13.0 mil` 防走线压孔、`silk_placer.py` 动态读取 DSN 边界中心供丝印避让；当前回流过孔工具使用实际编辑器和封装几何，默认只读计划，需通过 `PCB_STITCH_CONFIG` 提供明确的焊盘/信号过孔目标，再由示例在最终布线后依次 plan/apply/poll（未配置时明确报告跳过，见 [STITCHING.md](../../docs/STITCHING.md)）、自动布线使用内置的 Freerouting 2.6 原生 CLI（首次使用自动下载，DSN 中声明 GND/+3V3 平面）；
  - 实测 **59.1 s** 完成 4 层 100% 自动布线（`incomplete: 0`、`1301` 条走线、总长 `4069.1 mm`：Top `2066.1 mm` / Bottom `647.9 mm` / Inner1 `560.8 mm` / Inner2 `794.2 mm`，`126` 个过孔含 `12` 个缝合过孔，`vias: 114 == sesVias: 114`），`Inner1 (GND)` 与 `Inner2 (+3V3)` 内电层铺铜重建 `2/2`，**`pcb_Drc.check(true, false, true)` 返回 `[]`（Clearance / Connection / Netlist / Differential Pair 全部 `0` 错误）**并保存。

## 运行方式

> 前置条件：在 Chrome 中打开嘉立创 EDA 专业版并配置好连接环境变量（CDP 9222 端口或 `EASYEDA_CHROME_TABS_MCP` + `EASYEDA_PROFILE_ID` + `EASYEDA_SHARED_TAB_ID`）。

```bash
# 1) 构建并校验原理图 + 转入 PCB
node examples/case2-rc4-red-panda-4layer/push_schematic.mjs --build

# 2) 配置 95x65mm 4 层板框/网络类/差分对 + SA 布局 + 4 层铺铜 + 过孔 + DRC + 出图
node examples/case2-rc4-red-panda-4layer/setup_pcb_4layer.mjs
```
