// A push writes a session's knowledge entry from outside: another tool holds
// what it learned of a session, and `bellwether knowledge put` hands it to the
// daemon one JSON line per session (issue #501). Bellwether stores only what a
// line gives it. It opens no transcript, calls no model, and knows no tool
// that speaks this format.
//
// A push never replaces a paragraph the agent or its parent wrote, because
// that paragraph is the agent's own claim about its work. A later push may
// replace the paragraph an earlier push wrote, so keywords that improve
// improve the entry, unless the push asks to leave every paragraph it finds
// (`ifAbsent`). A value an entry already holds is never replaced, and a field
// it lacks, such as the agent's signing handle, is filled in. A line whose
// paragraph fails the rule set writes nothing at all.
import os from 'node:os';
import { harnessNamed } from './harnesses/index.ts';
import { knowledgeKey, newKnowledgeEntry, type KnowledgeCard, type KnowledgeDescription, type KnowledgeEntry, type KnowledgeParts } from './knowledge.ts';
import { checkKnowledgeShape, shapeKnowledge } from './knowledge-shape.ts';
import { localMachineId } from './machine-identity.ts';
import { store } from './store/index.ts';

/** The machine a push writes to: this one, which owns the entries it holds. */
function here(): { host: string; machineId: string } {
  return { host: os.hostname(), machineId: localMachineId() };
}

/** The most characters a pusher's label may have. */
export const PUSHED_BY_MAX = 60;

/** One line of `bellwether knowledge put`, read and checked. `parts` of null records the facts of a session only. */
export interface KnowledgePut {
  /** The label the pusher goes by, which an entry keeps and a search result shows. */
  pushedBy: string;
  card: { kind: string; session: string; cwd: string; repo?: string; branch?: string; route?: string; routeTier?: string };
  handle?: string;
  knownAsOf?: string;
  transcriptPath?: string;
  parts: KnowledgeParts | null;
}
/** What one line did, as `knowledge put` prints it back, one JSON line per input line. */
export interface KnowledgePutOutcome {
  result: 'written' | 'kept' | 'noted' | 'refused';
  key?: string;
  /** For `kept`: who wrote the paragraph that stands. */
  by?: KnowledgeDescription['writtenBy'];
  /** For `refused`: every finding of the rule set, and the line wrote nothing. */
  findings?: string[];
}

export type KnowledgePutParsed = { ok: true; put: KnowledgePut } | { ok: false; key?: string; findings: string[] };

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
const HANDLE = /^\S{1,80}$/;

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() : undefined;
}

function optional(value: unknown, name: string, findings: string[]): string | undefined {
  if (value === undefined || value === null) return undefined;
  const read = text(value);
  if (read === undefined) findings.push(`${name} must be a string.`);
  else if (read !== '') return read;
  return undefined;
}

/**
 * Read one line of `knowledge put`. A missing part of the paragraph is not a
 * refusal here: a line with none records the session's facts only, and a line
 * whose paragraph is missing a part is refused by the rule set in the write.
 */
export function parseKnowledgePut(value: unknown): KnowledgePutParsed {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, findings: ['A line must be a JSON object.'] };
  const line = value as Record<string, unknown>;
  const findings: string[] = [];
  const pushedBy = text(line['pushedBy']);
  if (!pushedBy) findings.push('pushedBy names the tool that pushes the line, in one word.');
  else if (pushedBy.length > PUSHED_BY_MAX) findings.push(`pushedBy is longer than ${PUSHED_BY_MAX} characters.`);
  const kind = text(line['kind']);
  if (!kind) findings.push('kind names the harness, such as claude or pi.');
  else if (!harnessNamed(kind)) findings.push(`kind ${kind} names no harness Bellwether knows.`);
  const session = text(line['session']);
  if (!session) findings.push('session names the harness session the entry goes by.');
  const key = kind && session ? knowledgeKey(kind, session) : undefined;
  if (line['cwd'] !== undefined && line['cwd'] !== null && typeof line['cwd'] !== 'string') findings.push('cwd is the directory the session ran in, as a string, empty when unknown.');
  const cwd = typeof line['cwd'] === 'string' ? (line['cwd'] as string).trim() : '';
  const repo = optional(line['repo'], 'repo', findings);
  const branch = optional(line['branch'], 'branch', findings);
  const route = optional(line['route'], 'route', findings);
  const routeTier = optional(line['routeTier'], 'routeTier', findings);
  const card: KnowledgePut['card'] = { kind: kind ?? '', session: session ?? '', cwd, ...(repo ? { repo } : {}), ...(branch ? { branch } : {}), ...(route ? { route } : {}), ...(routeTier ? { routeTier } : {}) };
  const handle = optional(line['handle'], 'handle', findings);
  if (handle !== undefined && !HANDLE.test(handle)) findings.push('handle is the agent\'s signing handle, one word of at most 80 characters.');
  const knownAsOf = optional(line['knownAsOf'], 'knownAsOf', findings);
  if (knownAsOf !== undefined && (!ISO_INSTANT.test(knownAsOf) || Number.isNaN(Date.parse(knownAsOf)))) findings.push('knownAsOf is the end of the last working turn, as an ISO 8601 instant.');
  const transcriptPath = optional(line['transcriptPath'], 'transcriptPath', findings);
  const partNames = ['workedOn', 'canAnswer', 'wouldReread', 'doNotResume'] as const;
  const given = partNames.filter((name) => line[name] !== undefined && line[name] !== null && line[name] !== '');
  if (given.length > 0 && given.length < partNames.length) {
    for (const name of partNames) if (!given.includes(name)) findings.push(`A paragraph needs ${name}. Leave all four parts out to record the session's facts only.`);
  }
  for (const name of partNames) {
    if (line[name] !== undefined && line[name] !== null && typeof line[name] !== 'string') findings.push(`${name} must be a string.`);
  }
  const parts: KnowledgeParts | null = given.length === partNames.length
    ? { workedOn: String(line['workedOn']), canAnswer: String(line['canAnswer']), wouldReread: String(line['wouldReread']), doNotResume: String(line['doNotResume']) }
    : null;
  if (findings.length) return { ok: false, ...(key ? { key } : {}), findings };
  return { ok: true, put: { pushedBy: pushedBy as string, card, ...(handle ? { handle } : {}), ...(knownAsOf ? { knownAsOf } : {}), ...(transcriptPath ? { transcriptPath } : {}), parts } };
}

/** Keep the paragraph that stands, and fill only what the entry lacks. */
function fill(kept: KnowledgeEntry, put: KnowledgePut): void {
  const card = kept.card as KnowledgeCard;
  if (!card.cwd && put.card.cwd) card.cwd = put.card.cwd;
  if (!card.repo && put.card.repo) card.repo = put.card.repo;
  if (!card.branch && put.card.branch) card.branch = put.card.branch;
  if (!card.route && put.card.route) card.route = put.card.route;
  if (!card.routeTier && put.card.routeTier) card.routeTier = put.card.routeTier;
  if (!kept.handle && put.handle) kept.handle = put.handle;
  if (!kept.knownAsOf && put.knownAsOf) kept.knownAsOf = put.knownAsOf;
  if (put.transcriptPath && !kept.transcript?.path) kept.transcript = { ...kept.transcript, path: put.transcriptPath };
}

/**
 * Apply one checked line to the store. With `ifAbsent`, a paragraph the entry
 * already holds stands, whoever pushed it. Without it, a push may replace the
 * paragraph an earlier push wrote, and never one an agent or its parent wrote.
 * The store call is one read and one write in this process, the daemon, the
 * only writer of entries.
 */
export function applyKnowledgePut(put: KnowledgePut, ifAbsent: boolean, at = new Date().toISOString()): KnowledgePutOutcome[] {
  const key = knowledgeKey(put.card.kind, put.card.session);
  let description: KnowledgeDescription | undefined;
  if (put.parts) {
    const findings = checkKnowledgeShape(put.parts);
    if (findings.length) return [{ result: 'refused', key, findings: findings.map((finding) => finding.message) }];
    description = { ...shapeKnowledge(put.parts, 'pushed', at), pushedBy: put.pushedBy };
  }
  const existing = store().knowledge(key);
  const current = existing?.description;
  if (put.parts && current) {
    if (current.writtenBy !== 'pushed' || ifAbsent) {
      if (existing) store().updateKnowledge(key, (kept) => fill(kept, put));
      return [{ result: 'kept', key, by: current.writtenBy }];
    }
  }
  if (!existing) {
    const card: KnowledgeCard = { ...put.card, ...here() };
    const entry = newKnowledgeEntry(card);
    if (put.handle) entry.handle = put.handle;
    if (put.knownAsOf) entry.knownAsOf = put.knownAsOf;
    if (put.transcriptPath) entry.transcript = { path: put.transcriptPath };
    if (description) entry.description = description;
    store().putKnowledge(entry);
    return [{ result: description ? 'written' : 'noted', key }];
  }
  store().updateKnowledge(key, (kept) => {
    fill(kept, put);
    if (description) kept.description = description;
  });
  return [{ result: description ? 'written' : 'noted', key }];
}
