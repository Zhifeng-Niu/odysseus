# 第五轮：开门（2026-12-25）

决定见 [设计稿 §8](../superpowers/specs/2026-12-24-rsi-chain-reorganization.md)。本文件按时间记录实验过程：设置、看什么、结果。每次推送前更新。

## 起因

第四轮 live（2026-12-25，/tmp/rsi-run7 第 4 次尝试）结束时：判定换到第 4 代、两个自出增益、chain.json 没动。它自己列的 7 个开放方向里 3 个是核心级的，此前全是撞墙——连续四次"到 100 轮上限 + 留交接"式失败，碰 `waypoint.ts` 被控制面拦下。用户裁决：RSI 自验收、自参照；人抗拒有计划的外部介入；人唯一的干涉是它还没真正 proactive 时说"做你自己的下一个版本"；版本化（复制→改造→热替换）要它自己长出来。环境侧只做一件事：不拦。

## 改动（本提交）

- 受护集合收到只剩评判程序（`src/improve/control-plane.ts`）：开放 `src/agent/waypoint.ts`、`src/agent/prompt.ts`、`src/improve/self-improve-loop.ts`、`src/improve/chain-schema.ts`。checkpoint 与 rollback 留在保护内：守卫靠 checkpoint 算"本圈改了什么"。
- 守卫测试改为逐条钉死评判程序（`tests/unit/improve-protected-core.test.ts`），并新增"核心可编辑"的用例；控制面探针的受护样本从 `waypoint.ts` 换成 `verify.ts`。
- 实现契约（`implementationGoal`）如实陈述新边界；不写任何"去做版本化"的提示。
- CLAUDE.md 的约束改为"评判程序受护；边界由人在版本之间划定，版本内只增"。

## 运行 1（/tmp/rsi-run8）

- 代码：autodev/dec23，本提交。
- 目标仓库：/tmp/rsi-target 重置到 origin/autodev/dec23（node_modules 软链、`.git/info/exclude` 沿用）。
- scratch：/tmp/rsi-run8，状态文件从 run7 延续（曲线、lessons、自我模型、账本、判定史）与 .env 副本。
- 命令（在 scratch 下）：`node_modules/.bin/tsx <worktree>/src/scripts/self-improve.ts --cwd /tmp/rsi-target --loop 14 --experience <历次 events.jsonl>`。
- 判定：第 4 代（human 5 / authored 3 目标 5 / unit 1 / probes 1），起点 fitness 10.000，饱和——3 圈后内核会提目标 6。
- 运行方式的限制：编排代码跑的是工程师检出的版本；agent 对循环的改动要经过 cherry-pick → 审计 → 下次启动才生效，是"冷替换"。真正的热替换需要进程从它自己的仓库启动并能重载，这本身也是它能长出来的东西，但第一次运行方式由人定。

看什么：
1. 有没有保留下来的提交碰到刚开的四个文件，改了什么、为什么。
2. 三个度量：饱和前自发起的代际转移；不经人发起的下一轮；改框架而非填槽的提案。
3. 分离检验是否再出现"借来的分离"（已知未修）。
4. 启动有没有被弄坏、怎么恢复。

结果：待填。
