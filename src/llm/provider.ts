export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    /** JSON Schema for the tool's input parameters. */
    parameters: Record<string, unknown>;
  };
}

export interface LLMCompleteOptions {
  model?: string;
  maxTokens?: number;
  temperature?: number;
  systemPrompt?: string;
  history?: ChatMessage[];
  tools?: ToolSpec[];
  toolChoice?: 'auto' | 'none' | { type: 'function'; function: { name: string } };
  signal?: AbortSignal;
}

export interface LLMUsage {
  inputTokens: number;
  outputTokens: number;
}

export type LLMFinishReason = 'stop' | 'length' | 'tool_calls';

export interface LLMCompletion {
  content: string;
  model: string;
  usage: LLMUsage;
  finishReason: LLMFinishReason;
  toolCalls?: ToolCall[];
}

/** Every LLM call in the codebase goes through this interface. */
export interface LLMProvider {
  complete(prompt: string, options?: LLMCompleteOptions): Promise<LLMCompletion>;
  getModel(): string;
}
