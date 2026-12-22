// A real process tree in the shape Claude Code 2.1.354 gives a pane: the
// pane's shell, a stand-in for the harness, and the children it starts. A
// status line, a hook and a background task are each a shell under the harness,
// and what tells them apart is what Claude Code itself sets up for each: a
// task's output goes to `tasks/<id>.output`, and a status line's to a pipe.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

export interface ClaudeTree {
  /** herdr's process info for the pane, in its wire shape. */
  pane: { shell_pid: number; foreground_process_group_id: number };
  /** Each child of the harness, by the name it was asked for. */
  pids: Record<string, number>;
}

/** A child for the stand-in to start: a status line, or a background task whose output goes to its task file. */
export interface ClaudeChild {
  name: string;
  as: 'status-line' | 'background-task';
  command: string;
}

/** The pids of a process's direct children, from ps. */
export function childPids(pid: number): { pid: number; command: string }[] {
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((match): match is RegExpExecArray => Boolean(match) && Number(match?.[2]) === pid)
    .map((match) => ({ pid: Number(match[1]), command: match[3] ?? '' }));
}

/** Start the tree, wait until every child shows in ps, and end it with the test. */
export async function claudeTree(t: TestContext, root: string, childId: string, children: ClaudeChild[]): Promise<ClaudeTree> {
  const tasks = path.join(root, 'claude-tmp', 'sess-1', 'tasks');
  fs.mkdirSync(tasks, { recursive: true });
  const script = path.join(root, 'harness.cjs');
  const ready = path.join(root, 'harness-children.json');
  fs.writeFileSync(
    script,
    `const { spawn } = require('node:child_process');
const fs = require('node:fs');
spawn('sleep', ['301'], { stdio: 'ignore' });
const pids = {};
for (const child of ${JSON.stringify(children)}) {
  const out = child.as === 'background-task' ? fs.openSync(${JSON.stringify(tasks)} + '/' + child.name + '.output', 'w') : 'pipe';
  pids[child.name] = spawn('/bin/sh', ['-c', child.command + '; :'], { stdio: ['ignore', out, out] }).pid;
}
fs.writeFileSync(${JSON.stringify(`${ready}.part`)}, JSON.stringify(pids));
fs.renameSync(${JSON.stringify(`${ready}.part`)}, ${JSON.stringify(ready)});
setInterval(() => {}, 1000);
`,
  );
  const shell = spawn('/bin/sh', ['-c', `"${process.execPath}" "${script}"; :`], { env: { ...process.env, BELLWETHER_CHILD: childId }, detached: true, stdio: 'ignore' });
  t.after(() => {
    try {
      process.kill(-(shell.pid as number), 'SIGKILL');
    } catch {
      // Already gone.
    }
  });
  const shellPid = shell.pid as number;
  for (let tries = 0; tries < 400; tries += 1) {
    if (fs.existsSync(ready)) {
      const pids = JSON.parse(fs.readFileSync(ready, 'utf8')) as Record<string, number>;
      const harnessPid = childPids(shellPid)[0]?.pid;
      if (harnessPid) return { pane: { shell_pid: shellPid, foreground_process_group_id: harnessPid }, pids };
    }
    await delay(50);
  }
  throw new Error('the stand-in harness started no children');
}
