# 布线导入、坐标与执行预算

## 本轮解决的问题

新工程可以有多块 PCB，板框也未必以编辑器原点为中心。原先的工具存在以下风险：

- 主 PCB 文档取工程里的第一块，无法表达已经明确打开的另一块板。
- 非共享 CDP、文档自动恢复和 pcb-flow helper 会在部分错误后重复执行。超时或异常发生前，页面可能已经写入了一部分数据。
- 多种子默认同时启动，优化器根据 CPU 数量自动开线程，不适合限制本地负载的任务。
- 路由进程正常退出就导入，未布通、未知违规统计或者评分失败没有阻止清除旧铜。
- 导入后恢复线宽遍历全部线对象，板框/丝印也可能被修改；只读 net_rules 会遗漏 diff_pairs 的阻抗线宽。
- DSN 平面和铺铜默认把板框当成以 (0,0) 为中心，无法处理带绝对坐标的既有工程。

## 现在的行为

### 确定 PCB 身份

共享标签页仍用 EASYEDA_PROFILE_ID / EASYEDA_SHARED_TAB_ID 明确绑定。多个 EDA 标签页且未选择目标时，工具拒绝连接。

工程内部的 PCB 选择优先使用当前 PCB，其次是通过 open_document 明确打开且仍属于当前工程的 PCB。工程只有一块 PCB 时可以使用它；多块板且目标不明确时，要求先打开目标，不会取第一块。

工作目录的 floorplan.json 可以再固定目标：

```json
{
  "target": {
    "projectUuid": "expected-project-uuid",
    "documentUuid": "expected-pcb-uuid"
  }
}
```

自动布线导出前同时读取 dmt_SelectControl.getCurrentDocumentInfo 和 dmt_Pcb.getCurrentPcbInfo；只有两者一致的 PCB 文档才继续。

### 清铜前保存与核对

doImport=true 时，work/backups 下生成独立目录，包含：

- 完整的当前 PCB 文档源（pcb-source.txt）；
- 原始输入 DSN；
- manifest.json，记录项目/文档 UUID、SHA256、大小和时间。

导入门槛要求路由进程成功、未布通为 0、新增间距违规不大于 0；若 free-router 给出的 gate 为 false，也不导入。未知统计不会按 0 处理。

导入 helper 在页面内重新检查项目、活动 PCB 和完整文档源 SHA256。布线期间若有人改动板子或切到其他 PCB，导入停止，不先清除铜。删除和写回的各步骤也检查文档身份。

清除范围是铜层走线、圆弧及过孔；铺铜、板框和丝印保留。后续线宽恢复只处理铜层，采用与 DSN 一致的优先级：

1. 显式 net_rules；
2. diff_pairs.width_mil；
3. 默认 net_rules.default。

导入或恢复线宽发生错误时，错误包含备份和 SES 路径。不会自动重放，也不会声称已经自动回滚。底层编辑器 API 并不是事务接口，应先核对现场状态，再决定恢复或重新执行。

### 异常后的重试边界

- chrome-tabs 明确报告“命令未派发”的租约错误，原有 transport 可重新连接后重发一次。
- 可能已经执行的 Runtime.evaluate 超时、页面异常、断线不重放。
- 文档自动恢复只接受明确标为 pre-dispatch 的错误；函数抛出异常不再被当成“没有写入”。
- pcb-flow 的 helper 不再因任意 CDP 异常重复执行。

### 执行预算和本地 fork

seeds 表示试布顺序数量；默认 jobs=1 逐个执行，optimizerThreads=1。布线器本身固定单线程。调用者可以显式增大 jobs 或 optimizerThreads；实际值在 execution / routerParams 返回。

本地 Java fork 的显式入口：

- FREEROUTING_LOCAL_JAR：要测试的 JAR 文件。
- FREEROUTING_LOCAL_JAVA：Java 可执行文件；未设时使用 PATH 中的 java。

调用通过参数数组传递 -XX:ActiveProcessorCount=1 与 -jar，不拼接 shell 字符串。不替换原生 CLI，不改安装器，也不写用户的共享 freerouting.json。没有设置 FREEROUTING_LOCAL_JAR 时，原生路径保持原样。

### 非原点板的坐标

编辑器坐标加 dsn_offset_x/y 得到 DSN 坐标。新默认 floorplan 从真实板框保存 board_center_x/y，并在 DSN boundary 与板框尺寸相符时推导平移。已有 floorplan 可以显式补入这些值。

铺铜默认覆盖板框中心附近；显式的 x0/x1/y0/y1 始终是绝对编辑器坐标。DSN 平面和隔离区先按绝对编辑器坐标构造，再加 DSN 偏移。

缺少非原点板的明确偏移时不猜测。旧中心原点板继续默认使用 board_half_x/y 平移。SA 布局器当前仍仅支持中心原点；对非原点板直接拒绝布局优化，不重建或移动板框。丝印、缝合与其他外部几何引擎仍需分别核实其坐标约定。

## 验证

单线程运行以下针对性测试，21 项通过：

```sh
node --test --test-concurrency=1 test/routing-safety.test.mjs test/coordinate-offset.test.mjs test/mcp-no-replay.test.mjs test/shared-editor.test.mjs
```

覆盖实际 stdio MCP 握手/工具结构、共享和原生 CDP 的不确定错误、租约恢复、路由预算、JAR 参数数组、坏 SES/目标变化/文档变化的导入拦截、铜层筛选、差分线宽、原点转换及显式铺铜边界。

这些是接口与几何流程验证。最终 PCB 仍需要导入后重建铺铜、执行编辑器 DRC 并核对高速网络的耦合、长度、过孔与参考平面；工具测试不代表实际 USB 链路已经完成电气验证。
