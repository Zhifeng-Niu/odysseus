import { ToolRegistry } from './registry.js';
import { FileAppendTool, FileEditTool, FileReadTool, FileWriteTool } from './file.js';
import { BashTool } from './bash.js';
import { GitTool } from './git.js';
import { GrepTool } from './grep.js';
import { GlobTool } from './glob.js';

/** The agent's full toolset. New tools register here to become part of fitness. */
export function createDefaultRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(new FileReadTool());
  registry.register(new FileWriteTool());
  registry.register(new FileAppendTool());
  registry.register(new FileEditTool());
  registry.register(new BashTool());
  registry.register(new GitTool());
  registry.register(new GrepTool());
  registry.register(new GlobTool());
  return registry;
}
