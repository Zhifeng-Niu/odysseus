import { describe, expect, it } from 'vitest';
import {
  ScriptedProvider,
  ScriptedExhaustedError,
  reply,
  callTool,
} from '../../src/llm/scripted.js';

describe('ScriptedProvider', () => {
  it('replays scripted completions in order and records each prompt', async () => {
    const provider = new ScriptedProvider([reply('first'), reply('second')]);

    expect(provider.getModel()).toBe('scripted');
    await expect(provider.complete('p1')).resolves.toEqual(reply('first'));
    await expect(provider.complete('p2')).resolves.toEqual(reply('second'));
    expect(provider.prompts).toEqual(['p1', 'p2']);
    expect(provider.remaining).toBe(0);
  });

  it('passes tool calls through untouched', async () => {
    const step = callTool('file-write', { path: 'a.txt', content: 'hi' });
    const provider = new ScriptedProvider([step]);

    const result = await provider.complete('do it');

    expect(result.toolCalls).toEqual([
      {
        id: 'call_0',
        type: 'function',
        function: { name: 'file-write', arguments: JSON.stringify({ path: 'a.txt', content: 'hi' }) },
      },
    ]);
    expect(result.finishReason).toBe('tool_calls');
  });

  it('records the options it was called with', async () => {
    const provider = new ScriptedProvider([reply('x')]);
    const options = { systemPrompt: 'sys', maxTokens: 10 };

    await provider.complete('p', options);

    expect(provider.options[0]).toBe(options);
  });

  it('throws ScriptedExhaustedError instead of improvising when steps run out', async () => {
    const provider = new ScriptedProvider([reply('only')]);
    await provider.complete('p1');

    await expect(provider.complete('p2')).rejects.toThrow(ScriptedExhaustedError);
    expect(provider.prompts).toEqual(['p1', 'p2']);
  });
});
