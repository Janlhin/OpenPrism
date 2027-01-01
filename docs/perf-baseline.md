# 网关性能基线

`scripts/perf-baseline.py` 是**显式基准工具**，不进入 `pnpm test` / `python -m unittest`（遵守 `AGENTS.md` 铁律 5：确定性测试不含真实计时断言）。它用真实网关子进程测启动、热点只读路由与 1 万条事件聚合的内存峰值，并把实测值与阈值逐项对比；任一超阈即打印差值并以退出码 1 结束。

## 运行命令

在仓库根目录执行（仅需 Python 3.13 标准库，无第三方依赖）：

```bash
python scripts/perf-baseline.py
```

可选参数（调基线或复现用）：

```bash
python scripts/perf-baseline.py --events 10000 --iterations 5 \
  --startup-max-ms 5000 --route-max-ms 250 --peak-rss-max-mb 80
```

`--route-max-ms` 会覆盖下表所有路由阈值；不传则按各路由单独阈值判定。`--events`、`--iterations` 改变样本规模时应同步放宽阈值。

## 测量过程

1. 在临时目录初始化 `GatewayDB`，注册用户并一次性写入 `--events`（默认 10000）条 `kind='event'` 流水，时间戳覆盖最近约 2.8 小时。
2. 进程内启动只读缝 B 替身（仅返回权威日期 `STATUS`，不发真实外呼）。
3. 以独立子进程启动 `python -m gateway`：临时 `OP_DATA`、随机空闲 `OP_PORT`、`RTC_HTTP_URL` 指向替身、`OP_SCHEDULER_DISABLED=1` 消除后台 tick 噪声；从 `Popen` 到 `GET /api/health` 返回 `ok: true` 的耗时即启动耗时（就绪等待硬超时 15s）。
4. 登录取会话 cookie 后，对每条路由先预热一次，再采样 5 次；表中耗时为**中位数**，括号附最大值。`/api/analytics?range=30d` 额外校验 `overview.totalFlows >= events`，防止退化为空窗口导致测了个假路径。
5. 在全部请求结束后读取网关子进程的生命周期内存峰值：Windows 取 `GetProcessMemoryInfo.PeakWorkingSetSize`，Linux 取 `/proc/<pid>/status` 的 `VmHWM`。
6. 退出时终止子进程、关闭替身并清理临时目录；不触碰仓库 `data/` 或用户文件。

## 阈值与本地实测

本地环境：Windows / Python 3.13.14，连续 3 次运行均为退出码 0；下表为三次中位实测范围与生效阈值。

| 指标 | 阈值 | 本地实测 |
| --- | --- | --- |
| `startup:/api/health` | ≤ 5000 ms | 1084 ~ 1613 ms |
| `GET /api/health` 中位数 | ≤ 150 ms | 2.2 ~ 2.5 ms |
| `GET /api/auth/me` 中位数 | ≤ 250 ms | 39.0 ~ 39.3 ms |
| `GET /api/panels` 中位数 | ≤ 350 ms | 75.7 ~ 98.3 ms |
| `GET /api/tasks` 中位数 | ≤ 250 ms | 50.6 ~ 77.1 ms |
| `GET /api/conversations` 中位数 | ≤ 250 ms | 48.0 ~ 83.0 ms |
| `GET /api/analytics?range=30d` 中位数（1 万条事件） | ≤ 1200 ms | 676 ~ 740 ms |
| 网关进程内存峰值（1 万条事件） | ≤ 80 MB | 49.9 ~ 51.0 MB |

阈值留约 2~3 倍波动余量，同时低于「基线 + 500 ms」或「基线 + 每请求 1 MB × 36 次请求」的退化幅度。实测灵敏度：临时在 `get_tasks` 注入 `time.sleep(0.5)` 后，`/api/tasks` 报 `561.0ms > 250.0ms`、退出码 1；注入已还原。不同机器/容器的启动与内存基线可能不同，接入 CI 前应先在该环境跑 3 次并按实测校准阈值（用命令行参数覆盖，不改默认值）。

## CI 接入方式（本次不改 workflow）

本任务受 GitHub 凭据 scope 限制，未修改 `.github/workflows/`，也未把它挂进 `scripts/verify.ps1` 以避免默认验收入口变慢或变脆弱。后续接入建议：在独立 job 或现有 Python 门禁后追加一步 `python scripts/perf-baseline.py`，可先用 `continue-on-error: true` 收集若干次基线数据、按 CI 机器校准阈值后再转为阻断项。

仍未覆盖的项（属后续工作）：1 小时长稳 RSS 增长任务、`cargo build --release` / `clippy` 阻断、前端 `foldEvents` 2000 条与 200 条消息重渲染用例。
