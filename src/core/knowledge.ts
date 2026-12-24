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
import { sessionIdentity } from './session-identity.ts';

// The paragraph is a claim the agent writes about itself, never a fact
// Bellwether checks. What the entry records beside it is what a reader can
// weigh: when the agent last worked, what a resume would cost in context, and
// who its parent was at each stage of its life.

/**
 * The one line every spawn brief ends with, because an entry nobody is asked
 * to write is an entry that never exists. A child reads it as part of its task,
 * and it stays short: a brief is long already.
 */
export const KNOWLEDGE_BRIEF_LINE = 'Before you report done, call agent_patch with a knowledge field of the four parts it asks for: what you worked on, what you can answer from memory, what you would read again, and when a reader should not resume you. Months from now it is what tells a person whether to resume this session.';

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
  /** Whether the agent wrote it, its parent did, or an outside push did, which a reader weighs differently. */
  writtenBy: 'agent' | 'parent' | 'pushed';
  /** The label the pusher gave when `writtenBy` is `pushed`. */
  pushedBy?: string;
  /**
   * The rule set it was written under (`KNOWLEDGE_RULES` in
   * `src/core/knowledge-shape.ts`). A description an older rule set passed is
   * checked again, so `bellwether knowledge check` can report it without any
   * rule rewriting a paragraph on the agent's behalf.
   */
  rules?: number;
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
  /** The launcher route the session last started on, when the record knew it. */
  route?: string;
  /** The tier the route's launcher was given, so a resume on that route keeps it rather than the route's default. */
  routeTier?: string;
  /** The model pair, when the record knew them. */
  model?: { provider: string; model: string };
}

/** How an agent stood to another session, at one stage of its life. */
/**
 * The variable a consultation's harness starts with (issue #596). A
 * your-attention client that reads it as `off` adds `deliver=off` to its
 * stream, so the inbox keeps the card answers meant for the work away from a
 * session that only answers questions about it.
 */
export const CONSULT_DELIVER_ENV = 'YOUR_ATTENTION_DELIVER';

/** The environment a consultation's harness starts with, or none for any other start. */
export function consultEnvironment(consulting: boolean): Record<string, string> {
  return consulting ? { [CONSULT_DELIVER_ENV]: 'off' } : {};
}

export type KnowledgeRelationKind = 'spawned' | 'adopted' | 'freed' | 'resumed' | 'consulted';

/**
 * One stage of an agent's life, as the daemon saw it. `address` is the session
 * id of the parent that held it, the child id it answered to, or the peer
 * address a freeing gave it, so a reader can tell a child of a live parent
 * from a freed agent that answers to nobody.
 */
export interface KnowledgeRelation {
  kind: KnowledgeRelationKind;
  /**
   * Who held it: the session id of the parent that spawned or adopted it, or,
   * for a freeing, the peer address the agent answers to afterwards. A resume
   * on request names the holder it came back under, the peer address of a
   * freed session, or `root` (issue #596).
   */
  address: string;
  /** The name the other side went by then. */
  name?: string;
  /**
   * For a freeing: the address of the session that freed it, so a reader can
   * tell the peer the agent now answers to from the parent it lost. For a
   * resume on request: `inbox` when a person's answer asked, or the plugin.
   */
  by?: string;
  /** For a resume on request: the card whose answer brought the session back. */
  card?: string;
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

/**
 * A consultation that runs now (issue #501): when it began, the session that
 * asked, and the child that runs it. While it is set, the session's turns are
 * answers about the work rather than work, so they leave `knownAsOf` alone.
 * The watcher clears it when that child exits or is stopped, and a daemon
 * pass clears one whose child no record holds any more.
 */
export interface KnowledgeConsulting {
  at: string;
  /** The address of the session that asked, as the `consulted` stage names it. */
  by: string;
  /** The child id the consultation runs under, which the clearing matches. */
  childId: string;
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
  /**
   * The handle the session signs with, read only from its transcript's
   * injected identity line (issue #798). A search matches it as a name and as
   * an exact id.
   */
  handle?: string;
  description?: KnowledgeDescription;
  /** The end of the last working turn, which is the recency a search sorts by. */
  knownAsOf?: string;
  /** The context a resume would load, in tokens, as the harness last reported it. */
  contextTokens?: number;
  transcript?: KnowledgeTranscript;
  lineage: KnowledgeRelation[];
  /** The consultation that runs now, when one does. */
  consulting?: KnowledgeConsulting;
  /**
   * When the store last wrote the entry. `putKnowledge` and `updateKnowledge`
   * stamp it themselves, so a caller never writes this field.
   */
  readonly updatedAt: string;
}

/**
 * An entry as a caller hands it to the store: everything but `updatedAt`,
 * which the store sets. A caller that passes one anyway has it replaced.
 */
export type KnowledgeDraft = Omit<KnowledgeEntry, 'updatedAt'> & { readonly updatedAt?: string };

/**
 * The key an entry goes by: the harness kind and the session id, joined so
 * neither can hide in the other. A session comes in two spellings, the id an
 * adapter says hello with and the transcript path herdr can report for pi, and
 * both key the one entry.
 */
export function knowledgeKey(kind: string, session: string): string {
  return `${kind}:${sessionIdentity(session)}`;
}

/** The kind and session a key names, or undefined when it names neither. */
export function parseKnowledgeKey(key: string): { kind: string; session: string } | undefined {
  const at = key.indexOf(':');
  if (at <= 0 || at === key.length - 1) return undefined;
  return { kind: key.slice(0, at), session: key.slice(at + 1) };
}

/**
 * One entry, ready for the store, for a session the daemon has just learned
 * about. It carries no `updatedAt`: the store stamps that when it writes.
 */
export function newKnowledgeEntry(card: KnowledgeCard): KnowledgeDraft {
  return {
    schema: 1,
    key: knowledgeKey(card.kind, card.session),
    card,
    names: [],
    childIds: [],
    lineage: [],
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

/** Record the handle the session signs with, when its transcript injected one. */
export function rememberHandle(entry: KnowledgeEntry, handle: string | undefined): void {
  if (handle) entry.handle = handle;
}

/**
 * Add a stage of the agent's life. A relation the entry already holds as its
 * newest is not added twice, so a hello that repeats does not fill the ten
 * slots; the ten newest stay, and an older one falls off the end.
 */
export function addRelation(entry: KnowledgeEntry, relation: KnowledgeRelation): void {
  const newest = entry.lineage[0];
  if (newest && newest.kind === relation.kind && newest.address === relation.address && newest.at === relation.at) {
    // The same stage, written by a second writer that knows why it happened: the first copy keeps what it said and gains the rest.
    if (relation.by && !newest.by) newest.by = relation.by;
    if (relation.card && !newest.card) newest.card = relation.card;
    return;
  }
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
  const text = joinKnowledge(trimmed);
  if (text.length > KNOWLEDGE_DESCRIPTION_MAX) {
    throw new Error(`That description is ${text.length} characters and the limit is ${KNOWLEDGE_DESCRIPTION_MAX}. Shorten it rather than have Bellwether cut it, because the last clause, when not to resume, is the one a reader needs most.`);
  }
  return { ...trimmed, text, writtenAt: at, writtenBy };
}

/** The four parts as the one paragraph a result shows, each with its full stop and nothing checked. */
export function joinKnowledge(parts: KnowledgeParts): string {
  const clean = (value: string): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
  return [parts.workedOn, parts.canAnswer, parts.wouldReread, parts.doNotResume].map((part) => sentence(clean(part))).join(' ');
}

/** Give a part its full stop, without doubling one the writer typed. */
function sentence(value: string): string {
  return /[.!?]$/.test(value) ? value : `${value}.`;
}

/** The agent's name as a search result shows it: the newest name it went by, or its session. */
export function knowledgeName(entry: KnowledgeEntry): string {
  return entry.names[0] ?? entry.childIds[0] ?? entry.card.session;
}
