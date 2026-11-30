// Tier 1, issue #449: a Claude Code plugin install names its commit, and
// doctor compares the installed plugin's version with the daemon's once.
// Claude Code copies the plugin into its cache without `.git` and without
// dist/build.json, so the only record of the commit is the plugin record in
// Claude Code's installed_plugins.json.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildId, claudePluginsFile, describeBuild, readBuild, readPluginInstalls } from '../../src/core/version.ts';
import { describeUpgrade } from '../../src/daemon/upgrade-status.ts';
import type { SessionInfo, SessionsReply } from '../../src/daemon/protocol.ts';

const COMMIT_A = '1111111111111111111111111111111111111111';
const COMMIT_B = '2222222222222222222222222222222222222222';
const FIX = 'claude plugin marketplace update elecnix-plugins && claude plugin update bellwether@elecnix-plugins';

function scratch(t: test.TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-plugin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A plugin cache entry the way Claude Code writes it: sources, no .git, no build.json. */
function pluginInstall(root: string, version: string): string {
  const installPath = path.join(root, 'cache', 'elecnix-plugins', 'bellwether', version);
  fs.mkdirSync(path.join(installPath, 'src', 'core'), { recursive: true });
  fs.writeFileSync(path.join(installPath, 'package.json'), JSON.stringify({ name: '@elecnix/bellwether', version }));
  return installPath;
}

function pluginsFile(root: string, entries: Record<string, unknown[]>): string {
  const file = path.join(root, 'claude', 'plugins', 'installed_plugins.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 2, plugins: entries }));
  return file;
}

const noGit = (): string => {
  throw new Error('not a git repository');
};

test('the plugins file sits under CLAUDE_CONFIG_DIR, or under ~/.claude', () => {
  assert.equal(claudePluginsFile({ CLAUDE_CONFIG_DIR: '/c' }), path.join('/c', 'plugins', 'installed_plugins.json'));
  assert.equal(claudePluginsFile({}), path.join(os.homedir(), '.claude', 'plugins', 'installed_plugins.json'));
});

test('a plugin install with no build file and no checkout names the commit its plugin record holds', (t) => {
  const root = scratch(t);
  const installPath = pluginInstall(root, '0.1.16');
  const file = pluginsFile(root, { 'bellwether@elecnix-plugins': [{ scope: 'user', installPath, version: '0.1.16', gitCommitSha: COMMIT_A }], 'other@elsewhere': [{ scope: 'user', installPath: path.join(root, 'other'), version: '1.0.0', gitCommitSha: COMMIT_B }] });
  const build = readBuild(path.join(installPath, 'src'), noGit, () => readPluginInstalls(file));
  assert.deepEqual(build, { source: 'plugin', commit: COMMIT_A, plugin: 'bellwether@elecnix-plugins' });
  assert.equal(buildId(build), '111111111111');
  assert.equal(describeBuild('0.1.16', build), '0.1.16 (commit 111111111111, installed as the Claude Code plugin bellwether@elecnix-plugins)');
});

test('the plugin record wins over a git repository that happens to enclose the plugin cache', (t) => {
  const root = scratch(t);
  const installPath = pluginInstall(root, '0.1.16');
  const file = pluginsFile(root, { 'bellwether@elecnix-plugins': [{ scope: 'user', installPath, version: '0.1.16', gitCommitSha: COMMIT_A }] });
  const build = readBuild(path.join(installPath, 'src'), () => `${COMMIT_B}\n`, () => readPluginInstalls(file));
  assert.equal(build.commit, COMMIT_A);
});

test('an install no plugin record names still asks git, and a record without a commit names none', (t) => {
  const root = scratch(t);
  const installPath = pluginInstall(root, '0.1.16');
  const elsewhere = pluginsFile(root, { 'bellwether@elecnix-plugins': [{ scope: 'user', installPath: path.join(root, 'another'), version: '0.1.16', gitCommitSha: COMMIT_A }] });
  assert.deepEqual(readBuild(path.join(installPath, 'src'), (args) => (args[0] === 'rev-parse' ? `${COMMIT_B}\n` : ''), () => readPluginInstalls(elsewhere)), { source: 'checkout', commit: COMMIT_B });
  const bare = pluginsFile(root, { 'bellwether@elecnix-plugins': [{ scope: 'user', installPath, version: '0.1.16' }] });
  assert.equal(buildId(readBuild(path.join(installPath, 'src'), noGit, () => readPluginInstalls(bare))), 'unknown');
  // A missing or broken file reads as no record.
  assert.deepEqual(readPluginInstalls(path.join(root, 'missing.json')), []);
  fs.writeFileSync(bare, '{not json');
  assert.deepEqual(readPluginInstalls(bare), []);
});

const installed = { version: '0.1.16', protocol: 6, minClientProtocol: 2, build: 'aaaaaaaaaaaa' };
const liveLock = { pid: 4242, startedAt: 0, protocol: 6, version: '0.1.16', socket: '/h/daemon.sock' };
const base = { installed, lock: liveLock, lockAlive: true, sockets: [{ name: 'daemon.sock', answers: true }], daemonSocket: 'daemon.sock' };

function sessionsReply(sessions: Partial<SessionInfo>[]): SessionsReply {
  return {
    type: 'sessions',
    id: 's1',
    daemon: { pid: 4242, version: '0.1.16', build: 'aaaaaaaaaaaa', protocol: 6, minClientProtocol: 2, startedAt: '2026-11-30T00:00:00.000Z', draining: false },
    sessions: sessions.map((session, index) => ({ parentId: `claude-${index}`, harness: 'claude-code', session: `s${index}`, client: '0.1.16', build: 'aaaaaaaaaaaa', protocol: 6, connectedAt: '2026-11-30T00:00:00.000Z', liveChildren: 0, unread: 0, ...session })),
    relaySubscribers: 0,
  };
}

const stale = Array.from({ length: 94 }, (_, index) => ({ client: '0.1.8', build: 'unknown', protocol: 4, liveChildren: index === 0 ? 2 : 0, unread: index < 3 ? 1 : 0 }));
const oldPlugin = [{ id: 'bellwether@elecnix-plugins', scope: 'user', version: '0.1.8', installPath: '/c/plugins/cache/elecnix-plugins/bellwether/0.1.8' }];

test('doctor warns once that the Claude Code plugin is older than the daemon, naming both versions and the command that updates it', () => {
  const report = describeUpgrade({ ...base, sessions: sessionsReply(stale), claudePlugins: oldPlugin });
  const warnings = report.lines.filter((line) => line.startsWith('warn'));
  assert.equal(warnings.length, 1, report.lines.join('\n'));
  const [warning] = warnings as [string];
  assert.match(warning, /^warn {2}claude plugin: bellwether@elecnix-plugins 0\.1\.8 \(user scope\) is older than the daemon, 0\.1\.16/);
  assert.ok(warning.includes(FIX), warning);
});

test('doctor counts the sessions on an older adapter in one line, and lists each only with --debug', () => {
  const report = describeUpgrade({ ...base, sessions: sessionsReply(stale), claudePlugins: oldPlugin });
  const text = report.lines.join('\n');
  assert.equal(report.olderSessions.length, 94);
  assert.equal(report.state, 'finished');
  assert.doesNotMatch(text, /session claude-\d+: adapter/);
  const counts = report.lines.filter((line) => /older than the daemon, which still serves/.test(line));
  assert.equal(counts.length, 1, text);
  assert.match(counts[0] as string, /^info {2}sessions: 94 sessions run an adapter older than the daemon, which still serves them: 0\.1\.8 on protocol 4 \(94\)/);
  assert.match(counts[0] as string, /Ending them leaves 2 live children without their parent until their sessions resume, and 3 unread events wait for them/);
  assert.match(counts[0] as string, /bellwether doctor --debug lists each session/);
  const detailed = describeUpgrade({ ...base, sessions: sessionsReply(stale), claudePlugins: oldPlugin }, { sessionDetail: true });
  assert.equal(detailed.lines.filter((line) => /^info {2}session claude-\d+: adapter 0\.1\.8, with no commit named, on protocol 4, older than the daemon/.test(line)).length, 94);
});

test('doctor says the plugin matches the daemon, and says nothing of a plugin that is not installed', () => {
  const current = [{ id: 'bellwether@elecnix-plugins', scope: 'user', version: '0.1.16', commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', installPath: '/p' }];
  const same = describeUpgrade({ ...base, sessions: sessionsReply([{}]), claudePlugins: current }).lines.filter((line) => line.includes('claude plugin:'));
  assert.deepEqual(same, ["ok    claude plugin: bellwether@elecnix-plugins 0.1.16 (user scope, commit aaaaaaaaaaaa), the daemon's version"]);
  assert.equal(describeUpgrade({ ...base, sessions: sessionsReply([{}]) }).lines.filter((line) => line.includes('claude plugin:')).length, 0);
  assert.equal(describeUpgrade({ ...base, sessions: sessionsReply([{}]), claudePlugins: [] }).lines.filter((line) => line.includes('claude plugin:')).length, 0);
  const other = describeUpgrade({ ...base, sessions: sessionsReply([{}]), claudePlugins: [{ ...current[0]!, commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }] }).lines.filter((line) => line.includes('claude plugin:'));
  assert.deepEqual(other, ["info  claude plugin: bellwether@elecnix-plugins 0.1.16 (user scope, commit bbbbbbbbbbbb), the daemon's version on another build; a session it starts keeps the daemon until bellwether drain replaces it"]);
});
