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
   - 让大模型只写声明式 `floorplan.json` 约束，高密度坐标计算由 Python（支持隔离带与矩形板的模拟退火布局 `placer.py`、DSN 规则重写 `dsn_prep.py`、合法过孔选点 `stitch.py`、丝印避让 `silk_placer.py`）与 Freerouting 完成，最后通过 `eda.*` API 一次性写回编辑器。
