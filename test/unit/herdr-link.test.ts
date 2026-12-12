// Tier 1: only src/core/herdr-link.ts reads a hello's herdr socket (issue
// #504), and it answers three questions: where a holder's children go
// (localChildrenHerdr, farChildrenSession), which herdr a session's own pane
// is in (ownPaneHerdr, issue #693), and the fields that write that pane's
// herdr down into a hello, a request or a record (ownPaneFields). The other
// modules that name the field only declare it or carry it, and the list below
// marks each as such. This gate fails on any other module that names the
// field, and on a line for a module that no longer does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { farChildrenSession, localChildrenHerdr, ownPaneFields, ownPaneHerdr, splitNotice, workflowHolderPane } from '../../src/core/herdr-link.ts';
import { emptyParent } from '../../src/core/registry.ts';
import { childRecord } from '../fixtures/two-machines.ts';

const SRC = path.join(import.meta.dirname, '..', '..', 'src');

/**
 * Every read of a hello's socket outside the link module, with why it does not
 * place or find a child. A new read fails the gate until it goes through
 * herdr-link.ts or earns a line here.
 */
const ALLOWED: Record<string, string> = {
  'core/herdr-link.ts': 'the rule: it reads the field to answer its three questions',
  'core/types.ts': 'declares the field on a parent record',
  'daemon/protocol.ts': 'declares the field on the wire, and carries it through a hello, a resume, a consult and an adoption',
  'daemon/client.ts': 'carries the field into a resume and a consult it sends',
  'integrations/pi/extension.ts': 'writes the field into its hello',
  'integrations/claude/channel.ts': 'writes the field into its hello',
};

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(path.join(dir, entry.name)) : entry.name.endsWith('.ts') ? [path.join(dir, entry.name)] : []));
}

test('no module outside herdr-link.ts reads a hello\'s socket to place or find a child, unless its line here says why it does not', () => {
  const strays = sources(SRC)
    .map((file) => path.relative(SRC, file))
    .filter((file) => !(file in ALLOWED) && /\.herdrSocket\b|herdrSocket:/.test(fs.readFileSync(path.join(SRC, file), 'utf8')));
  assert.deepEqual(strays, [], 'route the choice through src/core/herdr-link.ts');
  // Each line names a module that still declares or carries the field, so the list never keeps a reader that left.
  const stale = Object.keys(ALLOWED).filter((file) => !/\.herdrSocket\b|herdrSocket\??:/.test(fs.readFileSync(path.join(SRC, file), 'utf8')));
  assert.deepEqual(stale, [], 'remove the line of a module that no longer names the field');
  // The quiet pass and the scheduled tick are the two that once read the hello's socket themselves.
  for (const file of ['core/quiet-parent.ts', 'daemon/schedule-act.ts']) assert.doesNotMatch(fs.readFileSync(path.join(SRC, file), 'utf8'), /\.herdrSocket\b|readMachineConfig/, file);
});

test("a session's own pane is in the herdr its hello named, and a hello that named none answers none", () => {
  assert.equal(ownPaneHerdr({ herdrSocket: '/run/herdr/one.sock' }), '/run/herdr/one.sock');
  assert.equal(ownPaneHerdr({}), undefined);
  // The modules that follow a session's own pane take it from here, and read no hello's socket of their own.
  for (const file of ['core/pane-claims.ts', 'core/relay-records.ts', 'daemon/relay-judge.ts', 'daemon/service.ts', 'daemon/server.ts', 'core/adopt-shell.ts', 'core/machine-config.ts', 'core/schedule-holder.ts', 'core/child-tree.ts', 'integrations/tools.ts', 'cli.ts', 'core/workflows.ts']) assert.doesNotMatch(fs.readFileSync(path.join(SRC, file), 'utf8'), /\.herdrSocket\b|herdrSocket\??:/, file);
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

test('a hello, a request or a record gets the field from the link module: a socket path always, a hello only when it names one', () => {
  assert.deepEqual(ownPaneFields('/run/herdr/one.sock'), { herdrSocket: '/run/herdr/one.sock' });
  assert.deepEqual(ownPaneFields({ herdrSocket: '/run/herdr/one.sock' }), { herdrSocket: '/run/herdr/one.sock' });
  assert.deepEqual(ownPaneFields({}), {});
  assert.deepEqual(ownPaneFields(undefined), {});
});

test("a workflow's holder reports the herdr its record keeps, and with none its owner's own pane", () => {
  assert.equal(workflowHolderPane({ herdrSocket: '/h/held.sock' }, { herdrSocket: '/h/owner.sock' }), '/h/held.sock');
  assert.equal(workflowHolderPane({}, { herdrSocket: '/h/owner.sock' }), '/h/owner.sock');
  assert.equal(workflowHolderPane({}, undefined), undefined);
});
