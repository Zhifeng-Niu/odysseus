import { describe, expect, it } from 'vitest';
import { ToolRegistry } from '../../src/tools/registry.js';
import type { Tool, ToolContext } from '../../src/tools/types.js';

const ctx: ToolContext = { cwd: '/tmp' };

function fakeTool(name: string, overrides: Partial<Tool> = {}): Tool {
  return {
    name,
    description: `fake ${name}`,
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ ok: true, value: name }),
    ...overrides,
  };
}

describe('ToolRegistry', () => {
  it('registers, looks up and lists tool specs in the LLM wire format', () => {
    const registry = new ToolRegistry();
    const tool = fakeTool('alpha', {
      parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
    });
    registry.register(tool);
    registry.register(fakeTool('beta'));

    expect(registry.get('alpha')).toBe(tool);
    expect(registry.get('nope')).toBeUndefined();
    expect(registry.listSpecs().map((spec) => spec.function.name)).toEqual(['alpha', 'beta']);
    expect(registry.listSpecs()[0]).toEqual({
      type: 'function',
      function: { name: 'alpha', description: 'fake alpha', parameters: tool.parameters },
    });
  });

  it('returns a structured error for an unknown tool instead of throwing', async () => {
    const registry = new ToolRegistry();

    await expect(registry.dispatch('ghost', {}, ctx)).resolves.toEqual({
      ok: false,
      error: 'Unknown tool: ghost',
    });
  });

  it('converts a thrown tool error into a structured error result', async () => {
    const registry = new ToolRegistry();
    registry.register(
      fakeTool('boom', { execute: async () => Promise.reject(new Error('exploded')) })
    );

    await expect(registry.dispatch('boom', {}, ctx)).resolves.toEqual({
      ok: false,
      error: 'exploded',
    });
  });

  it('treats tools as mutating unless they declare otherwise', () => {
    const registry = new ToolRegistry();
    registry.register(fakeTool('writer'));
    registry.register(fakeTool('reader', { mutates: () => false }));
    registry.register(fakeTool('git', { mutates: (args) => args.operation === 'commit' }));

    expect(registry.mayMutate('writer', {})).toBe(true);
    expect(registry.mayMutate('reader', {})).toBe(false);
    expect(registry.mayMutate('git', { operation: 'commit' })).toBe(true);
    expect(registry.mayMutate('git', { operation: 'log' })).toBe(false);
    expect(registry.mayMutate('ghost', {})).toBe(false);
  });
});
