# 任务总体进度

| # | 任务 | 状态 |
|---|------|------|
| 01 | 项目脚手架（package.json / tsconfig / 目录结构） | done |
| 02 | JSONL 录制格式与请求哈希、SSE 解析核心 | done |
| 03 | 录制模式：反向代理服务器（含 SSE chunk 计时捕获） | done |
| 04 | 回放模式：假服务器（哈希匹配 / 序列模式 / 节奏控制 / 未命中策略） | done |
| 05 | CLI 入口与 README 用法说明 | done |
| 06 | 端到端验证（假上游录制 → 回放比对） | done |
| 07 | 真实 Agent 实测（pi + DeepSeek 上游） | done |
| 08 | 录制文件按序号命名（assets 目录、多会话录制/回放） | done |
| 09 | 复杂多工具 Agent 会话录制与 sequence 回放验证 | done |
| 10 | 录制文件命名改为序号+任务含义（--tag） | done |
| 11 | assets 进化为测试用例库（用例目录+README+夹具） | done |
| 12 | 构建总量 20 个测试用例并验证、提交推送 | done |
| 13 | 用虚拟 LLM（回放服务）测 pi 性能：7 用例 × 2 节奏 × 5 次 | done |
