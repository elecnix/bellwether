// @ts-check
// inbox-spawner: this machine's spawner for the person's inbox. The daemon
// starts it from a preset with `owner: "daemon"` and `mayResume: true`, since
// it serves the machine rather than one session (docs/inbox-spawner.md).
import os from 'node:os';
import { runPlugin } from '../_lib/plugin1.js';
import { InboxSpawner } from './spawner.js';

await runPlugin(async (host) => {
  if (host.init.owner !== 'daemon') return host.done('inbox-spawner serves the machine, so only the daemon runs it: a person adds a preset with "owner": "daemon" and "mayResume": true, and the daemon starts it.');
  const spawner = new InboxSpawner({
    stateDir: host.init.stateDir,
    env: process.env,
    home: os.homedir(),
    machines: () => host.machines(),
    resume: (request, queued) => host.resume(request, queued),
    status: (state, reason) => host.status(state, reason),
    signal: host.signal,
    // An older daemon leaves no mark on a resume it was starting, so a repeat to the next one could start a second copy.
    keepRequests: host.init.resumeMarks === true,
    WebSocket: globalThis.WebSocket,
  });
  host.onMachines(() => spawner.machinesChanged());
  await spawner.run();
});
