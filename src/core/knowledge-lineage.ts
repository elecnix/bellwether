// How an agent stood to another session, at each stage of its life (issue
// #501): it was spawned, it was adopted, it was freed, or it came back.
//
// The daemon is the only writer. A parent learns its child's harness session
// when herdr reports it, or at an adoption whose pane already ran one, and that
// is the moment the child's entry exists. A freeing writes the stage that turns
// a child into a peer, with the address it answers to from then on, because a
// reader deciding whether to resume an agent needs to know whether its parent
// still runs or whether it answers to nobody.
//
// The card records the machine twice: its host name, which a DHCP lease can
// change, and the id the machine's own Bellwether home keeps, which cannot. An
// entry read months later from another machine can then tell that the hostname
// it names is the machine it names.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquiredBy } from './authority.ts';
import { LOCAL_HOST } from './machine.ts';
import { harnessNamed, resolveTranscript } from './harnesses/index.ts';
import { holderOf, requireSession, otherHolder } from './holder.ts';
import { localMachineId } from './machine-identity.ts';
import { addRelation, knowledgeKey, newKnowledgeEntry, rememberChildId, rememberHandle, rememberName, type KnowledgeCard, type KnowledgeEntry, type KnowledgeRelation, type KnowledgeRelationKind } from './knowledge.ts';
import { store } from './store/index.ts';
import type { ChildRecord, ParentRecord } from './types.ts';

/** Who is writing the stage, which is the session on the other side of it. */
export interface Relater {
  /** The session's id in its own daemon's registry, which is what a resume finds it by. */
  address: string;
  /** The name it answers to there. */
  name: string;
  /** The machine it ran on, as `local` or a saved herdr machine. */
  host: string;
}

/** One relation, ready to add: what happened, with whom, on which machine and when. */
export function relationOf(kind: KnowledgeRelationKind, who: Relater, at: string, extra: { by?: string; machine?: string; card?: string } = {}): KnowledgeRelation {
  return { kind, address: who.address, name: who.name, host: extra.machine ?? who.host, at, ...(extra.by ? { by: extra.by } : {}), ...(extra.card ? { card: extra.card } : {}) };
}

/** The relater a parent session is: the registry id it answers to, its name, and its machine. */
export function parentRelater(parent: Held & Pick<ParentRecord, 'host' | 'agentName'>): Relater {
  const holder = holderOf(parent);
  return { address: parent.id, name: parent.agentName ?? (holder.kind === 'session' ? `${holder.harness} session ${holder.session}` : otherHolder(holder)), host: parent.host };
}

/** The fields of a parent record that say who holds it, as src/core/holder.ts reads them. */
type Held = Parameters<typeof holderOf>[0];

/**
 * The card for a child on this machine: the resume details its record holds,
 * the machine's own host name and id, and the repository and branch the folder
 * sits in. A far child's entry is written on its own machine, which is the only
 * one that can name its own id.
 */
export function cardOfChild(child: Pick<ChildRecord, 'kind' | 'session' | 'cwd' | 'host' | 'route' | 'model'>): KnowledgeCard {
  const local = (child.host ?? LOCAL_HOST) === LOCAL_HOST;
  const place = child.cwd ? gitPlace(child.cwd) : {};
  return {
    kind: child.kind,
    session: child.session?.value ?? '',
    host: local ? os.hostname() : (child.host ?? LOCAL_HOST),
    ...(local ? { machineId: localMachineId() } : {}),
    cwd: child.cwd ?? '',
    ...place,
    ...(child.route ? { route: child.route.name } : {}),
    ...(child.route?.tier ? { routeTier: child.route.tier } : {}),
    ...(child.model ? { model: { provider: child.model.provider, model: child.model.id } } : {}),
  };
}

/** The card for a session that has no child record here, such as its own top-level session. */
export function cardOfSession(session: Held & Pick<ParentRecord, 'cwd' | 'host' | 'machineId'>): KnowledgeCard {
  const holder = requireSession(session, 'A knowledge card of a session');
  const kind = kindOfHarness(holder.harness);
  const place = session.cwd ? gitPlace(session.cwd) : {};
  return {
    kind,
    session: holder.session,
    host: session.host === LOCAL_HOST ? os.hostname() : session.host,
    ...(session.machineId ? { machineId: session.machineId } : {}),
    cwd: session.cwd,
    ...place,
  };
}

/** The harness kind an entry's card names, read from the harness registry its record was written from. */
function kindOfHarness(harness: string): string {
  return harnessNamed(harness)?.kind ?? harness;
}

/**
 * The repository and branch a folder holds, read from git's own files rather
 * than by running git: an entry is written while the daemon serves a session,
 * and a spawn or an adoption must not wait on a subprocess.
 */
export function gitPlace(cwd: string): { repo?: string; branch?: string } {
  const gitDir = resolveGitDir(cwd);
  if (!gitDir) return {};
  const common = commonDir(gitDir);
  const head = readFirst(path.join(gitDir, 'HEAD'))?.trim();
  // A detected checkout's HEAD is the branch it is on; a detached one names a commit, which is no branch.
  const branch = head?.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : undefined;
  return { repo: repoName(common), ...(branch ? { branch } : {}) };
}

/** The git directory of a folder: `.git` itself, or the file a worktree keeps, which points at it. */
function resolveGitDir(cwd: string): string | undefined {
  const dot = path.join(cwd, '.git');
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dot);
  } catch {
    return cwd === path.dirname(cwd) ? undefined : resolveGitDir(path.dirname(cwd));
  }
  if (stat.isDirectory()) return dot;
  const content = readFirst(dot) ?? '';
  const match = /^gitdir:\s*(.+)$/m.exec(content);
  if (!match?.[1]) return undefined;
  return path.resolve(cwd, match[1].trim());
}

/** The directory a worktree's git dir shares with the repository: the bare repo, or `.git` of a checkout. */
function commonDir(gitDir: string): string {
  const file = path.join(gitDir, 'commondir');
  const content = readFirst(file);
  return content ? path.resolve(gitDir, content.trim()) : gitDir;
}

/**
 * The repository's name, as a reader knows it: the folder a bare repository
 * sits in without its `.git`, or the name a checkout's remote names. A
 * repository with no remote is the folder the checkout sits in.
 */
function repoName(common: string): string | undefined {
  const config = readFirst(path.join(common, 'config'));
  const url = config ? /\[remote "origin"\][^[]*?url\s*=\s*(\S+)/m.exec(config)?.[1] : undefined;
  if (url) {
    const trimmed = url.replace(/\.git$/, '').replace(/\/$/, '');
    const name = trimmed.slice(trimmed.lastIndexOf('/') + 1);
    const owner = trimmed.slice(0, Math.max(0, trimmed.lastIndexOf('/'))).slice(trimmed.slice(0, trimmed.lastIndexOf('/')).lastIndexOf('/') + 1).replace(/^:/, '');
    return owner && !owner.includes(path.sep) ? `${owner}/${name}` : name;
  }
  const base = path.basename(common);
  if (base === '.git') return path.basename(path.dirname(common));
  return base.replace(/\.git$/, '');
}

function readFirst(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * The entry for a session, made when nothing holds it yet: a spawned child, an
 * adopted one, or a session that wrote its own paragraph before the daemon had
 * an entry for it.
 */
export function ensureEntry(card: KnowledgeCard): KnowledgeEntry {
  const key = knowledgeKey(card.kind, card.session);
  const existing = store().knowledge(key);
  if (existing) return existing;
  return store().putKnowledge(newKnowledgeEntry(card));
}

/**
 * Record that a parent learned the session of a child it spawned or adopted.
 * The first call makes the entry and the stage; a later call with the same
 * stage adds nothing, so a watcher that sees the session again does not fill
 * the ten slots, and one with another stage adds that one.
 */
export function learnChild(parent: Held & Pick<ParentRecord, 'host' | 'agentName'>, child: Pick<ChildRecord, 'id' | 'kind' | 'session' | 'cwd' | 'host' | 'name' | 'agentName' | 'handle' | 'startedAt' | 'origin' | 'route' | 'model'>): KnowledgeEntry | undefined {
  // A far child's entry is its own machine's to write: only that machine knows its id.
  if ((child.host ?? LOCAL_HOST) !== LOCAL_HOST || !child.session?.value) return undefined;
  const entry = ensureEntry(cardOfChild(child));
  const who = parentRelater(parent);
  const kind: KnowledgeRelationKind = acquiredBy(child) === 'adopt' ? 'adopted' : acquiredBy(child) === 'resume' ? 'resumed' : 'spawned';
  return store().updateKnowledge(entry.key, (kept) => {
    rememberName(kept, child.name);
    if (child.agentName) rememberName(kept, child.agentName);
    rememberHandle(kept, child.handle);
    rememberChildId(kept, child.id);
    keepCard(kept, cardOfChild(child), 'record');
    // A consultation is already the newest stage, and it says who asked for it.
    if (kept.consulting?.childId === child.id) return;
    addStage(kept, relationOf(kind, who, child.startedAt));
  });
}

/**
 * Drop the entry of a session whose start was undone. Its id was chosen for
 * that start alone, so with no transcript nothing ever ran under it, and a
 * search would name an agent nobody can resume. The child's record is gone
 * first, so no watcher writes the entry again.
 */
export function forgetUnranSession(child: Pick<ChildRecord, 'kind' | 'harness' | 'cwd'>, session: string): void {
  if (!resolveTranscript(child.harness, session, child.cwd)) store().removeKnowledge(knowledgeKey(child.kind, session));
}

/**
 * The entry for the child a session runs as, learned from its own record: the
 * case of a write from a session the daemon registered without one, such as a
 * top-level session, or a child whose session herdr reported after its start.
 */
export function learnOwn(parent: Held & Pick<ParentRecord, 'cwd' | 'host' | 'machineId' | 'agentName'>, child?: Pick<ChildRecord, 'id' | 'kind' | 'session' | 'cwd' | 'host' | 'name' | 'agentName' | 'handle' | 'startedAt' | 'origin' | 'route' | 'model'>, at = new Date().toISOString()): KnowledgeEntry {
  const entry = ensureEntry(child && child.session?.value && (child.host ?? LOCAL_HOST) === LOCAL_HOST ? cardOfChild(child) : cardOfSession(parent));
  if (!child) return entry;
  const who = parentRelater(parent);
  const kind: KnowledgeRelationKind = acquiredBy(child) === 'adopt' ? 'adopted' : acquiredBy(child) === 'resume' ? 'resumed' : 'spawned';
  return store().updateKnowledge(entry.key, (kept) => {
    rememberName(kept, child.name);
    if (child.agentName) rememberName(kept, child.agentName);
    rememberHandle(kept, child.handle);
    rememberChildId(kept, child.id);
    addStage(kept, relationOf(kind, who, child.startedAt || at));
  }) ?? entry;
}

/**
 * Record a freeing, from the side that ran it. The child's entry keeps the
 * peer address it answers to from now on, and the address of the session that
 * freed it, so a reader can tell a freed agent from a child of a live parent.
 */
export function learnFreed(card: KnowledgeCard, freed: { peer: { address: string; name?: string }; by: Relater; at: string; machine?: string }, options: { launch?: boolean } = {}): KnowledgeEntry | undefined {
  const key = knowledgeKey(card.kind, card.session);
  if (!store().knowledge(key)) return undefined;
  return store().updateKnowledge(key, (kept) => {
    keepCard(kept, card, options.launch ? 'record' : 'part');
    if (freed.peer.name) rememberName(kept, freed.peer.name);
    rememberChildId(kept, freed.peer.address);
    addStage(kept, relationOf('freed', { address: freed.peer.address, name: freed.peer.name ?? freed.peer.address, host: freed.by.host }, freed.at, { by: freed.by.address, machine: freed.machine ?? freed.by.host }));
  });
}

/**
 * Record a consultation: the agent was resumed so a session could put
 * questions to it, not so it could take work. The relation names the session
 * that asked, its address, its machine and the time. Nothing else on the
 * entry changes, because a consultation reads what the agent knew and adds no
 * work to it: the description stays as its author wrote it, and the last
 * working turn stays where the work ended.
 */
export function learnConsulted(card: KnowledgeCard, who: Relater, at: string): KnowledgeEntry | undefined {
  const key = knowledgeKey(card.kind, card.session);
  if (!store().knowledge(key)) return undefined;
  return store().updateKnowledge(key, (kept) => {
    addStage(kept, relationOf('consulted', who, at));
  });
}

/**
 * Record a resume a plugin asked for (issue #596): the holder the session came
 * back under, the peer address of a freed session, or `root`; who asked, as
 * `inbox` for a person's answer; and the card. The watcher may write the same
 * stage when it learns the child's session, and the two copies become one.
 */
export function learnResumed(card: KnowledgeCard, holder: Relater, at: string, why: { by: string; card?: string }, options: { launch?: boolean } = {}): KnowledgeEntry | undefined {
  if (!card.session) return undefined;
  const entry = ensureEntry(card);
  return store().updateKnowledge(entry.key, (kept) => {
    keepCard(kept, card, options.launch ? 'record' : 'part');
    addStage(kept, relationOf('resumed', holder, at, { by: why.by, ...(why.card ? { card: why.card } : {}) }));
  });
}

/**
 * Record the transcript this machine found for the session, and whether the
 * file was there when it looked (issue #501). A search promises a resume only
 * for an entry whose last check found the file, so without this every
 * described entry reads as no longer resumable.
 */
export function learnTranscript(child: Pick<ChildRecord, 'kind' | 'session' | 'cwd' | 'host' | 'route' | 'model' | 'harness'>, found: { path?: string; missing?: string }, at = new Date().toISOString()): KnowledgeEntry | undefined {
  if ((child.host ?? LOCAL_HOST) !== LOCAL_HOST || !child.session?.value) return undefined;
  const entry = ensureEntry(cardOfChild(child));
  const present = found.path ? fs.existsSync(found.path) : false;
  const handle = found.path ? harnessNamed(child.harness ?? child.kind)?.conversation.signingHandle?.(found.path) : undefined;
  return store().updateKnowledge(entry.key, (kept) => {
    kept.transcript = { ...(found.path ? { path: found.path } : {}), checkedAt: at, present };
    rememberHandle(kept, handle);
  });
}

/**
 * Add the signing handle to each existing entry whose recorded transcript is
 * still on disk and carries the injected line (issue #798). A missing,
 * unreadable or unsigned file leaves its entry exactly as it was, and this
 * returns the keys it changed.
 */
export function backfillKnowledgeHandles(): string[] {
  const changed: string[] = [];
  for (const entry of store().knowledgeEntries()) {
    const path = entry.transcript?.path;
    if (entry.handle || !path) continue;
    const handle = harnessNamed(entry.card.kind)?.conversation.signingHandle?.(path);
    if (!handle) continue;
    store().updateKnowledge(entry.key, (kept) => rememberHandle(kept, handle));
    changed.push(entry.key);
  }
  return changed;
}

/**
 * The end of a working turn, which is the recency a search sorts by (issue
 * #501). One function writes it, so a consultation's turns, the ones a resume
 * as a consultation runs, can leave it alone when that pull request lands: a
 * reader buys the work an agent did, not the turns it answered about it.
 */
export function learnWorkedTurn(child: Pick<ChildRecord, 'kind' | 'session' | 'cwd' | 'host' | 'route' | 'model'>, at = new Date().toISOString()): KnowledgeEntry | undefined {
  if ((child.host ?? LOCAL_HOST) !== LOCAL_HOST || !child.session?.value) return undefined;
  const entry = ensureEntry(cardOfChild(child));
  // A turn a consultation answers is about the work, not the work: the last
  // working turn stays where it was until a later turn that is not one.
  if (entry.consulting) return entry;
  return store().updateKnowledge(entry.key, (kept) => {
    if (kept.consulting) return;
    kept.knownAsOf = at;
  });
}

/**
 * Keep an entry's card current without adding a stage: a copy that moved the
 * session to another folder writes the folder it runs in now, and the route and
 * model it kept, so a later reader resumes it where it sits.
 */
export function learnCard(card: KnowledgeCard): KnowledgeEntry | undefined {
  const key = knowledgeKey(card.kind, card.session);
  if (!store().knowledge(key)) return undefined;
  return store().updateKnowledge(key, (kept) => {
    keepCard(kept, card);
  });
}

/** Add one stage unless the entry already holds that same stage as its newest. */
function addStage(entry: KnowledgeEntry, relation: KnowledgeRelation): void {
  addRelation(entry, relation);
}

/**
 * Put a launch that a restart or a resume chose on an entry's card, so a later
 * resume replays the account the session runs on and never one it left. The
 * entry's other fields stay as they are, and a launch for a session no entry
 * describes writes nothing.
 */
export function learnLaunch(key: string, launch: Pick<ChildRecord, 'route' | 'model'>): KnowledgeEntry | undefined {
  if (!store().knowledge(key)) return undefined;
  return store().updateKnowledge(key, (kept) => {
    if (launch.route) {
      kept.card.route = launch.route.name;
      if (launch.route.tier) kept.card.routeTier = launch.route.tier;
      else delete kept.card.routeTier;
    } else {
      delete kept.card.route;
      delete kept.card.routeTier;
    }
    if (launch.route || !launch.model) delete kept.card.model;
    else kept.card.model = { provider: launch.model.provider, model: launch.model.id };
  });
}

/**
 * Keep the card current as the record learns more: the route, the model pair,
 * the folder. `record` says the card was built from the record that decides how
 * the session starts, so a route or model the record no longer names leaves the
 * card too: a resume must never replay a route the session has left (issue
 * #799). `part` is a card that says nothing about the launch, and it leaves the
 * two as they are.
 */
function keepCard(entry: KnowledgeEntry, card: KnowledgeCard, launch: 'record' | 'part' = 'part'): void {
  const kept = entry.card;
  entry.card = {
    ...kept,
    ...(card.session ? { session: card.session } : {}),
    ...(card.cwd ? { cwd: card.cwd } : {}),
    ...(card.host ? { host: card.host } : {}),
    ...(card.machineId ? { machineId: card.machineId } : {}),
    ...(card.repo ? { repo: card.repo } : {}),
    ...(card.branch ? { branch: card.branch } : {}),
    ...(card.route ? { route: card.route } : {}),
    ...(card.routeTier ? { routeTier: card.routeTier } : {}),
    ...(card.model ? { model: card.model } : {}),
  };
  if (launch === 'record') {
    if (!card.route) delete entry.card.route;
    if (!card.routeTier) delete entry.card.routeTier;
    if (!card.model) delete entry.card.model;
  }
}

/**
 * Mark an entry as consulted right now: who asked, and the child that runs the
 * answers. The marker is what tells a later working turn from a turn an agent
 * spent answering questions (issue #501), so it goes on before the harness
 * starts and never after its first turn.
 */
export function beginConsultation(card: KnowledgeCard, consultation: { childId: string; by: string; at: string }): KnowledgeEntry | undefined {
  const key = knowledgeKey(card.kind, card.session);
  if (!store().knowledge(key)) return undefined;
  return store().updateKnowledge(key, (kept) => {
    keepCard(kept, card);
    kept.consulting = { at: consultation.at, by: consultation.by, childId: consultation.childId };
  });
}

/**
 * Clear the marker a consultation set, once its child exits, is stopped, or a
 * start that would have set it failed. Clearing it twice changes nothing, and
 * a marker another child set stays.
 */
export function endConsultation(card: Pick<KnowledgeCard, 'kind' | 'session'>, childId?: string): KnowledgeEntry | undefined {
  const key = knowledgeKey(card.kind, card.session);
  const entry = store().knowledge(key);
  if (!entry?.consulting) return undefined;
  if (childId !== undefined && entry.consulting.childId !== childId) return undefined;
  return store().updateKnowledge(key, (kept) => {
    delete kept.consulting;
  });
}

/**
 * Clear every marker whose child no record holds any more. A daemon that
 * stopped between a consultation's start and its child's exit leaves a marker
 * nothing would clear, and the next ordinary turn of that session would then
 * read as a consultation's answer. Returns the keys it cleared.
 */
export function endStaleConsultations(holds: (childId: string) => boolean): string[] {
  const cleared: string[] = [];
  for (const entry of store().knowledgeEntries()) {
    const childId = entry.consulting?.childId;
    if (!childId || holds(childId)) continue;
    endConsultation(entry.card, childId);
    cleared.push(entry.key);
  }
  return cleared;
}
