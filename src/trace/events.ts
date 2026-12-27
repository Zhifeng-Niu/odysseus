import type { LLMUsage } from '../llm/provider.js';

export type WaypointOutcome = 'success' | 'failure' | 'abandoned';

/** What a waypoint runner emits as it works; the trace is the retrospective record. */
export type TraceEventInput =
  | { type: 'waypoint-start'; goal: string }
  | { type: 'assistant'; content: string; toolCalls: number; usage: LLMUsage }
  | { type: 'tool-call'; callId?: string; tool: string; args: string }
  | { type: 'tool-result'; callId?: string; tool: string; ok: boolean; summary: string }
  | { type: 'verify'; layer: string; verdict: 'pass' | 'fail'; detail: string }
  | { type: 'compacted'; beforeChars: number; afterChars: number }
  | { type: 'stage'; stage: string }
  | { type: 'measure'; score: number; generation?: number }
  | { type: 'decision'; verdict: string; delta?: number; commit?: string; proposal: string }
  | { type: 'reaction'; session: string; reaction: 'good' | 'bad'; request: string }
  | {
      type: 'waypoint-end';
      outcome: WaypointOutcome;
      iterations: number;
      reason?: string;
    };

export type TraceEvent = TraceEventInput & { ts: string };
