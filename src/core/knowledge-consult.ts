// Consulting a retired agent (issue #501). An entry outlives every record
// about an agent, so it is the only thing that can still say what its session
// was and where it ran. A consultation resumes that session to put questions
// to it, not to give it work.
//
// It starts the harness on the session the card names, through the path
// `bellwether resume` takes, so the session comes back in a tab of its own
// and reports to nobody. That is what makes a consultation different from a
// normal resume: no watcher sees its turns, so `knownAsOf` keeps the end of
// the agent's last working turn rather than moving to the answers it gives
// now, and the entry keeps the `consulted` stage beside the `resumed` ones
// that brought it back as a child.
//
// Nothing here removes or rewrites an entry. The description stays as its
// author wrote it, and the only change is one lineage stage naming the session
// that asked, its address, its machine and the time.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HerdrClient } from './herdr-client.ts';
import { harnessNamed, harnesses, resolveTranscript } from './harnesses/index.ts';
import { knowledgeName, type KnowledgeEntry, type KnowledgeRelation } from './knowledge.ts';
import { learnConsulted, parentRelater, type Relater } from './knowledge-lineage.ts';
import { LOCAL_HOST } from './machine.ts';
import { localMachineId, sameMachine } from './machine-identity.ts';
import { holderOf } from './holder.ts';
import { herdrView, paneHolding, sameSession } from './pane-fate.ts';
import { parentId, emptyParent, listParents, readParent, saveParent } from './registry.ts';
import { localParentOf } from './report.ts';
import { restartParent, type RestartHooks, type RestartOutcome } from './restart.ts';
import { herdrLink, hostName } from './spawn.ts';
import { findKnowledge, knowledgeResumable, knowledgeUnresumable } from './store/rules.ts';
import { store } from './store/index.ts';
import type { ParentRecord } from './types.ts';
import type { Harness } from './types.ts';

/** A consultation the daemon refuses before it starts anything, with what to do instead. */
export class ConsultRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConsultRefused';
  }
}

/** What a caller asks for: the entry, and the session that consults it when the shell names one. */
export interface ConsultRequest {
  /** The entry, by key, session, a name the agent went by or a child id it answered to. */
  target: string;
  /** The session that consults it: a registry id, a session id, a child id or a pane. */
  from?: string;
  /** The herdr pane this shell runs in, when it has one. */
  paneId?: string;
  /** The child id this shell's tab carries, when it has one. */
  childId?: string;
  /** The tab label, when the card's folder names none. */
  label?: string;
  /** The process of the command that asks, which can run in the session's own old pane. */
  commandPid?: number | undefined;
}

/** What one consultation did, and what it changed on the entry. */
export interface ConsultResult {
  entry: KnowledgeEntry;
  record: ParentRecord;
  outcome: RestartOutcome;
  /** The session that asked, as the entry records it. */
  consulter: Relater;
  /** The stage the entry now leads with, when it kept the entry long enough to write it. */
  relation?: KnowledgeRelation;
  /** What the caller reads: where the session landed, and what was recorded. */
  text: string;
}

/** The harnesses Bellwether brings back as a session of their own, which a consultation starts. */
function consultable(kind: string): boolean {
  return harnessNamed(kind)?.resumesOwnSession === true;
}

/**
 * The session that is consulting: an explicit address, the child id a tab
 * carries, or the pane this shell runs in. A shell that names no session is
 * the machine itself, which the stage records as such rather than guessing an
 * address that would send a later reader to the wrong session.
 */
export function consultingSession(request: Pick<ConsultRequest, 'from' | 'paneId' | 'childId'>): Relater {
  const named = [request.from, request.childId].filter((value): value is string => Boolean(value));
  for (const target of named) {
    const direct = readParent(target);
    if (direct) return parentRelater(direct);
    const bySession = listParents().find((record) => {
      // A workflow's record has no session for a request to name.
      const holder = holderOf(record);
      return holder.kind === 'session' && sameSession(holder.session, target);
    });
    if (bySession) return parentRelater(bySession);
    const held = localParentOf(target);
    const own = held?.child.session ? readParent(parentId(held.child.kind, held.child.session.value)) : undefined;
    if (own) return parentRelater(own);
    if (held) {
      const child = held.child;
      const session = child.session?.value;
      const record = session ? readParent(parentId(child.kind, session)) : undefined;
      return record ? parentRelater(record) : { address: child.id, name: child.agentName ?? child.name, host: child.host ?? LOCAL_HOST };
    }
  }
  if (request.paneId) {
    const record = listParents().find((parent) => parent.paneId === request.paneId);
    if (record) return parentRelater(record);
    for (const parent of listParents()) {
      const child = parent.children.find((entry) => !entry.exitedAt && entry.paneId === request.paneId);
      if (!child) continue;
      const session = child.session?.value;
      const own = session ? readParent(parentId(child.kind, session)) : undefined;
      return own ? parentRelater(own) : { address: child.id, name: child.agentName ?? child.name, host: child.host ?? LOCAL_HOST };
    }
  }
  const host = hostName() || os.hostname();
  return { address: host, name: `a shell on ${host}`, host };
}

/** The tab label a consultation gives a session whose record keeps none. */
function shortLabel(entry: KnowledgeEntry): string {
  const folder = path.basename(entry.card.cwd) || entry.card.kind;
  return `${folder}-${entry.card.session.replace(/\.jsonl$/, '').slice(-6)}`;
}

/**
 * Resume a retired agent as a consultation. It refuses, before it starts
 * anything: an entry nothing on this machine names; a harness Bellwether
 * cannot bring back as a session of its own; an entry whose transcript no
 * check has found, or whose file has gone since; a session whose machine is
 * another one; a folder that is gone; and a session that already runs.
 */
export async function consultKnowledge(client: HerdrClient, request: ConsultRequest, hooks: RestartHooks = {}): Promise<ConsultResult> {
  const entry = findKnowledge(store().knowledgeEntries(), request.target);
  if (!entry) {
    throw new ConsultRefused(`No knowledge entry on this machine answers to "${request.target}". Run \`bellwether knowledge search <term>\` to find one by what an agent worked on, its name, its repository, its folder or its machine.`);
  }
  const name = knowledgeName(entry);
  if (!harnessNamed(entry.card.kind)) {
    throw new ConsultRefused(`${name} ran on ${entry.card.kind}, which Bellwether does not know. Its entry is still readable, and nothing was started.`);
  }
  if (!consultable(entry.card.kind)) {
    const kinds = harnesses().filter((harness) => harness.resumesOwnSession).map((harness) => harness.kind).join(' and ');
    throw new ConsultRefused(`${name} ran on ${entry.card.kind}, and a consultation brings a session back as a session of its own, which Bellwether does today for ${kinds}. Nothing was started.`);
  }
  const why = knowledgeUnresumable(entry);
  if (why) {
    throw new ConsultRefused(`${name} is not resumable: ${why}. A consultation promises no resume it has not verified, so nothing was started; its paragraph still tells a reader what that agent knew.`);
  }
  const transcript = entry.transcript?.path ?? resolveTranscript(entry.card.kind, entry.card.session, entry.card.cwd);
  if (!transcript || !fs.existsSync(transcript)) {
    throw new ConsultRefused(`${name} is not resumable: its transcript ${transcript ?? '(no path on the entry)'} is gone now, though the check at ${entry.transcript?.checkedAt ?? '(never)'} found it. A consultation promises no resume it has not verified, so nothing was started; its paragraph still tells a reader what that agent knew.`);
  }
  const here = hostName() || os.hostname();
  if (!sameMachine({ host: entry.card.host, ...(entry.card.machineId ? { machineId: entry.card.machineId } : {}) }, here)) {
    throw new ConsultRefused(`${name} ran on machine ${entry.card.host}, and this machine is ${here}. This machine's daemon starts only its own sessions, so nothing was started: run \`bellwether knowledge consult ${entry.key}\` there.`);
  }
  if (!entry.card.cwd || !fs.existsSync(entry.card.cwd) || !fs.statSync(entry.card.cwd).isDirectory()) {
    throw new ConsultRefused(`${name} ran in ${entry.card.cwd || '(no folder on the entry)'}, which is gone, so its harness has nowhere to start. Restore the folder, then consult it; nothing was started.`);
  }
  const view = await herdrView(client);
  if (!view) throw new ConsultRefused(`herdr did not list its panes, so Bellwether cannot tell whether session ${entry.card.session} already runs, and started nothing.`);
  const holder = paneHolding(view, entry.card.session);
  if (holder) {
    throw new ConsultRefused(`session ${entry.card.session} already runs in pane ${holder.paneId} (workspace ${holder.workspaceId}), so Bellwether started nothing: a consultation of a running session is a message, not a second copy. Talk to it there, or consult it once that pane closes.\n${herdrLink('pane', holder.paneId)}`);
  }

  // The card holds what a resume needs, so a session whose own record the
  // prune removed comes back from the entry alone.
  const kind = entry.card.kind;
  const found = harnessNamed(kind);
  if (!found) throw new ConsultRefused(`${name} ran on ${kind}, which Bellwether does not know. Nothing was started.`);
  const recordId = parentId(found.harness as Harness, entry.card.session);
  const record =
    readParent(recordId) ??
    saveParent(
      emptyParent(found.harness as Harness, entry.card.session, entry.card.cwd, {
        host: here,
        machineId: localMachineId(),
        ...(entry.card.route ? { route: { name: entry.card.route, ...(entry.card.routeTier ? { tier: entry.card.routeTier } : {}) } } : {}),
        ...(entry.card.model ? { model: { provider: entry.card.model.provider, id: entry.card.model.model, source: 'session' as const } } : {}),
      }),
    );
  const consulter = consultingSession(request);
  const outcome = await restartParent(client, recordId, hooks, { paneGone: true, commandPid: request.commandPid, label: request.label ?? record.label ?? shortLabel(entry), consult: true });
  const at = new Date().toISOString();
  const consulted = learnConsulted(entry.card, consulter, at);
  const relation = consulted?.lineage[0];
  const landed = [
    `started ${outcome.kind} on session ${entry.card.session} in pane ${outcome.newPane}`,
    outcome.newTab ? `tab ${outcome.newTab}` : '',
    outcome.workspaceId ? `workspace ${outcome.workspaceId}` : '',
    `with ${outcome.command}`,
    `in ${entry.card.cwd}`,
  ]
    .filter(Boolean)
    .join(', ');
  const lines = [
    `Consulted ${name} (${entry.key}): ${landed}.`,
    `The entry records a consulted stage for ${consulter.name} (${consulter.address}) on ${consulter.host} at ${at}, and it keeps the description${entry.knownAsOf ? ` and the last working turn at ${entry.knownAsOf}` : ''} as they were.`,
    'It is a consultation, not work: its turns leave the last working turn alone, and its report goes to nobody.',
    ...(outcome.recordedModel ? [outcome.recordedModel] : []),
    `herdr link: ${herdrLink('pane', outcome.newPane)}`,
  ];
  return { entry: consulted ?? entry, record, outcome, consulter, ...(relation ? { relation } : {}), text: lines.join('\n') };
}
