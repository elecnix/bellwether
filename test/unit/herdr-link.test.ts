// Tier 1: only src/core/herdr-link.ts reads a hello's herdr socket (issue
// #504), and it answers two questions: where a holder's children go
// (localChildrenHerdr, farChildrenSession) and which herdr a session's own
// pane is in (ownPaneHerdr, issue #693). This gate fails on any other module
// that reads a hello's socket or the machine file's session to choose where a
// child goes or is looked for.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { farChildrenSession, localChildrenHerdr, ownPaneHerdr, splitNotice } from '../../src/core/herdr-link.ts';
import { emptyParent } from '../../src/core/registry.ts';
import { childRecord } from '../fixtures/two-machines.ts';

const SRC = path.join(import.meta.dirname, '..', '..', 'src');

/**
 * Every read of a hello's socket outside the link module, with why it does not
 * place or find a child. A new read fails the gate until it goes through
 * herdr-link.ts or earns a line here.
 */
const ALLOWED: Record<string, string> = {
  'core/herdr-link.ts': 'the one rule',
  'core/types.ts': 'the field itself',
  'core/child-tree.ts': 'a child list that crosses keeps the herdr its own session\'s hello wrote on the destination',
  'core/registry.ts': 'emptyParent writes the hello it was given',
  'core/workflows.ts': 'ensureHolder writes, as the workflow record\'s hello, the herdr herdr-link.ts chose for its owner\'s children at the start',
  'core/schedule-holder.ts': 'ensureScheduleHolder writes, as a job record\'s hello, the herdr herdr-link.ts chose for the predecessor\'s holder',
  'daemon/protocol.ts': 'the wire: a hello, a resume, a consult and an adoption carry the caller\'s socket',
  'daemon/client.ts': 'the wire',
  'daemon/service.ts': 'the session\'s own pane, and the fallback before its record exists',
  'daemon/server.ts': 'a hello writes the socket, follows the session\'s own pane, and serves a resume, a consult and an adoption on the caller\'s own herdr; a scheduled job\'s stop builds an absent owner\'s hello on the herdr localChildrenHerdr chooses',
  'cli.ts': 'a command passes its own pane\'s socket on the wire',
  'core/adopt-shell.ts': 'a shell adopts a pane in its own herdr',
  'core/machine-config.ts': 'doctor names each session\'s own herdr',
  'integrations/pi/extension.ts': 'the hello',
  'integrations/claude/channel.ts': 'the hello',
  'integrations/tools.ts': 'a spawn\'s reply compares where its child went with the caller\'s own pane',
};

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(path.join(dir, entry.name)) : entry.name.endsWith('.ts') ? [path.join(dir, entry.name)] : []));
}

test('no module outside herdr-link.ts reads a hello\'s socket to place or find a child, unless its line here says why it does not', () => {
  const strays = sources(SRC)
    .map((file) => path.relative(SRC, file))
    .filter((file) => !(file in ALLOWED) && /\.herdrSocket\b|herdrSocket:/.test(fs.readFileSync(path.join(SRC, file), 'utf8')));
  assert.deepEqual(strays, [], 'route the choice through src/core/herdr-link.ts');
  // The quiet pass and the scheduled tick are the two that once read the hello's socket themselves.
  for (const file of ['core/quiet-parent.ts', 'daemon/schedule-act.ts']) assert.doesNotMatch(fs.readFileSync(path.join(SRC, file), 'utf8'), /\.herdrSocket\b|readMachineConfig/, file);
});

test("a session's own pane is in the herdr its hello named, and a hello that named none answers none", () => {
  assert.equal(ownPaneHerdr({ herdrSocket: '/run/herdr/one.sock' }), '/run/herdr/one.sock');
  assert.equal(ownPaneHerdr({}), undefined);
  // The modules that follow a session's own pane take it from here, and read no hello's socket of their own.
  for (const file of ['core/pane-claims.ts', 'core/relay-records.ts', 'daemon/relay-judge.ts']) assert.doesNotMatch(fs.readFileSync(path.join(SRC, file), 'utf8'), /\.herdrSocket\b|herdrSocket\??:/, file);
});

test('live children name the herdr; with none, the hello; with no hello here, the machine file', () => {
  const holder = emptyParent('claude-code', 'link-unit', '/work', { herdrSocket: '/h/c.sock' });
  assert.deepEqual(localChildrenHerdr(holder), { socket: '/h/c.sock', from: 'hello' });
  holder.children.push(childRecord({ id: 'here', paneHerdr: '/h/a.sock' }));
  assert.deepEqual(localChildrenHerdr(holder), { socket: '/h/a.sock', from: 'children' });
  assert.match(splitNotice(holder, '/h/c.sock') ?? '', /now runs in herdr \/h\/c\.sock, and its live children here stay in \/h\/a\.sock/);
  assert.equal(splitNotice(holder, '/h/a.sock'), undefined);
  holder.children.push(childRecord({ id: 'there', host: 'far-box', paneHerdr: 'b' }));
  assert.equal(farChildrenSession(holder, 'far-box'), 'b');
  assert.equal(farChildrenSession(holder, 'other-box'), undefined);
});
