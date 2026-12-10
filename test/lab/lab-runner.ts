// A lab run for test/lab/lab-teardown.test.ts to kill (issue #506). It starts a
// lab under the base directory it is given, then a stand-in for a harness
// daemon: a detached process with the lab's environment, as a codex
// app-server is. It prints what it started as one JSON line and waits.
import { spawn } from 'node:child_process';
import { labEnvironment, startLab } from './herdr-lab.ts';

const base = process.argv[2];
if (!base) throw new Error('usage: lab-runner.ts <base directory>');
const lab = await startLab({ base });
const daemon = spawn('sleep', ['600'], { env: labEnvironment(lab.root), detached: true, stdio: 'ignore' });
daemon.unref();
process.stdout.write(`${JSON.stringify({ root: lab.root, sockets: lab.sockets, herdr: lab.pid, daemon: daemon.pid })}\n`);
setInterval(() => undefined, 1 << 30);
