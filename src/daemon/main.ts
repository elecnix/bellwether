// The daemon process entry point. A client starts it detached with the socket
// path, and it exits on drain, on an idle timeout, or on a signal.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { daemonEntry, daemonStartLines, writeDaemonLog } from '../core/daemon-record.ts';
import { openStore } from '../core/store/index.ts';
import { startDaemon } from './server.ts';
import { DaemonRunning, reportAlreadyRunning } from './already-running.ts';
import { STARTER_VARIABLE, takeStarter } from './starter.ts';

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const home = process.env['BELLWETHER_HOME'] ?? path.join(os.homedir(), '.bellwether');
  // A daemon a client started keeps its stderr in the log beside its home, and
  // its lines go by path, so a rotation never leaves them in the archive (#427).
  const log = (message: string): void => writeDaemonLog(message, home);
  const socketPath = flag(argv, '--socket') ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? path.join(home, 'daemon.sock');
  // Whichever session starts the daemon lends it its working directory, and a
  // child's is the worktree the daemon may later remove. Work from the home,
  // so the daemon never counts as a process inside a worktree.
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  process.chdir(home);
  // The home names its backend before the daemon takes the lock, so a selection
  // this release cannot serve refuses here, before anything is written.
  openStore(home);
  // The entry point this daemon runs, named by the path that outlives the upgrade a replacement installs.
  const entry = daemonEntry();
  for (const line of daemonStartLines(entry)) log(line);
  const idleMs = Number.parseInt(process.env['BELLWETHER_DAEMON_IDLE_MS'] ?? '', 10);
  // A drill runs this daemon a protocol behind the install, beside a daemon of the current one, to check that a mixed fleet still speaks (issue #414).
  const claimedProtocol = Number.parseInt(process.env['BELLWETHER_DAEMON_PROTOCOL'] ?? '', 10);
  // A test shortens the wait a start gives a just-started session to connect,
  // so a case can meet the moments on either side of it (issue #459).
  const briefSessionWaitMs = Number.parseInt(process.env['BELLWETHER_BRIEF_SESSION_WAIT_MS'] ?? '', 10);
  // The client that started this daemon left its own description here, so the
  // lock can name the session behind it (issue #131). It leaves the environment
  // now, so no child of this daemon inherits a stale one.
  const starter = takeStarter(process.env);
  delete process.env[STARTER_VARIABLE];
  const daemon = await startDaemon({
    socketPath,
    home,
    log,
    // The lock says which copy of Bellwether this is: an installed package or a checkout.
    entry,
    ...(starter.starter ? { starter: starter.starter } : {}),
    // The machine file names the herdr session this daemon watches, whatever its starter's environment says (issue #504).
    machineHerdr: true,
    ...(Number.isFinite(idleMs) ? { idleMs } : {}),
    ...(Number.isFinite(claimedProtocol) ? { protocol: claimedProtocol } : {}),
    ...(Number.isFinite(briefSessionWaitMs) ? { sessionWaitMs: briefSessionWaitMs } : {}),
  });
  log(`listening on ${socketPath} with pid ${daemon.pid}`);
  const stop = (): void => {
    void daemon.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  await daemon.whenClosed();
  process.exit(0);
}

main().catch(async (error: Error) => {
  const home = process.env['BELLWETHER_HOME'] ?? path.join(os.homedir(), '.bellwether');
  // A daemon that finds its home already served is not a failure: the holder
  // serves every session, and a unit that started this process reads status 0
  // as success rather than scheduling the next restart (issue #556).
  if (error instanceof DaemonRunning) {
    try {
      // The fact reaches the journal before a stalled service manager can answer, and the unit's name is an addition to it (issue #556).
      await reportAlreadyRunning(error, { timeoutMs: 2_000 });
    } catch (reporting: unknown) {
      process.stderr.write(`[bellwether-daemon] ${error.message}\n`);
      writeDaemonLog(`could not report the daemon that holds this home: ${(reporting as Error).message}`, home);
    }
    process.exit(0);
  }
  writeDaemonLog(error.message, home);
  process.exit(1);
});
