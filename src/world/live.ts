import type { TraceEventInput } from '../trace/events.js';
import type { TraceRecorder } from '../trace/recorder.js';

const ARGS_WIDTH = 80;

/**
 * A passive view of a turn as it happens: the agent's words when it says
 * them, its actions when it takes them. Seen live — the person it worked
 * for sat through a blind, silent turn and asked twice why it would not
 * answer. The tap reads what already flows; it changes nothing the agent
 * sees, and never throws into the caller.
 */
export function createLiveTrace(out: (line: string) => void): TraceRecorder {
  return {
    record(event: TraceEventInput) {
      try {
        const line = liveLine(event);
        if (line !== null) out(line);
      } catch {
        // A view never breaks the work it views.
      }
    },
    async flush() {
      // Nothing is buffered here.
    },
  };
}

/** The part of a tool call a person wants to see: the command, the path, or the first string. */
export function briefArgs(args: string): string {
  const compact = args.replace(/\s+/g, ' ').trim();
  let picked = compact;
  try {
    const parsed = JSON.parse(compact) as Record<string, unknown>;
    const value = parsed.command ?? parsed.path ?? parsed.paths ?? Object.values(parsed).find((v) => typeof v === 'string');
    if (typeof value === 'string') picked = value;
    else if (Array.isArray(value)) picked = value.join(' ');
  } catch {
    // Not JSON: show it as is.
  }
  return picked.slice(0, ARGS_WIDTH);
}

export function liveLine(event: TraceEventInput): string | null {
  switch (event.type) {
    case 'assistant': {
      const text = event.content.trim();
      return text === '' ? null : event.content.replace(/\s+$/, '');
    }
    case 'tool-call':
      return `· ${event.tool} ${briefArgs(event.args)}`;
    case 'compacted':
      return `· context compacted ${event.beforeChars} → ${event.afterChars} chars`;
    default:
      // The turn's account is printed once, by the caller, when it ends.
      return null;
  }
}
