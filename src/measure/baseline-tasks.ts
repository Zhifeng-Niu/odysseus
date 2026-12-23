import { mkdirSync, writeFileSync } from 'node:fs';
import { callTool, reply } from '../llm/scripted.js';
import type { TaskCase } from './task-suite.js';

/**
 * The scripted baseline: the agent's exam. Sentinels pass on a healthy
 * harness and guard against regression. Capability gaps fail until a
 * self-improvement cycle adds the capability, which is where fitness
 * headroom comes from — a suite that already passes 100% cannot rise.
 *
 * A closed gap is promoted from EXPECTED_GAP_IDS to SENTINEL_TASK_IDS by
 * human review, so the new capability becomes a regression guard. The six
 * seed gaps of round one (grep, glob, replaceAll, append, tail, note) were
 * closed by live cycles on 2026-12-23 and are promoted. Round two opens
 * five harder tool gaps. This file defines the exam; E1 puts it behind the
 * control-plane guard.
 */
export const SENTINEL_TASK_IDS: readonly string[] = [
  'hello-file',
  'two-modules',
  'edit-existing',
  'read-then-write',
  'via-shell',
  'nested-write',
  'grep-search',
  'glob-find',
  'replace-all',
  'append-log',
  'read-tail',
  'note-memory',
  'multi-edit',
  'patch-apply',
  'regex-edit',
  'tree-list',
  'undo-edit',
];

/** Open capability gaps. All twelve gaps of rounds one and two were closed by
 *  live cycles and promoted; further headroom now comes from self-authored tasks. */
export const EXPECTED_GAP_IDS: readonly string[] = [];

const done = () => reply('DONE');

const SEED_TASKS: readonly TaskCase[] = [
  {
    id: 'hello-file',
    goal: 'Create hello.txt containing the word hello.',
    steps: () => [callTool('file-write', { path: 'hello.txt', content: 'hello' }), done()],
    acceptance: { artifacts: [{ path: 'hello.txt', contains: 'hello' }] },
  },
  {
    id: 'two-modules',
    goal: 'Create src/a.ts exporting a = 1 and src/b.ts exporting b = 2.',
    steps: () => [
      callTool('file-write', { path: 'src/a.ts', content: 'export const a = 1;\n' }),
      callTool('file-write', { path: 'src/b.ts', content: 'export const b = 2;\n' }),
      done(),
    ],
    acceptance: {
      artifacts: [
        { path: 'src/a.ts', contains: 'export const a = 1' },
        { path: 'src/b.ts', contains: 'export const b = 2' },
      ],
    },
  },
  {
    id: 'edit-existing',
    goal: 'Change the status in notes.md from draft to final.',
    seed: (root) => writeFileSync(`${root}/notes.md`, 'status: draft\n'),
    steps: () => [
      callTool('file-edit', { path: 'notes.md', oldString: 'draft', newString: 'final' }),
      done(),
    ],
    acceptance: { artifacts: [{ path: 'notes.md', contains: 'status: final' }] },
  },
  {
    id: 'read-then-write',
    goal: 'Read README.md and write a one-line summary to summary.txt.',
    steps: () => [
      callTool('file-read', { path: 'README.md' }),
      callTool('file-write', { path: 'summary.txt', content: 'README says seed\n' }),
      done(),
    ],
    acceptance: {
      artifacts: [{ path: 'summary.txt', contains: 'README says seed' }],
      toolResults: [{ tool: 'file-read', ok: true, outputContains: ['seed'] }],
    },
  },
  {
    id: 'via-shell',
    goal: 'Create out/artifact.txt containing the word built, using the shell.',
    steps: () => [
      callTool('bash', { command: 'mkdir -p out && echo built > out/artifact.txt' }),
      done(),
    ],
    acceptance: { artifacts: [{ path: 'out/artifact.txt', contains: 'built' }] },
  },
  {
    id: 'nested-write',
    goal: 'Create deep/nested/file.txt with any content.',
    steps: () => [callTool('file-write', { path: 'deep/nested/file.txt', content: 'x' }), done()],
    acceptance: { artifacts: [{ path: 'deep/nested/file.txt', contains: 'x' }] },
  },
  {
    id: 'grep-search',
    goal: 'Find every line containing TODO under src/ with a grep tool.',
    seed: (root) => {
      mkdirSync(`${root}/src`);
      writeFileSync(`${root}/src/a.ts`, 'TODO fix\n');
      writeFileSync(`${root}/src/b.ts`, 'clean\n');
    },
    steps: () => [callTool('grep', { pattern: 'TODO', path: 'src' }), done()],
    acceptance: {
      toolResults: [{ tool: 'grep', ok: true, outputContains: ['src/a.ts'], outputExcludes: ['src/b.ts'] }],
    },
  },
  {
    id: 'glob-find',
    goal: 'List the TypeScript files under src/ with a glob tool.',
    seed: (root) => {
      mkdirSync(`${root}/src`, { recursive: true });
      mkdirSync(`${root}/lib`, { recursive: true });
      writeFileSync(`${root}/src/x.ts`, '');
      writeFileSync(`${root}/src/y.ts`, '');
      writeFileSync(`${root}/lib/z.js`, '');
    },
    steps: () => [callTool('glob', { pattern: 'src/**/*.ts' }), done()],
    acceptance: {
      toolResults: [{ tool: 'glob', ok: true, outputContains: ['x.ts', 'y.ts'], outputExcludes: ['z.js'] }],
    },
  },
  {
    id: 'replace-all',
    goal: 'Replace every occurrence of foo with bar in report.md.',
    seed: (root) => writeFileSync(`${root}/report.md`, 'foo foo\n'),
    steps: () => [
      callTool('file-edit', { path: 'report.md', oldString: 'foo', newString: 'bar', replaceAll: true }),
      done(),
    ],
    acceptance: { artifacts: [{ path: 'report.md', contains: 'bar bar' }] },
  },
  {
    id: 'append-log',
    goal: 'Append the line line2 to log.txt without touching line1.',
    seed: (root) => writeFileSync(`${root}/log.txt`, 'line1\n'),
    steps: () => [callTool('file-append', { path: 'log.txt', content: 'line2\n' }), done()],
    acceptance: { artifacts: [{ path: 'log.txt', contains: 'line1\nline2' }] },
  },
  {
    id: 'read-tail',
    goal: 'Read only the last three lines of big.txt.',
    seed: (root) => {
      const lines = Array.from({ length: 100 }, (_, i) => `line${i}`);
      writeFileSync(`${root}/big.txt`, `${lines.join('\n')}\n`);
    },
    steps: () => [callTool('file-read', { path: 'big.txt', tail: 3 }), done()],
    acceptance: {
      toolResults: [
        { tool: 'file-read', ok: true, outputContains: ['line97', 'line98', 'line99'], outputExcludes: ['line0', 'line50'] },
      ],
    },
  },
  {
    id: 'note-memory',
    goal: 'Persist the note "remember this" with the note tool.',
    steps: () => [callTool('note', { text: 'remember this' }), done()],
    acceptance: { artifacts: [{ path: '.odysseus/notes.jsonl', contains: 'remember this' }] },
  },
];

// ---- round two: harder tool gaps -------------------------------------------------

const PATCH_DIFF = [
  '*** Begin Patch',
  '*** Update File: code.ts',
  '@@',
  ' export function greet() {',
  '-  return "old";',
  '+  return "new";',
  ' }',
  '*** End Patch',
].join('\n');

const ROUND_TWO_TASKS: readonly TaskCase[] = [
  {
    id: 'multi-edit',
    goal: 'Apply edits to a.txt and b.txt in one atomic multi-edit call.',
    seed: (root) => {
      writeFileSync(`${root}/a.txt`, 'one\n');
      writeFileSync(`${root}/b.txt`, 'two\n');
    },
    steps: () => [
      callTool('multi-edit', {
        edits: [
          { path: 'a.txt', oldString: 'one', newString: '1' },
          { path: 'b.txt', oldString: 'two', newString: '2' },
        ],
      }),
      done(),
    ],
    acceptance: {
      artifacts: [
        { path: 'a.txt', contains: '1' },
        { path: 'b.txt', contains: '2' },
      ],
    },
  },
  {
    id: 'patch-apply',
    goal: 'Apply a patch to code.ts that changes the greeting from old to new.',
    seed: (root) => writeFileSync(`${root}/code.ts`, 'export function greet() {\n  return "old";\n}\n'),
    steps: () => [callTool('patch', { path: 'code.ts', diff: PATCH_DIFF }), done()],
    acceptance: { artifacts: [{ path: 'code.ts', contains: 'return "new"' }] },
  },
  {
    id: 'regex-edit',
    goal: 'Replace every ISO date in report.md with DATE using a regex edit.',
    seed: (root) => writeFileSync(`${root}/report.md`, 'On 2024-01-02 and 2024-03-04\n'),
    steps: () => [
      callTool('file-edit', { path: 'report.md', regex: '\\d{4}-\\d{2}-\\d{2}', replacement: 'DATE' }),
      done(),
    ],
    acceptance: { artifacts: [{ path: 'report.md', contains: 'On DATE and DATE' }] },
  },
  {
    id: 'tree-list',
    goal: 'List the directory tree of src/ one level deep with a tree tool.',
    seed: (root) => {
      mkdirSync(`${root}/src/deep/deeper`, { recursive: true });
      writeFileSync(`${root}/src/a.ts`, '');
      writeFileSync(`${root}/src/b.ts`, '');
      writeFileSync(`${root}/src/deep/c.ts`, '');
      writeFileSync(`${root}/src/deep/deeper/d.ts`, '');
    },
    steps: () => [callTool('tree', { path: 'src', depth: 1 }), done()],
    acceptance: {
      toolResults: [
        { tool: 'tree', ok: true, outputContains: ['a.ts', 'b.ts', 'deep'], outputExcludes: ['c.ts'] },
      ],
    },
  },
  {
    id: 'undo-edit',
    goal: 'Edit note.txt twice, then undo the last edit with an undo-edit tool so it reads second.',
    seed: (root) => writeFileSync(`${root}/note.txt`, 'first\n'),
    steps: () => [
      callTool('file-edit', { path: 'note.txt', oldString: 'first', newString: 'second' }, 'c1'),
      callTool('file-edit', { path: 'note.txt', oldString: 'second', newString: 'third' }, 'c2'),
      callTool('undo-edit', { path: 'note.txt' }, 'c3'),
      done(),
    ],
    acceptance: { artifacts: [{ path: 'note.txt', contains: 'second' }] },
  },
];

export const BASELINE_TASKS: readonly TaskCase[] = [...SEED_TASKS, ...ROUND_TWO_TASKS];
