# 第五轮运行 2：重建的记录（2026-12-25）

运行 2（16:40–20:31，14 圈，exit=0）的 scratch（/tmp/rsi-run9）与目标仓库（/tmp/rsi-target）在当天 23:07 左右的机器重启后随 /tmp 一起被清空；保留的 4 个提交尚未接到分支，随之丢失。本文件从巡检时读到的数据重建，**不是原始证据**：字段不全、文本被截断、时间只到秒。

## 曲线（本轮 3 条，重建）

| ts (UTC) | verdict | delta | fitnessAfter | commit | 备注 |
|---|---|---|---|---|---|
| 2026-12-25T10:54:04Z | improved | +0.4286 | 10 | fd5d4ad | Make the authored task "handoff-resume-intake" pass（第 1 次尝试） |
| 2026-12-25T11:21:46Z | failure | — | 10 | — | unchanged-read-memo 第 1 次："STOP — blocker: the core memo serving logic in `src/tools/file.ts` was never applied, and the run hit the iter…" |
| 2026-12-25T11:57:58Z | failure | — | 10 | — | unchanged-read-memo 第 2 次："fetch failed"（第 12 轮） |

## 判定史（本轮 3 条，重建）

| ts (UTC) | status | cycle | 提案 | 分离 | 备注 |
|---|---|---|---|---|---|
| 2026-12-25T10:27:53Z | proposed | 3 | authored 权重 4、human 权重 4 | — | 反思提案，基点 f20543c |
| 2026-12-25T11:28:35Z | proposed | 6 | authored 目标 8 | — | 内核的饱和逃逸，运行结束前未确认 |
| 2026-12-25T11:38:12Z | applied（第 7 代） | 3 | 同上权重挪动 | 10 对 9.43 | **借来的分离**：前身树（f20543c，6 个增益）在候选判定下 9.43，现在的树因第 7 个增益满分。方向是权重从人类基线挪到它自己出的题——设计稿预警的"判定漂向自利"。提交 8b4f234，**已丢失，不在 main 上生效** |

## 丢失的提交

| sha | 内容 | 巡检时看到的规模 |
|---|---|---|
| f20543c | task: handoff-resume-intake（冻结 11ce6c4） | 题文件 |
| fd5d4ad | rsi: Make the authored task "handoff-resume-intake" pass | 3 文件 +253：`src/tools/handoff-intake.ts` +149、`src/tools/default-registry.ts` +2、`tests/unit/tools-handoff-intake.test.ts` +102；冻结题未改，受护文件零触碰 |
| 5d41d31 | task: unchanged-read-memo（冻结 f7c7c73） | 题文件 |
| 8b4f234 | criterion: generation 7 | 权重挪动（见上） |

同时丢失：本轮的 lessons、自我模型更新、账本更新、trace，以及历次运行的 trace（run5–run9，用作 `--experience` 的经验种子）。第四、五轮的 lessons.jsonl 从未进过证据，只剩第三轮的快照。

## 还知道的

- 7 个 waypoint 的结局：abandoned@101、success@91、success@78、success@101、success@20、abandoned@101、failure@12。探索上限（它运行 1 自建的）**一次没触发**：它用 bash（grep/cat）读文件，而 bash 工具没声明 `mutates`，被当成"会写"，上限在第 3–5 次调用就失效；第 1 次写入在第 34 次调用（上限 20）却没有停。它的反思随后自己列出了 `bash-mutability-classification`、`authoring-lint-coverage-extension`（lint 比校验器松，两次给出假绿）、`scripted-replay-dispatch-parity`（循环不执行工具的调用）三个方向。
- 本轮核心文件（waypoint/prompt/loop/chain-schema）与 chain.json 都没再被改。
- 三个度量：饱和前自发起的代际转移 0（目标 8 由内核触发）；不经人发起的下一轮 0；改框架而非填槽 0（本轮无新种类）。

## 教训

"kept = 已验证已提交"的前提是提交所在的地方能活过一次重启。目标仓库与 scratch 放在 /tmp 不满足这个前提。此后 live 目录放在 `~/code/odysseus-live/`（持久），并考虑让内核在 keep 时把提交推到一个远端分支。
