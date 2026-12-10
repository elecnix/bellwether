// A preload for a `bellwether` command a test runs as a process of its own.
// It holds the command at the moment it would replace a relay record, the one
// write a second process could make beside the daemon (issue #486), so a case
// can let the daemon act inside that window and then release the command.
//
// `BELLWETHER_PAUSE_DIR` names a directory the case watches. Before the rename
// that would land the record, the command writes `paused` there with the
// record's path, then waits until the case writes `go`. It also writes
// `touched` on any write under `relay/children/`, so a case can prove the
// command wrote no relay record at all.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.env['BELLWETHER_PAUSE_DIR'];
const relayDir = `${path.sep}relay${path.sep}children${path.sep}`;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

if (dir) {
  const rename = fs.renameSync.bind(fs);
  const remove = fs.rmSync.bind(fs);
  const unlink = fs.unlinkSync.bind(fs);
  const hold = (file: string): void => {
    if (!String(file).includes(relayDir)) return;
    fs.appendFileSync(path.join(dir, 'touched'), `${String(file)}\n`);
    fs.writeFileSync(path.join(dir, 'paused'), String(file));
    const deadline = Date.now() + 20_000;
    while (!fs.existsSync(path.join(dir, 'go'))) {
      if (Date.now() > deadline) throw new Error('pause-relay-write: the case never released the write');
      sleep(10);
    }
  };
  fs.renameSync = (from: fs.PathLike, to: fs.PathLike): void => {
    hold(String(to));
    rename(from, to);
  };
  fs.rmSync = (file: fs.PathLike, options?: fs.RmOptions): void => {
    hold(String(file));
    remove(file, options);
  };
  fs.unlinkSync = (file: fs.PathLike): void => {
    hold(String(file));
    unlink(file);
  };
}
