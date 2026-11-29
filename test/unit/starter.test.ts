// What a client tells the daemon about itself, and how the daemon reads it
// back. The lock keeps it, so doctor can name the session behind a running
// daemon (issue #131): the description rides the environment, and never the
// command line that `ps` shows to every user of the machine.
import assert from 'node:assert/strict';
import test from 'node:test';
import { STARTER_VARIABLE, describeSelf, takeStarter } from '../../src/daemon/starter.ts';

test('a session describes itself with its harness and session, and its own pid and directory', () => {
  const starter = describeSelf({ command: 'claude', harness: 'claude-code', session: '8d935d18-6595-4b27-b9e0-3dbaf30740ed' });
  assert.equal(starter.pid, process.pid);
  assert.equal(starter.ppid, process.ppid);
  assert.equal(starter.cwd, process.cwd());
  assert.equal(starter.command, 'claude');
  assert.equal(starter.harness, 'claude-code');
  assert.equal(starter.session, '8d935d18-6595-4b27-b9e0-3dbaf30740ed');
});

test('a command describes itself by its own name and phase', () => {
  assert.equal(describeSelf({ command: 'bellwether relay-bridge' }).command, 'bellwether relay-bridge');
  const self = describeSelf();
  assert.match(self.command, /^(node|.*\.(ts|js)|bellwether.*)$/);
  assert.equal(self.harness, undefined);
  assert.equal(self.session, undefined);
});

test('the daemon reads a description back, and the environment it keeps has no copy', () => {
  const described = { pid: 777, ppid: 700, cwd: '/work/old', command: 'pi', harness: 'pi', session: 'sess-old' };
  const taken = takeStarter({ BELLWETHER_HOME: '/h', [STARTER_VARIABLE]: JSON.stringify(described) });
  assert.deepEqual(taken.starter, described);
  assert.equal(taken.env[STARTER_VARIABLE], undefined);
  assert.equal(taken.env['BELLWETHER_HOME'], '/h');
});

test('a description that names no process is dropped rather than read as a starter', () => {
  for (const raw of ['not json', '{}', '{"pid":0,"cwd":"/w","command":"pi"}', '{"pid":"777","cwd":"/w","command":"pi"}', '{"pid":777,"command":"pi"}']) {
    const taken = takeStarter({ [STARTER_VARIABLE]: raw });
    assert.equal(taken.starter, undefined, raw);
    assert.equal(taken.env[STARTER_VARIABLE], undefined, raw);
  }
  assert.equal(takeStarter({}).starter, undefined);
});
