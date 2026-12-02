// What `bellwether doctor` says about watches (docs/design/watch-plugins.md,
// "Life cycle"): one `watch:` line per watch, a `fail` line for one that
// fails or stalled, a `warn` line once its owner has been away a day, and a
// `warn` line for a machine whose watches wait on a daemon nothing starts
// after a reboot. Pure over what it is given, so a test states each line.
import type { ParentRecord } from './types.ts';
import type { AttachedPlugin, WatchRecord } from './watch-types.ts';

/** How long an owner may be away before doctor says so. */
export const OWNER_AWAY_MS = 24 * 60 * 60_000;

export interface WatchFacts {
  record: WatchRecord;
  unread: number;
}

export interface WatchReportInput {
  watches: readonly WatchFacts[];
  parents: readonly ParentRecord[];
  /** The registry ids of the sessions connected now, or undefined when no daemon listed them. */
  connected?: ReadonlySet<string>;
  /** Whether a service manager runs this machine's daemon, or undefined when doctor could not tell. */
  serviceUnit?: boolean;
  now: number;
}

function age(now: number, at: string | undefined): string {
  if (!at) return 'none';
  const minutes = Math.max(0, Math.round((now - Date.parse(at)) / 60_000));
  if (minutes < 120) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
}

/** When the owner left, if it is away: a session not connected since its record says, or a child that exited. */
function awaySince(record: WatchRecord, input: WatchReportInput): string | undefined {
  const childId = record.ownerChildId ?? (record.ownerId.startsWith('child:') ? record.ownerId.slice('child:'.length) : undefined);
  if (childId) {
    for (const parent of input.parents) {
      const child = parent.children.find((entry) => entry.id === childId);
      if (child) return child.exitedAt;
    }
  }
  if (input.connected?.has(record.ownerId)) return undefined;
  return input.parents.find((parent) => parent.id === record.ownerId)?.disconnectedAt;
}

export function watchLines(input: WatchReportInput): string[] {
  const lines: string[] = [];
  for (const { record, unread } of input.watches) {
    const level = record.watchState === 'failing' || record.watchState === 'stalled' ? 'fail' : record.watchState === 'running' || record.watchState === 'done' ? 'ok  ' : 'warn';
    const owner = record.ownerChildId ? `child ${record.ownerChildId}` : record.ownerId;
    lines.push(`${level}  watch: ${record.name} (${record.id}) of ${owner}, plugin ${record.plugin}, ${record.watchState}${record.watchStateReason ? ` (${record.watchStateReason})` : ''}, last event ${age(input.now, record.lastEventAt)}, ${unread} unread, ${record.pluginRestarts} restart${record.pluginRestarts === 1 ? '' : 's'}`);
    const away = awaySince(record, input);
    if (away && input.now - Date.parse(away) >= OWNER_AWAY_MS) lines.push(`warn  watch: the owner of ${record.name} (${record.id}) has been away since ${away}, with ${unread} unread. Nothing removes the watch on a timer: watch_remove or \`bellwether watch remove ${record.id}\` does, and the prune takes it with the owner's record`);
  }
  const armed = input.watches.filter(({ record }) => record.watchState !== 'done');
  if (armed.length && input.serviceUnit === false) lines.push(`warn  watch: ${armed.length} watch${armed.length === 1 ? '' : 'es'} on this machine, and no service manager starts the daemon, so after a reboot no watch runs until a session connects. docs/watches.md shows a user unit that starts it`);
  return lines;
}

/** One `plugin:` line per attached plugin: its state, visibility, tools, last message and refusals. */
export function pluginLines(grants: readonly AttachedPlugin[], now: number): string[] {
  return grants.map((grant) => {
    const tools = Object.keys(grant.declaredTools);
    const who = grant.visibility === 'owner' ? `owner ${grant.owner ?? '?'}` : grant.visibility === 'sessions' ? `sessions ${(grant.sessions ?? []).join(', ')}` : 'machine';
    const level = grant.connectionState === 'connected' ? 'ok  ' : 'info';
    const state = grant.connectionState === 'never' ? 'never connected' : `${grant.connectionState} since ${grant.connectionSince}`;
    return `${level}  plugin: ${grant.name}${grant.alias ? ` (alias ${grant.alias})` : ''}, ${state}, visibility ${who}, ${tools.length} tool${tools.length === 1 ? '' : 's'}${tools.length ? ` (${tools.join(', ')})` : ''}, last message ${age(now, grant.lastMessageAt)}, ${grant.messageRefusals} refused`;
  });
}
