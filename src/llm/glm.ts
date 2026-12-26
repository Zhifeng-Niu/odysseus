import type {
  LLMCompleteOptions,
  LLMCompletion,
  LLMProvider,
  ToolCall,
} from './provider.js';
import { withRetry } from './retry.js';

export interface GLMConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
  maxTokensDefault?: number;
  temperatureDefault?: number;
  requestTimeoutMs?: number;
  retryBaseDelayMs?: number;
}

export class LLMError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly responseBody: string
  ) {
    super(message);
    this.name = 'LLMError';
  }
}

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface OpenAIChoice {
  index: number;
  finish_reason?: string | null;
  message?: {
    role?: string;
    content?: string | null;
    reasoning_content?: string;
    tool_calls?: OpenAIToolCall[];
  };
}

interface OpenAIResponse {
  id: string;
  model: string;
  choices?: OpenAIChoice[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_TEMPERATURE = 0.7;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const MAX_ATTEMPTS = 3;
/**
 * A dropped connection gets more patience than a server that says no: with
 * the doubling delay this is about half a minute of retries. Seen live — a
 * few seconds of network loss after an hour of waypoint work cost the run.
 */
const NETWORK_MAX_ATTEMPTS = 7;

type InternalConfig = Required<GLMConfig>;

export class GLMProvider implements LLMProvider {
  private readonly config: InternalConfig;

  constructor(config: GLMConfig) {
    this.config = {
      maxTokensDefault: DEFAULT_MAX_TOKENS,
      temperatureDefault: DEFAULT_TEMPERATURE,
      requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
      retryBaseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS,
      ...config,
    };
  }

  getModel(): string {
    return this.config.model;
  }

  async complete(prompt: string, options?: LLMCompleteOptions): Promise<LLMCompletion> {
    const body = this.buildRequestBody(prompt, options);
    const signal = options?.signal;
    let httpAttempts = 0;
    return withRetry(
      async () => {
        const response = await this.fetchEndpoint('/chat/completions', body, signal);
        return this.parseCompletionResponse(response);
      },
      {
        maxAttempts: NETWORK_MAX_ATTEMPTS,
        baseDelayMs: this.config.retryBaseDelayMs,
        shouldRetry: (err) => {
          if (err instanceof LLMError) {
            return (err.status >= 500 || err.status === 429) && ++httpAttempts < MAX_ATTEMPTS;
          }
          return !signal?.aborted;
        },
      }
    );
  }

  private buildRequestBody(
    prompt: string,
    options: LLMCompleteOptions | undefined
  ): Record<string, unknown> {
    const messages: Array<Record<string, unknown>> = [];
    if (options?.systemPrompt) {
      messages.push({ role: 'system', content: options.systemPrompt });
    }
    for (const msg of options?.history ?? []) {
      // Wire format is snake_case; internal ChatMessage is camelCase.
      const wire: Record<string, unknown> = { role: msg.role, content: msg.content };
      if (msg.toolCalls) wire.tool_calls = msg.toolCalls;
      if (msg.toolCallId) wire.tool_call_id = msg.toolCallId;
      messages.push(wire);
    }
    // An empty prompt means "continue from history" (e.g. after a tool result).
    if (prompt.length > 0) {
      messages.push({ role: 'user', content: prompt });
    }

    const body: Record<string, unknown> = {
      model: options?.model ?? this.config.model,
      messages,
      temperature: options?.temperature ?? this.config.temperatureDefault,
      max_tokens: options?.maxTokens ?? this.config.maxTokensDefault,
    };
    if (options?.tools?.length) {
      body.tools = options.tools;
      if (options.toolChoice) body.tool_choice = options.toolChoice;
    }
    return body;
  }

  private async fetchEndpoint(
    path: string,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    const onOuterAbort = () => controller.abort();
    signal?.addEventListener('abort', onOuterAbort, { once: true });
    if (signal?.aborted) controller.abort();

    try {
      return await fetch(`${this.config.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  private async parseCompletionResponse(response: Response): Promise<LLMCompletion> {
    const text = await response.text();
    if (!response.ok) {
      throw new LLMError(`GLM API ${response.status}: ${excerpt(text)}`, response.status, text);
    }

    let data: OpenAIResponse;
    try {
      data = JSON.parse(text) as OpenAIResponse;
    } catch {
      throw new LLMError('GLM API: malformed JSON in response', response.status, text);
    }

    const choice = data.choices?.[0];
    const message = choice?.message;
    if (!choice || !message) {
      throw new LLMError('GLM API: no choices in response', response.status, text);
    }

    const toolCalls = message.tool_calls?.map(
      (tc): ToolCall => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.function.name, arguments: tc.function.arguments },
      })
    );
    const finish = choice.finish_reason;
    const finishReason: LLMCompletion['finishReason'] =
      finish === 'tool_calls' || finish === 'length' ? finish : 'stop';

    return {
      // `reasoning_content` (thinking) is deliberately not surfaced as content.
      content: message.content ?? '',
      model: data.model,
      usage: {
        inputTokens: data.usage?.prompt_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 0,
      },
      finishReason,
      ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    };
  }
}

const ERROR_EXCERPT_CHARS = 200;

function excerpt(text: string): string {
  return text.length > ERROR_EXCERPT_CHARS ? `${text.slice(0, ERROR_EXCERPT_CHARS)}…` : text;
}
