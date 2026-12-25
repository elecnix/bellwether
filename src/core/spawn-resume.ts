// A spawn with a resume target acts as a message that resumes. The caller says
// what it wants to tell a child, and this decides how it gets there: a child
// whose session herdr still shows gets the prompt as an ordinary message, and a
// child herdr no longer knows comes back in a new tab with its session's resume
// flag, under the same child id. herdr decides which, not the registry, because
// the registry can be stale. One lock per child covers the decision and the
// resume, so two callers bring a child back once.
import { childPaneRefusal } from './pane-agent.ts';
import { runningRefusal } from './running-session.ts';
import { claimSettled, farRecordHeld, heldByAdoption, requireAuthority } from './authority.ts';
import { judgedFarEnded } from './turn.ts';
import path from 'node:path';
import type { HerdrClient, HerdrPane } from './herdr-client.ts';
import { withChildLock } from './child-lock.ts';
import { withSessionCause } from './herdr-integration.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { readParent, updateChild } from './registry.ts';
import type { NextBrief } from './brief-history.ts';
import { holdsSession, lookupResumable, resumableChild, resumeArgs, resumeChild, sessionOf, type HarnessSession, type ResumeOptions } from './resume.ts';
import { herdrLink, nextLaunch, subjectOf } from './spawn.ts';
import { agentKinds, harnessFor, panelessRefusal } from './harnesses/index.ts';
import { BARE, routeLabel } from './routes.ts';
import { isMoving } from './move-plan.ts';
import { messageChild, type Inbox } from './send.ts';
import { FarPredates, type StartedHold } from './pane-claims.ts';
import type { ChildRecord } from './types.ts';
import { endStands, runContinues, runEnds, snapshotRun } from './incarnation.ts';
import { parseWorkspaces, placeChild, type WorkspaceEntry, type WorkspacePlacement } from './workspace.ts';

export interface SpawnResumeRequest extends Omit<ResumeOptions, 'workspaceId' | 'placement'> {
  /** A child id or name, a session id or transcript path, or a live agent's name. */
  target: string;
  /** For a session no child ran: the harness, handle, directory and machine. */
  kind?: string;
  name?: string;
  cwd?: string;
  host?: string;
  /** For a child that starts now: the claim that its cwd is the worktree its parent made for it (issues #341, #328). */
  ownsWorktree?: boolean;
  /** The daemon's way into a live child's session, for the prompt. Without it, the prompt is typed into the pane. */
  inbox?: Inbox;
  /** Makes sure the machine a live far child runs on has its relay record (issue #1045). */
  keepRegistered?: (child: ChildRecord) => Promise<StartedHold>;
  /** Who sends the prompt, as the child reads it. */
  from?: string;
  /**
   * The workspace to bring the child's tab into: "new" for one of its own, or
   * an existing workspace's id or label on the child's machine. Refused before
   * anything is written when it names nothing there, or two by label. A live
   * child is refused with it, since a message cannot move one (issue #450).
   */
  workspace?: string;
  /** The label of a new workspace. Defaults to the child's name. Only with workspace "new". */
  workspaceLabel?: string;
  /** The workspaces on the parent's machine, so a local id passed for a child on another machine is refused by name. */
  localWorkspaces?: () => Promise<WorkspaceEntry[]>;
}

export type SpawnResumeResult =
  | {
      action: 'messaged';
      child: ChildRecord;
      /** What herdr said to the prompt, or that there was none to send. */
      reply: string;
      link: string;
      /** Set when herdr contradicted the registry, saying what Bellwether did about it. */
      corrected?: string;
    }
  | {
      action: 'resumed';
      child: ChildRecord;
      /** What the reply says about a model that came from the record. */
      recordedModel?: string;
      session: HarnessSession;
      link: string;
      corrected?: string;
      /** The brief the child started on, and the unread one it repeats. */
      brief?: NextBrief;
      /** Which path carried the brief. */
      briefNote?: string;
      /** Every line of the machine's channel config this launch skipped (issue #572). */
      channelNote?: string;
    };

function sessionTarget(value: string): HarnessSession {
  return { value, kind: value.includes('/') ? 'path' : 'id' };
}

/**
 * A live child gets a resume's prompt as a message, which cannot change how it
 * was launched. A resume that asks for another route says so, rather than
 * delivering the prompt and leaving the route as it was.
 */
function refuseLiveRouteChange(child: ChildRecord, request: SpawnResumeRequest): void {
  if (request.args?.length) throw new Error(`${child.name} is alive in pane ${child.paneId}, so a resume would only message it and drop args ${request.args.join(' ')}. Call agent_restart on ${child.name} with add_args, then message it.`);
  if (request.via === undefined && request.keyFile === undefined) return;
  // A child on another machine resolves its route there, so nothing here can
  // say what that route starts. The names decide whether the request asks for
  // a change at all, which is all a message can carry.
  if (hostOf(child) !== LOCAL_HOST) {
    const wanted = request.via?.trim();
    const same = wanted !== undefined && wanted === child.route?.name && request.keyFile === undefined;
    if (same) return;
    throw new Error(`${child.name} is alive in pane ${child.paneId} on route ${routeLabel(child.route)}, which machine ${hostOf(child)} defines, so a resume would only message it and could not move it to ${wanted ?? BARE}. Call agent_restart on ${child.name} with the same via, which restarts it there on the same session, then message it.`);
  }
  const wanted = nextLaunch(subjectOf(child), { via: request.via, model: request.model, keyFile: request.keyFile, provider: request.provider }, 'resumed');
  if (routeLabel(wanted.route) === routeLabel(child.route) && wanted.route?.keyFile === child.route?.keyFile) return;
  throw new Error(`${child.name} is alive in pane ${child.paneId} on route ${routeLabel(child.route)}, so a resume would only message it and could not move it to ${routeLabel(wanted.route)}. Call agent_restart on ${child.name} with the same via, which restarts it on the same session, then message it.`);
}

/**
 * Ask the machine a live far child runs on to keep its relay record, or to
 * write it again (issue #1045). Without that record, no report or message gets
 * through. A child whose recorded end this resume cleared counts as back only on
 * that machine's word, and the caller puts the end back without it. For any other
 * child, silence is a note, because the prompt may still reach its pane.
 */
async function registeredThere(parentId: string, child: ChildRecord, cleared: boolean, keep: NonNullable<SpawnResumeRequest['keepRegistered']>): Promise<string | undefined> {
  const place = `machine ${hostOf(child)}`;
  const shown = `herdr shows the session of ${child.name} in its own pane ${child.paneId}`;
  // The judge the parent knows of now. One that announces itself while the question is out keeps its say.
  const judged = child.judgedFar && (child.judgedFar.epoch ?? 1);
  let hold: StartedHold;
  try {
    hold = await keep(child);
  } catch (error) {
    const why = (error as Error).message.replace(/\.$/, '');
    if (!cleared) return `Bellwether could not confirm that ${place} has a record of ${child.name}, so its reports may not arrive: ${why}.`;
    const next = error instanceof FarPredates ? 'after the update' : 'once that machine answers';
    throw new Error(`${shown}, but Bellwether could not confirm that ${place} has a record of it: ${why}. Without that record, no report or message gets through, so ${child.name} still counts as exited, and Bellwether sent nothing. Call agent_spawn with resume again ${next}.`);
  }
  // A machine too old to write the record leaves it missing, and the reason then names the update.
  if (hold.state === 'unheld' && !cleared) return `The reports of ${child.name} may not arrive: ${hold.reason}.`;
  if (hold.state === 'held' || hold.state === 'unheld' || (hold.state === 'ended' && cleared)) {
    const still = cleared ? `So ${child.name} still counts as exited, and ` : '';
    const next = hold.state === 'held' ? ' If that parent lets the pane go, call agent_spawn with resume again.' : '';
    throw new Error(`${shown}, but ${place} doesn't count it as this session's running child: ${hold.reason}. ${still}Bellwether sent nothing.${next}`);
  }
  updateChild(parentId, child.id, (entry) => {
    farRecordHeld(entry);
    // With no judge there, this side tells the child's turns again (model/FarLetGo.tla). An older daemon
    // doesn't say, and the judge it had may have stopped at the end this resume cleared.
    if (judged !== undefined && (hold.judged === false || (cleared && !hold.judged))) judgedFarEnded(entry, judged);
  });
  return undefined;
}

function paneLabel(pane: HerdrPane): string {
  return `pane ${pane.paneId}${pane.name ? ` (${pane.name})` : ''}`;
}

/** What a resume with a workspace says when the child runs elsewhere, where a message cannot take it. */
function refuseLiveMove(child: ChildRecord, placement: WorkspacePlacement | undefined, pane: string): void {
  if (!placement) return;
  if (placement.mode !== 'new' && placement.workspaceId !== undefined && placement.workspaceId === child.workspaceId) return;
  const there = child.workspaceId ? `workspace ${child.workspaceId}${child.workspaceLabel ? ` (${child.workspaceLabel})` : ''}` : 'no workspace';
  const wanted = placement.mode === 'new'
    ? `a new workspace on ${child.host === LOCAL_HOST ? 'this machine' : `machine ${child.host}`}${placement.label ? ` (${placement.label})` : ''}`
    : `workspace ${placement.workspaceId}${placement.label ? ` (${placement.label})` : ''}`;
  throw new Error(`${child.name} is alive in ${pane}, in ${there}, so a resume would only message it and could not move it to ${wanted}. Call agent_restart on ${child.name} to restart it there, then message it.`);
}

export async function spawnResume(clientFor: (host: string) => Promise<HerdrClient>, parentId: string, request: SpawnResumeRequest, signal?: AbortSignal): Promise<SpawnResumeResult> {
  const first = readParent(parentId);
  if (!first) throw new Error(`No Bellwether registry for ${parentId}.`);
  // Only a child that starts now takes the claim. The refusal reads the archive without bringing the child back (issue #940).
  const claimed = request.ownsWorktree === undefined ? undefined : lookupResumable(first, request.target);
  if (claimed) throw new Error(`owns_worktree applies to a child that starts now: ${claimed.name} keeps the claim its spawn gave it, and its record already says whether retirement may remove its worktree.`);
  const known = resumableChild(first, request.target);
  const host = known ? hostOf(known) : (request.host ?? LOCAL_HOST);
  const client = await clientFor(host);
  const key = known ? known.id : sessionLockKey(request.target);
  const label = known ? `${known.name} (child ${known.id})` : `Session ${request.target}`;
  // A second lock on the session itself: another parent may know the same
  // session as a child of its own, or not at all, and its child lock is
  // another file, so without this both would start the session (issue #211, item 8).
  const knownSession = known ? sessionOf(known) : undefined;
  const sessionLocked = <T>(work: () => Promise<T>): Promise<T> => (knownSession ? withChildLock(sessionLockKey(knownSession.value), `Session ${knownSession.value}`, `resume of ${request.target}`, work) : work());

  return withChildLock(key, label, `resume of ${request.target}`, () => sessionLocked(async () => {
    // Read the registry again under the lock: a caller that held it before
    // this one may have just brought the child back.
    const record = readParent(parentId) ?? first;
    // A workspace the caller names is resolved on the child's machine before
    // anything is written, as a spawn's is, so a name that means nothing there
    // leaves no record and no tab (issue #450).
    const placement = request.workspace?.trim() || request.workspaceLabel !== undefined
      ? await placeChild({
          workspace: request.workspace,
          label: request.workspaceLabel,
          childName: known?.name ?? request.name ?? request.target,
          host,
          parentWorkspaceId: record.workspaceId,
          childWorkspaces: async () => parseWorkspaces(await client.workspaceList(signal)),
          localWorkspaces: request.localWorkspaces,
          act: 'resumed',
        })
      : undefined;
    const panes = await client.agentList(signal);
    const options: ResumeOptions = { prompt: request.prompt, model: request.model, via: request.via, keyFile: request.keyFile, provider: request.provider, args: request.args, focus: request.focus, startupTimeoutMs: request.startupTimeoutMs, redrawMs: request.redrawMs, registerRemote: request.registerRemote, resolveRemoteRoute: request.resolveRemoteRoute, remoteMainWorktree: request.remoteMainWorktree, cleanupRemote: request.cleanupRemote, inbox: request.inbox, connections: request.connections, from: request.from ?? parentId, ...(request.onTab ? { onTab: request.onTab } : {}), ...(placement ? { placement } : {}) };

    if (!known) {
      const wanted = sessionTarget(request.target);
      const live = panes.find((pane) => pane.agent && (pane.paneId === request.target || pane.name === request.target || holdsSession(pane, wanted)));
      if (live) {
        throw new Error(`"${request.target}" is alive in ${paneLabel(live)} on ${host}, but it is not a child of this session, and Bellwether sends input only to panes this session started. Adopt it with agent_adopt, then call agent_spawn with resume again to message it.`);
      }
      if (!request.kind) {
        throw new Error(`"${request.target}" is neither a child of this session nor a live session on ${host}. Call agent_list to see this session's children, or pass kind (${agentKinds().filter((name) => harnessFor(name)?.resume).join(' or ')}) with resume to reopen a session id no child ran.`);
      }
      resumeArgs(request.kind, wanted);
      const resumed = await resumeChild(client, record, { session: wanted, kind: request.kind, name: request.name, cwd: request.cwd, host, ownsWorktree: request.ownsWorktree }, options, signal);
      return { action: 'resumed', child: resumed.child, session: resumed.session, link: resumed.link, ...(resumed.brief ? { brief: resumed.brief } : {}), ...(resumed.briefNote ? { briefNote: resumed.briefNote } : {}), ...(resumed.channelNote ? { channelNote: resumed.channelNote } : {}) };
    }

    const child = record.children.find((entry) => entry.id === known.id) ?? known;
    // Only a child this parent may speak for comes back (issue #279).
    requireAuthority(child, 'resume');
    const paneless = panelessRefusal(child, 'resumed');
    if (paneless) throw new Error(paneless);
    // A move outlasts the lock's stale age, so its record mark is checked too.
    if (isMoving(child)) throw new Error(`${child.name} (child ${child.id}) is being moved to ${child.moving?.to === LOCAL_HOST ? 'this machine' : `machine ${child.moving?.to}`}, since ${child.moving?.since}. Wait for the move to finish, then call agent_spawn with resume again.`);
    const session = sessionOf(child);
    const holder = session ? panes.find((pane) => holdsSession(pane, session)) : undefined;

    if (holder && holder.paneId === child.paneId) {
      refuseLiveRouteChange(child, request);
      refuseLiveMove(child, placement, paneLabel(holder));
      // Alive where this session put it: the prompt is an ordinary message.
      let corrected: string | undefined;
      let putBack: (() => void) | undefined;
      if (child.exitedAt) {
        corrected = `The registry marked ${child.name} exited, but herdr shows its session ${session?.value} in its own pane ${child.paneId}, so Bellwether cleared the exit and treated it as alive.`;
        // The run never ended, so only its recorded end goes. A far child's goes
        // before its machine is asked, because the list that machine prunes by
        // comes from this record (model/FarRegister.tla).
        const ended = snapshotRun(child);
        putBack = () => {
          updateChild(parentId, child.id, (entry) => {
            endStands(entry, ended);
            // The watcher may have asked about the child meanwhile and heard nothing. It asks no more once the child has ended.
            if (entry.exitedAt) claimSettled(entry);
          });
        };
        updateChild(parentId, child.id, (entry) => {
          runContinues(entry);
        });
        runContinues(child);
      }
      const doubt = host !== LOCAL_HOST && !heldByAdoption(child) && request.keepRegistered ? await registeredThere(parentId, child, corrected !== undefined, request.keepRegistered).catch((error: unknown) => {
        // Nobody confirmed the child, so the record says again how it ended, with the pane a failed restart left open.
        putBack?.();
        throw error;
      }) : undefined;
      const reply = request.prompt ? (await messageChild({ herdr: client, parentId, from: request.from ?? parentId, child, text: request.prompt, inbox: request.inbox })).text : `${child.name} is alive in pane ${child.paneId}, and there was no prompt to send.`;
      return { action: 'messaged', child, reply: doubt ? `${reply}\n${doubt}` : reply, link: herdrLink('pane', child.paneId), corrected };
    }

    if (holder) {
      // The session runs, but in a pane this session did not start for it.
      throw new Error(`${child.name} (child ${child.id}) has its session ${session?.value} alive in ${paneLabel(holder)}, but this session last ran it in pane ${child.paneId}${child.exitedAt ? ' and the registry marked it exited' : ''}. Bellwether sends input only to panes this session started, so it neither messaged that pane nor opened a second copy. Adopt pane ${holder.paneId} with agent_adopt to take it over, or close that pane and call agent_spawn with resume again.`);
    }

    if (!session) {
      // With no session, herdr cannot say which conversation is the child's.
      // A running record whose pane still holds an agent of its kind is the
      // only case Bellwether can still trust.
      const own = panes.find((pane) => pane.paneId === child.paneId && pane.agent === child.kind);
      if (!child.exitedAt && own) {
        refuseLiveRouteChange(child, request);
        refuseLiveMove(child, placement, paneLabel(own));
        const reply = request.prompt ? (await messageChild({ herdr: client, parentId, from: request.from ?? parentId, child, text: request.prompt, inbox: request.inbox })).text : `${child.name} is alive in pane ${child.paneId}, and there was no prompt to send.`;
        return { action: 'messaged', child, reply, link: herdrLink('pane', child.paneId) };
      }
      resumeArgs(child.kind, { value: '', kind: 'id' });
      throw new Error(await withSessionCause(`${child.name} (child ${child.id}) has no recorded session, and herdr shows no running agent this session can tie to it in pane ${child.paneId}, so there is no conversation to reopen. Pass resume with the session id and kind to reopen it as a new child, or call agent_spawn without resume for a fresh one.`, client, harnessFor(child.kind), child));
    }

    // herdr has no pane for the session: the child is retired.
    resumeArgs(child.kind, session);
    let corrected: string | undefined;
    const ended = Boolean(child.exitedAt);
    if (!ended) {
      // Asked before the record says the run ended, because a refusal must leave a running child as it was (issue #1023).
      const running = host === LOCAL_HOST ? await runningRefusal(client, { kind: child.kind, session: session.value, connections: request.connections }) : undefined;
      if (running) throw new Error(`${child.name} was not resumed: ${running}`);
      // Its harness can run there under no session name or under another one, as after a /clear.
      const inPane = await childPaneRefusal(client, child, session.value, signal);
      if (inPane) throw new Error(`${child.name} was not resumed: ${inPane}`);
      corrected = `The registry still listed ${child.name} as running in pane ${child.paneId}, but herdr shows no pane holding its session ${session.value}, so Bellwether treated it as retired and resumed it.`;
      const at = new Date().toISOString();
      updateChild(parentId, child.id, (entry) => {
        runEnds(entry, { at });
      });
      runEnds(child, { at });
    }
    const resumed = await resumeChild(client, record, { child }, { ...options, lastPane: ended ? 'ask' : 'free' }, signal);
    return { action: 'resumed', child: resumed.child, session: resumed.session, link: resumed.link, corrected, ...(resumed.recordedModel ? { recordedModel: resumed.recordedModel } : {}), ...(resumed.brief ? { brief: resumed.brief } : {}), ...(resumed.briefNote ? { briefNote: resumed.briefNote } : {}), ...(resumed.channelNote ? { channelNote: resumed.channelNote } : {}) };
  }));
}

/** The lock one session takes on this machine, whichever parent resumes it and whether it names a session id or a transcript path. */
export function sessionLockKey(session: string): string {
  return `session-${path.basename(session, '.jsonl')}`;
}
