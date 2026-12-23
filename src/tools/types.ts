import type { ToolSpec } from '../llm/provider.js';

export interface ToolContext {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface ToolResultOk {
  ok: true;
  value: string;
}

export interface ToolResultErr {
  ok: false;
  error: string;
}

export type ToolResult = ToolResultOk | ToolResultErr;

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
  /**
   * Whether executing with these args may mutate the filesystem or repo.
   * Lets the caller create checkpoints lazily, only before the first
   * mutating call. Default (omitted): true, the conservative choice.
   */
  mutates?(args: Record<string, unknown>): boolean;
}

export type { ToolSpec };
