// The adapter log is where a pi extension's diagnosis goes, because standard
// error in a pi process is the terminal the session's interface is drawn on
// (issue #634). These cases state what the file keeps, what it does when the
// home cannot take the line, and the one variable that turns the terminal back
// on for a person debugging an adapter.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ADAPTER_DEBUG_VARIABLE, adapterLog, adapterLogPath, type AdapterLogLine } from '../../src/integrations/adapter-log.ts';
import { captureStderr } from '../fixtures/stderr.ts';

function scratch(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-adapter-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'home');
}

function linesIn(home: string): AdapterLogLine[] {
  const file = adapterLogPath(home);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AdapterLogLine);
}

test('a line goes to the file, mode 0600, and nothing reaches standard error', (t) => {
  const home = scratch(t);
  const stderr = captureStderr(t);
  const log = adapterLog({ adapter: 'pi', session: 'session-1', home });
  log('reached the daemon on /tmp/home/daemon.sock after 1 attempt(s)');
  log('the daemon did not start, and pi did not take the message: no socket');

  assert.equal(stderr.text(), '', 'a session never sees an adapter line');
  const lines = linesIn(home);
  assert.equal(lines.length, 2);
  assert.equal(lines[0]?.adapter, 'pi');
  assert.equal(lines[0]?.session, 'session-1');
  assert.equal(lines[0]?.pid, process.pid);
  assert.match(lines[0]?.at ?? '', /^\d{4}-\d\d-\d\dT/);
  assert.equal(lines[0]?.message, 'reached the daemon on /tmp/home/daemon.sock after 1 attempt(s)');
  assert.equal(fs.statSync(adapterLogPath(home)).mode & 0o777, 0o600);
});

test('a line with no session still carries the adapter and the process', (t) => {
  const home = scratch(t);
  adapterLog({ adapter: 'pi', home })('a watch message failed: pi refused it');
  const line = linesIn(home)[0];
  assert.equal(line?.session, undefined);
  assert.equal(line?.message, 'a watch message failed: pi refused it');
});

test('a home that cannot take the line drops it rather than throwing into the session', (t) => {
  const home = scratch(t);
  // A file where the home's directory should be: the append fails, and an
  // adapter that cannot write its diagnosis still serves its session.
  fs.mkdirSync(path.dirname(home), { recursive: true });
  fs.writeFileSync(home, '');
  const stderr = captureStderr(t);
  assert.doesNotThrow(() => adapterLog({ adapter: 'pi', home })('gone'));
  assert.equal(stderr.text(), '');
});

test('the debug variable mirrors each line to standard error, and only then', (t) => {
  const home = scratch(t);
  const saved = process.env[ADAPTER_DEBUG_VARIABLE];
  t.after(() => {
    if (saved === undefined) delete process.env[ADAPTER_DEBUG_VARIABLE];
    else process.env[ADAPTER_DEBUG_VARIABLE] = saved;
  });
  const quiet = captureStderr(t);
  adapterLog({ adapter: 'pi', home })('quiet');
  assert.equal(quiet.text(), '', 'unset, it stays in the file');
  process.env[ADAPTER_DEBUG_VARIABLE] = '1';
  adapterLog({ adapter: 'pi', home })('debugged');
  assert.match(quiet.text(), /\[bellwether\] debugged\n/);
  assert.deepEqual(
    linesIn(home).map((line) => line.message),
    ['quiet', 'debugged'],
    'the file keeps both lines, whatever the mirror does',
  );
});

test('the first line makes the home, and a home removed after a line landed stays removed (issue #728)', (t) => {
  const home = scratch(t);
  const log = adapterLog({ adapter: 'pi', home });
  log('first');
  assert.deepEqual(linesIn(home).map((line) => line.message), ['first'], 'a session may log before any daemon made the home');
  fs.rmSync(home, { recursive: true, force: true });
  assert.doesNotThrow(() => log('the daemon connection closed'));
  assert.equal(fs.existsSync(home), false, 'only a daemon makes a home again');
});
