# 系统架构与实现细节

## 1. 整体分层

1. **MCP 协议层（[`src/index.js`](../src/index.js)）**：
   - 基于 `@modelcontextprotocol/sdk` 实现 stdio JSON-RPC 服务端；
   - 提供 `withDocRetry` 文档上下文恢复（防止切换 Schematic / PCB 后错页报错）与 `edaModifyMerged` 读-合并-写保护（局部改参不丢失 LCSC 料号绑定）。
2. **双传输通道（`src/index.js` + [`src/shared-editor.mjs`](../src/shared-editor.mjs)）**：
   - **直连 CDP**：连入 Chrome `--remote-debugging-port=9222`；
   - **共享标签页**：设置 `EASYEDA_CHROME_TABS_MCP` 后通过 `chrome-tabs` MCP 客户端复用用户常规浏览器窗口里的 `pro.lceda.cn/editor` 标签页。
3. **立创订单与现货库存子系统（[`inventory/sync_orders.py`](../inventory/sync_orders.py)）**：
   - 调用立创 JSON 订单接口生成按料号聚合的 `inventory.json` 与按发货盒归纳的 `boxes.json`；
   - MCP 侧内置按文件 mtime 自动热加载缓存以及电阻/电容单位等价归一化检索。
4. **混合几何与布线引擎（[`pcb-flow/`](../pcb-flow/flow.mjs)）**：
   - 让大模型只写声明式 `floorplan.json` 约束，高密度坐标计算由 Python（支持隔离带与矩形板的模拟退火布局 `placer.py`、DSN 规则重写 `dsn_prep.py`、丝印避让 `silk_placer.py`）与 Freerouting 完成。回流过孔由 `stitch-*` 模块读取实际板框、全局焊盘、封装孔体和填充铜，生成带源/几何指纹的有界局部计划；应用使用公开 `eda.*` API、独立事务状态、原生 DRC 与仅自身 ID 的回滚。详见 [STITCHING.md](STITCHING.md)。
5. **布局-布线反馈回路（`pcb_flow_analyze` / `pcb_flow_apply_moves`）**：
   - `pcb_flow_analyze` 从编辑器快照 `board.json`、`tracks.json` 和 DSN，调用独立的 free-router 分析器，返回拥塞、飞线交叉、扇出带阻塞、退耦/晶振距离、差分对质量等问题。每条问题带区域、网络、责任器件和原因，附带在副本上验证过收益的移动建议，以及可写回 `floorplan.json` 的布局规则；
   - 传入 `moves` 时只离线试算，不写编辑器；传入 `compareTo: "previous"` 时附上与上一轮真实板状态的差异。agent 采纳建议后用 `pcb_flow_apply_moves` 写回，再重新布线、分析，循环迭代。
   - `pcb_flow_optimize` 无界面地搜索更好的布局：先在快速代理指标上做模拟退火（去耦、晶振、TVS、电感、差分串联元件不许离得更远，连接器、按键、LED 不动），再用全局布线粗筛，最后把原布局和前几名用 Freerouting 多种子实际布线比较，超过噪声阈值才算更好。返回总体最好和改动最少（默认不超过 8 个器件）两份移动清单，不写编辑器。
   - `pcb_flow_accept_rules` 把分析器提出的规则（按编号或类型）写进 `floorplan.json` 的 `constraints`。之后分析器会把违反它们的情况报成 `constraint` 问题、丢掉会违反它们的移动建议，优化器也不会让它们变差。`placer.py` 不读这些约束。
   - 优化和验证把移动数不多的候选的结论记到 `work/history.json`，下一轮 `pcb_flow_analyze` 不再推荐试过没用的移动。
   - `pcb_flow_verify_moves` 把给定的移动集合和原布局一起交给 Freerouting，按相同的种子逐轮比较。也可以用 `fromPlan` 复核 `pcb_flow_analyze` 生成的候选，或用 `reviewRun` 重读已完成的布线。
   - 离线候选共用 `placement_sites.py` 的焊盘选点和边界检查。`placement_clusters.py` 有界搜索拥挤的供电和晶振区域，尝试将移开的阻容件按信号关系放回。`placement_interfaces.py` 处理可明确识别的差分接口，`placement_spacing.py` 在保持电气距离约束的前提下调整器件间距。
   - `placement_runner.py` 在独立进程内适配 free-router 的布局导出和评分。共用封装时按位号改写 DSN 实例，检查移动后的焊盘。任何一轮未通过，相关布局就不能获胜。`layout_quality.py` 读取最终 SES，另行比较去耦、晶振、间距和换层回流。详见[布局与回流复核](LAYOUT_QUALITY.md)。
