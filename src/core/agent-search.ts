// search_agent (issue #687): find a live agent by keyword, without reading
// herdr's JSON. The search joins herdr's view of each machine with what
// Bellwether knows about each pane: the child records that hold it, the
// knowledge entry for its session, and the caller's peer book. It then ranks
// the agents with BM25 over the fields that name or describe them.
//
// Only live agents are searched, the ones a herdr server lists now. An agent
// that has exited has no pane to message, and its knowledge entry already has
// a search of its own, `bellwether knowledge search`, whose key `agent_spawn`
// takes as `resume`.
import { sessionIfWhole } from './holder.ts';
import type { HerdrPane } from './herdr-client.ts';
import type { KnowledgeEntry } from './knowledge.ts';
import { LOCAL_HOST, hostOf, machineNames } from './machine.ts';
import { sameSession } from './pane-fate.ts';
import type { PeerBook, PeerEntry } from './peers.ts';
import { slug } from './paths.ts';
import { handlesHere, type HandleAsk } from './session-handles.ts';
import { sessionIdentity } from './session-identity.ts';
import type { ChildRecord, ChildSession, FreedChild, ParentRecord } from './types.ts';
import { SEARCH_AGENT_TOOL } from './tool-names.ts';
export { SEARCH_AGENT_TOOL };


/** The refusal for a search with no keyword, which would rank nothing. */
export const SEARCH_AGENT_EMPTY = 'search_agent needs at least one keyword, such as a tab label, an agent name, a child id, a session id, a folder, a branch or a word from what the agent worked on.';

/** How the caller reaches an agent: it is the caller, its child, a peer in its book, or none of them. */
export type AgentReach =
  | { via: 'self' }
  | { via: 'child'; childId: string; name: string }
  | { via: 'peer'; address: string; name: string }
  /** `heldBy` names the session whose registry holds the agent as its child, when one on this machine does. */
  | { via: 'none'; heldBy?: string };

/** One live agent, as herdr lists it and as Bellwether knows it. */
export interface AgentFacts {
  /** `local`, or a saved herdr machine by the label the search used. */
  host: string;
  paneId: string;
  tabId: string;
  workspaceId: string;
  /** herdr's status for the agent: idle, working, blocked, done or unknown. */
  status: string;
  /** The harness herdr detected, such as claude or pi. */
  kind?: string;
  /** The agent name herdr reports. */
  name?: string;
  tabLabel?: string;
  workspaceLabel?: string;
  /** The terminal title, which a harness may set to its session's name. */
  title?: string;
  /** The harness session herdr reports: an id, or a transcript path. */
  session?: string;
  cwd?: string;
  /** Every Bellwether child id a record or the knowledge entry gives this session. */
  childIds: string[];
  /** Every name a record or the knowledge entry gives it, beside herdr's. */
  names: string[];
  /** The handle the session signs with, from its record or its knowledge entry (issue #798). */
  handle?: string;
  knowledge?: { key: string; text?: string; repo?: string; branch?: string };
  reach: AgentReach;
}

/** One ranked agent, with its score and the fields its terms matched. */
export interface AgentHit {
  agent: AgentFacts;
  score: number;
  matched: SearchField[];
}

/** The fields a search reads, each with its weight. A name or an id says who an agent is; a paragraph only mentions things. */
export const SEARCH_FIELDS = { tab: 3, name: 3, id: 3, place: 1.5, knowledge: 1, machine: 1, kind: 0.5 } as const;
export type SearchField = keyof typeof SEARCH_FIELDS;

/** BM25's saturation and length normalization, at their usual values. */
const K1 = 1.2;
const B = 0.75;

/**
 * The terms one text gives: each run of letters and digits, each compound a
 * dash, an underscore or a dot holds together, and each whole word, so a
 * branch, a pane id and a session id match whole as well as by their parts.
 */
export function searchTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const word of text.toLowerCase().split(/\s+/)) {
    if (!word) continue;
    const seen = new Set<string>();
    const add = (token: string): void => {
      if (!token || seen.has(token)) return;
      seen.add(token);
      tokens.push(token);
    };
    for (const part of word.split(/[^a-z0-9]+/)) add(part);
    for (const compound of word.split(/[^a-z0-9._-]+/)) add(compound.replace(/^[._-]+|[._-]+$/g, ''));
    add(word);
  }
  return tokens;
}

function fieldTexts(agent: AgentFacts): Record<SearchField, string[]> {
  const optional = (...values: (string | undefined)[]): string[] => values.filter((value): value is string => Boolean(value));
  return {
    tab: optional(agent.tabLabel),
    name: optional(agent.name, agent.handle, ...agent.names),
    id: optional(agent.handle, ...agent.childIds, agent.session, agent.paneId, agent.tabId, agent.knowledge?.key),
    place: optional(agent.cwd, agent.knowledge?.repo, agent.knowledge?.branch, agent.workspaceLabel),
    knowledge: optional(agent.knowledge?.text),
    machine: optional(agent.host),
    kind: optional(agent.kind, agent.title),
  };
}

interface Indexed {
  agent: AgentFacts;
  /** Each field's terms with their counts, and its length in terms. */
  fields: Record<SearchField, { counts: Map<string, number>; length: number }>;
  terms: Set<string>;
}

function index(agent: AgentFacts): Indexed {
  const texts = fieldTexts(agent);
  const terms = new Set<string>();
  const fields = {} as Indexed['fields'];
  for (const field of Object.keys(SEARCH_FIELDS) as SearchField[]) {
    const counts = new Map<string, number>();
    let length = 0;
    for (const token of texts[field].flatMap(searchTokens)) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
      terms.add(token);
      length += 1;
    }
    fields[field] = { counts, length };
  }
  return { agent, fields, terms };
}

/**
 * The terms a query asks for, in groups. A word some agent carries whole,
 * such as a child id, a session id or a signing handle, is one group of one
 * term. Any other word is a group of its letter and digit runs, and an agent
 * matches it only when it holds every one, so a handle no agent carries does
 * not match each agent whose name shares its `cc` prefix.
 */
function queryGroups(query: string, vocabulary: ReadonlySet<string>): string[][] {
  const groups = new Map<string, string[]>();
  for (const word of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const group = vocabulary.has(word) ? [word] : [...new Set(word.split(/[^a-z0-9]+/).filter(Boolean))];
    if (group.length) groups.set(group.join('\0'), group);
  }
  return [...groups.values()];
}

/** The order for agents that score the same: this machine first, then by machine and pane, so a fixed set ranks one way. */
function tieOrder(a: AgentFacts, b: AgentFacts): number {
  const local = Number(b.host === LOCAL_HOST) - Number(a.host === LOCAL_HOST);
  if (local) return local;
  return a.host.localeCompare(b.host) || a.paneId.localeCompare(b.paneId);
}

/**
 * Rank agents with BM25F: each field's term count, weighted and normalized by
 * that field's length against its average, saturates through K1, and the
 * inverse document frequency counts the agents that carry the term in any
 * field. An agent no term matches is left out.
 */
export function rankAgents(agents: readonly AgentFacts[], query: string): AgentHit[] {
  if (!query.trim()) throw new Error(SEARCH_AGENT_EMPTY);
  const docs = agents.map(index);
  const vocabulary = new Set(docs.flatMap((doc) => [...doc.terms]));
  const groups = queryGroups(query, vocabulary);
  const fields = Object.keys(SEARCH_FIELDS) as SearchField[];
  const average = Object.fromEntries(fields.map((field) => [field, docs.reduce((sum, doc) => sum + doc.fields[field].length, 0) / Math.max(docs.length, 1)])) as Record<SearchField, number>;
  const hits: AgentHit[] = [];
  for (const doc of docs) {
    let score = 0;
    const matched = new Set<SearchField>();
    for (const term of groups.filter((group) => group.every((part) => doc.terms.has(part))).flat()) {
      const holders = docs.filter((other) => other.terms.has(term)).length;
      const idf = Math.log(1 + (docs.length - holders + 0.5) / (holders + 0.5));
      let weighted = 0;
      for (const field of fields) {
        const count = doc.fields[field].counts.get(term);
        if (!count) continue;
        matched.add(field);
        const norm = average[field] ? 1 - B + B * (doc.fields[field].length / average[field]) : 1;
        weighted += (SEARCH_FIELDS[field] * count) / norm;
      }
      score += (idf * weighted) / (K1 + weighted);
    }
    if (score > 0) hits.push({ agent: doc.agent, score, matched: fields.filter((field) => matched.has(field)) });
  }
  return hits.sort((a, b) => (Math.abs(b.score - a.score) > 1e-9 ? b.score - a.score : tieOrder(a.agent, b.agent)));
}

/** What one herdr server lists: its agents, tabs and workspaces. */
export interface HerdrListing {
  agents: HerdrPane[];
  tabs: Record<string, unknown>[];
  workspaces: Record<string, unknown>[];
}

/** Where a search reads from. The daemon supplies the real ones, and a test its own. */
export interface SearchSources {
  /** The machines to search: `local`, then each enabled saved herdr machine. */
  hosts: readonly string[];
  herdr(host: string): Promise<HerdrListing>;
  /** Every parent record this machine serves. */
  parents: readonly ParentRecord[];
  /** This machine's knowledge entries. */
  knowledge: readonly KnowledgeEntry[];
  /** The calling session's record and its peer book. */
  caller: { record?: ParentRecord; book?: PeerBook };
  /**
   * The signing handle of each listed session no record names, read from its
   * transcript on the machine that holds it, keyed by session. Absent, this
   * machine reads its own and a far machine gives none.
   */
  handles?(host: string, asks: HandleAsk[]): Promise<Record<string, string>>;
}

/** The live agents a search found, each machine that did not answer, and each that gave no signing handles. */
export interface Gathered {
  agents: AgentFacts[];
  silent: { host: string; error: string }[];
  /** A machine whose herdr answered and whose sessions' handles could not be read, so its agents that no record names have none (issue #838). */
  unsigned?: { host: string; error: string }[];
}

function labels(list: readonly Record<string, unknown>[], idKey: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const item of list) {
    const id = item[idKey];
    const label = item['label'];
    if (typeof id === 'string' && typeof label === 'string' && label) found.set(id, label);
  }
  return found;
}

/** Whether a child record, or a freed child's entry, names this live pane: by session when both carry one, since herdr reuses pane ids, else by pane. */
function holds(child: { exitedAt?: string; host?: string; session?: ChildSession; paneId: string }, host: string, pane: HerdrPane): boolean {
  if (child.exitedAt || !machineNames.same(hostOf(child), host)) return false;
  if (child.session?.value && pane.agentSessionId) return sameSession(pane.agentSessionId, child.session.value);
  return child.paneId === pane.paneId;
}

function pushOnce(list: string[], value: string | undefined): void {
  if (value && !list.includes(value)) list.push(value);
}

function describeParent(parent: ParentRecord): string {
  const name = (parent as ParentRecord & { agentName?: string }).agentName;
  return name ? `${name} (${parent.id})` : parent.id;
}

function factsOf(sources: SearchSources, host: string, pane: HerdrPane, tabs: Map<string, string>, workspaces: Map<string, string>): AgentFacts {
  const session = pane.agentSessionId;
  const holders = sources.parents.flatMap((parent) => parent.children.filter((child) => holds(child, host, pane)).map((child) => ({ parent, child })));
  // A freed child left `children` for `freed`, and its id stays its peer address (issue #262).
  const freed: FreedChild[] = sources.parents.flatMap((parent) => (parent.freed ?? []).filter((child) => holds(child, host, pane)));
  const entry = session ? sources.knowledge.find((candidate) => sameSession(session, candidate.card.session)) : undefined;
  const childIds: string[] = [];
  const names: string[] = [];
  const handles: string[] = [];
  for (const { child } of holders) {
    pushOnce(childIds, child.id);
    pushOnce(names, child.name);
    pushOnce(names, (child as ChildRecord & { agentName?: string }).agentName);
    pushOnce(handles, child.handle);
  }
  for (const child of freed) {
    pushOnce(childIds, child.id);
    pushOnce(names, child.name);
  }
  for (const id of entry?.childIds ?? []) pushOnce(childIds, id);
  for (const name of entry?.names ?? []) pushOnce(names, name);
  pushOnce(handles, entry?.handle);
  const handle = handles[0];
  const knowledge = entry
    ? { key: entry.key, ...(entry.description?.text ? { text: entry.description.text } : {}), ...(entry.card.repo ? { repo: entry.card.repo } : {}), ...(entry.card.branch ? { branch: entry.card.branch } : {}) }
    : undefined;
  return {
    host,
    paneId: pane.paneId,
    tabId: pane.tabId,
    workspaceId: pane.workspaceId,
    status: pane.agentStatus,
    ...(pane.agent ? { kind: pane.agent } : {}),
    ...(pane.name ? { name: pane.name } : {}),
    ...(tabs.get(pane.tabId) ?? pane.label ? { tabLabel: tabs.get(pane.tabId) ?? pane.label } : {}),
    ...(workspaces.get(pane.workspaceId) ? { workspaceLabel: workspaces.get(pane.workspaceId) } : {}),
    ...(pane.terminalTitle ? { title: pane.terminalTitle } : {}),
    ...(session ? { session } : {}),
    ...(pane.cwd ? { cwd: pane.cwd } : {}),
    childIds,
    names,
    ...(handle ? { handle } : {}),
    ...(knowledge ? { knowledge } : {}),
    reach: reachOf(sources, host, pane, holders, childIds),
  };
}

/**
 * Whether a peer entry names this live pane. A freed child's address is its
 * child id. A former parent's address is a registry id, which no child id
 * matches, so its session decides: through its record when this machine
 * serves it, and otherwise through the session its registry id was made
 * from. A freed child's book leaves out `host` for a former parent on another
 * machine, so a missing host there leaves the machine unchecked.
 */

function peerIsPane(entry: PeerEntry, parents: readonly ParentRecord[], host: string, pane: HerdrPane, childIds: readonly string[]): boolean {
  if (entry.relation !== 'former-parent') return machineNames.same(entry.host ?? LOCAL_HOST, host) && childIds.includes(entry.address);
  const session = pane.agentSessionId;
  if (!session) return false;
  const registryId = entry.registryId ?? entry.address;
  const record = parents.find((parent) => parent.id === registryId);
  // A workflow's record runs no session, so no pane is its.
  if (record) return host === LOCAL_HOST && sameSession(session, sessionIfWhole(record)?.session ?? '');
  if (entry.host && !machineNames.same(entry.host, host)) return false;
  // `parentId` in paths.ts makes a registry id as the harness, a dash and the session's slug.
  return [session, sessionIdentity(session)].some((spelling) => registryId.endsWith(`-${slug(spelling)}`));
}

function reachOf(sources: SearchSources, host: string, pane: HerdrPane, holders: { parent: ParentRecord; child: ChildRecord }[], childIds: readonly string[]): AgentReach {
  const own = sources.caller.record;
  if (own && host === LOCAL_HOST && (pane.agentSessionId ? sameSession(pane.agentSessionId, sessionIfWhole(own)?.session ?? '') : own.paneId === pane.paneId)) return { via: 'self' };
  const mine = own ? holders.find(({ parent }) => parent.id === own.id) : undefined;
  if (mine) return { via: 'child', childId: mine.child.id, name: mine.child.name };
  const peer = sources.caller.book?.peers.find((entry) => peerIsPane(entry, sources.parents, host, pane, childIds));
  if (peer) return { via: 'peer', address: peer.address, name: peer.name };
  const other = holders.find(({ parent }) => parent.id !== own?.id);
  return other ? { via: 'none', heldBy: describeParent(other.parent) } : { via: 'none' };
}

/**
 * Read every machine's live agents and join each with what Bellwether knows
 * of it. The machines answer at once, and one that fails is named rather than
 * hiding the others.
 */
export async function gatherAgents(sources: SearchSources, options: { machine?: string } = {}): Promise<Gathered> {
  const wanted = options.machine;
  const hosts = wanted ? [sources.hosts.find((host) => machineNames.same(host, wanted)) ?? wanted] : [...sources.hosts];
  const listings = await Promise.allSettled(hosts.map((host) => sources.herdr(host)));
  const agents: AgentFacts[] = [];
  const silent: Gathered['silent'] = [];
  listings.forEach((listing, at) => {
    const host = hosts[at] as string;
    if (listing.status === 'rejected') {
      silent.push({ host, error: listing.reason instanceof Error ? listing.reason.message : String(listing.reason) });
      return;
    }
    const tabs = labels(listing.value.tabs, 'tab_id');
    const workspaces = labels(listing.value.workspaces, 'workspace_id');
    for (const pane of listing.value.agents) agents.push(factsOf(sources, host, pane, tabs, workspaces));
  });
  const { handles, unsigned } = await readHandles(sources, agents);
  const signed = agents.map((agent) => (handles.has(agent) ? { ...agent, handle: handles.get(agent) as string } : agent));
  return { agents: signed, silent, ...(unsigned.length ? { unsigned } : {}) };
}

/**
 * Give each live agent with no handle the one its transcript starts with.
 * Each machine reads its own transcripts in one call, and a machine that
 * cannot leaves its agents without a handle, still found by everything else.
 */
async function readHandles(sources: SearchSources, agents: readonly AgentFacts[]): Promise<{ handles: Map<AgentFacts, string>; unsigned: { host: string; error: string }[] }> {
  const handles = new Map<AgentFacts, string>();
  const read = sources.handles ?? (async (host: string, asks: HandleAsk[]) => (host === LOCAL_HOST ? handlesHere(asks) : {}));
  const unsigned = new Map<string, AgentFacts[]>();
  for (const agent of agents) {
    if (agent.handle || !agent.session) continue;
    unsigned.set(agent.host, [...(unsigned.get(agent.host) ?? []), agent]);
  }
  const failed: { host: string; error: string }[] = [];
  await Promise.all([...unsigned].map(async ([host, waiting]) => {
    const asks = waiting.map((agent): HandleAsk => ({ session: agent.session as string, ...(agent.kind ? { kind: agent.kind } : {}), ...(agent.cwd ? { cwd: agent.cwd } : {}) }));
    let found: Record<string, string>;
    try {
      found = await read(host, asks);
    } catch (error) {
      failed.push({ host, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    for (const agent of waiting) {
      const handle = found[agent.session as string];
      if (handle) handles.set(agent, handle);
    }
  }));
  return { handles, unsigned: failed.sort((a, b) => a.host.localeCompare(b.host)) };
}

function reachLine(agent: AgentFacts): string {
  const machine = agent.host === LOCAL_HOST ? '' : ` and machine ${agent.host}`;
  switch (agent.reach.via) {
    case 'self':
      return 'reach: this is you';
    case 'child':
      return `reach: your child ${agent.reach.name} (${agent.reach.childId}); agent_send and agent_read take it`;
    case 'peer':
      return `reach: your peer ${agent.reach.name} at address ${agent.reach.address}; peer_send takes it`;
    case 'none': {
      // The call that asks the agent to link: it reads the caller's name and reason once, and peer_send reaches it once it accepts (issue #836).
      const ask = `agent_peer target=${agent.paneId}${agent.host === LOCAL_HOST ? '' : ` machine=${agent.host}`} reason="..."`;
      return agent.reach.heldBy
        ? `reach: neither your child nor your peer; session ${agent.reach.heldBy} holds it as its child. ${ask} asks it to link, and peer_send reaches it once it accepts`
        : `reach: neither your child nor your peer, and no session here holds it. ${ask} asks it to link, and peer_send reaches it once it accepts; agent_adopt takes it as your child with target ${agent.paneId}${machine}`;
    }
  }
}

/** The text a caller reads: each hit with how to reach it, then each machine that did not answer. */
export function describeSearch(query: string, hits: readonly AgentHit[], gathered: Gathered, limit: number): string {
  const searched = `${gathered.agents.length} live agent${gathered.agents.length === 1 ? '' : 's'}`;
  const lines: string[] = [];
  if (!hits.length) lines.push(`No live agent matches "${query}" among ${searched}. An agent that has exited is not searched: \`bellwether knowledge search\` finds its entry, and agent_spawn with resume brings it back.`);
  else lines.push(`${hits.length} of ${searched} match "${query}"${hits.length > limit ? `, and the best ${limit} follow` : ''}:`);
  hits.slice(0, limit).forEach((hit, at) => {
    const agent = hit.agent;
    const where = agent.host === LOCAL_HOST ? 'this machine' : `machine ${agent.host}`;
    lines.push('');
    lines.push(`${at + 1}. ${agent.name ?? agent.names[0] ?? agent.tabLabel ?? agent.paneId}  ${agent.kind ?? 'unknown harness'}  ${agent.status}  on ${where}  pane ${agent.paneId}${agent.tabLabel ? `  tab "${agent.tabLabel}"` : ''}  score ${hit.score.toFixed(2)}, matched ${hit.matched.join(', ')}`);
    lines.push(`   ${reachLine(agent)}`);
    const ids = [...(agent.childIds.length ? [`child id ${agent.childIds.join(', ')}`] : []), ...(agent.handle ? [`handle ${agent.handle}`] : []), ...(agent.session ? [`session ${agent.session}`] : [])];
    if (ids.length) lines.push(`   ${ids.join('; ')}`);
    const place = [agent.cwd, agent.knowledge?.repo ? `${agent.knowledge.repo}${agent.knowledge.branch ? ` on ${agent.knowledge.branch}` : ''}` : undefined, agent.workspaceLabel ? `workspace ${agent.workspaceLabel}` : undefined].filter(Boolean);
    if (place.length) lines.push(`   ${place.join('; ')}`);
    if (agent.knowledge?.text) lines.push(`   knowledge (${agent.knowledge.key}): ${agent.knowledge.text}`);
  });
  for (const { host, error } of gathered.silent) lines.push('', `Machine ${host} did not answer, so its agents are missing: ${error}`);
  for (const { host, error } of gathered.unsigned ?? []) lines.push('', `Machine ${host} gave no signing handles, so its agents that no record names were searched without one: ${error}`);
  return lines.join('\n');
}
