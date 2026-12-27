# 免费打样优先

DRC 和工厂参数回答“能不能做”，不回答“要不要加钱”。例如 0.15 mm 的孔，嘉立创做得出来，但可能加收费用，免费打样券也不能和收费工艺一起用。这里的检查专门回答第二个问题。

## 使用顺序

1. **建板**：`pcb_setup_board({ costTarget: "jlc_free", ... })`。尺寸或层数超出免费范围时直接拒绝，不改板子。过孔规则的最小值和默认值收紧到 0.30/0.50 mm（孔径/外径），只收紧、不放宽，读回确认后才保存。板上已有的更小过孔会变成 DRC 错误。
2. **布线**：没布通时，`pcb_flow_autoroute` 返回 `freeFirst`，先列免费的办法，再列需要用户选择的方案。
3. **检查**：`pcb_free_check` 只读当前 PCB，不上传设计。`pcb_flow_drc_gate` 也会附上同样的结果 `freeTier`，但不影响 `pass`。
4. **下单**：`pcb_order_jlc` 的结果最前面是 `freeCheck`。生成下单链接时编辑器会把设计上传到嘉立创，所以应先跑第 3 步。

## 收紧到指定的过孔尺寸

如果板上使用 12/24 mil 过孔，可以把这组尺寸作为更严格的下限。先用预览确认 `costTarget.viaRuleBeforeMm`、`requestedMm` 和 `changedValues`。后者按要修改的规则字段计数。

```js
const settings = { costTarget: "jlc_free", viaMinimumMm: { holeMm: 0.3048, outerMm: 0.6096 } }
pcb_setup_board({ ...settings, previewLayerRules: true })
pcb_setup_board({ ...settings, save: true })
```

工具只提高低于目标的最小值和默认值，保留更大的值。孔径、外径和二者之差都须满足当前原型板策略，并受现有规则上限约束。读回值见 `costTarget.viaRuleMm`。再次预览相同设置时，`changedValues` 应为 0。这个参数需要 `costTarget: "jlc_free"`，不能与整套替换规则的预设一起使用。已有过孔的几何尺寸保持原样，应在改动后复查 DRC。收费情况以实际报价为准。

## 四层板如何沿用已有规则

在当前 PCB 上先预览，确认后再设置层数。下面两次调用都保留原板框。

```js
pcb_setup_board({ layers: 4, costTarget: "jlc_free", previewLayerRules: true })
pcb_setup_board({ layers: 4, costTarget: "jlc_free", save: true })
```

预览只读。返回的 `copperLayers` 是当前层数，`layerRules.layers` 是目标层数。实际执行时，指定四层及以上或在已有多层板上指定 `costTarget` 会检查当前规则。嘉立创双层和多层通用预设可自动合并。工具读取多层预设的线宽与安全间距，按当前表格和单位逐项取更严格的下限。缺失的 0.5 oz 线宽和内层间距表从现有默认表复制，保留默认选择，不替换过孔、差分对和分析配置。免费档的过孔调整另计在 `costTarget.changedValues`。

| `layerRules.mode` | 含义 |
|---|---|
| `merge` | `added` 列出新增表，`tightened` 统计收紧的数值。预览时是计划，执行后看 `verified` 和 `saved`。 |
| `already_compatible` | 路由表无需修改。仍会处理另行指定的过孔、板框等选项。 |
| `preserved` | 自定义或未识别的规则集保留原路由表。可在预览中显式传入 `rulePreset: "JLCPCB Capability(Multiple Layers Board)"` 核对差异，再决定是否合并。 |
| `not_applicable` | 本次预览不涉及自动多层合并，例如目标为双层。 |

编辑器可能在写入后自动产生自定义名称。`layerRules.active` 是初始名称，`current` 是执行后的读回名称。未修改新建工程的全局默认设置。重新打开 PCB 后，可用 `pcb_flow_drc_gate` 的 `rules: true` 核对 `rules.layerCoverage`。两个布尔值只反映表的存在和基本可读性，实际布线仍需核对叠层、铜厚、网络指定规则以及 DRC。免费档检查独立于 DRC。

遇到预设格式不兼容、切换文档或写入后读回不一致，工具会停止。若已开始修改，请先检查当前 PCB 和未保存的更改，再决定是否重试。

## 已铺铜的板子如何重布线

先用 `pcb_flow_autoroute({ workDir, doImport: false })` 生成独立结果。编辑器导出的 DSN 已含铺铜时，工具按网络和层识别已有区域，保留原始多边形、分离的铜岛和避让窗口。仅为缺失的网络和层组合补充 floorplan 矩形。默认 `solid` 模式仍将对应内层设为电源层。核对 `incomplete`、`clearanceViolations`、`kernelState` 和 `importGate` 后再判断候选结果能否使用。原 PCB 的 DRC 与离线候选结果分开检查。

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
