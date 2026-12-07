# 立创商城（LCSC）库存同步与现货选型模块

将个人立创商城历史订单同步为本地库存索引（按料号累计数量 + 按发货盒子 `SO` 单号归档），并通过 MCP 工具直接暴露给 AI Agent，实现**画板优先复用已有现货、装配按盒快速找件**。

> **隐私安全提示**：本仓库 `.gitignore` 已强制忽略所有个人账号与订单敏感文件（`cookies.json`、`orders_raw.json`、`inventory.json`、`boxes.json`、`inventory.html`）。开源仓库仅提供脱敏样例 [`inventory.sample.json`](./inventory.sample.json)。

## 使用步骤

1. 安装依赖：`pip install requests`
2. 在浏览器登录立创商城后，通过 Cookie 扩展导出 `.szlcsc.com` Cookie，保存到私密目录（推荐通过环境变量 `LCSC_DATA_DIR` 指定本仓库外的目录，或放在本目录并保持不提交至 Git）中的 `cookies.json`。
3. 运行同步脚本（或直接在 Agent 中调用 MCP 工具 `inventory_sync`）：

```bash
python inventory/sync_orders.py --data-dir /path/to/private/lcsc-data
```

4. 启动 MCP 服务时，若未设置 `LCSC_INVENTORY`，服务端按以下优先级加载库存：
   1. `process.env.LCSC_INVENTORY`
   2. `inventory/inventory.json`（若存在）
   3. `inventory/inventory.sample.json`（开箱即用脱敏演示库存）
