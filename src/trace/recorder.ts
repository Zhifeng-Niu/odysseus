import { appendJsonl } from './jsonl.js';
import type { TraceEvent, TraceEventInput } from './events.js';

export interface TraceRecorder {
  /** Best-effort: never throws into the caller. Call `flush` to await durability. */
  record(event: TraceEventInput): void;
  flush(): Promise<void>;
}

/**
 * Writes are serialized through a promise chain so bursts of events on the
 * same tick never interleave partial lines. Logging failures are swallowed:
 * a trace problem must never crash the agent.
 */
export function createTraceRecorder(path: string): TraceRecorder {
  let chain: Promise<void> = Promise.resolve();
  return {
    record(event) {
      const stamped: TraceEvent = { ts: new Date().toISOString(), ...event };
      chain = chain.then(() => appendJsonl(path, stamped)).catch(() => undefined);
    },
    flush() {
      return chain;
    },
  };
}
