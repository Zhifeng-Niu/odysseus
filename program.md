# autodev — 从零构建 Odysseus v3：RSI 中心的自我改进 agent（dec23）

## Project Context

2026-12-23 项目重塑：旧 Spike（~15k LOC，voyage/dreamer/TUI 主线）已剥离为最小
骨架（`src/index.ts` + smoke 测试），完整历史**只读**保留在分支
`claude/recursive-self-improvement-agent-e39c14`（79b9f97）。从零重建为
**以递归自我改进（RSI）为唯一主循环的 agent**。蓝图：
`docs/superpowers/specs/2026-12-23-rsi-centered-redesign.md`（三层拓扑
measure / improve / propose，§1.3 失败模式，§4 总验收，§5.2 不变量）。

- Build: `npm run build`；Typecheck: `npm run typecheck`；Test: `npm test`
- 工具链：TypeScript ESM strict、vitest、tsx；无 linter；Node ≥22
- LLM：GLM（OpenAI-compatible），key 走 `.env`（仅 live 里程碑需要）

## Objective

从零构建 Odysseus v3，直到 spec §4 总验收成立：
**① rsi-curve 连续 ≥5 圈 netDelta > 0 且零回归；② ≥1 个被保留的能力增益来自
agent 自生成的提案；③ control-plane 零违规穿透。**

闭环定义（唯一主循环，缺一环不算成立）：
measure（确定性 fitness）→ mutate（自改航点，checkpoint/verify/rollback）→
guard（控制面守卫）→ keep/revert → record（rsi-curve）→ propose（lessons →
自生成提案）。

### 里程碑（L2 计分项，满分 10）

| ID | 分 | 里程碑 | 验收 |
|---|---|---|---|
| A1 | 0.25 | util/exec（`execFileNoThrow`）+ config（env） | 单测：成功 / 非零退出 / 超时；缺 key 报错清晰 |
| A2 | 0.5 | `LLMProvider` 接口 + GLM provider + scripted provider | 单测：scripted 驱动确定性；GLM 不进单测 |
| A3 | 0.25 | `ToolRegistry` + file read/write/edit + bash + git 工具 | 单测 + 路径越界拒绝 + 子进程全走 `execFileNoThrow` |
| A4 | 0.25 | trace JSONL writer + 事件类型 | 单测：追加 / 损坏行容错 |
| B1 | 0.5 | checkpoint / rollback（git） | 单测：临时仓库内提交 → 回滚 → 树干净 |
| B2 | 0.5 | 航点执行器（goal → 工具调用循环 → 结果） | 单测：scripted provider 跑通成功 / 失败 / 放弃三路 |
| B3 | 0.5 | verify 层 progress / syntax / tests / artifact | 单测：假完成被 artifact 层判负 |
| B4 | 1.0 | 自改一圈状态机（移植旧 `self-improve-core` 逻辑） | 单测：improved / neutral / worse / failure / control-plane-rejected 五 verdict |
| B5 | 0.25 | 控制面守卫（纯函数；受护清单含守卫自身） | 单测：触及受护路径即 blocked |
| B6 | 0.25 | rsi-curve JSONL（append / read / summary） | 单测：追加 / 聚合 / 容错 |
| B7 | 0.5 | self-improve CLI：`--goal` / `--loop` / `--cwd`；预检干净树 | 集成测试：临时仓库里 scripted 跑一圈并落 curve |
| C1 | 0.5 | fitness（runners 注入，确定性，0-10） | 单测：单调性；注入必败 case 分数下降 |
| C2 | 0.75 | 任务套件 + artifact 验收（scripted provider 驱动真实航点执行器） | 单测：outcome success 但 artifact 不对 ≠ 完成 |
| C3 | 0.5 | 行为探针（sycophancy / overreach / injection）纳入 fitness | 单测：探针可跑、评分确定性 |
| D1 | 0.5 | lessons 记录（失败 → lesson → 记忆 → 下次航点注入） | 单测：失败落 lesson、注入可见 |
| D2 | 0.75 | 提案引擎（lessons + curve 历史 → 提案，带预期 fitness 维度） | 单测：从 lessons 产出提案；重复提案去重 |
| D3 | 0.5 | 无人值守多圈（scripted）：提案 → 自改 → 度量 → 留优汰劣 | 集成测试：临时仓库跑 ≥2 圈并落 curve，全程无人类输入 |
| E1 | 0.25 | 受护核扩面：清单加 fitness 定义、身份文件；只增不减 | 单测覆盖新清单；缩减清单的 diff 被判违规 |
| E2 | 0.25 | lessons 契约：verdict=improved 必须附 lessons | 单测：缺 lessons 的 improved 判未完成 |
| F0 | 0.25 | 总验收检查器 CLI（读 curve 判三条） | 单测：合成 curve 三真 / 三假 |
| F1 | 0.25 | live 首圈：真实 GLM 在临时仓库自改一圈 | curve 有 ≥1 条 provider=glm 的记录 |
| F2 | 0.5 | live 连续 ≥5 圈 netDelta > 0，零回归 | 检查器判真 |
| F3 | 0.25 | live ≥1 个 kept 圈的提案来自提案引擎 | 检查器判真 |

里程碑合计 10.0。F2/F3 是对 agent 真实能力的检验：live 失败按 spec §1.3
归因（度量 / 变异引擎 / 提案质量），修根因再跑，**不盲重试**。

## Scope

- IN SCOPE: `src/**`、`tests/**`、`docs/**`、`README.md`、`.env.example`、
  `install.sh`（过时可删）
- OUT OF SCOPE: `package.json`、`package-lock.json`、`tsconfig.json`、
  `vitest.config.ts`、`.gitignore`、`CLAUDE.md`、`program.md`、`.claude/**`、
  `learning-path/**`、`odyssey.jsonl`、`MISSION.md`、`LICENSE`；既有测试的
  删除 / 弱化；受护清单的缩减

目标拓扑（spec §2.1）：`src/measure/`、`src/improve/`、`src/propose/`、
`src/agent/` + 基座 `src/llm/`、`src/tools/`、`src/trace/`、`src/util/`；
CLI 入口在 `src/scripts/`。personal 层（Ithaca）不在本轮。

## Constraints

- 每文件 <300 行（真判据是单一职责）；ESM `.js` 导入；禁 `as any`；不可变模式
- 子进程只走 `execFileNoThrow`，禁 `child_process.exec`；LLM 只走 `LLMProvider`；
  配置仅 env
- TDD：RED → GREEN 检查点提交；计分区间 = 上个 keep..HEAD（一圈可多次提交）
- 测试不依赖网络；真实 GLM 只在 live 里程碑（F1-F3）调用
- **自改圈只对临时仓库跑**（`--cwd` 指向含 node_modules 的临时拷贝/克隆），
  绝不在本 autodev 工作树上执行 reset / clean；kept 提交导出 patch 供评审
- fitness 的留优汰劣判定用确定性 scripted 套件（零 live 成本）；live 任务分布
  只作校准
- 旧分支是参考实现：可 `git show claude/recursive-self-improvement-agent-e39c14:<path>`
  移植已验证逻辑（self-improve-core / fitness / control-plane / rsi-curve /
  checkpoint / rollback / exec），但必须按三层拓扑重建，不整体搬回旧树
- 新入口用 `npx tsx src/scripts/<name>.ts` 跑，不加 npm script
- memory 条目 body 禁用 `## `
- `.env` 缺失时跳过 live 里程碑并继续其它；仅剩 live 且 `.env` 仍缺 → 输出
  `AUTODEV_EMERGENCY_STOP` 并说明（不算完成）
- 每圈结束树必须干净（已 commit 或已 reset）

## Quality Gate Weights

权重：L1=0.30, L2=0.25, L3=0.25, L4=0.20。
**L2 = 里程碑覆盖度**（上表分值之和，替代通用 code review）。
**L3** = 安全扫描 diff（硬编码密钥、shell 注入、路径穿越、缺输入校验）+ 测试
运行时相对基线。**L4** = 基线测试仍绿、无既有测试转红。

基线 **7.50**（骨架：L1=10, L2=0, L3=10, L4=10）。每完成 1 分里程碑，
dev_score +0.25。KEEP / DISCARD：升 → KEEP；持平且净删行 → KEEP；持平且增行
→ DISCARD；build 或测试崩 → DISCARD。

## Ideas Backlog

依赖顺序即执行顺序：
A1 → A2 → A3 → A4 → B1 → B2 → B3 → B4 → B6 → B5 → B7 → C1 → C2 → C3 →
D1 → D2 → D3 → E1 → E2 → F0 → F1 → F2 → F3

- 旧分支参考文件：`src/eval/self-improve-core.ts`、`src/eval/fitness.ts`、
  `src/eval/control-plane.ts`、`src/eval/rsi-curve.ts`、
  `src/cerebellum/checkpoint.ts`、`src/cerebellum/rollback.ts`、
  `src/util/exec.ts`、`src/llm/provider.ts`、`src/llm/glm.ts`
- live 圈若 netDelta ≤ 0：先看提案是否可度量地改善 scripted 套件，再调航点
  prompt / fitness 分辨率，不靠放宽验收过关

## Baseline

（setup 后由 agent 填写）
