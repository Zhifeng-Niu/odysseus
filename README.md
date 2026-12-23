# Odysseus — a recursive self-improvement agent

Odysseus is an agent whose only main loop is improving itself: every gain in
capability goes through one measured cycle and nothing survives on a promise.

```
measure (deterministic fitness) → mutate (a self-editing waypoint with
checkpoint / verify / rollback) → guard (control plane) → keep or revert
→ record (rsi-curve) → propose (lessons → the next change)
```

Blueprint: [`docs/superpowers/specs/2026-12-23-rsi-centered-redesign.md`](docs/superpowers/specs/2026-12-23-rsi-centered-redesign.md).
The previous tree (voyage loop, dreamer, TUI, Ithaca) is preserved read-only on
branch `claude/recursive-self-improvement-agent-e39c14`.

## Layout

```
src/
├── measure/   fitness, the 12-task baseline (all sentinels after the 2026-12-23 live run), harness probes
├── improve/   cycle state machine, control-plane guard, rsi-curve, checkpoint/rollback, verify
├── propose/   lessons, proposal engine
├── agent/     waypoint runner (goal → tool loop → DONE), system prompt
├── llm/       LLMProvider interface, GLM provider, scripted provider for tests
├── tools/     registry, file / grep / glob / bash / git / note tools (grep, glob, note were added by live self-improvement cycles)
├── trace/     JSONL writer and recorder
├── util/      execFileNoThrow, dotenv, truncation, quarantine
└── scripts/   self-improve (RSI entry), fitness, acceptance
```

## Use

```bash
npm install
cp .env.example .env        # add ODYSSEUS_LLM_API_KEY (GLM)
npm test                    # 168 tests, ~12s
npx tsx src/scripts/fitness.ts            # measure this harness (prints fitness 6.5 on the seed)
```

Run self-improvement cycles against a **throwaway copy** of the repo, never a
checkout with work you care about — a cycle's revert runs `git clean -fd`:

```bash
npx tsx src/scripts/self-improve.ts --loop 5 --cwd /path/to/throwaway   # unattended: proposes, edits, measures, keeps or reverts
npx tsx src/scripts/self-improve.ts --goal "add a grep tool" --cwd /path/to/throwaway
npx tsx src/scripts/acceptance.ts                                       # judges the curve against the spike claim
```

The curve (`rsi-curve.jsonl`) and lessons are written next to where you run the
command, outside the target repo.

## Iron rules

- **Fitness is measured in a subprocess inside the target repo**, so the code
  being scored is the code a cycle just edited.
- **The control plane is human-reviewed.** A diff touching the decision loop,
  the exam (fitness, baseline tasks), the guard or the identity files is
  reverted no matter how good the score looks; the protected list only grows.
- **Kept means committed and learned.** An improvement whose lesson cannot be
  recorded is reverted.
- Every subprocess goes through `execFileNoThrow`; every LLM call through
  `LLMProvider`; configuration is env-only.
