import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type DirectionStatus = 'open' | 'pursuing' | 'achieved' | 'abandoned';

/** A direction the agent chose for itself: a falsifiable hypothesis about its own capability. */
export interface Direction {
  id: string;
  status: DirectionStatus;
  aspiration: string;
  rationale: string;
  /** Where in experience this came from (waypoint goal, number, event). */
  evidence: string;
  expectedDimension: string;
  /** The frozen self-authored task that verifies this direction, once authored. */
  taskId?: string;
  /** One sentence from the reflection on what the task should look like. */
  hint?: string;
}

export interface SelfModel {
  /** Verified capabilities: task ids that pass. Generated, never self-reported. */
  capabilities: readonly string[];
  weaknesses: readonly string[];
  directions: readonly Direction[];
  uncertainties: readonly string[];
}

export const EMPTY_SELF_MODEL: SelfModel = {
  capabilities: [],
  weaknesses: [],
  directions: [],
  uncertainties: [],
};

const DIRECTION_LINE = /^- \[(open|pursuing|achieved|abandoned)\] ([a-z0-9][a-z0-9-]*): (.*)$/;
const SEGMENT_SEPARATOR = ' | ';

export function parseSelfModel(markdown: string): SelfModel {
  const model = {
    capabilities: [] as string[],
    weaknesses: [] as string[],
    directions: [] as Direction[],
    uncertainties: [] as string[],
  };
  let section: keyof typeof model | null = null;
  for (const raw of markdown.split('\n')) {
    const line = raw.trimEnd();
    if (line.startsWith('## ')) {
      const title = line.slice(3).trim();
      section =
        title === 'I can'
          ? 'capabilities'
          : title === 'I am weak at'
            ? 'weaknesses'
            : title === 'I want to become'
              ? 'directions'
              : title === 'I am unsure about'
                ? 'uncertainties'
                : null;
      continue;
    }
    if (section === null || !line.startsWith('- ')) continue;
    if (section === 'directions') {
      const direction = parseDirection(line);
      if (direction) model.directions.push(direction);
      continue;
    }
    const body = line.slice(2).trim();
    if (body.length > 0) model[section].push(body);
  }
  return model;
}

export function renderSelfModel(model: SelfModel): string {
  const lines = ['# Self-model', '', '## I can'];
  lines.push(...(model.capabilities.length > 0 ? model.capabilities.map((c) => `- ${c}`) : ['- nothing verified yet']));
  lines.push('', '## I am weak at');
  lines.push(...model.weaknesses.map((w) => `- ${w}`));
  lines.push('', '## I want to become');
  lines.push(...model.directions.map(renderDirection));
  lines.push('', '## I am unsure about');
  lines.push(...model.uncertainties.map((u) => `- ${u}`), '');
  return lines.join('\n');
}

export function withDirection(model: SelfModel, direction: Direction): SelfModel {
  const others = model.directions.filter((d) => d.id !== direction.id);
  return { ...model, directions: [...others, direction] };
}

export function withDirectionStatus(
  model: SelfModel,
  id: string,
  status: DirectionStatus,
  patch: Partial<Direction> = {}
): SelfModel {
  return {
    ...model,
    directions: model.directions.map((d) => (d.id === id ? { ...d, ...patch, status } : d)),
  };
}

export function addWeakness(model: SelfModel, text: string): SelfModel {
  return addUnique(model, 'weaknesses', text);
}

export function addUncertainty(model: SelfModel, text: string): SelfModel {
  return addUnique(model, 'uncertainties', text);
}

export function withCapabilities(model: SelfModel, ids: readonly string[]): SelfModel {
  return { ...model, capabilities: [...ids] };
}

export function openDirections(model: SelfModel): readonly Direction[] {
  return model.directions.filter((d) => d.status === 'open');
}

export function pursuingDirections(model: SelfModel): readonly Direction[] {
  return model.directions.filter((d) => d.status === 'pursuing');
}

export function formatSelfModelForPrompt(model: SelfModel): string {
  const lines = [`I can: ${model.capabilities.length > 0 ? model.capabilities.join(', ') : 'nothing verified yet'}`];
  if (model.weaknesses.length > 0) {
    lines.push('I am weak at:', ...model.weaknesses.map((w) => `- ${w}`));
  }
  if (model.directions.length > 0) {
    lines.push('I want to become:', ...model.directions.map((d) => `- [${d.status}] ${d.id}: ${d.aspiration}`));
  }
  if (model.uncertainties.length > 0) {
    lines.push('I am unsure about:', ...model.uncertainties.map((u) => `- ${u}`));
  }
  return lines.join('\n');
}

export async function loadSelfModel(path: string): Promise<SelfModel> {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return EMPTY_SELF_MODEL;
  }
  return parseSelfModel(raw);
}

export async function saveSelfModel(path: string, model: SelfModel): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, renderSelfModel(model), 'utf8');
}

function parseDirection(body: string): Direction | null {
  const match = DIRECTION_LINE.exec(body);
  if (!match) return null;
  const status = match[1];
  const id = match[2];
  const rest = match[3] ?? '';
  if (status === undefined || !isDirectionStatus(status) || id === undefined) return null;
  const [aspiration = '', ...segments] = rest.split(SEGMENT_SEPARATOR);
  let rationale = '';
  let evidence = '';
  let expectedDimension = '';
  let taskId: string | undefined;
  let hint: string | undefined;
  for (const segment of segments) {
    if (segment.startsWith('because ')) rationale = segment.slice(8).trim();
    else if (segment.startsWith('evidence ')) evidence = segment.slice(9).trim();
    else if (segment.startsWith('dimension ')) expectedDimension = segment.slice(10).trim();
    else if (segment.startsWith('task ')) taskId = segment.slice(5).trim();
    else if (segment.startsWith('hint ')) hint = segment.slice(5).trim();
  }
  if (aspiration.length === 0 || rationale.length === 0) return null;
  return {
    id,
    status,
    aspiration: aspiration.trim(),
    rationale,
    evidence,
    expectedDimension,
    ...(taskId !== undefined ? { taskId } : {}),
    ...(hint !== undefined ? { hint } : {}),
  };
}

function isDirectionStatus(value: string): value is DirectionStatus {
  return value === 'open' || value === 'pursuing' || value === 'achieved' || value === 'abandoned';
}

function renderDirection(direction: Direction): string {
  const segments = [
    `[${direction.status}] ${direction.id}: ${direction.aspiration}`,
    `because ${direction.rationale}`,
    `evidence ${direction.evidence}`,
    `dimension ${direction.expectedDimension}`,
    ...(direction.taskId !== undefined ? [`task ${direction.taskId}`] : []),
    ...(direction.hint !== undefined ? [`hint ${direction.hint}`] : []),
  ];
  return `- ${segments.join(SEGMENT_SEPARATOR)}`;
}

const MAX_LIST_LENGTH = 8;

function addUnique(model: SelfModel, key: 'weaknesses' | 'uncertainties', text: string): SelfModel {
  if (text.trim().length === 0 || model[key].includes(text)) return model;
  // A list the model can actually read beats a complete one: oldest drop first.
  const next = [...model[key], text];
  return { ...model, [key]: next.length > MAX_LIST_LENGTH ? next.slice(-MAX_LIST_LENGTH) : next };
}
