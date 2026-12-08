# 用自己编译的 Freerouting（free-router 分支）

pcb-flow 默认用 Freerouting 2.6.0 官方发布的原生 CLI。free-router 维护了一个 Freerouting 分支（从 v2.6.0 拉出，只在本地），在布线后处理差分对：

- **等长**：在短的那条线上加 45° 蛇形线，直到长度差不超过目标。
- **拉近**：把两条线的平行段平移到对间距。

两项都只对 DSN 里声明过的差分对生效。没有声明时，分支的布线结果和官方 2.6.0 逐字节相同。

## 安装

1. 在分支仓库里编译（Windows，需要 Oracle GraalVM for JDK 25 和 Visual Studio C++ 生成工具）：

   ```bat
   set GRAALVM_HOME=C:\path\to\graalvm-jdk-25
   scripts\build\free-router-native-windows.cmd C:\path\to\out
   ```

   脚本按上游发布流程做 PGO（先编插桩版、跑一次训练、再编正式版），输出 `freerouting-cli.exe`，只需要这一个文件。

2. 装进 pcb-flow：

   ```sh
   node pcb-flow/install_router.mjs C:\path\to\out\freerouting-cli.exe   # 安装或替换
   node pcb-flow/install_router.mjs --status                            # 查看 pcb-flow 会用哪个
   node pcb-flow/install_router.mjs --remove                            # 换回官方发布版
   ```

   - 安装时会把 exe 复制到 `<routers 目录>/freerouting-local/`，并在 `local.json` 里记下版本和 SHA256。
   - 分支的版本显示为 `2.6.0-fr.1`。程序本身的版本号仍是 2.6.0，分支标记写在启动日志里（原因见下文）。
   - 选择顺序：环境变量 `FREEROUTING_CLI` 优先，然后是本地安装的版本，最后是官方发布版。
   - 布线器名字仍是 `freerouting`，所以多种子试布和 `FREEROUTING_DEFAULTS` 照常生效。

## 声明差分对

在 `floorplan.json` 的 `diff_pairs` 里写（`free-router rules gen` 会生成）：

```json
{ "p": "USB_DP", "n": "USB_DM", "speed": "hs", "width_mil": 11, "gap_mil": 6.3, "max_skew_mm": 1.0 }
```

`dsn_prep.py` 会在 DSN 的 `(network …)` 里写一条：

```
(pair USB_DP__USB_DM (nets "USB_DP" "USB_DM") (gap 6.3) (max_skew 39.37))
```

- 单位和 DSN 一致（立创 EDA 导出的是 mil）。
- 有 `gap` 时：对这对线做拉近。
- 有 `max_skew` 时：对这对线做等长。全速、慢速对（`"speed": "fs"` / `"slow"`）不写 `max_skew`。
- 官方 Freerouting 会跳过不认识的 `(pair …)` 段，布线结果和不写时一样，所以 `dsn_prep` 可以一直写。

## 不再依赖用户的 freerouting.json

每个 Freerouting 版本都会读 `%APPDATA%\freerouting\freerouting.json`，优先级比命令行低。如果启动的程序版本号和文件里记的不同，Freerouting 会重写这个文件，router 段被清空，之后本机所有 Freerouting 的布线结果都会变（例如扇出会被打开）。因此：

- pcb-flow 运行 Freerouting 时用自己的用户数据目录 `<routers 目录>/freerouting-userdata`。用环境变量 `FREEROUTING__USER_DATA_PATH` 可以改到别处。
- `FREEROUTING_DEFAULTS` 显式传 `fanout.enabled=false` 和 `max_threads=1`，和原来写在用户文件里的值一致，所以结果和以前相同。
- 分支不改版本号。
