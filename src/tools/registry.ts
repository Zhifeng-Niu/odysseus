import type { Tool, ToolContext, ToolResult, ToolSpec } from './types.js';

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  /** Last write wins on a name collision; registration sites own that risk. */
  register(tool: Tool): void {
    this.tools.set(tool.name, tool);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  listSpecs(): ToolSpec[] {
    return Array.from(this.tools.values(), (tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
  }

  /** Unknown tools are not mutating: dispatch rejects them before any write. */
  mayMutate(name: string, args: Record<string, unknown>): boolean {
    const tool = this.tools.get(name);
    if (!tool) return false;
    return tool.mutates ? tool.mutates(args) : true;
  }

  async dispatch(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { ok: false, error: `Unknown tool: ${name}` };
    }
    try {
      return await tool.execute(args, ctx);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
