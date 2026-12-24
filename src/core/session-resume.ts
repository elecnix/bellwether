// `bellwether resume`: bring back a session whose pane is gone, from its own
// record (issue #187). A failed self-restart, a closed tab or a removed
// workspace can leave a session with no pane, and `agent_spawn` with `resume`
// reopens only a session's own children. The record holds what a person would
// type by hand: the session, its folder, its workspace and its tab label. This
// opens a tab there and starts the harness on the session, the way
// `herdr tab create --cwd … --label …` and then `pi --session <file>` would,
// and says where it landed.
//
// It refuses before anything opens: a target no record names, or that names
// more than one; a session on another machine; a folder that is gone; a
// session file that is gone; a session that is a child of a parent here, which
// that parent's resume brings back under its child id; and a session that
// already runs in a pane, which agent_restart restarts in place instead. The
// start itself is a parent restart with no pane to close, so it holds the same
// lock and leaves the same `restartFailed` line when the harness does not come up.
import { runningRefusal } from './running-session.ts';
import { requireSession, sessionOf } from './holder.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HerdrClient } from './herdr-client.ts';
import { childOwner, herdrView, paneHolding, sameSession } from './pane-fate.ts';
import { parentId as registryIdOf } from './paths.ts';
import { listParents, mutateParent } from './registry.ts';
import { restartParent, type RestartHooks } from './restart.ts';
import { hostName, herdrLink } from './spawn.ts';
import { kindOfHarness, requireHarness } from './harnesses/index.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { localMachineId, sameMachine } from './machine-identity.ts';
import type { ChildRecord, ParentRecord } from './types.ts';

/** A resume refused before anything opened, with what to do instead. */
export class ResumeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResumeRefused';
  }
}

/** The records a target names: a registry id, a session id or pi file, or the pane a session last ran in. */
export function recordsNaming(target: string, parents: readonly ParentRecord[] = listParents()): ParentRecord[] {
  // A workflow's record names no session, so only its registry id finds it,
  // and the resume then refuses it as a workflow's, naming workflow_list.
  const workflows = parents.filter((record) => record.holder === 'workflow' && record.id === target);
  if (workflows.length) return workflows;
  // A record the command line made for itself names no harness session.
  const sessions = parents.filter((record) => {
    const holder = sessionOf(record);
    return holder !== undefined && record.id === registryIdOf(holder.harness, holder.session);
  });
  const byId = sessions.filter((record) => record.id === target);
  if (byId.length) return byId;
  const bySession = sessions.filter((record) => {
    const session = requireSession(record, 'Naming a session').session;
    return sameSession(session, target) || sameSession(target, session);
  });
  if (bySession.length) return bySession;
  return sessions.filter((record) => record.paneId === target || record.restartFailed?.oldPane === target);
}

/** The session file a harness reopens from, or the refusal that names what is missing. */
function sessionFile(record: ParentRecord): string {
  const holder = requireSession(record, 'Resuming a session');
  const found = requireHarness(kindOfHarness(holder.harness)).conversation.locate(holder.session, record.cwd);
  if (found.path && fs.existsSync(found.path)) return found.path;
  throw new ResumeRefused(`session ${record.id} names ${holder.harness} session ${holder.session}, and its session file is gone (${found.missing ?? `${found.path} does not exist`}), so there is nothing to resume. Start a new session in ${record.cwd} instead.`);
}

function shortLabel(record: ParentRecord): string {
  // Two sessions started a second apart share the front of a time-ordered id, so the label takes its end.
  const holder = requireSession(record, 'Labelling a resumed tab');
  const id = path.basename(holder.session, '.jsonl');
  return `${path.basename(record.cwd) || holder.harness}-${id.slice(-6)}`;
}

/** The running child on this machine whose record names a session that has a record of its own. */
function runningChildNaming(session: string, own: string): { parent: ParentRecord; child: ChildRecord } | undefined {
  for (const parent of listParents()) {
    if (parent.id === own) continue;
    const child = parent.children.find((entry) => !entry.exitedAt && hostOf(entry) === LOCAL_HOST && sameSession(entry.session?.value, session));
    if (child) return { parent, child };
  }
  return undefined;
}

export interface ResumeOptions {
  /** The tab label, when the record keeps none. */
  label?: string;
  /**
   * The folder the session runs in, when its record names one this machine
   * does not have. The record keeps it, so a later restart starts there too.
   */
  cwd?: string;
  /** The process of the command that asks, which can run in the session's own old pane. */
  commandPid?: number | undefined;
}

/**
 * Resume the session a record names in a new tab, and answer with where it
 * landed. Throws ResumeRefused, or a RestartRefused from the start itself.
 */
export async function resumeSession(client: HerdrClient, target: string, hooks: RestartHooks = {}, options: ResumeOptions = {}): Promise<string> {
  const named = recordsNaming(target);
  if (!named.length) throw new ResumeRefused(`No Bellwether record names "${target}". Pass a registry id, a session id or the pane a session last ran in; \`bellwether doctor\` lists each session whose pane is gone, and \`bellwether parents\` lists every record.`);
  if (named.length > 1) throw new ResumeRefused(`"${target}" names ${named.length} sessions: ${named.map((record) => `${record.id} (folder ${record.cwd}, last pane ${record.paneId ?? 'none'})`).join('; ')}. Pass one registry id.`);
  const record = named[0] as ParentRecord;
  requireSession(record, '`bellwether resume`');
  const here = hostName() || os.hostname();
  if (!sameMachine(record, here)) {
    const id = localMachineId();
    const why = record.machineId
      ? `its record belongs to machine ${record.host} (machine id ${record.machineId}), and this machine's id is ${id}`
      : `its record ran on ${record.host}, and this machine is ${here}, and the record predates the machine id that would tell the two names apart`;
    throw new ResumeRefused(`session ${record.id} ran on another machine: ${why}. This machine's daemon resumes only its own sessions. Run \`bellwether resume ${record.id}\` there.`);
  }
  const folder = options.cwd === undefined ? record.cwd : path.resolve(options.cwd);
  if (options.cwd !== undefined) {
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new ResumeRefused(`--cwd names ${folder}, and this machine has no such folder, so session ${record.id} has nowhere to start and nothing was changed.`);
    if (folder !== record.cwd) mutateParent(record.id, (parentRecord) => { parentRecord.cwd = folder; });
  }
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new ResumeRefused(`session ${record.id} ran in folder ${folder}, which is gone, so its harness has nowhere to start. Restore the folder, or pass the folder it runs in with --cwd, then resume it.`);
  sessionFile(record);
  // A child that came back without its child id would report to nobody.
  const owner = childOwner(record, listParents());
  if (owner) throw new ResumeRefused(`session ${record.id} is ${owner.child.name} (child ${owner.child.id}) of session ${owner.parent.id}, so a resume by its own record would bring it back without its child id, and its reports would reach nobody. Its parent brings it back with agent_spawn and resume ${owner.child.name}; resume session ${owner.parent.id} first if its pane is gone too.`);
  const view = await herdrView(client);
  if (!view) throw new ResumeRefused(`herdr did not list its panes, so Bellwether cannot tell whether session ${record.id} already runs, and opened nothing.`);
  const holder = paneHolding(view, requireSession(record, 'Resuming a session').session);
  // After a /clear in a child's pane, the record of a running child can still
  // name the session that ran before it, and that session has a record of its
  // own without the child id (issue #1028). An ended child doesn't stop it.
  const { harness, session } = requireSession(record, 'Resuming a session');
  const naming = runningChildNaming(session, record.id);
  const parentOf = naming ? ` Its parent, session ${naming.parent.id}, acts on the child.` : '';
  const pointer = naming ? ` The record of ${naming.child.name} (child ${naming.child.id}) names this session.${parentOf}` : '';
  if (holder) throw new ResumeRefused(`session ${record.id} already runs in pane ${holder.paneId} (workspace ${holder.workspaceId}), so Bellwether opened nothing: a second copy would share its session. Restart it there with agent_restart.${pointer}\nherdr link: ${herdrLink('pane', holder.paneId)}`);
  if (naming) {
    const { child } = naming;
    const refusal = await runningRefusal(client, { kind: kindOfHarness(harness), session, connections: hooks.connections });
    if (refusal) throw new ResumeRefused(`session ${record.id} was not resumed: ${refusal}${pointer}`);
    throw new ResumeRefused(`the record of ${child.name} (child ${child.id}) still names session ${session}, so Bellwether did not resume it by its own record, without the child id. That record has the child running in pane ${child.paneId || '(none)'}, which says nothing of whether that session runs.${parentOf}`);
  }

  // Whether something still runs in the pane the record names is the start's to ask, under its lock (issue #1024).
  const lastPane = record.paneId ?? record.restartFailed?.oldPane;
  const outcome = await restartParent(client, record.id, hooks, { paneGone: true, commandPid: options.commandPid, label: options.label ?? record.label ?? shortLabel(record) });
  const workspace = outcome.workspaceId;
  const moved = workspace && record.workspaceId && workspace !== record.workspaceId ? `, a new workspace, because herdr removed workspace ${record.workspaceId}` : '';
  const before = lastPane ? ` Its last pane was ${lastPane}.` : '';
  const matched = outcome.sessionReported === false
    ? 'herdr has named no session for the new pane yet, so Bellwether compared none: read the pane before trusting it.'
    : outcome.sessionMatched
      ? 'herdr reports the same session in the new pane.'
      : 'herdr reports another session in the new pane, so read it before trusting it.';
  return `Resumed session ${record.id} in folder ${folder}: started ${outcome.kind} in pane ${outcome.newPane}${outcome.newTab ? `, tab ${outcome.newTab} (${outcome.name})` : ''}${workspace ? `, workspace ${workspace}${moved}` : ''}, with ${outcome.command}.${before} ${matched}${outcome.recordedModel ? ` ${outcome.recordedModel}` : ''}\nherdr link: ${herdrLink('pane', outcome.newPane)}`;
}

