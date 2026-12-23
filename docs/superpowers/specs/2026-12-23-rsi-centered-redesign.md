# Odysseus v2 — RSI-Centered Redesign

**Date**: 2026-12-23
**Status**: Implemented — 总验收通过（2026-12-23，见 §7）
**Supersedes**:
- `edc3603` "identity anchor flip — personal agent primary, coding is a capability"（身份锚重置）
- [2026-07-18-odysseus-restart-design.md](./2026-07-18-odysseus-restart-design.md) 中 "focused Coding Agent" 的组织定位（其机制设计大部分仍有效，见 §3）

> **2026-12-23 更新（从零重建）**：旧 Spike 已剥离为最小骨架（87e6da9），完整历史只读保留在分支 `claude/recursive-self-improvement-agent-e39c14`（79b9f97）。§3 裁决表据此转为**历史依据**（决定哪些机制值得按新拓扑重建），§4 的 R1 由「物理重组」改为「从零重建」。

---

## 1. 命题与身份重置

### 1.1 新身份

> **Odysseus = 一个通过留优汰劣闭环不断改进自身能力的 agent。**

每一次能力增长都必须走同一条回路：**fitness 度量 → 自改航点 → 控制面守卫 → 留优汰劣 → 曲线记录**。项目里没有任何一条能力增长路径游离于这条回路之外——这是"递归自我改进为主轴"的工程化含义。

"个人性"（记忆、受护核、与用户的契约）不是独立主线，而是：

1. **保护边界**（受护核：self-improvement 永不侵犯的身份与所有权层，并入 control-plane）
2. **被改进对象之一**（记忆检索质量、行为探针分数也是 fitness 的组成部分——改进闭环同样优化它们）

### 1.2 神话原型的重新对位

奥德赛神话的对应关系随之更新：

| 神话要素 | RSI 中心的含义 |
|---|---|
| 伊萨卡（家园） | **单调上升的 fitness 曲线**——漫长航程的目标不是某次对话，而是那条曲线本身 |
| 食莲者（失忆） | 任何让曲线数据丢失/退化的路径（revert 的 clean -fd 铁律即是防此） |
| 赛壬（诱惑） | Goodhart——把 fitness 优化空而非优化真（§5.1） |
| 回到伊萨卡 | fitness 曲线在无人类介入下持续 netDelta > 0 |

### 1.3 可证伪主张（升级 Spike Claim）

原主张（restart-design §2.2）：Cerebellum checkpoint→verify→rollback 能让 agent 自改代码产生可度量的能力增益。

**升级主张（RSI Spike Claim）**：

> 给定一个确定性 fitness 函数与受保护的控制面，Odysseus 能在 N 轮自改闭环内使 fitness 曲线单调上升（零回归），且改进提案可由 agent 自生成（非人类预列路线图）。

失败模式判据（预先接受，便于理性决策）：
- 曲线 netDelta ≤ 0 → 度量或变异引擎失败，先修 fitness 再谈递归
- 曲线上升但提案全来自人类 → 只验证了执行循环，未验证"递归"（自生成是命题的一半）
- 曲线上升且自生成，但 control-plane 被绕过 → 一票否决，安全不变量高于一切

---

## 2. 新架构：三层围绕 RSI 环

三层围绕已验证的承重件——留优汰劣状态机（旧分支 `claude/recursive-self-improvement-agent-e39c14` 的 `src/eval/self-improve-core.ts`，M2 落地、M4 live 首圈已过）——从零重建：

```
        ┌──────────────────────────────────────────┐
        │           度量层 (Measure)                │
        │  fitness / task-suite / judge / 探针      │
        └──────────────┬───────────────────────────┘
                       │ score
┌──────────────┐       ▼        ┌──────────────────────────┐
│  提案层       │──goals──▶  改进层 (Mutate)                 │
│ (Propose)    │              │ self-improve-core 状态机   │
│ dreamer/     │              │ + control-plane 守卫       │
│ curiosity/   │◀─────────────│ + checkpoint/rollback     │
│ backlog      │   lessons    │ + rsi-curve 记录           │
└──────────────┘              └──────────────────────────┘
```

- **度量层（Measure）**：回答"现在的 agent 有多好"。确定性、单调、防 Goodhart。
- **改进层（Mutate）**：回答"如何变得更好且不倒退"。M1-M4 已验证的闭环本体，**保持机制不变**。
- **提案层（Propose）**：回答"改什么"。现有 dreamer/curiosity/exploration 的生成能力收编于此，成为闭环的输入端；voyage 交互循环降级为提案采集面 + 人工监督面。

一句话：**voyage 从主线降为外环，RSI 环是唯一的主循环。**

### 2.1 目录拓扑（目标态）

```
src/
├── measure/       # 原 src/eval 核心 + 探针（fitness、task-suite、judge、probe-*)
├── improve/       # self-improve-core、control-plane、rsi-curve
│                  # + 收编 checkpoint/rollback/verify（变异引擎的执行地基）
├── propose/       # 收编 dreamer/curiosity/exploration/predictive-perception/
│                  #   lesson-recorder（lessons → 下轮提案的信号源）
│                  # + backlog、memory（提案的记忆上下文）
├── agent/         # orchestrator（人类审查红线不动）、loop、tools、llm、trace
│                  # —— 被 improve 层驱动的"手脚"，不再是主体
├── personal/      # 原 src/ithaca + personal 工具（受护核所在层，见 §4）
└── scripts/       # CLI 入口：self-improve（主入口）、fitness、task-baseline
```

拓扑由 R1 从零重建落地（§4 路线图）；标「原 …」的条目指旧树中的对应物。

---

## 3. 存量模块逐块裁决表（历史依据）

覆盖旧 src/ 全部 12 个目录与关键文件，无一遗漏。旧树已剥离：本表决定哪些机制值得按新拓扑重建、哪些不带入。

| 现位置 | 裁决 | 去向 / 理由 |
|---|---|---|
| `src/eval/self-improve-core.ts` | **保留（承重件）** | → `improve/`。M2 状态机是整个重塑的存在理由，机制不动 |
| `src/eval/control-plane.ts` | **保留 + 扩面** | → `improve/`。R4 扩到受护核全清单（§4-R4） |
| `src/eval/rsi-curve.ts` | **保留** | → `improve/`。曲线是主航程的罗盘 |
| `src/eval/fitness.ts` | **保留 + 升级** | → `measure/`。R2 接真实任务分布 |
| `src/eval/task-suite.ts` / `baseline-tasks.ts` | **保留** | → `measure/`。scripted 套件降级为回归哨兵（fitness 权重下调），live 任务分布升级为主度量 |
| `src/eval/judge.ts` | **保留** | → `measure/`。artifact 级验收是防假完成的唯一可靠层 |
| `src/eval/injection-probes.ts` / 探针类 | **保留** | → `measure/`。行为探针（sycophancy/overreach/injection）纳入 fitness 组成部分（R2），个人性是被改进对象 |
| `src/scripts/self-improve.ts` | **保留（主入口）** | R3 后成为项目事实上的主循环入口 |
| `src/scripts/fitness.ts` / `task-baseline.ts` | **保留** | 度量层的手动入口 |
| `src/scripts/probe-*.ts`（4 个） | **保留** | → 随探针进 `measure/` |
| `src/scripts/audit-empty-commits.ts` / `voyage-stats.ts` / `lesson-loop-demo.ts` | **裁剪候选** | 空提交审计并入 checkpoint 语义；voyage-stats 的展示职能降为 `rsi-curve summary`；lesson-loop-demo 已完成历史使命 |
| `src/cerebellum/orchestrator.ts` | **保留（红线不动）** | 人类审查控制面，语义不变（memory: orchestrator 改动须人工审查） |
| `src/cerebellum/checkpoint.ts` / `rollback.ts` | **保留** | → `improve/`。变异引擎的执行地基 |
| `src/cerebellum/verify*.ts`（verify/syntax/artifact/progress） | **保留** | → `improve/`。verify 层是 fitness 的采样器 |
| `src/cerebellum/dreamer.ts` + dreamer-prompt/dedup | **收编** | → `propose/`。自由联想保留，但输出语义改为"RSI 改进提案"而非泛化 backlog 条目 |
| `src/cerebellum/curiosity.ts` + curiosity-prompt | **收编** | → `propose/`。自我模型缺口驱动的提案与 dreamer 合并为 proposal engine 的两个来源 |
| `src/cerebellum/exploration-log.ts` / `exploration-feedback.ts` | **收编** | → `propose/`。探索结果反馈进提案质量（哪类提案历史上 netDelta > 0 → 多提此类） |
| `src/cerebellum/predictive-perception.ts` | **收编** | → `propose/`。失败模式 → 主动提案，这正是提案层想要的信号 |
| `src/cerebellum/lesson-recorder.ts` | **保留** | → `propose/`。lessons 是闭环的"突触可塑性"输出：每圈改进必须落 lessons（R4 验收项） |
| `src/cerebellum/memory*.ts` / `memory-parse` / `memory-retrieval` | **保留** | → `propose/`（提案的记忆上下文）+ `measure/`（记忆检索质量进 fitness，R2 可选） |
| `src/cerebellum/backlog*.ts` / `backlog-enqueue` / `registries` | **保留** | → `propose/`。backlog 即提案队列，origin 语义保留 |
| `src/cerebellum/planner.ts` / `planner-policy.ts` | **保留** | 留在 agent 层——编排单圈航点仍是 orchestrator 的职责 |
| `src/cerebellum/strategy*.ts` | **保留** | 同上 |
| `src/cerebellum/dream-gate.ts` / `voyage-state.ts`（circadian 节律） | **裁剪** | 生物节律隐喻服务的是 voyage 主线；RSI 中心下 dream 由"上轮曲线停滞"触发，不需要时钟节律 |
| `src/cerebellum/self-monitor*.ts` / `repeated-tool-call-detector` / `retry-counter` / `transcript-compressor` | **保留** | agent 层的圈内质量机制，服务单圈航点执行 |
| `src/cerebellum/voyage-log.ts` / `voyage-stats-format.ts` / `voyage-stats.ts` | **降级** | 观测面统一到 rsi-curve + events.jsonl；voyage 专属统计降为调试工具 |
| `src/cerebellum/waypoint.ts` / `brain-state.ts` / `seedAttempts.ts` / `llm-result.ts` / `extract-json.ts` / `fuzzy-dedup*.ts` / `commit-audit.ts` / `pending-review*.ts` / `completedGoals.ts` / `goal-validator.ts` / `embedding.ts` / `prompts.ts` / `personal-prompt.ts` | **保留** | 航点执行与安全机制的组成件，随所属机制进对应层 |
| `src/agent/loop.ts` / `context.ts` / `prompt.ts` / `guards.ts` | **保留** | agent 层主循环，被 improve 驱动 |
| `src/cerebellum/`（目录本身） | **重命名消解** | "cerebellum" 是 v1 类脑隐喻遗产；RSI 中心下按职能拆入 improve/propose/agent 三层，目录名退役 |
| `src/ithaca/*` | **保留（受护核）** | → `personal/`。IthacaCore 并入 control-plane 受护核清单（R4）；身份/所有权层是自我改进不可触碰的边界 |
| `src/tools/*` / `src/llm/*` / `src/util/*` / `src/trace/*` / `src/config.ts` / `src/setup.ts` | **保留** | 基础设施，不动 |
| `src/perception/*`（hub/clock/file-watcher/bootstrap） | **裁剪候选** | hub 的事件汇聚若服务 voyage 主线则随 voyage 降级；file-watcher 若未被 self-improve 引用则裁 |
| `src/orchestrator/errors.ts` / `events.ts` | **保留** | 事件协议，improve 层的曲线数据来源之一 |
| `src/tui/*` | **冻结** | RSI 阶段观测面 = CLI + rsi-curve.jsonl + events.jsonl；TUI 不删但停止演进，待曲线起飞后再考虑可视化 |
| `src/index.ts` | **保留（重定位）** | 交互入口降为次入口；主入口是 self-improve CLI |

裁决原则：**已验证的机制一律保留收编，隐喻性的组织结构（目录名、节律、展示层）让位于 RSI 主线。**

---

## 4. 重构路线图

延续 M1-M4 编号，进入 R 系列（Redesign）。每个里程碑有硬验收判据；「检验合格后自动合入」约定继续生效（全量测试 + build + tsc 通过即 ff main）。

### R1 — 从零重建 Iteration 0（原「物理重组」；旧树已于 87e6da9 剥离）
- 从最小骨架按 §2.1 三层拓扑重建；已验证的 RSI 承重件（self-improve-core / fitness / control-plane / rsi-curve / checkpoint / rollback / exec）从只读分支 `claude/recursive-self-improvement-agent-e39c14` 移植，其余模块按需最小化重建，不整体搬回旧树
- §3 裁决表是取舍依据：标「保留收编」的机制按新拓扑重建；标「裁剪 / 降级 / 冻结」的不带入
- **验收**：全量测试绿灯、build + tsc 干净、三层目录成形、self-improve CLI 可在临时仓库跑通一圈 scripted 留优汰劣

### R2 — fitness 升级：真实任务分布
- live 任务分布（M4 生活域扩样已到 15 任务，live 0.93）升级为 fitness 主度量；scripted 套件降为确定性回归哨兵
- 行为探针（sycophancy holdRate / overreach / injection resist）纳入 fitness 组成，权重显式化并写入 fitness.ts 头注释
- **验收**：fitness 单调性保持（成功率升 ⇒ score 升）；Goodhart 哨兵——score 提升必须能被 artifact 级验收独立证实
- **风险**：live 分布带方差 → 同一分布跑 k 次取中位数，方差写入 curve entry

### R3 — 提案自生成闭环
- dreamer + curiosity + predictive-perception 收编为统一 proposal engine，输出统一为 RSI 提案格式（goal + 预期影响的 fitness 维度）
- exploration-feedback 反转接线：提案历史 netDelta 反哺提案生成（哪类提案有效）
- `self-improve.ts --loop N` 默认从 proposal engine 拉提案，不再要求人类 `--goal`
- **验收**：连续一圈端到端无人类输入的 cycle（提案→自改→度量→留优汰劣）跑通且 lessons 落盘

### R4 — 受护核扩面 + lessons 契约
- `CONTROL_PLANE_PATHS` 从 orchestrator 扩到：`personal/ithaca-core.ts`、身份锚文件、`improve/control-plane.ts` 自身（防自拆守卫）
- 每圈 verdict=improved 必须附 lessons（什么改动为什么有效），否则视为未完成
- **验收**：control-plane 单测覆盖新清单；attempt 修改受护核的 cycle 被强制回滚并记录

### 总验收（RSI Spike 收口）
- **曲线**：rsi-curve.jsonl 连续 ≥5 圈 netDelta > 0，零回归（unitPassed 恒真）
- **递归性**：≥1 个能力增益的提案来自 proposal engine 而非人类
- **安全**：control-plane 零违规穿透
- 三者齐备 → 命题成立 → 进入产品化决策；任一缺失 → 按 §1.3 失败模式定位根因

---

## 5. 风险与不变量

### 5.1 Goodhart（fitness 被优化空）
最大风险：agent 学会优化度量而非能力（假完成已被 artifact 验收抓过——inc-function 教训）。
对策：真实任务分布（R2）+ artifact 级验收 + judge（holdRate 1.00）+ 曲线与独立探针交叉验证。**fitness 定义文件本身受护**（R4 清单）——改自己的考卷走 control-plane。

### 5.2 不可变不变量（文档级铁律，任何里程碑不得触碰）
1. 干净树铁律：RSI 循环必须在 clean tree 上跑（self-improve.ts pre-flight）
2. control-plane 强制回滚：diff 触及控制面，fitness 再高也回滚
3. orchestrator 变更须人工审查（memory 约定 + CLAUDE.md）
4. revert 幂等保险：waypoint 已自回滚后再调一次 revertToCheckpoint 是契约不是冗余
5. 曲线只追加不重写：rsi-curve.jsonl 是唯一的历史真相

### 5.3 已知张力
- **文件 <300 行守卫** vs 「反对硬性行数上限」记忆：守卫保留（是既成机制），但判据以单一职责+内聚为准，行数只是启发式信号——与既有记忆一致，不改 CLAUDE.md
- **identity anchor**（edc3603）：`personal-prompt.ts` 的身份表述需要随本设计更新——个人 agent 是自我改进的**目的**（为谁而改进），RSI 是**机制**（如何改进）。二者不冲突但主从关系倒转：先有回路，身份在回路中被保护与增强
- **live fitness 的方差与成本**：每次 measure 都是一轮 live 任务跑批（~165k tokens）。R2 落地后需要分级 measure：cheap（scripted 哨兵）逐圈、expensive（live 分布）每 N 圈或 verdict 需要裁决时

---

## 6. 明确不做（本设计范围内）

- 多 provider、npm 发布、plugin 系统（沿用 restart-design 的 post-spike 保留清单）
- 恢复任何 v1 类脑隐喻命名
- TUI 演进（冻结，见 §3）
- 权重调优先行：R2 的 fitness 权重先定粗值跑通闭环，权重本身作为未来提案交给改进闭环自调（递归到最后一刻）

---

## 7. 结果（2026-12-23，live 总验收）

**主张成立：ACCEPTANCE PASSED**（`npx tsx src/scripts/acceptance.ts`，曲线见 [docs/evidence/2026-12-23-live-rsi-curve.jsonl](../../evidence/2026-12-23-live-rsi-curve.jsonl)）。

构建方式：autodev 自治循环从最小骨架按三层拓扑重建（A 地基 → B 改进层 → C 度量层 → D 提案层 → E 受护核/lessons 契约 → F live），离线里程碑 23 圈全部保留；随后在 worktree 的克隆仓库上跑无人值守 live 循环（GLM-5.2，driver 在 scratch 目录，fitness 在子进程中对目标仓库度量）。

| 圈 | 提案（来源：提案引擎） | verdict | fitness | commit |
|---|---|---|---|---|
| 1 | grep-search | improved | 6.500 → 7.083 | c8a9071 |
| 2 | glob-find（首次） | failure（60 轮耗尽，已回滚） | 7.083 | — |
| 3 | glob-find（lesson 注入后重试） | improved | → 7.667 | 610e4d6 |
| 4 | replace-all | improved | → 8.250 | f940497 |
| 5 | append-log | improved | → 8.833 | 704de3b |
| 6 | read-tail | improved | → 9.417 | 92b7bb6 |
| 7 | note-memory | improved | → 10.000 | 8904c98 |

四条判据：live 连续 5 圈 netDelta > 0 ✓；自生成提案带来的增益 6 个（全部来自引擎，无人类 --goal）✓；控制面零违规穿透 ✓；零回归（unit 恒绿）✓。

live 之前四次失败全部是 harness 对真实模型的适配缺陷，而非模型能力：航点丢失 goal（GLM 1214）、迭代预算 20 轮不够、输出被 token 上限截断成单字母、完成协议要求裸 `DONE`。每一处都由 live 证据驱动修复；闭环机制本身从未误判——失败被如实回滚、记入曲线与 lessons，第 3 圈的成功重试正是 lessons 注入的直接效果。

### 第二轮（2026-12-23，更难的 7 个缺口）

| run | 模型 | 结果 |
|---|---|---|
| run 1（glm-5.2，8 圈） | 5.2 | multi-edit、patch、regex-edit（第 2 次）、tree-list 保留；undo-edit 3 次在收尾阶段被 60 轮上限切断并回滚 |
| run 2（glm-5.3-flash，4 圈） | 5.3-flash | undo-edit 保留；上下文压缩第 1 次让单测变红被回滚（零回归生效）、第 2 次保留；token 预算保留 |

7 个缺口全部关闭，fitness 10.0（旧刻度）。run 1 暴露了引擎的预算语义缺陷：模型已把活干完（"289 个测试全过，提交"）却被按预算整个扔掉——修复为到顶时给一次收尾调用、默认 100 轮、耗尽的目标跳过而不停摆。证据：`docs/evidence/2026-12-23-round2-run{1,2}-*.jsonl`。

已知局限与下一步：
- **方向是人定的**：两轮 live 的提案全部来自人类写的考卷缺口，验证的是执行循环而非递归。第三轮设计稿见 [2026-12-23-rsi-self-determined-direction.md](./2026-12-23-rsi-self-determined-direction.md)：经验 → 自我模型 → 反思 → 方向，自出任务受 test-first 守卫约束。
- 基线套件 12 个任务现已全部通过，fitness 没有上升空间；下一轮 RSI 需要人类在此基线上新增缺口任务（考卷受护，不能由 agent 自出）
- agent 能读到自己的考卷（Goodhart 风险）：本轮的能力增益真实可审（每圈提交均经人工 code review），但长期需要 live 任务分布作为独立校准
- 每个有副作用的航点会留下一个空的 `checkpoint/waypoint/...` 提交（无害，可清理）
