// Tier 3: which folders Claude Code finds a session from, against the lab's
// scripted Anthropic endpoint. `bellwether resume --cwd` starts a session in
// another folder than the one it began in (issue #1032), and Claude Code
// keeps each session under the folder it began in. The case resumes one
// session from an unrelated folder, from another worktree of the repository
// and after its folder moved, and checks that the first turn reaches the
// endpoint again and that Claude Code goes on in the session's one file. A machine without Claude Code skips the file.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { startScriptedModels } from './scripted-models.ts';

const run = promisify(execFile);
const skip = await run('claude', ['--version'], { timeout: 15_000 }).then(() => false as const, () => 'no claude on PATH');

/** How long a turn may take on a loaded machine. */
const TURN_MS = 90_000;

test('Claude Code resumes a session by its id from a folder it did not begin in', { skip }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-lab-folder-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = await startScriptedModels({ text: 'lab reply' });
  t.after(() => models.stop());
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    HOME: root,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    ANTHROPIC_BASE_URL: models.url,
    // A key the endpoint never checks, so no real account is spent.
    ANTHROPIC_API_KEY: 'test-key-from-the-lab',
    DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  const at = (name: string): string => path.join(root, name);
  for (const name of ['repo', 'elsewhere']) fs.mkdirSync(at(name));
  const git = (...args: string[]): Promise<unknown> => run('git', ['-c', 'user.name=lab', '-c', 'user.email=lab@example.invalid', ...args], { cwd: at('repo'), env });
  await git('init', '-q');
  await git('commit', '-q', '--allow-empty', '-m', 'lab');
  await git('worktree', 'add', '-q', at('tree'));
  const turn = (folder: string, args: string[]): Promise<unknown> => run('claude', ['-p', ...args], { env, cwd: at(folder), timeout: TURN_MS });

  const session = '11111111-2222-4333-8444-666666666666';
  await turn('repo', ['--session-id', session, 'example first turn']);
  const projects = at('claude/projects');
  const files = (): { file: string; size: number }[] =>
    fs.readdirSync(projects, { recursive: true, encoding: 'utf8' }).filter((name) => path.basename(name) === `${session}.jsonl`).map((file) => ({ file, size: fs.statSync(path.join(projects, file)).size }));
  const resumes = async (folder: string): Promise<void> => {
    const since = models.requests.length;
    const [before] = files();
    await turn(folder, ['--resume', session, `example turn in ${folder}`]);
    const sent = models.requests.slice(since).map((request) => JSON.stringify(request.body));
    assert.ok(sent.some((body) => body.includes('example first turn') && body.includes(`example turn in ${folder}`)), `the resume in ${folder} carries the first turn`);
    const after = files();
    assert.deepEqual(after.map((entry) => entry.file), [before?.file], `the resume in ${folder} goes on in the one file the session has`);
    assert.ok((after[0]?.size ?? 0) > (before?.size ?? 0), `the resume in ${folder} wrote to it`);
  };
  await resumes('elsewhere');
  await resumes('tree');
  fs.renameSync(at('repo'), at('moved'));
  await resumes('moved');
});
