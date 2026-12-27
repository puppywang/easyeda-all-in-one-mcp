# 布局与回流复核

已有布线的 PCB 可以先生成候选，再对照相同布线顺序下的原布局，检查供电、时钟和换层回流。在分析和验证阶段，工具只写本地工作目录。应用移动会清除原有布线和铺铜，需要单独决策。

## 从已布线的板生成候选

依赖 free-router Python 包、NumPy 和 Freerouting。安装方式见 README。工作目录需要 `floorplan.json`，其中的参考平面和网络名应与板子一致。离线模式从 `work/` 读取 `board.json`、`tracks.json`、`sch.json` 和原始 DSN。优先用 `analyze.dsn`，再尝试 `route_raw.dsn` 和 `optimize_raw.dsn`。需要更新快照时，在确认编辑器正打开目标 PCB 后设置 `refresh: true`。

```js
pcb_flow_analyze({
  workDir, refresh: false, whatif: false,
  qualityPlan: { maxMoves: 24, lock: ["J1", "SW1"], balanceSpacing: true }
})
```

- `qualityPlan.run` 给出分析编号。完整数据位于 `work/analysis/<run>/quality-plan.json`。
- 若客户端会截断长工具结果，可设 `qualityPlan.compact: true`。精简回复保留运行编号、文件路径、候选名、移动数和关键指标。完整移动清单仍在本地，通过 `fromPlan` 传递即可。默认保留完整回复。
- `clock` 成组移动晶振和负载电容，优先保持信号脚顺序。`supply` 继续把去耦电容移近原供电引脚。`returns` 额外考虑原板的换层点。无改善或完全相同的候选会省略。
- 可以给 `qualityPlan.startMoves` 传入一份已有移动清单，例如 `pcb_flow_optimize` 的 `bestMoves`。工具先检查锁定器件、通孔、禁布区、器件重叠、电气距离和已接受的约束。合法清单会作为 `start` 候选，所有版本都受 `maxMoves` 总数限制。不要同时传外层 `moves` 或 `preroute: true`，两者都会让原有铜线失效。
- `balanceSpacing: true` 在已有候选上尝试小幅平移，生成 `spaced`。仅调整移动清单中的器件，保留朝向和所在面。器件包围盒之间的硬检查采用 free-router 的 8 mil 下限，`floorplan.clearance` 是布局器的间距优化目标。`bodySpacing` 报告目标、最小距离、低于目标的器件对数和累计差额。它与铜箔安全间距分别计算。

## 拥挤区域和差分接口

当逐个移动仍有去耦电容超距时，可选择联合排布。下面的调用从快照开始，不需要手工给坐标。

```js
pcb_flow_analyze({
  workDir, refresh: false, whatif: false,
  qualityPlan: {
    maxMoves: 50, lock: ["J1", "U1", "SW1"],
    repackNeighbors: true, balanceSpacing: true, alignInterfaces: true
  }
})
```

- `repackNeighbors` 生成 `clustered`。先找超距的非大容量去耦电容，再把附近的供电引脚、晶振和负载电容一起考虑。搜索优先安排可选位置少的器件，每次试放前排除会堵住其他器件的选点。仅在去耦超距数进一步下降时保留。
- 为腾出空间，允许调整附近未被保护的贴片电阻、电容。单颗电容无位置时，可尝试平移和旋转附近的供电芯片，限 3–16 个焊盘、中心平移至多 120 mil、最多 3 颗。通孔、已锁定器件和明确要求保留的位置始终受保护。搜索最多联合分配 40 颗电容、尝试 4000 个分配节点。查看 `repackStatus` 了解跳过原因。
- `alignInterfaces` 生成 `interfaces`。只有在识别出唯一连接器、保护器件、两条各带一个串联电阻的信号线和同一颗芯片的差分引脚时才尝试。保护器件的值需含 ESD、TVS 或 USBLC。工具把保护阵列移近连接器，把配对电阻靠近芯片，还可调整保护器件共用网络上的下拉电阻和附近无保护约束的阻容件。请按实际电路确认串联电阻应靠近芯片。器件数量或连接关系有歧义时，保留原位置。
- 联合排布挪动了晶振附近的阻容件时，还会尝试生成 `signals`。若旁路电容和偏置电阻接到同一颗芯片的同一引脚，会尝试让电容靠近引脚、电阻排在外侧。只从已移动的阻容件中选取，也会让可识别的单一信号配对器件相互靠近。请检查调整后的电路功能及走线路径。
- 联合排布和间距优化同时开启时，还会尝试生成 `channels`。它按晶振附近的焊盘遮挡、走线宽度和间距，平移已经获准移动的阻容件，为晶振较远的焊盘留出引线空间。每侧最多连续推动 8 个器件、每次最多 32 mil。负载电容保持原位。实际能否缩短时钟铜线需重布验证。
- `alignInterfaces` 还会尝试 `inline`。它让保护阵列的信号焊盘尽量落在连接器与串联电阻之间，要求正负端方向一致，并把相邻下拉电阻向两侧移。连接器两端的焊盘中心重合时跳过这项尝试。若有联合排布结果，还会复用晶振附近的阻容整理和已选的间距优化。
- 同时开启 `repackNeighbors` 和 `balanceSpacing` 后，若已生成 `clustered`，工具最后还会尝试 `clearance`。它检查最多 12 个仍未达间距目标的供电电容或已被挪动的开关上下拉电阻，可以转向，也可以在剩余移动预算内纳入原先没动的供电电容。新位置要达到间距目标，电容仍须满足原引脚限值，离引脚增加的距离不超过 20 mil。只有未达标对数和间距总差额都下降时才保留。
- 三项开关都开启且已生成 `clustered` 与 `inline` 时，会进一步尝试 `escape`。它为差分对的两颗串联电阻寻找更靠近 IC 的位置，允许一起排布同一颗 IC 的最多 5 颗邻近去耦电容。电容位移不超过 120 mil，离原供电引脚的距离增加不超过 20 mil，且仍满足引脚限值。新组合须达到布局间距目标，不增加全板间距不足的器件对数和累计差额。布线后仍须核实两侧总长差、过孔和回流。
- 这些开关默认关闭。打开后在返回的 `candidates` 中选择实际存在的名称。`interfaces` 和 `inline` 优先接续 `clustered`，失败时可从其他可用候选起步。`signals` 需要已生成 `clustered`，并优先接续 `interfaces`。检查 `interfaceStatus`、`inlineStatus`、移动清单和各自的 `frozenPins`，每个候选的移动总数都受 `maxMoves` 限制。

## 实际重布线

从上一轮结果的 `qualityPlan.candidates` 中选择存在的名称。不给 `variants` 时验证全部候选。工具会核对板、走线、原理图、板级配置和 DSN 的内容校验值。输入变化时重新分析。

```js
pcb_flow_verify_moves({
  workDir,
  fromPlan: { run: analysisRun, variants: ["clustered", "interfaces"] },
  seeds: 3, jobs: 2, seedTimeoutSec: 600, timeoutSec: 4800
})
```

也可以直接给 `candidates: { trial: [{ ref: "C5", x: 105, y: -60, rot: 90 }] }`。位置采用编辑器坐标，单位为 mil，角度为度。直接提交时可用 `refresh: false` 复用导出文件，`qualityReview: true` 开启逐轮复核。`fromPlan` 自动启用复核和离线模式。三种输入 `candidates`、`fromPlan`、`reviewRun` 每次只能用一种。

`jobs` 限制并发布线数，范围 1–8，默认 8。`seedTimeoutSec` 单独限制每个布局的每轮布线，默认 300 秒。`timeoutSec` 是整次搜索与布线的进程预算，默认 1800 秒。需给基准、所有候选和所有种子留出时间。任务返回后，复核阶段另有独立时限。

## 判读结果

| 字段 | 读法 |
|---|---|
| `winner` | 按 free-router 布线评分和约束选出的候选，开启复核时还须通过质量筛选。分数越低越好，默认噪声阈值为 5 分。任一基准轮次失败时不会返回获胜者。 |
| `qualityReview.routingWinner` | 只按布线评分和约束比较的胜者，方便排查布线分改善但电气指标退步的情况。 |
| `qualityReview.eligible` | 各轮均完整通过，去耦、时钟或回流至少一项改善，并通过其余复核条件的候选。只有布线分改善时，这个列表可能仍为空。 |
| `frozenPins` | 对比时沿用原布局的去耦目标引脚。完整报告保留重新分配后的 `reassigned` 值。 |
| `clockMaxMm` 和 `clockLengthMm` | 前者是晶振焊盘到 IC 引脚的最大直线距离。后者是最终 SES 中相关网络的总铜线长度，包含负载支路。 |
| `clockWorstMm` 和 `clockWorstVias` | 各轮晶振网络总铜长和过孔数的最大值。均值或最大值任一增加都会否决候选。 |
| `seeds[].clockCopper`、`seeds[].pairTraces` | 完整报告按网络列出晶振和差分信号的铜长、线段 `[x1, y1, x2, y2, width, layer]` 和过孔 `[x, y, diameter, drill]`。坐标与线径用编辑器的 mil 单位。MCP 摘要省略几何数组。 |
| `projectedMissingAtOriginalVias` | 把新电容位置套到旧过孔上的估算，仅用于选点。 |
| `returnMissing`、`returnChecked`、`returnWorst` | 从各轮新布线重新计算的平均缺失数、平均检查数和单轮最大缺失数。每个换层点的网络名、位置、参考平面和最近回流元件记录在 `seeds[].paths`。 |
| `returnByNet` | 按信号网络合计成功轮次的检查点、缺失数、单轮最大缺失数和出现缺失的轮次。过孔位置变化时也可看出哪些信号最常出现问题。MCP 摘要保留缺失数最多的前三个网络，完整文件包括零缺失的网络。 |
| `repeatedReturnCount`、`repeatedReturns` | 至少两轮成功布线都提示回流缺失的位置。按网络、走线层、参考面和所需元件分组，同组任意两点相距不超过检查半径的一半。MCP 摘要列出前三组，完整报告列出全部。先看出现轮数，再看附近是否有回流元件及最远距离。`centerMil` 是观测点中心，供定位复核。 |
| `layerUse` | 对显式指定走线层的网络，列出实际走线层、总长度、过孔数和超出允许范围的层。 |
| `seeds[].pairCopper`、`worstPairCopper` | 每对差分网络在各轮的正负两侧平面铜长、焊盘数、总长差和最差轮次。包含分支。正负两侧焊盘数相同时，如果最差总长差超过该对的预算并较原布局恶化，会否决候选。两侧焊盘数不同的网络只报告这项观察值。总铜长差用于发现绕路，端到端时延需另测。 |
| `failedSeeds`、`reasons` | 缺失轮次、超时、未布通、违规、焊盘不符、层限制不符或质量退步的原因。 |
| `pairsOverBudget` | MCP 摘要单列两侧焊盘数相同且超过筛选预算的差分网络，包括比基准有所改善但仍超过预算的情况。获选后也要看这里。 |
| `pairBudget` | 按每个轮次核对两侧焊盘数相同且各至少有两个焊盘的差分对。每轮都在预算内为 `within`，有超限为 `over`，`overSeeds` 列出所有超限轮次。`checkedPairs` 和 `observedOnly` 是每轮参与筛选和仅供观察的对数。没有适用线对为 `not_applicable`，轮次不完整、失败或线对集合不一致为 `incomplete`。 |
| `qualityReview.withinPairBudget` | 同时通过相对比较、质量复核和全部轮次差分铜长差筛选的候选名称。仅包含至少有一对适用线对的布局。若相对胜者仍有超限，工具正文也会列出超限轮次。该字段不代表回流问题或其他电气风险已消除。 |

每轮复核都要求在 SES 中找到晶振网络及差分对各侧的非零长度铜线，差分网络只有一个焊盘时跳过该侧。若导出省略了受保护的预布线，工具会标记证据不完整，不会把缺失的走线按零长度计入改善。

默认去耦距离为 120 mil，大容量电容使用四倍限值，晶振为 250 mil。不同参考层属于同一网络时检查附近的回流过孔，属于不同网络时检查跨接两参考网络的电容。缺少参考平面时应先看 `planes`、`notes` 和 `noRefCriticalMm`。没有检查点时，单独的 0 条提示没有判定价值。

验证时用位号更新 DSN 实例的坐标和角度，保留共享封装定义、底面镜像和原点偏移。移动后的焊盘需与 `board.json` 匹配，容差为 0.25 mil。每轮读取布线器完成状态、违规数、连通性和最终 SES。内核超时后写出的结果不能获胜。启用质量复核时，还会核对布线进程实际收到的板、原理图、板级配置和 DSN，并检查移动清单与实际坐标、角度以及每轮送入布线器的 DSN 焊盘是否一致。直接开启 `qualityReview` 需要完整原理图和板级配置，可以省略旧走线。

## 根据上一轮布线微调回流

当多个种子都在同一颗电容附近出现回流提示时，可以使用上次布线输出目录名再次分析。保留原来的 `lock` 和移动预算。以下调用会重读本地布线证据。

```js
pcb_flow_analyze({
  workDir, refresh: false, whatif: false,
  qualityPlan: {
    returnFeedbackRun: routingRun, maxMoves: 50, lock: ["J1", "U1", "SW1"],
    repackNeighbors: true, compact: true
  }
})
```

- `returnFeedbackRun` 使用至少两轮布线后通过复核的胜者作为 `start`。工具会重新检查快照、布线器状态、文件校验值和移动坐标。它只读已有快照，不与 `startMoves` 或 `refresh: true` 同用。原 PCB 仍是后续验证的基准。
- 对距离覆盖范围不超过 32 mil 且至少两轮有机会覆盖的电容，尝试在一个轴向平移。最多检查 8 颗，单颗移动不超过 32 mil，供电距离仍须满足原引脚限值，增量不超过 20 mil。保留已经覆盖的换层点。启用 `repackNeighbors` 时允许同步小幅平移相邻未受保护的两脚贴片电阻，所有移动均计入 `maxMoves`。
- `returnFeedback` 列出来源、原检查点数和缺失数、调整详情以及沿用上轮过孔位置的估算值 `projectedMissingAtPriorVias`。候选里的 `projectedMissingAtOriginalVias` 仍按最初快照计算。需要回流过孔的位置不会通过电容移动抵消。
- 如果生成了 `returnFit`，使用本次新的 `qualityPlan.run` 验证该变体。再次布线会改变过孔位置。请在相同规则和种子下比较 `start` 与 `returnFit` 的实测值，不能把投影直接当作布线改善。

## 保留已验证的平面差分走线

同一布局重复布线时，如果少数轮次中接口线对绕行，可以保留其中一轮已满足预算的走线，再让布线器处理其余网络。先完成上面的自由布线验证，再复用同一 `analysisRun` 和变体名。下面的网络名仅为示例，使用实际 `pairCopper` 中的 `p` 值。

```js
pcb_flow_verify_moves({
  workDir,
  fromPlan: { run: analysisRun, variants: ["clearance"] },
  retainPairs: { run: routingRun, positiveNets: ["DATA_P", "DATA_P_CON"] },
  seeds: 5, jobs: 2, seedTimeoutSec: 600, timeoutSec: 4800
})
```

- `retainPairs` 仅用于 `fromPlan` 离线验证。来源须为同一工作目录内的原始验证，至少两个种子，基准和所有选中布局都要有完整的布线记录及校验值。已有 `prewires` 的板或上轮已经保留差分走线的结果不能作为来源。
- 基准和候选按相同规则各选一轮。所有请求的线对都必须在同一轮内满足各自预算，每一对的两条网络在同一外层、无过孔、焊盘数相同且每侧至少两个。先选这些网络合计铜长最短的一轮，再按最大总长差和种子序号排序。禁止跨轮拼线。
- 每次注入前校验准备后的 DSN 与来源逐字节一致。仅在本轮的布线输入里保护所选铜线，保持原板、板级配置和源 SES 不变。该组结果单独复核，不写入普通布局的搜索历史。
- 工具摘要中每行的 `retainedPairs` 给出来源编号、所选种子、各网铜长及 `matchedSeeds`。逐轮检查输出 SES 的层、宽度、过孔和中心线，允许等价拆段、合段或反向。中心线容差为 0.002 mil，单网总长误差不超过 0.002 mm。任一轮缺线或铜线改变都会阻止该布局通过。完整文件另存 `sourceHashes` 和逐轮 `retainedPairsMatch`。
- 这项复测检验保留关键线以后其余网络的可布通性。单独报告原始自由布线的超限轮次。测量平面总长差无法确认走线耦合、阻抗及端到端时延，仍需在设计副本中复核。

## 重读已有结果

```js
pcb_flow_verify_moves({ workDir, reviewRun: routingRun })
```

`routingRun` 是 `work/optimize/` 下的目录名。此调用重算 `quality-review.json` 和 `reviewed-summary.md`，保留原始 `optimize.json`、布线日志和 SES。新任务会对布线日志、DSN 和 SES 记录校验值。移动过器件的历史记录需要有 `placement-check.json`。缺少它时应重新运行验证。复核后优先看 `winner` 和 `verified_moves.json`。原始 `best_moves.json` 只体现布线评分阶段的结论。

若重新复核失败或没有胜者，对应的旧 `verified_moves*.json` 会被置为 `null`，以防误用。原始布线记录仍可用于排查。

通过离线复核后，还需在设计副本上检查实际铺铜、板框、连通性、编辑器 DRC、器件装配间距和关键网络的电气表现。回流判断使用几何启发式，不能替代实物测试。
