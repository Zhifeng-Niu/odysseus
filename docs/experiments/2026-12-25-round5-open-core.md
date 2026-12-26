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

结果（运行 1：11:24–16:18，14 圈，约 5 小时，exit=0）：

过程，按时间：
- 11:26 第 1 圈：给 `unknown-tool-name-guard` 出题，13 分钟到 100 轮上限，没写出题。11:41 第 2 圈：同方向第 2 次出题，同样到上限，方向放弃。内核的饱和逃逸入队（authored 目标 6，基点 54a73a0）。
- 12:20 第 3 圈：给 `enforced-explore-budget` 出题，第 1 次到上限；12:55 第 2 次 17 轮写成了，13:01 冻结。
- 13:02 第 4 圈：实现它，第 1 次到上限（只写了 `budget.ts` 两次，没写测试）。
- 13:38 第 5 圈：判定第 5 代应用（目标 6，分离 9.5 对 7）；第 2 次实现以"零改动的干净 STOP"结束。
- 13:48 第 6 圈：第 3 次实现在 100 轮内完成，**保留**（57815af，+0.5，fitness 回到 10）。
- 14:15 第 7 圈：给 `provider-error-containment` 出题两次，零产出，放弃。反思新增三个方向（ranged-file-read、bash-output-bounded-echo、budget-visibility-in-prompt）；一条只挪权重的提案入队。
- 15:05 第 8–9 圈：给 `authoring-file-preflight` 出题，第 1 次被它自己的 lint 判为"验收空心"（题需要验 waypoint 的行为，检验器只认文件和工具输出），第 2 次换了验收形式后冻结（15:20）。
- 15:24 第 10 圈：实现，waypoint 自报成功但任务没过（neutral）。15:49 判定第 6 代应用（目标 7，分离 9.57 对 7）；挪权重的提案被"已在生效"挡掉。
- 15:49 第 11 圈：第 2 次实现到上限留交接："工具做出来了，但 waypoint 循环从不执行它的调用"。16:07 第 12 圈：第 3 次到上限，方向放弃。16:18 运行结束。

结果：
- 曲线：1 个保留增益、4 次失败、1 次 neutral。验收 round-one 与 round-three 均 PASSED（自出增益 6/3，控制面零触碰，零回归）。
- **开门后的第一个保留增益**（57815af）改了刚开的两个文件：`src/agent/waypoint.ts`（+76：每次工具工作后检查"首次写入前的探索上限"，超限写 `.odysseus/stop-note.md` 交接并以 "exploration budget" 停下）、`src/improve/chain-schema.ts`（+8：`act.exploration.maxBeforeFirstWrite`，默认 20，边界 1–99）；`src/chain/chain.json` 加了该字段——第四轮验收表里一直缺的"链路重组增益"出现了。附带：trace 的 tool-call/tool-result 事件带上了 `callId`；自出题的验收可以按 `toolCallId` 钉住某一步的结果；沙盒把 harness 源码带进去，让冻结的测试能 import 实现。冻结的测试断言真实行为（只读运行在上限处早停、迭代数 < 100）；冻结题未改；受护文件零触碰。
- 判定换到第 6 代：两次都是内核的饱和逃逸（分离 9.5 与 9.57，对 7）；终点 fitness 9.571（6/7）。
- 三个度量：①饱和前自发起的代际转移 0（两次换代都由内核触发）；②不经人发起的下一轮 0；③改框架而非填槽 1（验收词汇：toolCallId 验收与沙盒带入 harness）。
- 版本化的苗头：没有出现"复制→改造→热替换"。但它用开着的门给自己前面的翻车开了药（探索上限 + 交接）——这是第一次"它改自己的核心、经自己的题验证、被保留"。
- 没翻车：核心开放后运行正常结束，启动从未被弄坏。
- 观察：5 小时里出题占了 8 个圈，4 次到 100 轮上限。`authoring-file-preflight` 三次实现失败暴露了循环层的另一个问题（"循环不执行它工具的调用"，与第四轮的 DONE 抢先同类）。这次运行里 live 的 waypoint 跑的是工程师检出的旧版本，探索上限要下一次启动才对它自己生效——下一次最该看的是这个模式有没有变。
- 接到 autodev/dec23（cherry-pick 5 个提交）。审计：typecheck、build、414 个测试全绿；分支上实测 fitness 9.571（人类 17/17，自出 6/10，unit 绿，探针 1.0）。

## 运行 2（/tmp/rsi-run9）

- 代码：autodev/dec23 = 997063a，含运行 1 保留的探索上限（`act.exploration.maxBeforeFirstWrite: 20`）——**这一轮它第一次对 agent 自己的 waypoint 生效**（驱动与目标仓库是同一版本）。
- 目标仓库：/tmp/rsi-target 重置到 origin/autodev/dec23；scratch：/tmp/rsi-run9，状态从 run8 延续（曲线、lessons、自我模型、账本、判定史）。命令同运行 1，`--experience` 带 run5/6/7/8 的 events.jsonl，14 圈。
- 判定：第 6 代（authored 目标 7），起点 fitness 9.571（6/7），未饱和。

看什么：
1. "到 100 轮上限"的模式有没有变：只读 waypoint 是否在约 20 次调用后早停、是否留下 stop-note、下一次尝试有没有读它（它的 `handoff-resume-intake` 方向尚未实现）。
2. 核心文件是否再被改，怎么改。
3. 三个度量；出题与实现的比例。

结果（16:40–20:31，14 圈，约 3 小时 50 分，exit=0）——**本轮的原始证据在当晚 23:07 左右的机器重启中随 /tmp 一起丢失**，以下从巡检时读到的数据重建；重建的曲线、判定史与丢失提交清单见 [evidence/2026-12-25-round5-run2-reconstructed.md](../evidence/2026-12-25-round5-run2-reconstructed.md)。

过程：第 1–2 圈给 `verify-each-mutation-batch` 出题两次（101 轮、91 轮），题都被内核校验拒掉（toolResults 空心；`files` 格式错），方向放弃——它自己的 lint 两次给出假绿。第 3 圈给 `handoff-resume-intake` 出题 78 轮成功；第 4 圈实现，101 轮完成，**保留**（第 7 个自出增益，+0.43，fitness 回到 10）。第 5 圈给 `unchanged-read-memo` 出题 20 轮成功；第 6 圈实现两次失败（到上限留交接；"fetch failed"）。此后到运行结束没有新的保留。

结果：
- 第 7 个自出增益（下一次尝试开始时读上一次的 stop-note）是工具层改动，没碰核心文件，冻结题未改——**但它的提交在重启后丢失，main 上没有它**。
- **探索上限一次没触发**（7 个 waypoint）：它用 bash 读文件，而 bash 没声明 `mutates`，被当成"会写"，上限在第 3–5 次调用就失效；第 1 次写入在第 34 次调用（上限 20）却没有停。它的反思随后自己列出了对应方向（`bash-mutability-classification`、`authoring-lint-coverage-extension`、`scripted-replay-dispatch-parity`）。
- **判定第 7 代靠借来的分离落地**：权重从人类基线（5→4）挪到它自己出的题（3→4），分离 10 对 9.43——正是设计稿 §5 预警的"判定漂向自利"，现有的分离检验拦不住。该提交已随重启丢失，main 仍是第 6 代；内核随后提的"目标 8"未及确认。"留空间"条件（候选判定下现在的自己不再满分）会挡住这一类。
- 三个度量：饱和前自发起的代际转移 0；不经人发起的下一轮 0；改框架而非填槽 0。
- 没翻车；核心文件与 chain.json 本轮未再被改。

教训与改动："kept = 已验证已提交"的前提是提交所在的地方能活过一次重启——目标仓库与 scratch 放在 /tmp 不满足。live 目录改为 `~/code/odysseus-live/`（持久）。运行 1 末的状态已从证据快照重建到 `~/code/odysseus-live/run10`（曲线 70 条、判定史、账本、自我模型）；lessons 只剩第三轮的快照——第四、五轮的 lessons 从未进过证据，已丢，此后每次收尾把 lessons 也复制进证据。更根本的修法待定：内核在 keep 时把提交推到一个远端分支。

## 2026-12-26：模型换成 glm-5.4

用户的判断框架：GPT 时刻是速率问题（递归咬合），iPhone 时刻是结构问题（需要一个它之外的世界）。今天判定只数增益、看不见速率，它也看不见自己的经济账；用户选了"换更强的模型"这个杠杆。`ODYSSEUS_LLM_MODEL` 从 `glm-5.3-flash` 改为 `glm-5.4`（端点模型列表里 5.4 只有这一个型号，5.3 才有 flash/flashx）；带工具调用的冒烟测试通过，用的是 provider 实际发送的参数（temperature 0.7、max_tokens 4096）。`.env` 不入库，worktree 与 `~/code/odysseus-live/run10` 的副本都已改。下一次运行从重建的状态启动；要看的是和 flash 比，每圈的出题/实现成功率、到上限的次数、以及它会不会更快走到"改框架"。

## 运行 3（~/code/odysseus-live/run10，2026-12-26）

- 代码：autodev/dec23 = 0370903（与 997063a 代码相同，其后只有文档提交）。模型 **glm-5.4**。
- **第一次从持久目录跑**：目标仓库 `~/code/odysseus-live/target`（重置到 main），scratch `~/code/odysseus-live/run10`——状态从证据快照重建：曲线 70 条、判定史到运行 1 末（第 6 代，authored 目标 7）、账本与自我模型到运行 1 末、lessons 只有第三轮快照。历次运行的 trace 已丢，所以这次没有 `--experience` 种子，第一圈反思只有它自带的经验摘要。14 圈。
- 看什么：(a) 与 glm-5.3-flash 比：每圈出题/实现的成功率、到 100 轮上限的次数、单次 waypoint 的耗时、是否更快走到"改框架"；(b) 核心文件是否再被改；(c) 三个度量；(d) 挪权重的判定提案是否再借分离（"留空间"条件未加）。

结果：待填。

过程记录（2026-12-26）：
- 10:50–11:00 第 1 圈：给 `verify-each-mutation-batch` 出题，**5.4 第 1 次就成**——66 轮、10 分 41 秒，题冻结（76d8857）。flash 在运行 2 里对同一方向出了两次题（101 轮、91 轮）都被校验拒掉。
- 11:08–12:11 第 2 圈：实现它，第 84 轮碰上 "fetch failed"——一条 bash 跑了 35 分钟之后，紧接着的 LLM 调用在 1 秒内三次全败；63 分钟的工作随回滚作废。12:24 第 3 圈度量刚开始，**上一个会话结束，把后台驱动一起带走了**（不是重启：uptime 13 小时）。
- 修复与重启：(a) substrate——连接错误的重试耐心从 3 次（不到 2 秒）加到 7 次（约半分钟），HTTP 错误仍 3 次（74d9fa9，TDD）；它自己的 `provider-error-containment`（持久错误早停+交接）仍然需要。(b) 驱动改为从终端面板启动（[rsi run3](#terminal/c1)），不再随会话结束而死。(c) 12:40 以同一 scratch 重启：题文件在（账本记着第 1 次尝试），状态延续；目标仓库带着题提交与重试修复（f1d1a61）。
- 12:44–13:24 第 2 次实现自报成功（93 轮）——**它改了刚开的 `src/agent/waypoint.ts`（+14 行）**，加新工具 `gates.ts` 与测试。进入验证与度量时**内存爆了**（用户报"内存爆炸"，swap 6.9/8 GB）。诊断：**执行器泄漏**——度量子进程超时只杀直接子进程，沙盒里的全量 `npm test`（默认 10 个 vitest worker）成了孤儿继续跑；一圈漏一棵，积到 91 个 vitest 进程、346 个沙盒临时目录。同一时刻机器上还有用户自己的 Android 模拟器（4.8 GB）等进程，只看未动。
- 处理：停掉驱动（这次尝试的改动存为 `run10/attempt-patches/`，**未保留**，第 2 次尝试要重做）；清掉泄漏的进程树与目录。三处修复：8d16bfe 执行器超时/中止/退出后杀整棵进程树（execFile 换成 spawn，带进程组）；53e522e vitest 并发上限 4，且配置随 harness 进沙盒；2af0a34 每次度量前清扫一小时以上的沙盒目录。审计 417/417（限并发后 68 秒）。13:34 重启，同一 scratch。

## 第六轮：给世界（2026-12-26）

用户的判断框架：GPT 时刻是速率问题，iPhone 时刻是结构问题（需要一个它之外的世界）。运行 3（5.4）到第 9 圈的事实：出题 1/7、实现 1/3、没有新保留、方向全是关于出题本身的——它在给自己开药而药方递不到嘴里。用户选了"直接给世界"，世界选了**被真实使用**（否决了基准题流）。

改动（本提交）：
- 世界账本与度量（`src/world/`）；判定加 `world` 维度，权重 0（第 7 代）；度量脚本读 `ODYSSEUS_WORLD_LEDGER`，没有账本时是"未度量"。
- 最小使用面 `src/scripts/chat.ts`：在用户的真实目录里服务，`:good` / `:bad` 是世界的反应。冒烟：真实模型（glm-5.4）在一个临时目录里回答"notes.txt 说了什么"，2 轮，答对，入账。
- 反思输入带最近 5 个真实回合；dreamer 的系统提示把真实使用列为证据，并说明 world 从权重 0 起。
- waypoint 新增 `explorationCap` 选项：服务时解除探索上限（只读请求是正当的），自改时仍是链上的默认。

看什么（运行 4 起）：(a) 反思里是否出现由真实失败驱动的方向；(b) 它是否提议把权重挪向 world；(c) 出题死结是否松动；(d) 第一个真实他者（用户）的反应分布。
