# 免费打样优先

DRC 和工厂参数回答“能不能做”，不回答“要不要加钱”。例如 0.15 mm 的孔，嘉立创做得出来，但可能加收费用，免费打样券也不能和收费工艺一起用。这里的检查专门回答第二个问题。

## 使用顺序

1. **建板**：`pcb_setup_board({ costTarget: "jlc_free", ... })`。尺寸或层数超出免费范围时直接拒绝，不改板子。过孔规则的最小值和默认值收紧到 0.30/0.50 mm（孔径/外径），只收紧、不放宽，读回确认后才保存。板上已有的更小过孔会变成 DRC 错误。
2. **布线**：没布通时，`pcb_flow_autoroute` 返回 `freeFirst`，先列免费的办法，再列需要用户选择的方案。
3. **检查**：`pcb_free_check` 只读当前 PCB，不上传设计。`pcb_flow_drc_gate` 也会附上同样的结果 `freeTier`，但不影响 `pass`。
4. **下单**：`pcb_order_jlc` 的结果最前面是 `freeCheck`。生成下单链接时编辑器会把设计上传到嘉立创，所以应先跑第 3 步。

## 结论的含义

| `verdict` | 含义 |
|---|---|
| `over_free_limits` | 尺寸或层数超出官方免费范围 |
| `may_charge` | 有小孔或小外径过孔，可能加钱 |
| `unknown` | 有数据没读到，不能当作免费 |
| `no_charge_found` | 没发现收费项，但不保证 0 元 |

`confirmOnOrderPage` 列出从板子文件里看不出来的条件，例如券的类型、板厚、颜色、表面处理。工具读不到报价，最终以下单页为准。

## 放宽过孔要用户同意

以下操作会让过孔小于 0.30/0.50 mm，而且当前规则还不允许这个尺寸时，不会执行：

- `eda_call` 调用 `pcb_Drc.overwriteCurrentRuleConfiguration` 或 `saveRuleConfiguration`
- `eda_call` 调用 `pcb_PrimitiveVia.create` 或 `modify`
- `pcb_setup_board` 用 `rulePreset` 替换整套规则

用户明确接受加钱后，用 `paidProcessApproval` 写明用户的原话再调用一次。工具无法核实这句话的真假，它只保证这一步不会悄悄发生。在编辑器里手动改规则，或用其他脚本直接操作编辑器，都不经过这里，要靠第 3 步的检查发现。

免费不能压过可靠性。收窄焊盘、减小间距等代价也要一起告诉用户。

## 判断依据

数值在 [`pcb-flow/jlc-free-tier.json`](../pcb-flow/jlc-free-tier.json)，核对日期 2026-12-26，超过 90 天会提示重新核对。

| 项目 | 免费线 | 依据 |
|---|---|---|
| 边长 | 10–100 mm | [官方免费打样规则](https://www.jlc.com/portal/server_guide_65083.html) |
| 层数 | 1–6 层 | 同上 |
| 孔径 | 不小于 0.30 mm | 官方规则没写孔径。依据是 4 层板的真实下单结果：0.30 mm 没加钱，0.15 mm 加了钱。[工艺参数页](https://www.jlc.com/portal/vtechnology.html)也注明 0.15 mm 费用高。0.15 到 0.30 mm 之间从哪里开始收费，没有核实 |
| 过孔外径 | 不小于 0.50 mm | 真实下单只确认过 0.30/0.50 mm，更小的外径没有核实 |

没有检查的内容：沉金面积、盘中孔、线宽线距和盲埋孔是否收费。
