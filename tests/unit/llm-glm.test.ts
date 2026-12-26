import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GLMProvider, LLMError } from '../../src/llm/glm.js';
import type { ToolSpec } from '../../src/llm/provider.js';

const BASE = 'https://llm.example.test/v4';
const KEY = 'test-key';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function completion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'cmpl-1',
    model: 'glm-5.2',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'pong' },
        finish_reason: 'stop',
        ...overrides,
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
  };
}

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function makeProvider(): GLMProvider {
  return new GLMProvider({
    apiKey: KEY,
    model: 'glm-5.2',
    baseUrl: BASE,
    retryBaseDelayMs: 1,
  });
}

describe('GLMProvider.complete', () => {
  it('sends an OpenAI-compatible request with bearer auth and the conversation', async () => {
    fetchMock.mockResolvedValue(jsonResponse(completion()));
    const tools: ToolSpec[] = [
      {
        type: 'function',
        function: {
          name: 'file-read',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      },
    ];

    await makeProvider().complete('hello', {
      systemPrompt: 'be terse',
      history: [
        { role: 'user', content: 'earlier' },
        { role: 'assistant', content: 'earlier reply', toolCalls: [
          { id: 'c1', type: 'function', function: { name: 'file-read', arguments: '{}' } },
        ] },
        { role: 'tool', content: 'file body', toolCallId: 'c1' },
      ],
      tools,
      toolChoice: 'auto',
      maxTokens: 99,
      temperature: 0.1,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${BASE}/chat/completions`);
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'glm-5.2',
      messages: [
        { role: 'system', content: 'be terse' },
        { role: 'user', content: 'earlier' },
        {
          role: 'assistant',
          content: 'earlier reply',
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'file-read', arguments: '{}' } },
          ],
        },
        { role: 'tool', content: 'file body', tool_call_id: 'c1' },
        { role: 'user', content: 'hello' },
      ],
      temperature: 0.1,
      max_tokens: 99,
      tools,
      tool_choice: 'auto',
    });
  });

  it('omits the user message when the prompt is empty (continue from history)', async () => {
    fetchMock.mockResolvedValue(jsonResponse(completion()));

    await makeProvider().complete('', { history: [{ role: 'user', content: 'go on' }] });

    const body = JSON.parse(String(fetchMock.mock.calls[0]![1].body));
    expect(body.messages).toEqual([{ role: 'user', content: 'go on' }]);
    expect(body.tools).toBeUndefined();
  });

  it('parses content, usage, finish reason and model', async () => {
    fetchMock.mockResolvedValue(jsonResponse(completion()));

    const result = await makeProvider().complete('ping');

    expect(result).toEqual({
      content: 'pong',
      model: 'glm-5.2',
      usage: { inputTokens: 12, outputTokens: 3 },
      finishReason: 'stop',
    });
  });

  it('parses tool calls and tolerates null content with reasoning_content', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        completion({
          message: {
            role: 'assistant',
            content: null,
            reasoning_content: 'The user wants a file read, so I should call the tool.',
            tool_calls: [
              {
                id: 'call_9',
                type: 'function',
                function: { name: 'file-read', arguments: '{"path":"a.txt"}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        })
      )
    );

    const result = await makeProvider().complete('read a.txt');

    expect(result.content).toBe('');
    expect(result.finishReason).toBe('tool_calls');
    expect(result.toolCalls).toEqual([
      {
        id: 'call_9',
        type: 'function',
        function: { name: 'file-read', arguments: '{"path":"a.txt"}' },
      },
    ]);
  });

  it('throws LLMError with status and body on a 4xx and does not retry', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'bad key' } }, 401));

    const pending = makeProvider().complete('ping');

    await expect(pending).rejects.toBeInstanceOf(LLMError);
    await expect(pending).rejects.toMatchObject({ status: 401 });
    await expect(pending).rejects.toThrow(/bad key/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a 5xx and succeeds on the next attempt', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'boom' }, 500))
      .mockResolvedValueOnce(jsonResponse(completion()));

    await expect(makeProvider().complete('ping')).resolves.toMatchObject({ content: 'pong' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up after three attempts on persistent 5xx', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ error: 'down' }, 503));

    await expect(makeProvider().complete('ping')).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('rides out a dropped connection with more patience than an HTTP error', async () => {
    // Seen live: a network drop of a few seconds, right after an hour of
    // waypoint work, cost the whole run. A connection error is retried
    // longer than a server that says no.
    const dropped = () => Promise.reject(new TypeError('fetch failed'));
    fetchMock
      .mockImplementationOnce(dropped)
      .mockImplementationOnce(dropped)
      .mockImplementationOnce(dropped)
      .mockImplementationOnce(dropped)
      .mockResolvedValueOnce(jsonResponse(completion()));

    await expect(makeProvider().complete('ping')).resolves.toMatchObject({ content: 'pong' });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('throws LLMError when the response has no choices', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 'x', model: 'glm-5.2', choices: [] }));

    await expect(makeProvider().complete('ping')).rejects.toThrow(/no choices/);
  });
});
