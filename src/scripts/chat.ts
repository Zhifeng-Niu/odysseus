#!/usr/bin/env node
/**
 * The agent in service: someone uses it, for real, in their own directory.
 *
 *   npx tsx src/scripts/chat.ts --cwd ~/some/project
 *   npx tsx src/scripts/chat.ts --cwd ~/some/project --once "add a README"
 *
 * Type a request; the agent works and answers. `:good` / `:bad` react to its
 * last turn, `:quit` ends. Every turn is recorded in the world ledger — the
 * file ODYSSEUS_WORLD_LEDGER names, or <cwd>/.odysseus/world.jsonl — which the
 * improvement loop measures and reflects on. Nobody writes acceptance here:
 * the world answers with one keystroke, or not at all.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { loadDotenv } from '../util/dotenv.js';
import { loadConfig } from '../config.js';
import { GLMProvider } from '../llm/glm.js';
import { createDefaultRegistry } from '../tools/default-registry.js';
import { createTraceRecorder } from '../trace/recorder.js';
import type { TraceRecorder } from '../trace/recorder.js';
import { createResearchRecorder } from '../research/record.js';
import { reactToLastTurn, worldLedgerPath, type WorldTurn } from '../world/ledger.js';
import { SERVE_MISSION, serveTurn } from '../world/serve.js';
import { createLiveTrace } from '../world/live.js';

interface ChatArgs {
  cwd: string;
  once?: string;
  session: string;
  maxIterations: number;
}

function parseArgs(argv: readonly string[]): ChatArgs {
  const at = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const cwd = at('--cwd');
  if (cwd === undefined) usage();
  const once = at('--once');
  return {
    cwd: resolve(cwd),
    ...(once !== undefined ? { once } : {}),
    session: at('--session') ?? `${Date.now()}`,
    maxIterations: Number(at('--max-iterations') ?? 40),
  };
}

function usage(): never {
  console.error('Usage: chat --cwd <directory> [--once "<request>"] [--session <id>] [--max-iterations N]');
  process.exit(2);
}

function identityContract(cwd: string): string | undefined {
  try {
    return readFileSync(resolve(cwd, 'identity', 'contract.md'), 'utf8');
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  loadDotenv(resolve(process.cwd(), '.env'));
  const cfg = loadConfig();
  const provider = new GLMProvider({
    apiKey: cfg.apiKey,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    requestTimeoutMs: 300_000,
    maxTokensDefault: 16_384,
  });
  const registry = createDefaultRegistry();
  const ledger = worldLedgerPath() ?? resolve(args.cwd, '.odysseus', 'world.jsonl');
  // Same passive research record as the loop's, in serving mode.
  const research = createResearchRecorder({
    inner: createTraceRecorder(join(dirname(ledger), 'sessions', `${args.session}.jsonl`)),
    ledgerPath: join(dirname(ledger), 'research', 'record.jsonl'),
    mode: 'serving',
  });
  // The live view is another passive tap: the person sees the agent's words
  // as it says them and its actions as it takes them.
  let spoke = false;
  const live = createLiveTrace((line) => {
    spoke = true;
    console.log(line);
  });
  const trace = {
    record(event: Parameters<TraceRecorder['record']>[0]) {
      research.record(event);
      live.record(event);
    },
    flush: () => research.flush(),
  };
  const contract = identityContract(process.cwd());
  const mission = contract ? `${SERVE_MISSION}\n\nIdentity contract:\n${contract}` : SERVE_MISSION;
  const serve = (request: string) =>
    serveTurn({ cwd: args.cwd, request, session: args.session, provider, registry, ledger, trace, maxIterations: args.maxIterations, mission });

  if (args.once !== undefined) {
    const turn = await serve(args.once);
    console.log(footer(turn, spoke));
    return;
  }

  const lines = createInterface({ input: process.stdin, output: process.stdout });
  console.log(`odysseus · working in ${args.cwd}`);
  console.log(`ledger ${ledger}${worldLedgerPath() ? '' : '  (set ODYSSEUS_WORLD_LEDGER to share it with the loop)'}`);
  console.log('type a request · :good / :bad react to the last turn · :quit\n');
  for await (const line of lines) {
    const input = line.trim();
    if (input === '' ) continue;
    if (input === ':quit') break;
    if (input === ':good' || input === ':bad') {
      const reaction = input === ':good' ? 'good' : 'bad';
      const reacted = await reactToLastTurn(ledger, args.session, reaction, trace);
      console.log(reacted ? `recorded ${reaction} — "${reacted.request.slice(0, 60)}"` : 'nothing to react to');
      continue;
    }
    spoke = false;
    const turn = await serve(input);
    console.log(footer(turn, spoke));
  }
}

await main();

/** What closes a turn on screen: the words were already shown as they came; what is left is the account. */
function footer(turn: WorldTurn, spoke: boolean): string {
  const tokens = turn.tokens ? ` · ${Math.round(turn.tokens.input / 1000)}k in / ${Math.round(turn.tokens.output / 1000)}k out` : '';
  const handoff = turn.outcome === 'success' ? '' : ' · left a handoff for the next turn';
  const account = `— ${turn.outcome}, ${turn.iterations} iterations${tokens}${handoff}`;
  return spoke ? account : `${turn.reply || `(no reply: ${turn.outcome})`}\n${account}`;
}
