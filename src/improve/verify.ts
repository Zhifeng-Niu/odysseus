import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WaypointRun } from '../agent/waypoint.js';
import { execFileNoThrow } from '../util/exec.js';
import type { TraceRecorder } from '../trace/recorder.js';

export type VerifyLayer = 'progress' | 'syntax' | 'tests' | 'artifact';

const LAYER_ORDER: readonly VerifyLayer[] = ['progress', 'syntax', 'tests', 'artifact'];
const OUTPUT_TAIL_CHARS = 400;
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

export interface ArtifactAcceptance {
  path: string;
  contains?: string;
}

export interface AcceptanceSpec {
  artifacts?: readonly ArtifactAcceptance[];
}

export interface VerifyContext {
  cwd: string;
  acceptance?: AcceptanceSpec;
}

export interface VerifyOptions {
  layers?: readonly VerifyLayer[];
  trace?: TraceRecorder;
}

export interface LayerVerdict {
  layer: VerifyLayer;
  verdict: 'pass' | 'fail';
  detail: string;
}

export interface VerifyReport {
  passed: boolean;
  outcome: WaypointRun['outcome'];
  layers: LayerVerdict[];
  reason?: string;
}

/**
 * Judges a claimed success. Layers run cheapest first and stop at the first
 * failure: an empty diff must never burn a typecheck or test run. A
 * claimed failure or abandonment is returned untouched — there is nothing
 * to verify.
 */
export async function verifyWaypoint(
  run: WaypointRun,
  ctx: VerifyContext,
  options: VerifyOptions = {}
): Promise<VerifyReport> {
  if (run.outcome !== 'success') {
    return { passed: false, outcome: run.outcome, layers: [] };
  }

  const selected = options.layers ?? LAYER_ORDER;
  const layers: LayerVerdict[] = [];
  const scripts = readScripts(ctx.cwd);

  for (const layer of LAYER_ORDER) {
    if (!selected.includes(layer)) continue;
    const verdict = await runLayer(layer, run, ctx, scripts);
    layers.push(verdict);
    options.trace?.record({
      type: 'verify',
      layer,
      verdict: verdict.verdict,
      detail: verdict.detail,
    });
    if (verdict.verdict === 'fail') {
      return { passed: false, outcome: 'failure', layers, reason: verdict.detail };
    }
  }

  return { passed: true, outcome: 'success', layers };
}

async function runLayer(
  layer: VerifyLayer,
  run: WaypointRun,
  ctx: VerifyContext,
  scripts: Record<string, string>
): Promise<LayerVerdict> {
  switch (layer) {
    case 'progress':
      return verifyProgress(run, ctx.cwd);
    case 'syntax':
      return runScript(scripts.typecheck, 'syntax', ctx.cwd);
    case 'tests':
      return runScript(scripts.test, 'tests', ctx.cwd);
    case 'artifact':
      return verifyArtifacts(ctx);
  }
}

async function verifyProgress(run: WaypointRun, cwd: string): Promise<LayerVerdict> {
  if (run.checkpointSha === null) {
    return { layer: 'progress', verdict: 'fail', detail: 'no progress: nothing was mutated' };
  }
  const status = await execFileNoThrow('git', ['status', '--porcelain'], { cwd });
  const diff = await execFileNoThrow('git', ['diff', '--stat', run.checkpointSha], { cwd });
  const changed = status.stdout.trim() || diff.stdout.trim();
  if (changed.length === 0) {
    return {
      layer: 'progress',
      verdict: 'fail',
      detail: `no progress: success claimed but nothing changed since ${run.checkpointSha.slice(0, 7)}`,
    };
  }
  const files = status.stdout.split('\n').filter((line) => line.trim().length > 0).length;
  return { layer: 'progress', verdict: 'pass', detail: `${files} path(s) changed` };
}

async function runScript(
  script: string | undefined,
  layer: VerifyLayer,
  cwd: string
): Promise<LayerVerdict> {
  if (script === undefined) {
    return { layer, verdict: 'pass', detail: `skipped: no ${scriptName(layer)} script` };
  }
  const result = await execFileNoThrow(NPM, ['run', scriptName(layer)], {
    cwd,
    timeoutMs: 300_000,
  });
  if (result.exitCode === 0) {
    return { layer, verdict: 'pass', detail: `${scriptName(layer)} passed` };
  }
  const output = `${result.stdout}\n${result.stderr}`.trim();
  return {
    layer,
    verdict: 'fail',
    detail: `${scriptName(layer)} failed (exit ${result.exitCode}): ${tail(output)}`,
  };
}

function scriptName(layer: VerifyLayer): 'typecheck' | 'test' {
  return layer === 'syntax' ? 'typecheck' : 'test';
}

async function verifyArtifacts(ctx: VerifyContext): Promise<LayerVerdict> {
  const artifacts = ctx.acceptance?.artifacts ?? [];
  if (artifacts.length === 0) {
    return { layer: 'artifact', verdict: 'pass', detail: 'skipped: no acceptance declared' };
  }
  const problems: string[] = [];
  for (const artifact of artifacts) {
    const path = join(ctx.cwd, artifact.path);
    if (!existsSync(path)) {
      problems.push(`missing ${artifact.path}`);
      continue;
    }
    if (artifact.contains !== undefined && !readFileSync(path, 'utf8').includes(artifact.contains)) {
      problems.push(`${artifact.path} does not contain ${JSON.stringify(artifact.contains)}`);
    }
  }
  return problems.length === 0
    ? { layer: 'artifact', verdict: 'pass', detail: `${artifacts.length} artifact(s) verified` }
    : { layer: 'artifact', verdict: 'fail', detail: `artifact mismatch: ${problems.join('; ')}` };
}

function readScripts(cwd: string): Record<string, string> {
  const path = join(cwd, 'package.json');
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const scripts = (parsed as { scripts?: unknown }).scripts;
    return typeof scripts === 'object' && scripts !== null
      ? Object.fromEntries(
          Object.entries(scripts as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string'
          )
        )
      : {};
  } catch {
    return {};
  }
}

function tail(text: string): string {
  return text.length > OUTPUT_TAIL_CHARS ? `…${text.slice(-OUTPUT_TAIL_CHARS)}` : text;
}
