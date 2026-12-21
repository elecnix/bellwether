// What doctor says about versions and an upgrade, from inputs a test picks.
// Each case is a machine a person met: several installs of one release, one
// daemon, and sessions that connected from different commits.
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeUpgrade, distinctSessions, sessionStanding, type UpgradeInput } from '../../src/daemon/upgrade-status.ts';
import type { SessionInfo, SessionsReply } from '../../src/daemon/protocol.ts';

const CHECKOUT = '/work/bellwether/main/src/daemon/main.ts';
const PLUGIN = '/plugins/cache/bellwether/0.1.5/src/daemon/main.ts';
const COMMIT_A = 'aaaaaaaaaaaa';
const COMMIT_B = 'bbbbbbbbbbbb';
const COMMIT_C = 'cccccccccccc';

function session(index: number, extra: Partial<SessionInfo> = {}): SessionInfo {
  return { parentId: `pi-${index}`, harness: 'pi', session: `s${index}`, client: '0.1.5', protocol: 4, connectedAt: '2026-11-27T00:00:00.000Z', liveChildren: 0, unread: 0, ...extra };
}

function reply(sessions: SessionInfo[], daemon: Partial<SessionsReply['daemon']> = {}): SessionsReply {
  return { type: 'sessions', id: 's1', daemon: { pid: 4242, version: '0.1.5', build: COMMIT_B, protocol: 4, minClientProtocol: 3, startedAt: '', draining: false, ...daemon }, sessions, relaySubscribers: 0 };
}

/** This install is the checkout at commit A; the daemon came from the plugin, at commit B. */
function threeInstalls(sessions: SessionsReply | { error: string }, lock: Partial<UpgradeInput['lock']> = {}): UpgradeInput {
  return {
    installed: { version: '0.1.5', protocol: 4, minClientProtocol: 3, build: COMMIT_A, buildLine: `0.1.5 (commit ${COMMIT_A}, run from a checkout)`, entry: CHECKOUT },
    lock: { pid: 4242, startedAt: 0, protocol: 4, version: '0.1.5', socket: '/h/daemon.sock', entry: PLUGIN, origin: 'package', ...lock },
    lockAlive: true,
    sockets: [{ name: 'daemon.sock', answers: true }],
    daemonSocket: 'daemon.sock',
    sessions,
  };
}

test('three installs, one daemon and two sessions on other commits: one versions line, and the upgrade is not finished', () => {
  // One session from this checkout (commit A), one from a third install (commit C), one from the daemon's own install (commit B).
  const report = describeUpgrade(threeInstalls(reply([session(0, { build: COMMIT_A }), session(1, { build: COMMIT_C }), session(2, { build: COMMIT_B })])));
  const versions = report.lines.filter((line) => /^\w+ +versions: /.test(line));
  assert.equal(versions.length, 1, report.lines.join('\n'));
  // The lines that used to say the same thing twice, in two ways, are gone.
  assert.equal(report.lines.filter((line) => /^\w+ +(installed|daemon|daemon entry): /.test(line)).length, 0, report.lines.join('\n'));
  const line = versions[0] as string;
  assert.match(line, new RegExp(`this install is 0\\.1\\.5 \\(commit ${COMMIT_A}, run from a checkout\\) on protocol 4`));
  assert.match(line, new RegExp(`the running daemon, pid 4242, is 0\\.1\\.5 on protocol 4, build ${COMMIT_B}, from ${PLUGIN} \\(an installed package\\)`));
  assert.match(line, /They are not the same build\. A session started from this install keeps it, because only a newer version or protocol hands over/);
  // Nothing anywhere says a hand-over will happen, because none will.
  assert.doesNotMatch(report.lines.join('\n'), /hands it over|hands over\.|predates 0\.1\.5/);
  assert.equal(report.state, 'in-progress');
  const upgrade = report.lines.find((entry) => entry.includes('upgrade:')) ?? '';
  assert.doesNotMatch(upgrade, /finished/);
  assert.match(upgrade, /upgrade: in progress, because 2 sessions run another build than the daemon's \(pi-0, pi-1\)/);
  assert.match(upgrade, /a session a daemon started ends only when its parent stops or restarts it\. When the daemon is the build to replace, run bellwether drain\./);
  assert.match(report.lines.join('\n'), /ok {4}session pi-2: adapter 0\.1\.5 build bbbbbbbbbbbb on protocol 4, the daemon's build/);
});

test('a daemon whose lock names no entry point is described once, without a hand-over it will not do', () => {
  // The machine from the report: same version, no sessions request, no entry in the lock.
  const report = describeUpgrade(threeInstalls({ error: 'unknown_type: unknown request type "sessions"' }, { entry: undefined, origin: undefined }));
  const text = report.lines.join('\n');
  // A lock with a version is from 0.1.5 or later, so no entry point means bellwether daemon started it by hand, on the socket its lock names.
  assert.match(text, /started by hand with bellwether daemon on \/h\/daemon\.sock, so its lock names no entry point/);
  assert.doesNotMatch(text, /predates/);
  assert.doesNotMatch(text, /hands it over/);
  // Without the sessions list, nobody can say which build each session runs, so the upgrade is not called finished.
  assert.equal(report.state, 'unknown');
  assert.match(text, /upgrade: not known to be finished, because the daemon did not list its sessions/);
});

test('a lock from an older build with no entry point still says started by hand, even when the daemon does not answer', () => {
  const input = threeInstalls({ error: 'connect ECONNREFUSED' }, { entry: undefined, origin: undefined });
  delete input.sessions;
  const text = describeUpgrade(input).lines.join('\n');
  assert.match(text, /the running daemon, pid 4242, is 0\.1\.5 on protocol 4, with a build it cannot report, started by hand with bellwether daemon on \/h\/daemon\.sock, so its lock names no entry point/);
  assert.doesNotMatch(text, /predates/);
});

test('a hand-started daemon whose lock names its entry point and build: doctor names the install, from the lock alone', () => {
  const input = threeInstalls({ error: 'connect ECONNREFUSED' }, { foreground: true, build: COMMIT_B });
  delete input.sessions;
  const text = describeUpgrade(input).lines.join('\n');
  assert.match(text, new RegExp(`is 0\\.1\\.5 on protocol 4, build ${COMMIT_B}, started by hand with bellwether daemon on /h/daemon\\.sock, from ${PLUGIN} \\(an installed package\\)`));
  assert.doesNotMatch(text, /names no entry point|predates/);
  // The same daemon started from this install's own entry point says so.
  const own = describeUpgrade(threeInstalls({ error: 'connect ECONNREFUSED' }, { foreground: true, build: COMMIT_A, entry: CHECKOUT, origin: 'checkout' })).lines.join('\n');
  assert.match(own, new RegExp(`started by hand with bellwether daemon on /h/daemon\\.sock, from this install's entry point, ${CHECKOUT}`));
});

test('a session that connects twice is listed once, counted by its harness session id', () => {
  const doubled = session(0, { harness: 'claude-code', session: '0b6c9f1e-1111-4222-8333-944455556666', parentId: 'claude-code-0b6c9f1e', build: COMMIT_B });
  const sessions = [doubled, { ...doubled, connectedAt: '2026-11-27T00:00:05.000Z' }, session(1, { build: COMMIT_B })];
  assert.deepEqual(distinctSessions(sessions).map((group) => [group.key, group.connections.length]), [['claude-code:0b6c9f1e-1111-4222-8333-944455556666', 2], ['pi:s1', 1]]);
  const report = describeUpgrade(threeInstalls(reply(sessions)));
  const text = report.lines.join('\n');
  assert.equal(report.lines.filter((line) => line.includes('session claude-code-0b6c9f1e:')).length, 1, text);
  assert.match(text, /sessions: 2 sessions connected, each counted once by its harness session id, or by its parent id when a connection names no session; the daemon holds 3 connections/);
  assert.match(text, /session claude-code-0b6c9f1e: adapter 0\.1\.5 build bbbbbbbbbbbb on protocol 4, over 2 connections, the daemon's build/);
  assert.equal(report.state, 'finished');
  // A connection with no harness session falls back to its parent id.
  assert.deepEqual(distinctSessions([session(3, { session: '' }), session(3, { session: '' })]).map((group) => group.key), ['parent:pi-3']);
});

test("a session's standing against the daemon: its build, an older release served, another commit, or one that cannot be compared", () => {
  const daemon = { version: '0.1.5', build: COMMIT_B, protocol: 4, minClientProtocol: 3 };
  assert.equal(sessionStanding({ client: '0.1.5', build: COMMIT_B, protocol: 4 }, daemon), 'same-build');
  assert.equal(sessionStanding({ client: '0.1.4', build: COMMIT_A, protocol: 3 }, daemon), 'older-served');
  assert.equal(sessionStanding({ client: '0.1.5', build: COMMIT_A, protocol: 4 }, daemon), 'other-build');
  assert.equal(sessionStanding({ client: '0.1.5', protocol: 4 }, daemon), 'unknown-build');
  assert.equal(sessionStanding({ client: '0.1.5', build: 'unknown', protocol: 4 }, daemon), 'unknown-build');
  assert.equal(sessionStanding({ client: '0.1.6', build: COMMIT_C, protocol: 4 }, daemon), 'newer');
});

// Issue #309: brew upgrade bellwether removed the Cellar directory the running
// daemon's entry point lived in, and the versions line still said ok.
test('a running daemon whose entry point an upgrade deleted fails the versions line and names the command that replaces it', () => {
  const report = describeUpgrade({ ...threeInstalls(reply([session(2, { build: COMMIT_B })])), entryPresent: false });
  const line = report.lines.find((entry) => /versions: /.test(entry)) ?? '';
  assert.match(line, /^fail +versions: /, line);
  assert.match(line, new RegExp(`${PLUGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(an installed package\\), which is gone`), line);
  assert.match(line, /the daemon keeps running from memory/);
  assert.match(line, /bellwether relay-bridge < \/dev\/null/);
  assert.equal(report.entryGone, true);
  assert.notEqual(report.state, 'finished', report.lines.join('\n'));
});

test('a running daemon whose entry point still exists keeps an ok versions line', () => {
  const report = describeUpgrade({ ...threeInstalls(reply([], { build: COMMIT_A }), { build: COMMIT_A }), entryPresent: true });
  const line = report.lines.find((entry) => /versions: /.test(entry)) ?? '';
  assert.match(line, /^ok +versions: /, line);
  assert.doesNotMatch(line, /which is gone|relay-bridge/);
  assert.equal(report.entryGone, false);
});

// Issue #131: a daemon from before 0.1.5 refused a 0.1.5 install, doctor
// called the pairing info and exited 0, and nothing named the session that
// kept starting that daemon again after a drain.
test('a daemon that refuses this install fails the pairing line, and the report says so', () => {
  const input = threeInstalls({ error: 'unknown_type: unknown request type "sessions"' }, { version: undefined, protocol: 1, build: undefined, entry: undefined, origin: undefined });
  input.installed = { ...input.installed, protocol: 6, minClientProtocol: 2 };
  const report = describeUpgrade(input);
  const line = report.lines.find((entry) => /pairing on this machine: /.test(entry)) ?? '';
  assert.match(line, /^fail +pairing on this machine: this install speaks protocol 6, the daemon 1; they speak no common protocol, so the daemon refuses this install/, line);
  // A daemon that predates the drain request cannot be handed over: the session behind it has to end.
  assert.match(line, /end or restart the session named on the starter line/, line);
  assert.doesNotMatch(line, /relay-bridge/, line);
  assert.equal(report.refused, true);
  // The upgrade is not called finished, and it names the refusal among what it waits for.
  const upgrade = report.lines.find((entry) => /upgrade: /.test(entry)) ?? '';
  assert.match(upgrade, /^info +upgrade: in progress, because the daemon refuses this install/, upgrade);
  assert.notEqual(report.state, 'finished');
});

test('a newer daemon that no longer serves this install fails the pairing line and says to update this install', () => {
  const report = describeUpgrade(threeInstalls(reply([], { version: '0.3.0', protocol: 9, minClientProtocol: 7 }), { version: '0.3.0', protocol: 9 }));
  const line = report.lines.find((entry) => /pairing on this machine: /.test(entry)) ?? '';
  assert.match(line, /^fail +pairing on this machine: this install speaks protocol 4, the daemon 9 \(Bellwether 0\.3\.0\); the daemon serves protocols 7 to 9, so it refuses this install/, line);
  assert.match(line, /Update this install/, line);
  assert.equal(report.refused, true);
});

test('a daemon that serves this install leaves the report unrefused', () => {
  const report = describeUpgrade(threeInstalls(reply([session(2, { build: COMMIT_B })])));
  assert.equal(report.refused, false);
  assert.doesNotMatch(report.lines.join('\n'), /^fail/m);
});

test('doctor names the session that started the daemon, and says it can start that daemon again after a drain', () => {
  const report = describeUpgrade({
    ...threeInstalls(reply([session(2, { build: COMMIT_B })]), { starter: { pid: 777, ppid: 700, harness: 'pi', session: 'sess-old', cwd: '/work/old', command: 'pi' } }),
    daemonParent: { pid: 777, command: 'node /work/old/node_modules/.bin/pi' },
  });
  const line = report.lines.find((entry) => /starter: /.test(entry)) ?? '';
  assert.match(line, /^info +starter: pid 777, the pi session sess-old, in \/work\/old, started the daemon, and it still runs/, line);
  // The daemon runs another install than this one, so that session would start its own install's daemon again.
  assert.match(line, new RegExp(`That session runs the install that started this daemon, ${PLUGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, so after bellwether drain its next call starts a daemon from it again\\. End or restart that session`), line);
});

test("doctor says a starter that has ended can no longer start the daemon again", () => {
  const report = describeUpgrade({
    ...threeInstalls(reply([session(2, { build: COMMIT_B })]), { starter: { pid: 777, cwd: '/work/old', command: 'bellwether relay-bridge' } }),
    daemonParent: { pid: 1 },
  });
  const line = report.lines.find((entry) => /starter: /.test(entry)) ?? '';
  assert.match(line, /^info +starter: pid 777, bellwether relay-bridge, in \/work\/old, started the daemon, and no longer runs/, line);
  assert.doesNotMatch(line, /End or restart/);
});

test("a lock without a starter: doctor names the daemon's parent process from the process table", () => {
  const input = threeInstalls({ error: 'unknown_type: unknown request type "sessions"' }, { version: undefined, protocol: 1, build: undefined, entry: undefined, origin: undefined });
  const named = describeUpgrade({ ...input, daemonParent: { pid: 555, command: 'node /work/stale-checkout/src/daemon/client.ts' } }).lines.find((entry) => /starter: /.test(entry)) ?? '';
  assert.match(named, /^info +starter: the daemon that wrote this lock came before that field; its parent process, pid 555, started it and still runs: node \/work\/stale-checkout\/src\/daemon\/client\.ts/, named);
  const orphan = describeUpgrade({ ...input, daemonParent: { pid: 1 } }).lines.find((entry) => /starter: /.test(entry)) ?? '';
  assert.match(orphan, /^info +starter: the daemon that wrote this lock came before that field, and the process that started it has ended/, orphan);
});

test('a daemon started by hand in the foreground has no starter line', () => {
  const report = describeUpgrade({ ...threeInstalls(reply([session(2, { build: COMMIT_B })]), { foreground: true }), daemonParent: { pid: 400, command: '-zsh' } });
  assert.equal(report.lines.filter((entry) => /starter: /.test(entry)).length, 0, report.lines.join('\n'));
});

// Issue #427: a start that found no daemon left the starter out, so doctor read
// a 0.1.15-or-later lock as one from before that field and named the process
// table instead of what the lock holds.
test('a 0.1.15-or-later lock that records no starter says so, rather than naming the daemon\'s parent', () => {
  const input = threeInstalls(reply([]), { version: '0.1.16' });
  const line = describeUpgrade({ ...input, daemonParent: { pid: 555, command: 'pi' } }).lines.find((entry) => /starter: /.test(entry)) ?? '';
  assert.match(line, /^info +starter: this lock records none, though Bellwether 0\.1\.15 and later write one, so the command that started the daemon on pid 4242 left it out\. Nothing here can name that process/, line);
  assert.doesNotMatch(line, /parent process|came before that field/, line);
});

// Issue #505: a systemd unit or a launchd job runs the daemon entry itself, so
// the lock records no client, and the manager's answer is what doctor can name.
test('a service manager job fills the starter line a unit-started daemon leaves empty', () => {
  const input = threeInstalls(reply([]), { version: '0.1.16' });
  const systemd = describeUpgrade({ ...input, daemonParent: { pid: 1 }, daemonJob: { manager: 'systemd', name: 'bellwether-daemon.service' } }).lines.find((entry) => /starter: /.test(entry)) ?? '';
  assert.match(systemd, /^info +starter: the systemd user unit bellwether-daemon\.service runs the daemon on pid 4242 as its main process, so a unit, and not a client, started it$/, systemd);
  const launchd = describeUpgrade({ ...input, daemonParent: { pid: 1 }, daemonJob: { manager: 'launchd', name: 'gui/501/example.bellwether' } }).lines.find((entry) => /starter: /.test(entry)) ?? '';
  assert.match(launchd, /^info +starter: the launchd job gui\/501\/example\.bellwether runs the daemon on pid 4242, so launchd, and not a client, started it$/, launchd);
  // Without the manager's answer, the line is the one doctor printed before.
  const none = describeUpgrade({ ...input, daemonParent: { pid: 1 } }).lines.find((entry) => /starter: /.test(entry)) ?? '';
  assert.match(none, /^info +starter: this lock records none, though Bellwether 0\.1\.15 and later write one/, none);
});

test('a starter the lock records wins over the job the machine runs', () => {
  const report = describeUpgrade({
    ...threeInstalls(reply([session(2, { build: COMMIT_B })]), { starter: { pid: 777, cwd: '/work/old', command: 'pi' } }),
    daemonParent: { pid: 777 },
    daemonJob: { manager: 'systemd', name: 'bellwether-daemon.service' },
  });
  const line = report.lines.find((entry) => /starter: /.test(entry)) ?? '';
  assert.match(line, /^info +starter: pid 777, pi, in \/work\/old, started the daemon, and it still runs/, line);
  assert.doesNotMatch(report.lines.join('\n'), /systemd user unit|launchd job/);
});

test('a unit that runs bellwether daemon in the foreground is named on the versions line too', () => {
  const line = describeUpgrade({ ...threeInstalls(reply([]), { foreground: true, entry: undefined, origin: undefined }), daemonJob: { manager: 'systemd', name: 'bellwether-daemon.service' } }).lines.find((entry) => /versions: /.test(entry)) ?? '';
  assert.match(line, /started by the systemd user unit bellwether-daemon\.service with bellwether daemon on \/h\/daemon\.sock, so its lock names no entry point/, line);
});

// Issue #427: what a drain leaves decides which entry the next client starts.
test('doctor names the entry a drain recorded, and fails when that entry is gone', () => {
  const input = threeInstalls({ error: 'connect ECONNREFUSED' });
  // No daemon runs and no sessions request answered it, so the record alone says what starts next.
  delete input.sessions;
  const idle = { ...input, lock: undefined, lockAlive: false, sockets: [] };
  // Any entry that exists on this machine: the record's own file, not a checkout path.
  const entry = import.meta.filename;
  const recorded = { at: '2026-11-30T05:50:00.000Z', version: '0.1.16', build: COMMIT_A, entry, socket: '/h/daemon.sock' };
  const good = describeUpgrade({ ...idle, drained: recorded });
  const versions = good.lines.find((line) => /versions: /.test(line)) ?? '';
  assert.match(versions, /^info +versions: /, versions);
  assert.match(versions, new RegExp(`no daemon runs\\. The next start runs ${entry}, Bellwether 0\\.1\\.16, build ${COMMIT_A}`), versions);
  assert.match(good.lines.join('\n'), new RegExp(`upgrade: nothing to finish; no daemon runs, and the next start runs ${entry}, as the last drain recorded`));
  assert.equal(good.entryGone, false);

  const gone = describeUpgrade({ ...idle, drained: { ...recorded, entry: '/gone/Cellar/bellwether/0.1.16/dist/daemon/main.js' } });
  const failed = gone.lines.find((line) => /versions: /.test(line)) ?? '';
  assert.match(failed, /^fail +versions: /, failed);
  assert.match(failed, /no client can start a daemon\. Run bellwether drain from the install that should run, then bellwether relay-bridge < \/dev\/null from it/, failed);
  assert.match(gone.lines.join('\n'), /upgrade: in progress, because the entry the last drain recorded is gone/);
  assert.equal(gone.entryGone, true);
});

test('doctor names a live session that carries no inbox channel, and says how to fix it', () => {
  // The incident this guards (issue #635): the session was connected, so
  // presence kept it online, and its command line named no inbox channel, so
  // every answer pushed to it was discarded.
  const input = threeInstalls(reply([session(0, { harness: 'claude-code', build: COMMIT_B })]));
  input.inboxGap = [{ parentId: 'pi-0', channel: 'plugin:your-attention@elecnix-plugins' }];
  const report = describeUpgrade(input);
  const summary = report.lines.find((line) => /no inbox channel/.test(line)) ?? '';
  assert.match(summary, /^warn {2}sessions: 1 session connected carries no inbox channel/, report.lines.join('\n'));
  assert.match(summary, /online and mute/);
  assert.match(summary, /Restart it with --channels=plugin:your-attention@elecnix-plugins/);
  assert.match(summary, /bellwether doctor --debug lists each session/);

  const detail = describeUpgrade(input, { sessionDetail: true });
  assert.match(detail.lines.join('\n'), /^warn {2}session pi-0: its command line carries no plugin:your-attention@elecnix-plugins, so the session is online and mute/m);
  assert.doesNotMatch(detail.lines.join('\n'), /--debug lists each session/, 'the detailed report names the session itself');

  // A machine with no such session says nothing about it.
  assert.doesNotMatch(describeUpgrade(threeInstalls(reply([session(0, { build: COMMIT_B })]))).lines.join('\n'), /inbox channel/);
});

// Issue #881: doctor's session line said nothing about when the session
// connected, so a hello from a restarted process read the same as the one it
// replaced. The daemon already sent the time, and the record keeps a restart.
test("doctor's session line says when the session connected, and when its record says it last restarted", () => {
  const restartedAt = '2026-12-21T19:20:00.000Z';
  const restarted = threeInstalls(reply([session(0, { build: COMMIT_B })]), {});
  restarted.restarts = [{ parentId: 'pi-0', restartedAt }];
  const line = describeUpgrade(restarted).lines.find((entry) => entry.includes('session pi-0:')) ?? '';
  assert.match(line, /Connected since 2026-11-27T00:00:00\.000Z, restarted at 2026-12-21T19:20:00\.000Z/, line);
  // The times come together, so a reader sees that the hello came after the restart.
  assert.ok(line.indexOf('Connected since') < line.indexOf('restarted at'), line);

  // A child's restart sits on its child record, inside its parent's record.
  const child = threeInstalls(reply([session(1, { childId: 'c-1', build: COMMIT_B })]));
  child.restarts = [{ parentId: 'pi-1', childId: 'c-1', restartedAt }];
  assert.match(describeUpgrade(child).lines.find((entry) => entry.includes('session pi-1 (child c-1):')) ?? '', /Connected since 2026-11-27T00:00:00\.000Z, restarted at 2026-12-21T19:20:00\.000Z/);

  // The time is on every session line, whichever build its adapter runs.
  const other = threeInstalls(reply([session(2, { build: COMMIT_C })]));
  other.restarts = [{ parentId: 'pi-2', restartedAt }];
  assert.match(describeUpgrade(other).lines.find((entry) => entry.includes('session pi-2:')) ?? '', /another build of the same release.*Connected since 2026-11-27T00:00:00\.000Z, restarted at 2026-12-21T19:20:00\.000Z\.$/);
});

test('doctor says a session connected, and says nothing about a restart when no record here holds one', () => {
  const alone = threeInstalls(reply([session(0, { build: COMMIT_B })]));
  const line = describeUpgrade(alone).lines.find((entry) => entry.includes('session pi-0:')) ?? '';
  assert.match(line, /^ok {4}session pi-0: adapter 0\.1\.5 build bbbbbbbbbbbb on protocol 4, the daemon's build\. Connected since 2026-11-27T00:00:00\.000Z\.$/, line);
  assert.doesNotMatch(line, /restart/, 'a record with no restart says nothing about one');

  // A child whose parent runs on another machine has its child record there, so this machine may hold no restart for it.
  const far = threeInstalls(reply([session(1, { childId: 'c-1', build: COMMIT_B, parentId: 'pi-child-own' })]));
  far.restarts = [
    { parentId: 'pi-1', restartedAt: '2026-12-21T19:20:00.000Z' },
    { parentId: 'pi-child-own', childId: 'c-other', restartedAt: '2026-12-21T19:21:00.000Z' },
  ];
  const farLine = describeUpgrade(far).lines.find((entry) => entry.includes('session pi-child-own (child c-1):')) ?? '';
  assert.match(farLine, /Connected since 2026-11-27T00:00:00\.000Z\.$/, farLine);
  assert.doesNotMatch(farLine, /restarted at/, "another record's restart is not this child's");

  // A daemon that leaves the time out still gets its line.
  const older = threeInstalls(reply([{ ...session(2, { build: COMMIT_B }), connectedAt: undefined as unknown as string }]));
  assert.match(describeUpgrade(older).lines.find((entry) => entry.includes('session pi-2:')) ?? '', /^ok {4}session pi-2: adapter 0\.1\.5 build bbbbbbbbbbbb on protocol 4, the daemon's build$/);
});
