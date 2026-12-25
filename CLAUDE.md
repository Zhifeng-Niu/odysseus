# Odysseus — Codebase Guide

## Project Status

From-zero rebuild (2026-12-23) of Odysseus as an agent whose only main loop is
recursive self-improvement (RSI). The tree is a minimal skeleton; everything
else is built against the blueprint
`docs/superpowers/specs/2026-12-23-rsi-centered-redesign.md`.

The previous tree (~15k LOC: voyage loop, dreamer, curiosity, TUI, Ithaca) is
preserved read-only on branch `claude/recursive-self-improvement-agent-e39c14`.
It is a reference for proven implementations (`git show <branch>:<path>`), not
code to copy back wholesale.

## Architecture

Single TypeScript ESM package. One loop, three layers:

measure (deterministic fitness) → mutate (self-editing waypoint with
checkpoint / verify / rollback) → guard (control plane) → keep or revert →
record (rsi-curve) → propose (lessons → self-generated proposals)

- `src/measure/` — fitness, task suite, artifact verification, behavioral probes
- `src/improve/` — cycle state machine, control-plane guard, rsi-curve, checkpoint/rollback, verify
- `src/propose/` — lessons, proposal engine, backlog, memory
- `src/agent/` — waypoint runner, LLM loop
- `src/llm/`, `src/tools/`, `src/trace/`, `src/util/` — substrate
- `src/scripts/` — CLI entries; `self-improve` is the main one

## Key Constraints

- Every file < 300 lines; the real criterion is single responsibility
- All subprocess calls go through `execFileNoThrow` — NEVER `child_process.exec` (injection risk)
- All LLM access through the `LLMProvider` interface
- Configuration via env vars only
- The judging procedure is human-reviewed: the paths listed in
  `src/improve/control-plane.ts` (the verdict, the curve, verification, the
  frozen-task protocol, the criterion's slow loop, checkpoint and rollback, the
  exam, the ownership files) are never modified by a self-improvement cycle.
  That list is the human's control boundary, drawn between versions — on
  2026-12-25 the agent's core (waypoint, prompt, loop orchestration, chain
  bounds) was opened; within a version the list only grows
- A self-improvement cycle runs only in an isolated throwaway git repo, never
  in the checkout it is launched from

## Build & Test

```bash
npm run build     # tsc
npm test          # vitest
npm run typecheck # tsc --noEmit
```

## Conventions

- TypeScript strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`
- ESM imports use `.js` extension
- No `as any` in production
- Immutability: spread, never mutate
- Errors: structured `{ ok: false, error }` or thrown with named class
