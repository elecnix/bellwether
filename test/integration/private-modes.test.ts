// A daemon that starts on a home a release before issue #487 wrote tightens
// its parent records, outboxes and spools before it serves anyone.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parentsDir, registryPath, spoolPath } from '../../src/core/paths.ts';
import { startDaemon, type ServiceFactory } from '../../src/daemon/server.ts';

const mode = (file: string): string => (fs.statSync(file).mode & 0o777).toString(8);

test('a daemon start tightens a home a release before the fix left at 0755 and 0644', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-private-daemon-'));
  const before = process.umask(0o022);
  const lines: string[] = [];
  try {
    fs.mkdirSync(parentsDir(home), { recursive: true, mode: 0o755 });
    fs.writeFileSync(registryPath('p1', home), '{}\n', { mode: 0o644 });
    fs.mkdirSync(path.dirname(spoolPath('p1', home)), { recursive: true, mode: 0o755 });
    fs.writeFileSync(spoolPath('p1', home), '{}\n', { mode: 0o644 });
    fs.chmodSync(home, 0o755);
    const factory: ServiceFactory = () => {
      throw new Error('no session says hello in this case');
    };
    const daemon = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), home, factory, log: (line) => lines.push(line) });
    try {
      assert.equal(mode(home), '700');
      assert.equal(mode(parentsDir(home)), '700');
      assert.equal(mode(registryPath('p1', home)), '600');
      assert.equal(mode(spoolPath('p1', home)), '600');
      assert.ok(lines.some((line) => line.includes('narrowed') && line.includes('to 0600 or 0700')), `the log names the change: ${lines.join(' | ')}`);
    } finally {
      await daemon.close();
    }
  } finally {
    process.umask(before);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
