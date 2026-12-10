# 13 用 llm-replay 虚拟 LLM 测 pi 性能

## 目标
- 把回放服务器当"虚拟 LLM"，让 pi 跑 7 个 agent 级用例（001 / 002 / 016-020），
  测 pi 自身的端到端耗时、自身开销（扣掉录制里的模型延迟）、稳定性（失败次数）
- 两种节奏各跑 5 次：`--pace instant`（纯 pi 开销 + 工具执行）、`--pace original`（再加录制里的模型流式延迟）
- 每次运行前把夹具恢复到录制时的初始状态，运行后按 README「预期结果」断言
- 零上游流量：`--on-miss 404`、不给 API key、不连 api.deepseek.com
- 产出 `scripts/bench-pi.mjs` + `perf/results/pi-bench-<时间戳>.{json,md}`

## 方法
- 单次运行：重置夹具 → 在 `assets/<用例>` 上起 `replay -m sequence --on-miss 404 --pace <模式>`（端口 8788）
  → 用**全新**的 pi 配置目录（内含指向 `http://127.0.0.1:8788/v1` 的 models.json，无历史会话）跑
  README 里的 pi 命令（`pi --print --model deepseek-chat --provider deepseek-local --tools ... -- <prompt>`）
  → 断言 → `taskkill /T /F` 结束自己起的服务器并确认端口释放
- 用例之间、运行之间全部串行；只 kill 自己 spawn 的 PID，不动别人开的 node/pi
- 指标：`wall`（pi spawn→退出）、`model_sim`（命中响应最后一个 chunk 的 t 之和）、
  `pi_overhead`（original: wall−model_sim；instant: wall）、`startup_to_first_request`、
  `request_gaps`（相邻请求到达间隔，≈ pi 解析+工具执行+下一轮组装）
- 进程管理沿用 `scripts/record-agent-cases.mjs` 的教训：异步 spawn、stdin ignore、不用 spawnSync
  （同进程服务器 + spawnSync 会阻塞事件循环让 pi 挂死）
- 020 是双会话用例：planner、executor 各跑一次 pi，sequence 依次吃掉 2 + 5 条录制
- 节奏校准：额外用纯 fetch 客户端量一次 original 回放的真实时长，扣掉 Windows 定时器粒度
  造成的膨胀，得到"校准后 pi 开销"

## 结果（2026-12-11）
- 基线：`npm run build` / `npm test`（11 通过）/ `node scripts/verify-cases.mjs`（20 用例 42 轮）全绿
- pi v1.7.0（录制时是 v1.5.2）、Node v24.16.0、i5-12400 12 核 / 47.8 GB / Windows 11 26300
- 7 用例 × 2 节奏 × 5 次 = 70 次运行，**失败 0**：命中轮数、pi 退出码、用例断言、端口释放全部符合预期
- instant 节奏 wall 中位数 619–1818ms；original 12 里的模型延迟占 wall 的 69%–74%
- 校准后 original 开销与 instant wall 相差 −121–48ms（两条独立路径互相印证）
- pi 启动到首个请求中位数 529ms，占 instant wall 的 29%–84%；逐轮周转（解析+工具+组装）
  instant 下合计 36–1161ms，bash 子进程（node 冷启动）是最大单项
- 计时离群点 1 个：001 original #5 启动阶段多花 1.6s（环境噪声，断言仍过，照实保留不重跑）
- 结果文件：`perf/results/pi-bench-20261211-0052.json` + `.md`
- 未做：内存峰值（Windows 上要轮询采样，会污染计时，按可选项跳过）

## 状态
done
