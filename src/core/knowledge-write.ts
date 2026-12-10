// The write side of an agent's knowledge entry (issue #501): the paragraph an
// agent leaves about itself, and the one its parent may leave about it.
//
// A session writes its own entry. The daemon resolves the caller by the child
// record it holds or by the session's own registry, never by an environment
// variable, and the entry is keyed by the harness session, so a resume, an
// adoption or a teleport finds the same entry again.
//
// A parent may write a child's paragraph, which the entry marks as written by
// the parent, because a reader weighs a parent's claim differently from an
// agent's own. A parent cannot write for a child on another machine: that
// machine's daemon owns the entry, because only it knows that machine's id.
//
// The paragraph goes through `src/core/knowledge-shape.ts` before anything is
// written, so a status report and a credential are refused with every finding
// at once, and nothing rewrites a stored paragraph on its own.
import { childOfCaller, localParentOf } from './report.ts';
import { readParent } from './registry.ts';
import { hostOf } from './machine.ts';
import { cardOfChild, ensureEntry, learnChild, learnOwn, parentRelater } from './knowledge-lineage.ts';
import type { KnowledgeDescription, KnowledgeEntry, KnowledgeParts } from './knowledge.ts';
import { checkKnowledgeShape, shapeKnowledge } from './knowledge-shape.ts';
import { readRelayRecord } from './relay-records.ts';
import { store } from './store/index.ts';
import { localMachineId } from './machine-identity.ts';
import os from 'node:os';
import type { CallerIdentity, ChildRecord, ParentRecord } from './types.ts';
import { AGENT_PATCH_TOOL } from './tool-names.ts';

/** The tool, and its field, a session calls to write its own entry, or its child's. */
export const KNOWLEDGE_WRITE_FIELD = `${AGENT_PATCH_TOOL} with the knowledge field`;

/** The four parts, read from a tool call or a command line, in the names a caller uses. */
export function knowledgeParts(input: { worked_on?: unknown; can_answer?: unknown; would_reread?: unknown; do_not_resume?: unknown }): KnowledgeParts {
  const part = (value: unknown): string => (typeof value === 'string' ? value : '');
  return { workedOn: part(input.worked_on), canAnswer: part(input.can_answer), wouldReread: part(input.would_reread), doNotResume: part(input.do_not_resume) };
}

/** The four parts, as the shell command's flags name them. */
export function knowledgePartsOfFlags(flags: { worked_on?: string; can_answer?: string; would_reread?: string; do_not_resume?: string }): KnowledgeParts {
  return { workedOn: flags.worked_on ?? '', canAnswer: flags.can_answer ?? '', wouldReread: flags.would_reread ?? '', doNotResume: flags.do_not_resume ?? '' };
}

/**
 * Write the entry of the session that called, from its own record or its
 * child record. Parts of null clear the paragraph and keep the entry.
 */
export function writeOwnKnowledge(caller: CallerIdentity, parentId: string, parts: KnowledgeParts | null, at = new Date().toISOString()): string {
  const parent = readParent(parentId);
  if (!parent) throw new Error(`No Bellwether registry for ${parentId}, so there is no session whose knowledge this call could write.`);
  const found = childOfCaller(caller);
  if (found && hostOf(found.child) !== 'local') {
    throw new Error(`${found.child.name} runs on machine ${hostOf(found.child)}, whose own Bellwether daemon keeps its entry. Call ${KNOWLEDGE_WRITE_FIELD} from that session, or run bellwether knowledge write there, and nothing is written here.`);
  }
  const learned = found ? learnChild(found.parent, found.child) : undefined;
  const entry = learned ?? learnOwn(parent, undefined, at);
  return describe(entry, parts, parent, undefined);
}

/** Write a child's entry, as its parent, which the entry marks as the parent's words. Parts of null clear it. */
export function writeChildKnowledge(parent: ParentRecord, child: ChildRecord, parts: KnowledgeParts | null): string {
  if (hostOf(child) !== 'local') {
    throw new Error(`${child.name} runs on machine ${hostOf(child)}, whose own Bellwether daemon keeps its entry. That machine's session writes its own paragraph, and this session cannot write it from here.`);
  }
  const entry = learnChild(parent, child) ?? ensureEntry(cardOfChild(child));
  return describe(entry, parts, parent, parent.id);
}

/**
 * Write an entry from a shell: the command names the child it stands for, and
 * this machine's registry or relay record names the session. It is how a
 * session with no Bellwether adapter leaves a paragraph before it is retired.
 */
export function writeKnowledgeByChildId(childId: string, parts: KnowledgeParts): string {
  const local = localParentOf(childId);
  if (local) {
    const learned = learnChild(local.parent, local.child);
    if (!learned) throw new Error(`The record of child ${childId} names no harness session, so there is no session an entry could outlive. Bellwether writes the entry when herdr reports the session, which is the pane's agent session.`);
    return describe(learned, parts, local.parent, undefined);
  }
  const relay = readRelayRecord(childId);
  if (relay && !relay.retiredAt) {
    const session = relay.session;
    if (!session) throw new Error(`Child ${childId} is a child of a parent on another machine, and this machine never saw its harness session, so there is no entry to write here. Its own session writes the paragraph with ${KNOWLEDGE_WRITE_FIELD}.`);
    const entry = ensureEntry({ kind: relay.kind, session, host: os.hostname(), machineId: localMachineId(), cwd: relay.cwd ?? '' });
    return describe(entry, parts, undefined, undefined);
  }
  throw new Error(`No Bellwether record on this machine holds child ${childId}, so there is no session an entry could outlive. A live session writes its own with ${KNOWLEDGE_WRITE_FIELD}, or an adopted session with bellwether knowledge write --child <id>.`);
}

/** The findings a paragraph would draw, for a caller that asks before it writes. */
export function knowledgeFindingsOf(parts: KnowledgeParts) {
  return checkKnowledgeShape(parts);
}

/** Write one description onto an entry that exists, or clear it, and word the answer. */
function describe(entry: KnowledgeEntry, parts: KnowledgeParts | null, parent: ParentRecord | undefined, writtenFor: string | undefined): string {
  if (parts === null) {
    const had = entry.description !== undefined;
    const cleared = store().updateKnowledge(entry.key, (kept) => {
      delete kept.description;
    });
    if (!cleared) throw new Error(`The entry ${entry.key} went while its description was being cleared, so nothing was recorded.`);
    return had
      ? `Cleared the paragraph of the knowledge entry ${entry.key}, and its author with it. The entry keeps the rest, so a search still finds the agent and sorts it below each agent that wrote a paragraph.`
      : `The knowledge entry ${entry.key} holds no paragraph, so there was nothing to clear.`;
  }
  const writtenBy: KnowledgeDescription['writtenBy'] = writtenFor ? 'parent' : 'agent';
  const description = shapeKnowledge(parts, writtenBy);
  const written = store().updateKnowledge(entry.key, (kept) => {
    kept.description = { ...description, ...(writtenFor ? { writtenFor } : {}) };
  });
  if (!written) throw new Error(`The entry ${entry.key} went while its description was being written, so nothing was recorded.`);
  const who = writtenBy === 'parent' ? `as written by ${parent ? parentRelater(parent).name : 'its parent'}` : 'as you wrote it';
  // The recency a reader weighs is the end of the agent's last working turn, which the watcher writes (issue #501).
  const recency = written.knownAsOf
    ? `and sees that your last working turn ended at ${written.knownAsOf} beside it.`
    : 'and will sort it by the end of your next working turn, which the daemon records as it happens.';
  const lines = [
    `Recorded the knowledge entry ${entry.key}, ${who}: ${description.text.length} characters in four parts.`,
    `A reader finds it by ${entry.card.kind} session, the names ${entry.names.length ? entry.names.join(', ') : '(none yet)'} and the folder ${entry.card.cwd || '(unnamed)'}, ${recency}`,
    'It stays on this machine with mode 0600. Do not quote a private repository name from it into a pull request, a ticket or a commit.',
  ];
  return lines.join('\n');
}
