# Case 2：2022 本田奥德赛 RC4 一体化 Red Panda 4 层车规板

本案例验证本 MCP 在**真实高密度、跨总线隔离、86 颗器件（含 144 脚 LQFP MCU `STM32H725ZGT6` + 3 路 CAN-FD + 2 路 `DG419` 固态断电直通开关 + 双 JAE 20P 车规连接器）**工程中的完整端到端能力。

## 已实测通过的工程指标（EasyEDA Pro `V4.1.126`）

- **库存协同选型**：结合个人库存数据，**67 / 86 颗（77.9%，24 种料号）**直接复用已有现货（例如用现有 `K7805M-1000R3` 替代分立 Buck、`USBLC6-4SC6Y-ES` 并联替代 ESD 等），仅 11 种专用器件需采购。
- **原理图自动化、人类可读 6 分区重构与零短路审计**：
  - `86` 颗器件按 **6 大带标题方框的功能分区**（去耦/晶振/复位/LED、STM32H725+SMPS、车载电源链、USB-C+ESD、3×CAN-FD、DG419+IGN/SBU+双 20P 直通线束）自动布局与归一化方向；
  - 通过 `sch_draw_section` 与 `sch_connect_pins` 完成 `39` 条共享电源/地/直通母线 + `45` 组正交点对点直连（直接绑定 `202` 个引脚，网络标签总数由原先的 `320` 个降至 **`153`** 个，大幅提升人类可读性）；
  - `sch_build_netlist` 校验 `59` 个网络、`320 / 320` 精确连通、**`0` 短路 / `0` 局部孤网 / `0` 错漏**；
  - `checkComponentOverlaps` 校验 `86` 器件 **`0` 重叠**；
  - `sch_Drc.check` **`0` error**（仅属性及 92 个有意悬空 MCU/接插件脚位提示）。
- **4 层 PCB 一键构建与引擎布局**：
  - `sch_update_to_pcb`：`86` 个封装、`414` 个焊盘、`59` 个网络无头导入 `PCB1`；
  - `pcb_setup_board`：一键设置 **4 层铜箔**、`95 × 65 mm`（2 mm 倒角）Layer 11 板框、`POWER / CAN_DIFF / USB_DIFF` 3 个网络类与 5 对差分对；
  - `pcb-flow`：`86` 器件矩形边界模拟退火布局 **`overlap = 0`**；使用 `pcb_flow_native_autoroute`（免 Java，立创EDA 内置极速引擎）在 ~44s 核心计算 + ~10s 几何写回内完成 **4 层全网 0 飞线布通**（`1472` 条走线、总长 `3666.2 mm`：Top `1709.9 mm` / Bottom `676.1 mm` / Inner1 `548.4 mm` / Inner2 `731.9 mm`，`228` 个过孔含 `12` 个缝合过孔），`Inner1 (GND)` 与 `Inner2 (+3V3)` 内电层铺铜重建 `2/2` 并完成保存（注：开源 `Freerouting 2.1.0` 亦已通过便携 JDK 21 自动发现联调通过，在此高密度 144P 4 层板上 25 轮/240s 尚余 18 条未收敛，故默认工程流提供原生引擎备选）。

## 运行方式

> 前置条件：在 Chrome 中打开嘉立创 EDA 专业版并配置好连接环境变量（CDP 9222 端口或 `EASYEDA_CHROME_TABS_MCP` + `EASYEDA_PROFILE_ID` + `EASYEDA_SHARED_TAB_ID`）。

```bash
# 1) 构建并校验原理图 + 转入 PCB
node examples/case2-rc4-red-panda-4layer/push_schematic.mjs --build

# 2) 配置 95x65mm 4 层板框/网络类/差分对 + SA 布局 + 4 层铺铜 + 过孔 + DRC + 出图
node examples/case2-rc4-red-panda-4layer/setup_pcb_4layer.mjs
```
