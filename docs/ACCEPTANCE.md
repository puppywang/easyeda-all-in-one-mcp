# 目标验收表与多模型兼容性验证记录

> **`#嘉立创EDA AI生态热身赛`** · 工具生态赛道目标验收文档

## 一、 功能目标验收表

| 编号 | 验收指标 | 预期行为 | 实测结果 | 备注 / 限制 |
|---|---|---|---|---|
| **A1** | 标准 MCP stdio 握手与工具注册 | 正常响应 `initialize` 与 `tools/list` | **通过**：共暴露 `45` 个结构化工具 | 支持 Node >= 20；支持 `SIGINT`/`SIGTERM` 优雅释放共享标签页 |
| **A2** | 空工作区调用 `project_info` | 不得抛出 Schema `-32602` | **通过**：`undefined` 安全序列化为 `"null"` | — |
| **A3** | 立创个人库存同步与参数归一化检索 | 识别 `R/Ω`、`k/kΩ`、`nF/uF/104` 等价搜索 | **通过**：Case 1 全部断言 `[PASS]`；在真实 86 器件板上达到 `77.9%` 现货复用 | 抓取真实订单需用户自备有效 `.szlcsc.com` Cookie |
| **A4** | `.elibu` 符号实时解包与极性检测 | 返回真实引脚坐标并识别二脚二极管/LED 阴极 | **通过**：准确识别 `SS54`、`SMF16A`、`CT-1608UWC-P4` 的 Pin 1 为阴极 | 依赖已打开的 EasyEDA Pro 编辑器上下文 |
| **A5** | 原理图防碰撞直连、分区框与网表审计 | 同线段/异网碰撞前预拦截；模块内正交直连 + `0` 短路校验 | **通过**：Case 2 重构为 6 大分区框，完成 `39` 条母线 + `45` 组直连（网络标签从 `320` 降至 `153`）、`320 / 320` 引脚→网络绑定与 `0` 重叠/`0` DRC error | 已修复 `getAllPinsByPrimitiveId` 引脚方向属性名 `rotation` 并实现 T 型交汇节点拆分 |
| **A6** | 结构化原理图 DRC 与无头转 PCB | `sch_run_drc` 返回详细规则分组；`sch_update_to_pcb` 自动点击确认模态框并落盘 | **通过**：`RC4` 工程转入 `PCB1` 实测 `86` 封装、`414` 焊盘、`59` 网络 | 依赖浏览器中 EasyEDA Pro 中文/英文确认按钮文本 |
| **A7** | 一键 4 层板参数配置（`pcb_setup_board`） | 完成 4 层切换、Layer 11 倒角板框、网络类、差分对与 Specctra DSN 导出 | **通过**：`95×65 mm` 板框 + `Inner1/Inner2` + 3 网络类 + 5 差分对写入 `route.dsn` | — |
| **A8** | `pcb-flow` 矩形板 SA 布局、4 层自动布线与内电层铺铜 | 支持无隔离带矩形板、4 层全网布线、`Inner1 (GND)` / `Inner2 (+3V3)` 铺铜、缝合过孔与 DRC | **通过**：Case 2 86 器件 `overlap=0`；`pcb_flow_native_autoroute` 实测 4 层全网 0 飞线布通（`1472` 条走线 / `3666.2 mm` / `228` 过孔，2 层内电层铺铜填充 `2/2`）并保存 | `pcb_flow_autoroute` 支持自动探测便携/系统 `JDK 21+` 并修复了 DSN Quoted/Unquoted 网类正则；高密度 144P 板推荐使用免 Java 的 `pcb_flow_native_autoroute` |

---

## 二、 跨模型厂商兼容性测试记录（同版本同测试集模板）

> 验证方法：使用同一版 `easyeda-all-in-one-mcp v0.6.0` 与统一测试案例（`Case 1` 离线库存选型 + `Case 3` USB-C/LED 端到端出图），通过各平台 MCP 接入分别运行并记录日志。

| 模型厂商 | 验证宿主 / 接入方式 | 模型名称与版本 | 测试用例（Case 1 / Case 3） | 实测状态 | 运行记录备注 |
|---|---|---|---|---|---|
| **Google** | Antigravity | Gemini 2.5 / 3 Pro & Flash | Case 1 + Case 2 + Case 3 | **已实测通过** | 完整完成 86 器件 4 层板建图、4 层配置与 SA 布局 |
| **Anthropic** | Claude Code (`stdio MCP`) | Claude 4 / Sonnet 系列 | Case 1 / Case 3 | 待补充同版本回归日志 | 计划统一补跑回归截图 |
| **OpenAI** | Codex CLI (`~/.codex/config.toml`) | GPT / Codex 系列 | Case 1 / Case 3 | 待补充同版本回归日志 | 计划统一补跑回归截图 |
| **DeepSeek** | 兼容 MCP Agent 宿主 | DeepSeek-V3 / R1 系列 | Case 1 / Case 3 | 待补充同版本回归日志 | 计划统一补跑回归截图 |
| **阿里云通义千问** | 兼容 MCP Agent 宿主 | Qwen3-Coder / Max 系列 | Case 1 / Case 3 | 待补充同版本回归日志 | 计划统一补跑回归截图 |
