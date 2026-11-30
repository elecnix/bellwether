// The record a daemon keeps for a person (issue #427): the log beside its home,
// the entry point an upgrade must not take away, and what a drain leaves for
// the next client. Each case builds the tree it reads.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { LOG_MAX_BYTES, rotateLogs } from '../../src/core/hygiene.ts';
import { BELLWETHER_BUILD, BELLWETHER_BUILD_ID, BELLWETHER_VERSION, describeBuild } from '../../src/core/version.ts';
import { clearDrain, daemonEntry, daemonLogPath, daemonStartLines, drainLeftover, drainNotice, drainPath, missingDrainEntry, openDaemonLog, readDrain, recordDrain, stableEntry, startEntry, writeDaemonLog, writeDrain } from '../../src/core/daemon-record.ts';
import { isolate } from '../fixtures/isolated.ts';

const NOW = Date.parse('2026-11-30T06:00:00.000Z');

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function link(target: string, file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // An upgrade moves the links it replaces.
  fs.rmSync(file, { force: true });
  fs.symlinkSync(target, file);
}

/** A Homebrew prefix: one Cellar directory for this version, the formula's opt link, and the bin link. */
function brewPrefix(root: string, version: string): { entry: string; opt: string } {
  const cellar = path.join(root, 'Cellar', 'bellwether', version);
  const pkg = path.join(cellar, 'libexec', 'lib', 'node_modules', '@elecnix', 'bellwether');
  write(path.join(pkg, 'package.json'), `${JSON.stringify({ name: '@elecnix/bellwether', version })}\n`);
  write(path.join(pkg, 'dist', 'cli.js'), '');
  write(path.join(pkg, 'dist', 'daemon', 'main.js'), '');
  write(path.join(cellar, 'libexec', 'bin', 'bellwether'), '#!/bin/sh\n');
  link(path.join('..', 'Cellar', 'bellwether', version), path.join(root, 'opt', 'bellwether'));
  link(path.join('..', 'Cellar', 'bellwether', version, 'libexec', 'bin', 'bellwether'), path.join(root, 'bin', 'bellwether'));
  return {
    entry: path.join(pkg, 'dist', 'daemon', 'main.js'),
    opt: path.join(root, 'opt', 'bellwether', 'libexec', 'lib', 'node_modules', '@elecnix', 'bellwether', 'dist', 'daemon', 'main.js'),
  };
}

/** An install with no Cellar directory, such as an npm prefix: its package, its cli and its daemon entry. */
function plainInstall(root: string): { entry: string; cli: string } {
  const pkg = path.join(root, 'lib', 'node_modules', '@elecnix', 'bellwether');
  write(path.join(pkg, 'package.json'), `${JSON.stringify({ name: '@elecnix/bellwether', version: '0.1.17' })}\n`);
  write(path.join(pkg, 'dist', 'cli.js'), '');
  write(path.join(pkg, 'dist', 'daemon', 'main.js'), '');
  return { entry: path.join(pkg, 'dist', 'daemon', 'main.js'), cli: path.join(pkg, 'dist', 'cli.js') };
}

test('the daemon log is the file beside the home, mode 0600, and each line goes by path', (t) => {
  const space = isolate(t, 'bellwether-daemon-log-');
  const fd = openDaemonLog(space.home);
  fs.closeSync(fd);
  const file = daemonLogPath(space.home);
  assert.equal(file, path.join(space.home, 'daemon.log'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  writeDaemonLog('listening on /x/daemon.sock', space.home);
  writeDaemonLog('relay: mac did not answer', space.home);
  assert.deepEqual(fs.readFileSync(file, 'utf8').trim().split('\n'), ['[bellwether-daemon] listening on /x/daemon.sock', '[bellwether-daemon] relay: mac did not answer']);
});

test('a daemon log past its cap moves to daemon.log.1, and the next line lands in the new file', (t) => {
  const space = isolate(t, 'bellwether-daemon-rotate-');
  const file = daemonLogPath(space.home);
  write(file, `${'{"line":1}\n'.repeat(20)}`);
  assert.deepEqual(rotateLogs(NOW, 100), ['daemon.log']);
  assert.equal(fs.readFileSync(`${file}.1`, 'utf8').split('\n').filter(Boolean).length, 20);
  const fresh = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(fresh.length, 1);
  assert.match(JSON.parse(fresh[0] ?? '{}').rotated, /daemon\.log\.1/);
  // The daemon writes by path, so its next line is in the file a person reads, not in the archive.
  writeDaemonLog('listening on the socket again', space.home);
  const after = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(after.length, 2);
  assert.match(after[1] ?? '', /listening on the socket again/);
  assert.equal(fs.readFileSync(`${file}.1`, 'utf8').split('\n').filter(Boolean).length, 20);
  assert.equal(LOG_MAX_BYTES, 1024 * 1024);
});

test("a daemon's first lines name the entry it runs from and the build it is", () => {
  const built = { source: 'build' as const, commit: 'abcdef1234567890', builtAt: '2026-11-30T05:59:00.000Z' };
  const lines = daemonStartLines('/opt/homebrew/opt/bellwether/libexec/lib/node_modules/@elecnix/bellwether/dist/daemon/main.js', '0.1.17', built);
  assert.deepEqual(lines, ['entry /opt/homebrew/opt/bellwether/libexec/lib/node_modules/@elecnix/bellwether/dist/daemon/main.js', 'build 0.1.17 (commit abcdef123456, built 2026-11-30T05:59:00.000Z)']);
  // This install's own entry and build, as the daemon it starts writes them.
  const own = daemonStartLines(daemonEntry());
  assert.equal(own[0], `entry ${daemonEntry()}`);
  assert.equal(own[1], `build ${describeBuild(BELLWETHER_VERSION, BELLWETHER_BUILD)}`);
});

test("a Homebrew Cellar entry resolves through the formula's opt link, which keeps its name across an upgrade", (t) => {
  const space = isolate(t, 'bellwether-daemon-entry-');
  // macOS spells a temporary directory twice, as /var/... and /private/var/...,
  // and the code resolves the entry before it maps it. Building the tree under
  // the resolved root puts every expectation in the spelling the code derives
  // (issue #456), while the assertions below still hold a Cellar path to the
  // opt link's own name rather than to the file both reach.
  const root = fs.realpathSync(space.root);
  const brew = brewPrefix(root, '0.1.16');
  const first = stableEntry(brew.entry);
  assert.equal(first, brew.opt, `the Cellar entry ${brew.entry} resolved to ${first}, and the formula's opt link names ${brew.opt}`);
  // The next install moves the link, and the resolution follows it at each start.
  const next = brewPrefix(root, '0.1.17');
  const moved = stableEntry(next.entry);
  assert.equal(moved, next.opt, `the Cellar entry ${next.entry} resolved to ${moved}, and the formula's opt link names ${next.opt}`);
  // The name is the one the last install had, and it now leads to the new version's file.
  assert.equal(next.opt, brew.opt);
  assert.equal(fs.realpathSync(next.opt), fs.realpathSync(next.entry));
  // The installed command, reached the way a person runs it, resolves to the same opt link.
  const command = path.join(root, 'bin', 'bellwether');
  const viaLink = path.join(root, 'opt', 'bellwether', 'libexec', 'bin', 'bellwether');
  const resolved = stableEntry(command);
  assert.equal(resolved, viaLink, `the installed command ${command} resolved to ${resolved}, and the opt link names ${viaLink}`);
});

test("an install with no Cellar directory is named by its own bin link, and a link into another install is not followed", (t) => {
  const space = isolate(t, 'bellwether-daemon-entry-plain-');
  const mine = plainInstall(path.join(space.root, 'mine'));
  const other = plainInstall(path.join(space.root, 'other'));
  // Another install's link sits above this one: the daemon must run this client's code, not that install's.
  link(other.cli, path.join(space.root, 'mine', 'bin', 'bellwether'));
  assert.equal(stableEntry(mine.entry), fs.realpathSync(mine.entry));
  // The install's own link names the same file again, so the path keeps its name.
  fs.rmSync(path.join(space.root, 'mine', 'bin', 'bellwether'));
  link('../lib/node_modules/@elecnix/bellwether/dist/cli.js', path.join(space.root, 'mine', 'bin', 'bellwether'));
  assert.equal(stableEntry(mine.entry), fs.realpathSync(mine.entry));
  // A path no link improves stays as it is.
  const nowhere = path.join(space.root, 'nowhere', 'src', 'daemon', 'main.ts');
  assert.equal(stableEntry(nowhere), nowhere);
});

test('a drain records the entry, version, build and socket, mode 0600, by the stable path', (t) => {
  const space = isolate(t, 'bellwether-drain-record-');
  const socket = path.join(space.home, 'daemon.sock');
  const record = recordDrain(space.home, socket, NOW);
  assert.equal(record.version, BELLWETHER_VERSION);
  assert.equal(record.build, BELLWETHER_BUILD_ID);
  assert.equal(record.entry, daemonEntry());
  assert.equal(record.socket, path.resolve(socket));
  assert.equal(record.at, '2026-11-30T06:00:00.000Z');
  const file = drainPath(space.home);
  assert.equal(file, path.join(space.home, 'drained.json'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readDrain(space.home), record);
});

test('a client at the recorded version starts the recorded entry, and a newer client rewrites the record and starts its own', (t) => {
  const space = isolate(t, 'bellwether-drain-choice-');
  const socket = path.join(space.home, 'daemon.sock');
  const mine = path.join(space.root, 'mine', 'src', 'daemon', 'main.ts');
  const theirs = path.join(space.root, 'theirs', 'src', 'daemon', 'main.ts');
  write(mine, '');
  write(theirs, '');
  // A drain leaves the entry of the install that ran it, which here is another copy of the same release.
  writeDrain({ at: new Date(NOW).toISOString(), version: BELLWETHER_VERSION, entry: theirs, socket });
  assert.deepEqual(startEntry(space.home, socket, { version: BELLWETHER_VERSION, entry: mine }), { kind: 'recorded', entry: theirs });
  // A newer install takes the machine forward, and writes its own entry for the client behind it.
  writeDrain({ at: new Date(NOW).toISOString(), version: '0.1.15', entry: theirs, socket });
  assert.deepEqual(startEntry(space.home, socket, { version: BELLWETHER_VERSION, entry: mine }, NOW), { kind: 'own' });
  assert.equal(readDrain(space.home)?.entry, mine);
  // An older client keeps to the record.
  writeDrain({ at: new Date(NOW).toISOString(), version: '99.0.0', entry: theirs, socket });
  assert.deepEqual(startEntry(space.home, socket, { version: BELLWETHER_VERSION, entry: mine }), { kind: 'recorded', entry: theirs });
  // A record for another socket says nothing about this one.
  writeDrain({ at: new Date(NOW).toISOString(), version: BELLWETHER_VERSION, entry: theirs, socket: path.join(space.home, 'other.sock') });
  assert.deepEqual(startEntry(space.home, socket, { version: BELLWETHER_VERSION, entry: mine }), { kind: 'own' });
});

test('a record whose entry is gone starts nothing, and its refusal names the path and the command that starts the install', (t) => {
  const space = isolate(t, 'bellwether-drain-gone-');
  const socket = path.join(space.home, 'daemon.sock');
  const gone = path.join(space.root, 'Cellar', 'bellwether', '0.1.16', 'dist', 'daemon', 'main.js');
  writeDrain({ at: new Date(NOW).toISOString(), version: BELLWETHER_VERSION, entry: gone, socket });
  assert.deepEqual(startEntry(space.home, socket, { version: BELLWETHER_VERSION, entry: daemonEntry() }), { kind: 'missing', entry: gone });
  const refusal = missingDrainEntry(gone);
  assert.match(refusal, new RegExp(gone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(refusal, /no daemon was started/);
  assert.match(refusal, /bellwether relay-bridge < \/dev\/null/);
  assert.equal(drainNotice({ at: new Date(NOW).toISOString(), version: BELLWETHER_VERSION, entry: gone, socket }, {}).missing, true);
});

test('the record is cleared for its own socket, and a record for another socket stays', (t) => {
  const space = isolate(t, 'bellwether-drain-clear-');
  const socket = path.join(space.home, 'daemon.sock');
  const record = { at: new Date(NOW).toISOString(), version: BELLWETHER_VERSION, entry: daemonEntry(), socket };
  writeDrain(record);
  clearDrain(space.home, path.join(space.home, 'other.sock'));
  assert.deepEqual(readDrain(space.home), record);
  clearDrain(space.home, socket);
  assert.equal(readDrain(space.home), undefined);
  assert.equal(drainNotice(record).missing, false);
  assert.match(drainNotice(record).text, /^The next start runs .*daemon\/main\.ts/);
});

// Issue #431: a record an honoured start left behind, told apart from one the
// running daemon does run.
test('a record the running daemon does not run is named, and one it runs says nothing', (t) => {
  const space = isolate(t, 'bellwether-drain-leftover-');
  const socket = path.join(space.home, 'daemon.sock');
  const mine = daemonEntry();
  const other = path.join(space.root, 'other', 'dist', 'daemon', 'main.js');
  write(other, '');
  const record = { at: new Date(NOW).toISOString(), version: BELLWETHER_VERSION, entry: other, socket };
  // A record naming the entry the daemon started from is not a leftover.
  assert.equal(drainLeftover(record, other), undefined);
  // A daemon whose lock names no entry point says nothing either.
  assert.equal(drainLeftover(record, undefined), undefined);
  const leftover = drainLeftover(record, mine) ?? '';
  assert.match(leftover, new RegExp(`^a drain record from ${record.at} names ${other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), leftover);
  assert.match(leftover, new RegExp(`the running daemon started from ${mine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), leftover);
  assert.match(leftover, /so the record does not speak for it; the next start after this daemon stops runs the code the record names/, leftover);
  assert.match(leftover, /Run bellwether drain to record this install's entry, and the daemon that starts next removes the record/, leftover);
  // A record whose entry is gone no longer promises a start.
  const gone = drainLeftover({ ...record, entry: path.join(space.root, 'gone', 'daemon', 'main.js') }, mine) ?? '';
  assert.match(gone, /that file no longer exists, so the next start after this daemon stops starts nothing/, gone);
});
