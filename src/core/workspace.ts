// Which herdr workspace a child's tab opens in. A spawn may name one, by id
// or label, or ask for a new one with "new". A workspace Bellwether created
// is marked on the child's record, so the cleanup closes only those, and
// never one a person made.
import { HerdrApiError, type HerdrClient, type HerdrPane } from './herdr-client.ts';
import { LOCAL_HOST } from './machine.ts';

/** The value of `workspace` that asks for a workspace of the child's own. */
export const NEW_WORKSPACE = 'new';

/** One workspace herdr lists. */
export interface WorkspaceEntry {
  id: string;
  label: string;
  tabCount?: number;
}

/** Where a child's tab opens, decided before anything is written. */
export type WorkspacePlacement =
  /**
   * Today's behavior: the parent's workspace, or herdr's choice on another
   * machine. `label` names that workspace when the child's own record names
   * it, so a replacement made after herdr closed it never borrows the label
   * of a workspace that still exists under another id (issue #450).
   */
  | { mode: 'default'; workspaceId?: string; label?: string }
  /** An existing workspace on the child's machine. */
  | { mode: 'existing'; workspaceId: string; label?: string }
  /** A workspace Bellwether creates for the child, on the child's machine. */
  | { mode: 'new'; label: string };

/** The tab a child runs in, and the workspace that holds it. */
export interface ChildTab {
  tabId?: string;
  paneId?: string;
  workspaceId?: string;
  workspaceLabel?: string;
  /** Set when Bellwether created the workspace for this child. */
  ownsWorkspace?: boolean;
}

export function parseWorkspaces(list: Record<string, unknown>[]): WorkspaceEntry[] {
  const entries: WorkspaceEntry[] = [];
  for (const item of list) {
    const id = item['workspace_id'];
    if (typeof id !== 'string' || !id) continue;
    const label = typeof item['label'] === 'string' ? item['label'] : '';
    const tabs = item['tab_count'];
    entries.push({ id, label, ...(typeof tabs === 'number' ? { tabCount: tabs } : {}) });
  }
  return entries;
}

function where(host: string): string {
  return host === LOCAL_HOST ? 'this machine' : `machine ${host}`;
}

function named(entries: WorkspaceEntry[]): string {
  if (!entries.length) return 'it has none';
  return `its workspaces are ${entries.map((entry) => (entry.label ? `${entry.label} (${entry.id})` : entry.id)).join(', ')}`;
}

export interface PlacementRequest {
  /** What the caller passed: "new", a workspace id or label, or nothing. */
  workspace?: string;
  /** The label for a new workspace. Defaults to the child's name. */
  label?: string;
  childName: string;
  host: string;
  /** The parent's own workspace, which a child on this machine opens in by default. */
  parentWorkspaceId?: string;
  /** The workspaces on the child's machine. */
  childWorkspaces: () => Promise<WorkspaceEntry[]>;
  /** The workspaces on the parent's machine, to name a local id passed to a remote spawn. */
  localWorkspaces?: () => Promise<WorkspaceEntry[]>;
  /** What the caller asked for, as a refusal reads it: a child "was not started" or "was not resumed". */
  act?: 'started' | 'resumed';
}

/**
 * Decide where a child's tab opens. With no workspace named, nothing changes:
 * the parent's workspace for a child on this machine, and herdr's own choice
 * on another. "new" asks for a workspace of the child's own, on the child's
 * machine. Any other value names an existing workspace there, by id first,
 * then by label, and one that matches nothing, or matches two by label, is
 * refused. A workspace id from this machine, passed for a child on another,
 * is refused with the reason, since it means nothing to that machine's herdr.
 */
export async function placeChild(request: PlacementRequest): Promise<WorkspacePlacement> {
  const { childName, host } = request;
  const act = request.act ?? 'started';
  const wanted = request.workspace?.trim();
  if (request.label !== undefined && wanted !== NEW_WORKSPACE) {
    throw new Error(`${childName} was not ${act}: workspace_label names a new workspace, so it goes with workspace "new".`);
  }
  if (!wanted) return { mode: 'default', workspaceId: host === LOCAL_HOST ? request.parentWorkspaceId : undefined };
  if (wanted === NEW_WORKSPACE) {
    const label = request.label?.trim() || childName;
    return { mode: 'new', label };
  }
  const there = await request.childWorkspaces();
  const byId = there.find((entry) => entry.id === wanted);
  if (host !== LOCAL_HOST && request.localWorkspaces) {
    const here = await request.localWorkspaces().catch(() => [] as WorkspaceEntry[]);
    const local = here.find((entry) => entry.id === wanted);
    if (local && !byId) {
      throw new Error(`${childName} was not ${act}: ${wanted} is a workspace on this machine${local.label ? ` (${local.label})` : ''}, and a workspace id from this machine means nothing to the herdr on machine ${host}, where the child runs. Pass workspace "new" to give the child a workspace of its own on ${host}, or name a workspace there: ${named(there)}.`);
    }
    if (local && byId) {
      throw new Error(`${childName} was not ${act}: ${wanted} is a workspace id on this machine and on machine ${host}, so Bellwether cannot tell which one you mean. Name the workspace on ${host} by its label${byId.label ? `, ${byId.label}` : ''}, or pass workspace "new".`);
    }
  }
  if (byId) return { mode: 'existing', workspaceId: byId.id, ...(byId.label ? { label: byId.label } : {}) };
  const byLabel = there.filter((entry) => entry.label === wanted);
  if (byLabel.length === 1) {
    const only = byLabel[0] as WorkspaceEntry;
    return { mode: 'existing', workspaceId: only.id, label: only.label };
  }
  if (byLabel.length > 1) {
    throw new Error(`${childName} was not ${act}: ${byLabel.length} workspaces on ${where(host)} are labelled ${wanted} (${byLabel.map((entry) => entry.id).join(', ')}). Name one by its id.`);
  }
  throw new Error(`${childName} was not ${act}: no workspace on ${where(host)} answers to ${wanted}, by id or by label, and ${named(there)}. Pass workspace "new" to create one for the child.`);
}

export interface TabRequest {
  cwd?: string;
  label: string;
  env: Record<string, string>;
  focus: boolean;
}

/**
 * Open the tab a child runs in. A new workspace comes with a tab and a root
 * pane of its own, so the child runs in that pane, and the workspace holds
 * nothing else: herdr closes a workspace when its last tab closes. The tab is
 * renamed after the child, as a tab Bellwether opens always is.
 */
export async function openChildTab(client: HerdrClient, placement: WorkspacePlacement, tab: TabRequest, signal?: AbortSignal): Promise<ChildTab> {
  if (placement.mode !== 'new') {
    const create = () => client.tabCreate({ workspaceId: placement.workspaceId, cwd: tab.cwd, label: tab.label, env: tab.env, focus: tab.focus }, signal);
    const opened = placement.workspaceId ? await inWorkspaceTurn(client, placement.workspaceId, create) : await create();
    const label = placement.mode === 'existing' ? placement.label : undefined;
    return { ...opened, workspaceId: placement.workspaceId, ...(label ? { workspaceLabel: label } : {}) };
  }
  const created = await client.workspaceCreate({ label: placement.label, cwd: tab.cwd, env: tab.env, focus: tab.focus }, signal);
  if (!created.workspaceId) throw new Error('herdr created no workspace for the child');
  const result: ChildTab = { tabId: created.tabId, paneId: created.paneId, workspaceId: created.workspaceId, workspaceLabel: created.label ?? placement.label, ownsWorkspace: true };
  if (created.tabId) await client.tabRename(created.tabId, tab.label, signal).catch(() => {});
  return result;
}

/**
 * Open the tab of a child that comes back to a workspace Bellwether made for
 * it: a resume, a restart or a move. When herdr closed that workspace after
 * returnPlacement listed it, the child gets a new one under the same label:
 * a child that comes back somewhere is worth more than a tidy layout (issue
 * #185), and releaseWorkspace may have closed it in that gap (issue #211).
 */
export async function openReturnTab(client: HerdrClient, placement: WorkspacePlacement, tab: TabRequest, childName: string, signal?: AbortSignal): Promise<ChildTab> {
  try {
    return await openChildTab(client, placement, tab, signal);
  } catch (error) {
    if (placement.mode === 'new' || !(error instanceof HerdrApiError) || error.code !== 'workspace_not_found') throw error;
    return openChildTab(client, { mode: 'new', label: placement.label ?? childName }, tab, signal);
  }
}

/**
 * Open the tab of a child in the workspace its caller named: a resume with a
 * workspace, where a name that matches nothing was already refused, and herdr
 * closing that workspace before the tab opens is a refusal too. Bellwether
 * never answers it by making a workspace under that label, because a label is
 * not an identity and a second workspace with it makes every later lookup by
 * label ambiguous for a person and for the code (issue #450).
 */
export async function openNamedTab(client: HerdrClient, placement: WorkspacePlacement, tab: TabRequest, refusal: string, signal?: AbortSignal): Promise<ChildTab> {
  try {
    return await openChildTab(client, placement, tab, signal);
  } catch (error) {
    if (placement.mode === 'new' || !(error instanceof HerdrApiError) || error.code !== 'workspace_not_found') throw error;
    throw new Error(`${refusal}: herdr closed workspace ${placement.workspaceId}${placement.label ? ` (${placement.label})` : ''} before the tab opened there, and Bellwether does not make another workspace under that label. Name a workspace that exists, or pass workspace "new" for one of the child's own.`);
  }
}

/**
 * Why a start stops when herdr opened its tab and named no pane in it. No pane
 * is known to be the start's own, so nothing closes, and the error names the
 * tab that stays open.
 */
export function noPaneOpened(what: string, opened: ChildTab): Error {
  const left = opened.tabId ? `Tab ${opened.tabId}` : 'The tab herdr opened, which it did not name,';
  return new Error(`herdr created no pane for ${what}. ${left} stays open, because Bellwether closes only a pane it knows it opened. Close the tab by hand if it is empty.`);
}

/**
 * Undo a failed start: close the pane it opened, and nothing else. herdr drops
 * a tab with its last pane, and a workspace with its last tab. Someone may
 * have opened a pane or a tab beside this one since, and closing the tab or
 * the workspace would end what runs there (issue #961).
 *
 * The pane closes only while it is in the tab this start opened. Someone who
 * moved it elsewhere wants it, and herdr still resolves its old id, so the
 * undo asks herdr where the pane is first. herdr's close takes no condition,
 * so a pane moved between the look and the close still goes.
 *
 * It returns a sentence when the pane may still be open. No record names that
 * pane, so the caller's error is the only place that can.
 */
export async function undoChildTab(client: HerdrClient, opened: ChildTab | undefined): Promise<string | undefined> {
  const pane = opened?.paneId;
  // `noPaneOpened` already names the tab of a start whose pane herdr did not name.
  if (!pane) return undefined;
  const left = 'so Bellwether left it open, and something may still run in it';
  // Bringing the session back while the pane still holds it would start a second copy.
  const look = 'Look at that pane before you start the session again';
  const after = (sentence: string, error: unknown): string => `${sentence}: ${(error as Error).message.trim().replace(/\.$/, '')}. ${look}`;
  if (!opened.tabId) return `herdr named no tab for pane ${pane}, ${left}. ${look}`;
  let now: HerdrPane;
  try {
    // A look that fails is asked once more, since a read changes nothing.
    now = await client.paneGet(pane).catch((error) => (paneGone(error) ? Promise.reject(error) : client.paneGet(pane)));
  } catch (error) {
    if (paneGone(error)) return undefined;
    return after(`herdr did not say where pane ${pane} is, ${left}`, error);
  }
  if (now.tabId !== opened.tabId) return `Pane ${pane} is no longer in tab ${opened.tabId}, which this start opened. Bellwether left it open, now pane ${now.paneId} in tab ${now.tabId}, and something may still run in it. ${look}`;
  try {
    await client.paneClose(pane);
    return undefined;
  } catch (error) {
    if (paneGone(error)) return undefined;
    return after(`Closing pane ${pane} failed, so it may still be open and something may still run in it`, error);
  }
}

function paneGone(error: unknown): boolean {
  return error instanceof HerdrApiError && error.code === 'pane_not_found';
}

/** Undo a failed start, and add to its error the pane the undo left open. It returns what it added. */
export async function undoFailedStart(client: HerdrClient, opened: ChildTab | undefined, failure: unknown): Promise<string | undefined> {
  const left = await undoChildTab(client, opened);
  if (left && failure instanceof Error) failure.message = `${failure.message.trim().replace(/\.$/, '')}. ${left}`;
  return left;
}

/**
 * Where a returning child opens its tab: a resume, a restart or a move. A
 * child in a workspace Bellwether created goes back to it while herdr still
 * lists it on the child's machine, and gets a new one with the same label
 * once herdr has closed it, since herdr closes a workspace with its last tab.
 * Any other child keeps the workspace the caller chose for it.
 */
export async function returnPlacement(client: HerdrClient, child: { name: string; workspaceId?: string; workspaceLabel?: string; ownsWorkspace?: boolean }, fallback: string | undefined, signal?: AbortSignal): Promise<WorkspacePlacement> {
  if (!child.ownsWorkspace) {
    // The fallback's own name, never the child's label for a workspace it
    // only ever ran in: that label may belong to a workspace still there,
    // and a replacement under it would be the second one it names.
    const label = fallback !== undefined && fallback === child.workspaceId ? child.workspaceLabel : undefined;
    return { mode: 'default', workspaceId: fallback, ...(label ? { label } : {}) };
  }
  const live = parseWorkspaces(await client.workspaceList(signal));
  const still = child.workspaceId ? live.find((entry) => entry.id === child.workspaceId) : undefined;
  if (still) return { mode: 'existing', workspaceId: still.id, ...(still.label ? { label: still.label } : {}) };
  return { mode: 'new', label: child.workspaceLabel || child.name };
}

/**
 * The turn each workspace takes, keyed by the herdr server and the workspace
 * id. herdr offers no close that refuses a workspace holding a tab, so
 * releaseWorkspace's tab list and its close take one turn, and each tab
 * Bellwether opens in an existing workspace takes a turn too (issue #211).
 * A tab then either opens first, and the list shows it, or opens after the
 * close and finds the workspace gone. The machine has one daemon, so a map in
 * memory holds every turn: a chain of promises, with no timer and no file.
 * A tab that a person opens, or a daemon on another machine, takes no turn.
 */
const workspaceTurns = new Map<string, Promise<unknown>>();

export async function inWorkspaceTurn<T>(client: HerdrClient, workspaceId: string, work: () => Promise<T>): Promise<T> {
  const key = `${client.socketPath}\u0000${workspaceId}`;
  const before = workspaceTurns.get(key) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(work);
  const settled = mine.catch(() => undefined);
  workspaceTurns.set(key, settled);
  try {
    return await mine;
  } finally {
    if (workspaceTurns.get(key) === settled) workspaceTurns.delete(key);
  }
}

/** What became of a child's workspace once the child left it. */
export type WorkspaceRelease = 'closed' | 'kept' | 'gone' | 'not-ours';

/**
 * Close the workspace Bellwether created for a child, once the child has left
 * it and it holds no tab at all. A workspace a person created, or the parent's
 * own, is never touched, and neither is one that still holds a tab: another
 * child, a person's shell, or the child's own tab kept open on its last
 * screen. herdr closes a workspace with its last tab, so most of the time the
 * workspace is gone already, and this only confirms it.
 */
export async function releaseWorkspace(client: HerdrClient, child: { workspaceId?: string; ownsWorkspace?: boolean }, signal?: AbortSignal): Promise<WorkspaceRelease> {
  if (!child.ownsWorkspace || !child.workspaceId) return 'not-ours';
  const workspaceId = child.workspaceId;
  // The tab list and the close take one turn, so no tab Bellwether opens lands between them.
  return inWorkspaceTurn(client, workspaceId, () => closeIfEmpty(client, workspaceId, signal));
}

async function closeIfEmpty(client: HerdrClient, workspaceId: string, signal?: AbortSignal): Promise<WorkspaceRelease> {
  let tabs: Record<string, unknown>[];
  try {
    tabs = await client.tabList(workspaceId, signal);
  } catch (error) {
    if (error instanceof HerdrApiError && error.code === 'workspace_not_found') return 'gone';
    throw error;
  }
  if (tabs.length) return 'kept';
  try {
    await client.workspaceClose(workspaceId, signal);
  } catch (error) {
    if (error instanceof HerdrApiError && error.code === 'workspace_not_found') return 'gone';
    throw error;
  }
  return 'closed';
}

/** A workspace's id with its label, when known. */
export function workspaceName(child: { workspaceId?: string; workspaceLabel?: string }): string {
  return `${child.workspaceId ?? '-'}${child.workspaceLabel ? ` (${child.workspaceLabel})` : ''}`;
}

/** How agent_list and doctor name a child's workspace, and whether Bellwether made it. */
export function workspaceColumn(child: { workspaceId?: string; workspaceLabel?: string; ownsWorkspace?: boolean }): string {
  if (!child.workspaceId) return '-';
  return `${workspaceName(child)}${child.ownsWorkspace ? ' [made for it]' : ''}`;
}
