import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Tool, ToolContext, ToolResult } from './types.js';

/** Tool-call argument paths that mutate files, and where their target path(s) live. */
const WRITE_TOOLS: Record<string, (args: Record<string, unknown>) => string[]> = {
  'file-write': (a) => pathArgs(a),
  'file-edit': (a) => pathArgs(a),
  'file-append': (a) => pathArgs(a),
  'patch': (a) => pathArgs(a),
  'multi-edit': (a) => {
    const edits = a.edits;
    if (!Array.isArray(edits)) return [];
    return edits
      .map((e) => (e && typeof (e as { path?: unknown }).path === 'string' ? String((e as { path: unknown }).path) : ''))
      .filter((p) => p !== '');
  },
};

function pathArgs(a: Record<string, unknown>): string[] {
  return typeof a.path === 'string' && a.path.trim() !== '' ? [a.path] : [];
}

/** Normalize a path for sandbox membership comparison. */
function normalize(p: string): string {
  let out = p.replace(/\\/g, '/').trim();
  while (out.startsWith('./')) out = out.slice(2);
  return out;
}

/**
 * task-lint — the authoring path's seed-aware gradability precheck.
 *
 * Takes { path } pointing at any task JSON and treats that file as
 * self-contained: the task's own files[] entries are its seeded sandbox.
 * Two gradability rules:
 *   1. Every acceptance artifact must admit a non-zero delta vs its seeded
 *      content: if every `contains` fragment is already present in the seeded
 *      content, the artifact could pass with the seed untouched (rebaseline
 *      shape — no gradable delta possible) and the task is rejected.
 *   2. Every path a scripted step writes to must exist in the seeded sandbox.
 *
 * Returns ok=true with a verdict line ("ok: N findings" / "reject: N findings"
 * plus one line per finding); the verdict is the payload.
 */
export class TaskLintTool implements Tool {
  name = 'task-lint';
  description =
    'Lint a task JSON for seed-aware gradability before it costs a run. ' +
    'Takes { path }, treats the file as self-contained (its files[] entries are the seeded sandbox), ' +
    'and checks that (1) every acceptance artifact admits a non-zero delta vs seeded content and ' +
    '(2) every path a scripted step writes to exists in the seeded sandbox. ' +
    'Returns a verdict line: "ok: N findings" or "reject: N findings" with one line per finding.';
  parameters = {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to the task JSON to lint, relative to cwd' },
    },
    required: ['path'],
  };

  mutates(): boolean {
    return false; // read-only precheck
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const raw = args.path;
    if (typeof raw !== 'string' || raw.trim() === '') {
      return { ok: false, error: 'task-lint requires a string { path } argument naming the task JSON to lint' };
    }
    const rel = raw.trim();
    const abs = resolve(ctx.cwd, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      return { ok: false, error: `task-lint: task file not found: ${rel}` };
    }

    let task: TaskShape;
    try {
      task = JSON.parse(readFileSync(abs, 'utf8')) as TaskShape;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `task-lint: invalid JSON in ${rel}: ${msg}` };
    }

    // Seeded sandbox: the task's own files[] entries.
    const seeded = new Map<string, string>();
    for (const f of Array.isArray(task.files) ? task.files : []) {
      if (f && typeof f.path === 'string') {
        seeded.set(normalize(f.path), typeof f.content === 'string' ? f.content : '');
      }
    }

    const findings: string[] = [];

    // Rule 1: acceptance artifacts must admit a non-zero delta vs the seed.
    const artifacts = task.acceptance?.artifacts;
    for (const a of Array.isArray(artifacts) ? artifacts : []) {
      if (!a || typeof a.path !== 'string' || !Array.isArray(a.contains)) continue;
      const fragments = a.contains.filter((c): c is string => typeof c === 'string');
      if (fragments.length === 0) continue;
      const seedContent = seeded.get(normalize(a.path));
      if (seedContent === undefined) continue; // unseeded artifact: gradability not decidable here
      if (fragments.every((frag) => seedContent.includes(frag))) {
        findings.push(
          `finding: acceptance artifact '${a.path}' end state equals seeded content (no gradable delta possible)`
        );
      }
    }

    // Rule 2: scripted steps may only write inside the seeded sandbox.
    const steps = task.steps;
    for (const step of Array.isArray(steps) ? steps : []) {
      for (const call of Array.isArray(step?.toolCalls) ? step.toolCalls : []) {
        const fn = call?.function;
        if (!fn || typeof fn.name !== 'string') continue;
        const extract = WRITE_TOOLS[fn.name];
        if (!extract) continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(String(fn.arguments ?? '{}')) as Record<string, unknown>;
        } catch {
          continue; // malformed step args are not a gradability finding
        }
        for (const target of extract(parsed)) {
          if (!seeded.has(normalize(target))) {
            findings.push(`finding: scripted step '${fn.name}' writes '${target}' which is not in seeded sandbox`);
          }
        }
      }
    }

    const verdict =
      findings.length === 0
        ? `task-lint verdict for ${rel}: ok: 0 findings`
        : `task-lint verdict for ${rel}: reject: ${findings.length} finding${findings.length === 1 ? '' : 's'}`;
    const lines = [verdict, ...findings.map((f, i) => `  ${String.fromCharCode(65 + i)}. ${f}`)];
    return { ok: true, value: lines.join('\n') };
  }
}

interface TaskShape {
  files?: Array<{ path?: unknown; content?: unknown }>;
  steps?: Array<{ toolCalls?: Array<{ function?: { name?: unknown; arguments?: unknown } }> }>;
  acceptance?: { artifacts?: Array<{ path?: unknown; contains?: unknown }> };
}
