# LCSC 订单库存：浏览器采集与完整快照导入

本模块把个人立创商城订单汇总为按 LCSC 料号和发货订单组织的库存索引。库存数量沿用订单累计模型，不包含用户取料消耗；新快照保留原始订单归档与每件器件的订单来源。

## 两层入口

- **受限浏览器 collector**：`capture_from_chrome.mjs` 使用用户明确共享、已登录的商城标签页，只读查询固定订单列表接口。登录态由浏览器的 `credentials: "include"` 使用，不读取或导出 Cookie、localStorage、授权请求头，也不保存登录凭据。
- **纯数据 MCP 导入**：`inventory_import_snapshot` 校验 collector 生成的完整快照，默认只验证。显式 `mode: "publish"` 才发布到配置的 `LCSC_INVENTORY` 及同目录的配套文件。

collector 先作为可复用脚本提供。真实商城页面的登录与 CORS 兼容性需要实测；模拟测试通过不等于已完成线上验收。是否再提供一体化 `inventory_refresh_from_chrome` MCP 入口，应在这项实测后决定。无需让 agent 每次重新编写分页循环。

## 采集流程

使用 chrome-tabs 中明确指定的 profile ID 与 tab ID。collector 只接受这些 HTTPS 页面来源：

- `member.szlcsc.com`
- `order.szlcsc.com`
- `www.szlcsc.com`
- `szlcsc.com`

唯一请求接口是现有同步器使用的：

`GET https://order-api.szlcsc.com/member/order/list?currentPage=N&pageSize=50`

对应响应须包含成功业务码、分页信息和内联订单 BOM。跨域请求须由正常的浏览器 CORS 策略允许；失败时报告错误，不改用导出 Cookie 或浏览器外的凭据重放。

先创建一个仓库外的私密采集目录，再执行：

```bash
node --v8-pool-size=1 inventory/capture_from_chrome.mjs \
  --bridge /absolute/path/to/chrome-tab-mcp/src/mcp.js \
  --profile-id SHARED_PROFILE_UUID \
  --tab-id SHARED_TAB_ID \
  --output /private/lcsc/captures/orders-20261210.json
```

`--bridge` 也可由 `EASYEDA_CHROME_TABS_MCP` 提供。输出文件必须是新文件，已有快照不会被覆盖。

collector 的边界：

- 明确绑定已有共享标签页，不自动选择第一个标签页、不创建新页、不导航、不触发订单操作。
- attach 时设 `network: false`，不录制请求头。只把白名单订单与 BOM 字段带回本机，不输出完整 API 响应。
- 在目标页设置焦点模拟，避免隐藏页回调节流；完成或失败后关闭焦点模拟并 detach。
- 每次 GET 使用 15 秒 AbortController；按页串行采集，默认最多 200 页、10 分钟。`--page-size` 范围 1–100，`--max-pages` 范围 1–200。
- 校验页码、页容量、总页数、总条数、每页条数、重复订单。采集完重新读取首页，必须和开始时一致。
- 只在采集完整后生成快照；过期登录、HTML 登录页、CORS 错误、空中间页、部分末页或数据漂移都不能成为可发布的库存。
- 通过 Pi 执行时由现有受管作业机制管理，并设置明确的作业时限。脚本不创建后台守护进程。

首页复核可以识别新增订单引起的分页位移；当前采集没有使用服务端快照令牌，因此不宣称具备服务端事务隔离。所有页面的计数及已知订单保留校验仍是发布条件。

## 验证与发布

先调用 MCP：

```json
{
  "name": "inventory_import_snapshot",
  "arguments": {
    "snapshotPath": "/private/lcsc/captures/orders-20261210.json"
  }
}
```

默认 `mode` 为 `validate`。它不连接浏览器、不读 Cookie，也不写库存数据，返回订单数、有效订单数、器件种类、总件数、`candidateInventorySha256` 及 `currentInventorySha256`。

发布时显式带上验证结果中的当前库存 SHA：

```json
{
  "name": "inventory_import_snapshot",
  "arguments": {
    "snapshotPath": "/private/lcsc/captures/orders-20261210.json",
    "mode": "publish",
    "expectedInventorySha256": "SHA_FROM_VALIDATION"
  }
}
```

首次创建且当前文件不存在时，校验值为 `absent`。MCP 发布要求显式设置 `LCSC_INVENTORY`，不会把演示样例当作用户库存覆盖。

没有 MCP 的场景可用同一纯数据实现：

```bash
python inventory/import_snapshot.py \
  --snapshot /private/lcsc/captures/orders-20261210.json \
  --inventory /private/lcsc/inventory.json \
  --mode validate
```

发布追加 `--mode publish --expected-sha256 SHA_FROM_VALIDATION`。

### 发布门槛

- 输入版本为 `lcsc-orders-from-chrome/v1`；来源只能是上述页面及固定 GET 接口。
- 捕获过程不得超过 30 分钟，完成时间不得超过 24 小时。
- 所有分页、首尾首页复核、订单唯一性、数量和描述字段均有效。
- 当前明确处理 `already_send` 和 `canceled` 两种状态：取消订单保留在原始归档，但不计入库存。新状态先报告 `UNRECOGNIZED_ORDER_STATUS`，避免把未知状态直接算作现货。
- `unreceivedOrders` 单独报告尚未确认到货的订单数量；数量仍是现有模块的订单累计口径。
- 每个旧的非取消订单都必须出现在新快照中。有现有库存却缺少旧订单归档时，返回 `HISTORY_BASELINE_REQUIRED`。
- `finalNumber: 0` 保持为零，不会回退到正的 `purchaseNumber`。
- 发布时再次检查库存 SHA，使用独占导入锁，避免两个发布同时覆盖。

### 输出和故障恢复

发布前先在同一目录的暂存文件夹生成全部数据，并在 `inventory-backups/<时间与随机后缀>/` 保存旧文件：

- `orders_raw.json`
- `boxes.json`
- `inventory.html`
- `LCSC_INVENTORY` 指定的 JSON 文件

每个文件通过同文件系统替换发布；库存 JSON 在配套数据之后提交，最后写入 `inventory-refresh.json`，记录来源、快照 SHA、文件 SHA、数量与备份位置。原始登录响应、Cookie 文件和请求头不在备份或清单中。

可捕获的发布失败会根据实际文件哈希回滚；即使一次替换已经生效后才抛错，也会核对后恢复。发现文件被其他写入者改变时不覆盖该变化，报告需要核对的失败。多文件替换并非文件系统级整体事务；进程被强制杀死或断电时，应根据导入锁、备份和清单先核对状态，不直接重跑发布。单个库存 JSON 始终通过替换发布。

## 旧静态 Cookie 同步器

`inventory_sync` / `sync_orders.py` 保留兼容。它们使用私密目录的静态 `cookies.json`；这条路径不会刷新浏览器登录态。

新的浏览器工作流不调用该路径，不复用已过期 Cookie。`--reprocess` 仍可离线重建旧 `orders_raw.json`：

```bash
python inventory/sync_orders.py --data-dir /private/lcsc --reprocess
```

`LCSC_INVENTORY` 决定 MCP 实际读取的库存文件；`LCSC_SYNC_SCRIPT` 只影响旧同步器。新导入器以 `LCSC_INVENTORY` 的父目录组织配套输出和备份。

个人库存、订单、浏览器快照和备份应放在仓库外的私密目录。仓库仅包含脱敏样例 `inventory.sample.json`。

## 定向测试

```bash
UV_THREADPOOL_SIZE=1 PYTHONDONTWRITEBYTECODE=1 \
  node --v8-pool-size=1 --test --test-concurrency=1 \
  test/inventory-browser.test.mjs test/inventory-snapshot.test.mjs
```

浏览器响应、chrome-tabs bridge 和库存目录均为模拟数据或临时目录。测试不连接真实浏览器、不读取登录凭据，也不修改用户库存。
