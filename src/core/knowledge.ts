// What one agent leaves behind when the registry forgets it: a paragraph that
// says when to resume it, and the card a resume needs once nothing else holds
// the session (issue #501).
//
// The key is the harness kind and the session id, because everything else the
// registry names an agent by changes. A resume as a new child, an adoption and
// a teleport each give it another child id, and a name can collide with another
// agent's. The session is what the harness reopens, so the session is what the
// entry outlives.
//
// The paragraph is a claim the agent writes about itself, never a fact
// Bellwether checks. What the entry records beside it is what a reader can
// weigh: when the agent last worked, what a resume would cost in context, and
// who its parent was at each stage of its life.

/** The most an agent may write in its four parts together. */
export const KNOWLEDGE_DESCRIPTION_MAX = 600;

/** How many relations an entry keeps, newest first. */
export const KNOWLEDGE_LINEAGE_MAX = 10;

/**
 * The four parts of a description, in the order a reader asks them. Each is
 * one sentence or clause; Bellwether joins them into one paragraph and refuses
 * a paragraph longer than `KNOWLEDGE_DESCRIPTION_MAX`.
 */
export interface KnowledgeParts {
  /** What the agent worked on, in one clause. */
  workedOn: string;
  /** What it can answer from memory, without reading the tree now. */
  canAnswer: string;
  /** What it would have to read again before answering. */
  wouldReread: string;
  /** When a reader should not resume it, which is the cheapest and most useful line. */
  doNotResume: string;
}

/** A description as the entry keeps it: the parts, the paragraph they make, and who wrote it. */
export interface KnowledgeDescription extends KnowledgeParts {
  /** The four parts joined into the one paragraph a search result shows. */
  text: string;
  writtenAt: string;
  /** Whether the agent wrote it or its parent did, which a reader weighs differently. */
  writtenBy: 'agent' | 'parent';
  /** The address of the parent that wrote it, when one did. */
  writtenFor?: string;
}

/** The resume card: everything a resume needs after the archive no longer holds the child. */
export interface KnowledgeCard {
  /** The harness kind, as `src/core/harnesses/` names it. */
  kind: string;
  /** The session the harness reopens. */
  session: string;
  /** The machine that ran the session, as its own herdr names it. */
  host: string;
  /** That machine's id, which a hostname can outlive. */
  machineId?: string;
  /** The directory the session ran in, which a resume needs. */
  cwd: string;
  /** The repository and branch, which place the session for a reader. */
  repo?: string;
  branch?: string;
  /** The launcher route and the model pair, when the record knew them. */
  route?: string;
  model?: { provider: string; model: string };
}

/** How an agent stood to another session, at one stage of its life. */
export type KnowledgeRelationKind = 'spawned' | 'adopted' | 'freed' | 'resumed' | 'consulted';

/**
 * One stage of an agent's life, as the daemon saw it. `address` is the session
 * id of the parent that held it, the child id it answered to, or the peer
 * address a freeing gave it, so a reader can tell a child of a live parent
 * from a freed agent that answers to nobody.
 */
export interface KnowledgeRelation {
  kind: KnowledgeRelationKind;
  address: string;
  /** The name the other side went by then. */
  name?: string;
  /** The machine, as `local` or a saved herdr machine. */
  host?: string;
  at: string;
}

/** Whether the transcript a card names was there when the check last looked. */
export interface KnowledgeTranscript {
  /** The file the harness keeps the conversation in, when the record knew it. */
  path?: string;
  /** When a check last read the file, rather than the record. */
  checkedAt?: string;
  /** Whether it was there at that check. A path with no check is unknown, never present. */
  present?: boolean;
}

/** One agent's knowledge, which no prune removes. */
export interface KnowledgeEntry {
  /** The entry's own layout. */
  schema: 1;
  /** `knowledgeKey(kind, session)`. */
  key: string;
  card: KnowledgeCard;
  /** Every name the agent went by, newest first, so a search finds it by any of them. */
  names: string[];
  /** Every child id it answered to, newest first. */
  childIds: string[];
  description?: KnowledgeDescription;
  /** The end of the last working turn, which is the recency a search sorts by. */
  knownAsOf?: string;
  /** The context a resume would load, in tokens, as the harness last reported it. */
  contextTokens?: number;
  transcript?: KnowledgeTranscript;
  lineage: KnowledgeRelation[];
  updatedAt: string;
}

/** The key an entry goes by: the harness kind and the session id, joined so neither can hide in the other. */
export function knowledgeKey(kind: string, session: string): string {
  return `${kind}:${session}`;
}

/** The kind and session a key names, or undefined when it names neither. */
export function parseKnowledgeKey(key: string): { kind: string; session: string } | undefined {
  const at = key.indexOf(':');
  if (at <= 0 || at === key.length - 1) return undefined;
  return { kind: key.slice(0, at), session: key.slice(at + 1) };
}

/** One entry, ready to write, for a session the daemon has just learned about. */
export function newKnowledgeEntry(card: KnowledgeCard, at: string): KnowledgeEntry {
  return {
    schema: 1,
    key: knowledgeKey(card.kind, card.session),
    card,
    names: [],
    childIds: [],
    lineage: [],
    updatedAt: at,
  };
}

/** Add a name or child id, newest first and once only, so an entry stays small however often it is learned. */
function rememberInto(list: string[], value: string): void {
  if (!value || list[0] === value) return;
  const at = list.indexOf(value);
  if (at !== -1) list.splice(at, 1);
  list.unshift(value);
}

/** Record that the agent went by this name. */
export function rememberName(entry: KnowledgeEntry, name: string): void {
  rememberInto(entry.names, name);
}

/** Record that the agent answered to this child id. */
export function rememberChildId(entry: KnowledgeEntry, childId: string): void {
  rememberInto(entry.childIds, childId);
}

/**
 * Add a stage of the agent's life. A relation the entry already holds as its
 * newest is not added twice, so a hello that repeats does not fill the ten
 * slots; the ten newest stay, and an older one falls off the end.
 */
export function addRelation(entry: KnowledgeEntry, relation: KnowledgeRelation): void {
  const newest = entry.lineage[0];
  if (newest && newest.kind === relation.kind && newest.address === relation.address && newest.at === relation.at) return;
  entry.lineage.unshift(relation);
  if (entry.lineage.length > KNOWLEDGE_LINEAGE_MAX) entry.lineage.length = KNOWLEDGE_LINEAGE_MAX;
}

/** Join the four parts into the one paragraph a result shows, and refuse a paragraph over the cap. */
export function describeKnowledge(parts: KnowledgeParts, writtenBy: KnowledgeDescription['writtenBy'], at: string): KnowledgeDescription {
  const clean = (value: string): string => value.replace(/\s+/g, ' ').trim();
  const trimmed: KnowledgeParts = {
    workedOn: clean(parts.workedOn),
    canAnswer: clean(parts.canAnswer),
    wouldReread: clean(parts.wouldReread),
    doNotResume: clean(parts.doNotResume),
  };
  for (const [name, value] of Object.entries(trimmed)) {
    if (!value) throw new Error(`A knowledge description needs ${name}. Say it in one clause, and say when not to resume this agent in do_not_resume.`);
  }
  const text = `${sentence(trimmed.workedOn)} ${sentence(trimmed.canAnswer)} ${sentence(trimmed.wouldReread)} ${sentence(trimmed.doNotResume)}`;
  if (text.length > KNOWLEDGE_DESCRIPTION_MAX) {
    throw new Error(`That description is ${text.length} characters and the limit is ${KNOWLEDGE_DESCRIPTION_MAX}. Shorten it rather than have Bellwether cut it, because the last clause, when not to resume, is the one a reader needs most.`);
  }
  return { ...trimmed, text, writtenAt: at, writtenBy };
}

/** Give a part its full stop, without doubling one the writer typed. */
function sentence(value: string): string {
  return /[.!?]$/.test(value) ? value : `${value}.`;
}

/** The agent's name as a search result shows it: the newest name it went by, or its session. */
export function knowledgeName(entry: KnowledgeEntry): string {
  return entry.names[0] ?? entry.childIds[0] ?? entry.card.session;
}
