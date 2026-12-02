// @ts-check
// gh-monitor: events for one pull request, issue or workflow run, from
// `gh monitor <target> --instance <name>`.
//
// gh monitor keeps its own cursor under the instance name, `bw-<watch id>` or
// the caller's `instance`, so a watch resumes where an earlier `gh monitor`
// with that name stopped. gh stores that cursor once it has written a batch,
// before Bellwether has the lines. So this plugin writes each line to its spool
// in the watch's state directory as soon as it reads it, keeps reading while
// the daemon has paused it, and removes a line only when the daemon's ack says
// the event is on disk. A run that starts again sends the spool first, and the
// daemon drops an id it already holds.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runPlugin } from '../_lib/plugin1.js';
import { ParamsRefused, Spool, eventFromLine, ghArgs } from './monitor.js';

await runPlugin(async (host) => {
  const { init } = host;
  const instance = init.instance ?? `bw-${init.watch.id}`;
  const started = path.join(init.stateDir, 'started');
  const firstStart = !fs.existsSync(started);
  let args;
  try {
    args = ghArgs(init.params, { instance, fromBeginning: firstStart && init.since === 'beginning' });
  } catch (error) {
    if (error instanceof ParamsRefused) return host.done(error.message);
    throw error;
  }
  fs.writeFileSync(started, `${new Date().toISOString()}\n`, { mode: 0o600 });
  const spool = new Spool(init.stateDir);

  /** @type {{ id: string, line: string }[]} */
  const queue = spool.pending();
  let sending = false;
  let lastMessage = '';
  const pump = async () => {
    if (sending) return;
    sending = true;
    try {
      while (queue.length && !host.signal.aborted) {
        const next = /** @type {{ id: string, line: string }} */ (queue[0]);
        const made = eventFromLine(next.line);
        if (made && 'status' in made) host.status(made.status, made.reason);
        else if (made) await host.emit({ ...made, id: next.id });
        if (host.signal.aborted) return;
        queue.shift();
        spool.acked(next.id);
      }
    } finally {
      sending = false;
    }
    drained();
  };
  /** @type {() => void} */
  let drained = () => {};

  const gh = spawn('gh', args, { stdio: ['ignore', 'pipe', 'inherit'] });
  host.signal.addEventListener('abort', () => gh.kill('SIGTERM'));
  let buffered = '';
  gh.stdout.setEncoding('utf8');
  gh.stdout.on('data', (/** @type {string} */ chunk) => {
    buffered += chunk;
    for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
      const line = buffered.slice(0, end).replace(/\r$/, '');
      buffered = buffered.slice(end + 1);
      if (!line.trim()) continue;
      const made = eventFromLine(line);
      // The first poll's banner says nothing, so it never enters the spool.
      if (!made) continue;
      if ('kind' in made) lastMessage = made.text.split('\n')[0] ?? '';
      if (spool.add(made.id, line)) queue.push({ id: made.id, line });
    }
    void pump();
  });
  void pump();

  /** @type {number | null} */
  const code = await new Promise((resolve) => {
    gh.on('error', (error) => {
      process.stderr.write(`gh did not start: ${error.message}\n`);
      resolve(127);
    });
    gh.on('close', (exitCode) => resolve(exitCode));
  });
  if (host.signal.aborted) return;
  if (code !== 0) {
    // The spool keeps what the daemon has not acknowledged, and the next run sends it first.
    process.exit(code ?? 1);
  }
  await new Promise((resolve) => {
    drained = () => resolve(undefined);
    void pump();
  });
  if (!host.signal.aborted) host.done(lastMessage || 'gh monitor ended: the target merged, closed or completed.');
});
