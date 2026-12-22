// Tier 1: the daemon is the only writer of a relay record (issue #486, decision
// 2 of docs/storage.md). `bellwether relay-register` and `relay-cleanup` used to
// replace the record from processes of their own, beside the daemon, so a write
// the daemon made between their read and their write was lost.
//
// An import graph cannot keep that rule: the command and both adapters import
// nearly every module the daemon runs, for the tool definitions and the store.
// So the gate works on calls. A process that runs on its own never calls a
// relay record writer, and every other module that calls one is listed below
// with the daemon path that runs it. A new caller fails here until someone
// names the daemon path that runs it, or moves the write behind a request.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ROOT, codeOnly } from '../fixtures/field-owner.ts';

/** The entry of each process that runs beside the daemon, not inside it. */
const OWN_PROCESS = ['src/cli.ts', 'src/integrations/claude/channel.ts', 'src/integrations/claude/stand-down.ts', 'src/integrations/pi/extension.ts'];

/** The store's own definitions of the writers, which every caller goes through. */
const DEFINITIONS = ['src/core/relay-records.ts', 'src/core/store/interface.ts', 'src/core/store/files/store.ts', 'src/core/store/conformance.ts'];

/** Each module that writes a relay record, with the daemon path that runs the write. */
const DAEMON_WRITERS: Record<string, string> = {
  'src/core/relay-register.ts': 'the relay-register and relay-cleanup requests the two verbs send',
  'src/daemon/relay.ts': "the relay outbox: an acknowledgement's settle and the requests it answers",
  'src/daemon/server.ts': 'request handlers: messages, pushes, secret grants and relay requests',
  'src/core/pane-claims.ts': "the relay-adopt request and the freeing's claim release, both in the daemon",
  'src/core/relay-prune.ts': "the daemon's hourly relay prune",
  'src/core/child-tree.ts': "the crossing-tree request, and a child's teleport, which the daemon runs",
  'src/core/parent-crossing.ts': "a parent's crossing, run by the daemon's teleport of a parent session",
  'src/core/knowledge-resume.ts': 'the relay-knowledge-resume request',
  'src/core/adopt.ts': 'agent_adopt, a tool call the daemon runs, and the adopt request from a shell',
  'src/core/give.ts': 'the relay-give request',
  'src/core/restart.ts': 'agent_restart, a tool call the daemon runs, and the restart request from a shell',
  'src/core/watcher.ts': "the daemon's watcher, on a pane another parent takes",
  'src/daemon/relay-judge.ts': "the daemon's far judge, which writes what a verdict told before the outbox takes it",
  'src/core/depth.ts': 'the relay-depth request, which writes a grant from the parent on another machine',
};

const WRITE = /\b(saveRelayRecord|updateRelayRecord|removeRelayRecord)\s*\(/g;

function sourceFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const relative = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(relative);
      else if (/\.ts$/.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(relative);
    }
  };
  walk('src');
  return files;
}

/** Each file whose code calls a relay record writer, with the first line that does. */
function writers(): Map<string, number> {
  const found = new Map<string, number>();
  for (const file of sourceFiles()) {
    if (DEFINITIONS.includes(file)) continue;
    const code = codeOnly(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    for (const match of code.matchAll(WRITE)) {
      // A definition, not a call.
      if (/function\s+$/.test(code.slice(Math.max(0, match.index - 12), match.index))) continue;
      found.set(file, found.get(file) ?? code.slice(0, match.index).split('\n').length);
      break;
    }
  }
  return found;
}

test('no process that runs beside the daemon names a relay record writer', () => {
  const named = OWN_PROCESS.filter((file) => /\b(saveRelayRecord|updateRelayRecord|removeRelayRecord)\b/.test(codeOnly(fs.readFileSync(path.join(ROOT, file), 'utf8'))));
  assert.deepEqual(named, [], 'send the change to the daemon as a request, as relay-register and relay-cleanup do (issue #486)');
});

test('every module that writes a relay record runs the write in the daemon', () => {
  const unlisted = [...writers()].filter(([file]) => !DAEMON_WRITERS[file]).map(([file, line]) => `${file}:${line}`);
  assert.deepEqual(unlisted, [], 'name the daemon path that runs this write in DAEMON_WRITERS, or send it to the daemon as a request');
});

test('every listed writer still writes a relay record', () => {
  const found = writers();
  assert.deepEqual(Object.keys(DAEMON_WRITERS).filter((file) => !found.has(file)), []);
});

test('the scan finds a call and skips a definition', () => {
  const calls = (source: string): number => [...codeOnly(source).matchAll(WRITE)].filter((match) => !/function\s+$/.test(codeOnly(source).slice(Math.max(0, match.index - 12), match.index))).length;
  assert.equal(calls('saveRelayRecord({ childId });'), 1);
  assert.equal(calls('store().updateRelayRecord(id, change);'), 1);
  assert.equal(calls('export function removeRelayRecord(childId: string): void {}'), 0);
  assert.equal(calls('// saveRelayRecord(record)'), 0);
});
