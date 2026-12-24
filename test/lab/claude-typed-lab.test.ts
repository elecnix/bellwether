// Tier 3: what a real Claude Code does with a line herdr types into its pane.
//
// A `/compact` line means to run a command, and Claude Code takes a long typed
// line as a paste, which reaches the model as a message, so nothing compacts
// (issue #926). The harness entry records the longest line it takes as a
// command. The first case proves that number against the installed Claude Code
// from both sides: instructions at the limit compact, and a line one character
// longer, typed past Bellwether's refusal, arrives as a message. When the
// second half fails, Claude Code moved its limit, and `typedMax` in the entry
// needs a new measurement.
//
// A message must never run as a command, whatever it starts with (issue #927).
// The second case sends each hazard through agent_send to a child whose
// session is not connected, so herdr types it.
//
// The scripted endpoint answers every request, so no account is spent. A
// machine without herdr or Claude Code skips the file, so CI stays green.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { requireHarness } from '../../src/core/harnesses/index.ts';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { hostName } from '../../src/core/spawn.ts';
import { claudeTranscriptPath } from '../../src/core/transcript.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { until, waitBudgetMs } from '../fixtures/until.ts';
import { hasHerdr, startLab } from './herdr-lab.ts';
import { startScriptedModels } from './scripted-models.ts';

const run = promisify(execFile);

async function claudePath(): Promise<string | undefined> {
  try {
    await run('claude', ['--version'], { timeout: 15_000 });
    return (await run('/bin/sh', ['-c', 'command -v claude'])).stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

const claude = await claudePath();
const skip = !(await hasHerdr()) ? 'no herdr on PATH' : claude === undefined ? 'no claude on PATH' : false;

const KEY = 'test-key-from-the-lab';
const SESSION = '22222222-3333-4444-8555-666666666666';

interface ClaudePane {
  client: HerdrClient;
  pane: string;
  work: string;
  /** The transcript's lines so far. */
  lines(): string[];
  /** Resolve once herdr reports the session idle or done. */
  rested(): Promise<void>;
}

/** A Claude Code at rest in a lab pane, after one turn. */
async function claudePane(t: test.TestContext): Promise<ClaudePane> {
  const lab = await startLab();
  t.after(() => lab.stop());
  const models = await startScriptedModels({ text: 'lab reply' });
  t.after(() => models.stop());
  const work = path.join(lab.root, 'work');
  const config = path.join(lab.root, 'claude');
  for (const dir of [work, config]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(config, '.claude.json'),
    JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] }, projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }),
  );
  const savedConfig = process.env['CLAUDE_CONFIG_DIR'];
  process.env['CLAUDE_CONFIG_DIR'] = config;
  t.after(() => {
    if (savedConfig === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
    else process.env['CLAUDE_CONFIG_DIR'] = savedConfig;
  });

  const client = new HerdrClient({ socketPath: lab.socketPath });
  const opened = (await client.request('workspace.create', { cwd: work, focus: true })) as { root_pane: { pane_id: string } };
  const pane = opened.root_pane.pane_id;
  // Pane feature: the case starts Claude Code in a pane of its own lab.
  await client.sendInput(pane, `CLAUDE_CONFIG_DIR=${config} ANTHROPIC_BASE_URL=${models.url} ANTHROPIC_API_KEY=${KEY} DISABLE_TELEMETRY=1 DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 ${claude} --session-id ${SESSION}`, ['enter']);
  const status = async (): Promise<string | undefined> => ((await client.request('agent.get', { target: pane }).catch(() => undefined)) as { agent?: { agent_status?: string } } | undefined)?.agent?.agent_status;
  const rested = async (): Promise<void> => {
    const deadline = Date.now() + waitBudgetMs();
    while (!['idle', 'done'].includes((await status()) ?? '')) {
      if (Date.now() > deadline) throw new Error('timed out waiting for Claude Code to rest at its prompt');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  await rested();
  // The lab installs no herdr hook in Claude Code, so the case names the session as that hook would.
  await client.request('pane.report_agent_session', { pane_id: pane, agent: 'claude', source: 'herdr:claude', agent_session_id: SESSION, seq: 1 });

  const file = claudeTranscriptPath(SESSION, work);
  const lines = (): string[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
  // Pane feature: the case asks its own session for a turn, which a session needs before it can compact.
  await client.agentPrompt(pane, 'example turn');
  await until('the first turn to end', () => lines().some((line) => line.includes('lab reply')));
  await rested();
  return { client, pane, work, lines, rested };
}

test('Claude Code compacts with instructions at the limit, and takes one character more as a message', { skip }, async (t) => {
  const { client, pane, work, lines, rested } = await claudePane(t);
  const compact = requireHarness('claude').compact;
  assert.ok(compact?.via === 'typed' && compact.command && compact.typedMax);
  const { boundary, command, typedMax } = compact;
  const boundaries = (): number => lines().filter((line) => boundary.test(line)).length;
  /** Whether the model received the text as a person's message, rather than Claude Code running it. */
  const messaged = (text: string): boolean => lines().some((line) => line.includes('"type":"user"') && line.includes(text) && !line.includes('<command-name>'));

  const id = saveParent(emptyParent('claude-code', SESSION, work, { workspaceId: 'w1', host: hostName(), paneId: pane })).id;
  const jobs: Promise<void>[] = [];
  const watcher = new Watcher({ client, parentId: id, onEntries: () => {} });
  const compactHooks = { defer: (_key: string, job: () => Promise<void>) => void jobs.push(job()), deferTimeoutMs: 20_000, proofTimeoutMs: 30_000 };
  const ctx: ToolContext = { client, clientFor: async () => client, parentId: id, watcher, compact: compactHooks };
  const ask = (instructions: string): Promise<string> => runBellwetherTool(ctx, 'agent_compact', { target: id, instructions, nudge: false }, { paneId: pane });

  const longest = 'k'.repeat(typedMax - command('').length - 1);
  const atLimit = command(longest);
  assert.equal(atLimit.length, typedMax);
  await assert.rejects(ask(`${longest}k`), new RegExp(`at most ${longest.length}`));
  assert.equal(jobs.length, 0, 'the longer request waits for nothing');

  await ask(longest);
  await Promise.all(jobs);
  assert.equal(readParent(id)?.compactStalled?.reason, undefined);
  assert.equal(boundaries(), 1, 'instructions at the limit compact the session');
  assert.equal(messaged(atLimit), false);

  // The same line one character longer, typed without Bellwether's check.
  await rested();
  await client.agentPrompt(pane, 'example turn');
  await until('the second turn to end', () => lines().filter((line) => line.includes('lab reply') && line.includes('"type":"assistant"')).length >= 2);
  await rested();
  const over = `${atLimit}k`;
  await client.agentPrompt(pane, over);
  await until('Claude Code to take the longer line', () => messaged(over) || boundaries() > 1);
  assert.equal(boundaries(), 1, 'one character more compacts nothing: Claude Code moved its limit if this fails');
});

test('a message herdr types into Claude Code reaches the model whole, whatever it starts with, and runs nothing', { skip }, async (t) => {
  const { client, pane, work, lines, rested } = await claudePane(t);
  // `!touch` makes this file if a message runs in the shell, and `/clear` starts a new session if one runs as a command.
  const ran = path.join(work, 'example-ran');
  const id = saveParent(emptyParent('claude-code', 'example-parent', work, { workspaceId: 'w1', host: hostName(), paneId: 'w9:p9' })).id;
  const at = new Date().toISOString();
  upsertChild(id, { id: 'child-typed', name: 'typed', kind: 'claude', harness: 'claude-code', paneId: pane, host: LOCAL_HOST, origin: 'spawn', cwd: work, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: SESSION } });
  const watcher = new Watcher({ client, parentId: id, onEntries: () => {} });
  const ctx: ToolContext = { client, clientFor: async () => client, parentId: id, watcher };
  /** What the person's own side of the transcript holds: each user entry's text. */
  const said = (): string[] =>
    lines()
      .map((line) => JSON.parse(line) as { type?: string; message?: { content?: unknown } })
      .filter((entry) => entry.type === 'user')
      .map((entry) => (typeof entry.message?.content === 'string' ? entry.message.content : ((entry.message?.content ?? []) as { text?: string }[]).map((block) => block.text ?? '').join('')));

  for (const text of [`!touch ${ran}`, '/clear', `!touch ${ran} ${'k'.repeat(900)}`, `${'a line of the brief\n'.repeat(600)}end`, 'Rebase on main before you push.']) {
    const before = said().length;
    const reply = await runBellwetherTool(ctx, 'agent_send', { child: 'typed', text }, {});
    assert.match(reply, /herdr typed message/);
    await until(`the message that starts ${JSON.stringify(text.slice(0, 12))} to reach the model`, () => said().slice(before).some((entry) => entry.includes(`: ${text}`)));
    await rested();
    assert.ok(!said().slice(before).some((entry) => /<bash-input>|<command-name>/.test(entry)), `nothing ran: ${JSON.stringify(said().slice(before).map((entry) => entry.slice(0, 120)))}`);
  }
  assert.equal(fs.existsSync(ran), false, 'no shell command ran');
});
