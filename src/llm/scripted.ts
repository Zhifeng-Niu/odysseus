import type { LLMCompleteOptions, LLMCompletion, LLMProvider } from './provider.js';

export class ScriptedExhaustedError extends Error {
  constructor(prompt: string) {
    super(`ScriptedProvider ran out of steps at prompt: ${prompt.slice(0, 80)}`);
    this.name = 'ScriptedExhaustedError';
  }
}

export function reply(content: string): LLMCompletion {
  return { content, model: 'scripted', usage: { inputTokens: 0, outputTokens: 0 }, finishReason: 'stop' };
}

export function callTool(name: string, args: Record<string, unknown>, id = 'call_0'): LLMCompletion {
  return {
    content: '',
    model: 'scripted',
    usage: { inputTokens: 0, outputTokens: 0 },
    finishReason: 'tool_calls',
    toolCalls: [
      { id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
    ],
  };
}

/** Deterministic provider for tests: replays scripted completions in order. */
export class ScriptedProvider implements LLMProvider {
  readonly prompts: string[] = [];
  readonly options: (LLMCompleteOptions | undefined)[] = [];
  private readonly steps: readonly LLMCompletion[];
  private index = 0;

  constructor(steps: readonly LLMCompletion[], private readonly model = 'scripted') {
    this.steps = [...steps];
  }

  getModel(): string {
    return this.model;
  }

  get remaining(): number {
    return this.steps.length - this.index;
  }

  async complete(prompt: string, options?: LLMCompleteOptions): Promise<LLMCompletion> {
    this.prompts.push(prompt);
    this.options.push(options);
    const step = this.steps[this.index];
    if (step === undefined) throw new ScriptedExhaustedError(prompt);
    this.index += 1;
    return step;
  }
}
