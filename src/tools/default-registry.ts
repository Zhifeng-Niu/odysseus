import { ToolRegistry } from './registry.js';
import { FileAppendTool, FileEditTool, FileReadTool, FileWriteTool, MultiEditTool } from './file.js';
import { BashTool } from './bash.js';
import { GitTool } from './git.js';
import { PatchTool } from './patch.js';
import { GrepTool } from './grep.js';
import { GlobTool } from './glob.js';
import { TreeTool } from './tree.js';
import { NoteTool } from './note.js';
import { TaskLintTool } from './task-lint.js';
import { UndoEditTool } from './undo.js';
import { TypecheckTool } from './typecheck.js';
import { FitnessTool } from './fitness.js';
import { RedCheckTool } from './red-check.js';
import { gateToolCall } from '../agent/budget.js';
import { setBeforeToolCallHook } from './registry.js';

/** The agent's full toolset. New tools register here to become part of fitness. */
export function createDefaultRegistry(): ToolRegistry {
  setBeforeToolCallHook(gateToolCall);
  const registry = new ToolRegistry();
  registry.register(new FileReadTool());
  registry.register(new FileWriteTool());
  registry.register(new FileAppendTool());
  registry.register(new FileEditTool());
  registry.register(new MultiEditTool());
  registry.register(new PatchTool());
  registry.register(new BashTool());
  registry.register(new GitTool());
  registry.register(new GrepTool());
  registry.register(new GlobTool());
  registry.register(new TreeTool());
  registry.register(new NoteTool());
  registry.register(new TaskLintTool());
  registry.register(new UndoEditTool());
  registry.register(new TypecheckTool());
  registry.register(new FitnessTool());
  registry.register(new RedCheckTool());
  return registry;
}
