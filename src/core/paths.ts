import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

/**
 * A process that a test runner started resolved its Bellwether home to the
 * operator's own. The isolation preload gives each test file a home under a
 * temporary root, so this happens only when a file runs without it, as a bare
 * `node --test file.test.ts` does, or when a process a test started lost the
 * home it was given. A workflow test run that way once wrote a holder record
 * for its fake machine into the operator's registry, and the operator's daemon
 * then dialled that machine for days (issue #850).
 */
export class OperatorHomeInTest extends Error {
  readonly home: string;
  constructor(home: string) {
    super(
      `a process started by a test runner resolved its Bellwether home to ${home}, the operator's own, and Bellwether refuses to read or write it there. ` +
        'Run the test through npm run test:unit or npm run test:integration, or pass --import ./test/fixtures/isolation.ts to node, which gives each test file a home of its own.',
    );
    this.name = 'OperatorHomeInTest';
    this.home = home;
  }
}

/**
 * Whether a test runner started this process or one of its ancestors. node
 * --test sets NODE_TEST_CONTEXT in each file's process, and every process the
 * file starts inherits it. A run in one process keeps --test in its execArgv,
 * and a file run with plain node names a test file as its script.
 */
export function startedByTestRunner(env: NodeJS.ProcessEnv = process.env, execArgv: readonly string[] = process.execArgv, script: string | undefined = process.argv[1]): boolean {
  if (env['NODE_TEST_CONTEXT']) return true;
  if (execArgv.some((flag) => flag === '--test' || flag.startsWith('--test='))) return true;
  return script !== undefined && /\.test\.[cm]?[jt]s$/.test(script);
}

/** The operator's own Bellwether home, from the password database, which no HOME can move. */
function operatorHome(): string | undefined {
  try {
    return path.resolve(os.userInfo().homedir, '.bellwether');
  } catch {
    return undefined;
  }
}

/** Under a test runner, the home where tests may write nothing, read once. */
let refusedHome: string | undefined | null = null;

/** Every Bellwether file lives under one directory, overridable for tests. */
export function bellwetherHome(): string {
  const home = process.env['BELLWETHER_HOME'] ?? path.join(os.homedir(), '.bellwether');
  if (refusedHome === null) refusedHome = startedByTestRunner() ? operatorHome() : undefined;
  if (refusedHome !== undefined) {
    const resolved = path.resolve(home);
    if (resolved === refusedHome || resolved.startsWith(`${refusedHome}${path.sep}`)) throw new OperatorHomeInTest(resolved);
  }
  return home;
}

/** The file that names the backend a home runs, beside the state it keeps. */
export function storeSelectionPath(home = bellwetherHome()): string {
  return path.join(home, 'store.json');
}

export function parentsDir(home = bellwetherHome()): string {
  return path.join(home, 'parents');
}

export function outboxDir(home = bellwetherHome()): string {
  return path.join(home, 'outbox');
}

export function spoolDir(home = bellwetherHome()): string {
  return path.join(home, 'spool');
}

/** Each child's brief, kept off the command line. */
export function promptsDir(): string {
  return path.join(bellwetherHome(), 'prompts');
}

/**
 * The file that holds a child's brief number `n`. The spawn's brief, number 1,
 * keeps the name every release before numbering wrote, and each later one
 * gets its number, so no brief is written over.
 */
export function promptPath(childId: string, n = 1): string {
  return path.join(promptsDir(), n === 1 ? `${slug(childId)}.md` : `${slug(childId)}-${n}.md`);
}

/** Each Claude Code child's MCP configuration, passed with --mcp-config. */
export function mcpDir(): string {
  return path.join(bellwetherHome(), 'mcp');
}

export function mcpConfigPath(childId: string): string {
  return path.join(mcpDir(), `${slug(childId)}.json`);
}

/**
 * The one MCP configuration an adopted session starts with (issue #149). It
 * sits outside `mcp/`, whose files each belong to a child Bellwether started.
 */
export function adoptedMcpConfigPath(): string {
  return path.join(bellwetherHome(), 'adopted', 'claude-mcp.json');
}

/**
 * Each spawned Cline child's data directory, which Cline's sandbox mode uses
 * in place of ~/.cline/data: its session store and messages. It outlives the
 * child, so agent_read still answers once the child exits.
 */
export function clineDataDir(childId: string): string {
  return path.join(bellwetherHome(), 'cline', slug(childId));
}

/** Each Claude Code child's own settings, passed with --settings: its Notification hook, and a duplicate Bellwether plugin turned off. */
export function claudeSettingsDir(): string {
  return path.join(bellwetherHome(), 'claude-settings');
}

export function claudeSettingsPath(childId: string): string {
  return path.join(claudeSettingsDir(), `${slug(childId)}.json`);
}

/** One registry file per parent session, so a resumed parent reads the same file. */
export function parentId(harness: string, session: string): string {
  return `${harness}-${slug(session)}`;
}

export function registryPath(id: string, home = bellwetherHome()): string {
  return path.join(parentsDir(home), `${slug(id)}.json`);
}

/**
 * Where a parent's exited children wait for a resume by name: one file per
 * child, and an index that a lookup reads before any file (issue #447). The
 * directory sits under the parent's id, so it leaves with the parent record.
 */
export function exitedDir(parentId: string, home = bellwetherHome()): string {
  return path.join(parentsDir(home), slug(parentId), 'exited');
}

export function archivedChildPath(parentId: string, childId: string, home = bellwetherHome()): string {
  return path.join(exitedDir(parentId, home), `${slug(childId)}.json`);
}

export function exitedIndexPath(parentId: string, home = bellwetherHome()): string {
  return path.join(exitedDir(parentId, home), 'index.json');
}

export function outboxPath(id: string, home = bellwetherHome()): string {
  return path.join(outboxDir(home), `${slug(id)}.json`);
}

export function spoolPath(id: string, home = bellwetherHome()): string {
  return path.join(spoolDir(home), `${slug(id)}.jsonl`);
}

/** A herdr-safe handle: no separators, no spaces, nothing that needs quoting. */
export function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120) || 'unnamed';
}

/** What this machine's daemon holds for children whose parent runs on another machine. */
export function relayDir(home = bellwetherHome()): string {
  return path.join(home, 'relay');
}

/** The relay records, one file per child. */
export function relayChildrenDir(home = bellwetherHome()): string {
  return path.join(relayDir(home), 'children');
}

/** One record per child whose reports this daemon carries to another machine. */
export function relayChildPath(childId: string, home = bellwetherHome()): string {
  return path.join(relayChildrenDir(home), `${slug(childId)}.json`);
}

/** Reports waiting for a parent's daemon on another machine to collect them, one file each, named by receipt. */
export function relayOutboxDir(home = bellwetherHome()): string {
  return path.join(relayDir(home), 'outbox');
}

/**
 * What each parent's daemon last said about the children its registry holds
 * here, one file per parent, so a relay record whose parent dropped its child
 * can be told from one whose child still runs (issue #428).
 */
export function relayParentsDir(home = bellwetherHome()): string {
  return path.join(relayDir(home), 'parents');
}

export function relayParentPath(parentId: string, home = bellwetherHome()): string {
  return path.join(relayParentsDir(home), `${slug(parentId)}.json`);
}

export function relayOutboxPath(receipt: string, home = bellwetherHome()): string {
  return path.join(relayOutboxDir(home), `${slug(receipt)}.json`);
}

/**
 * Each child's grants on its own machine: one file per granted secret, named
 * after the shell variable it sets, holding the plaintext with mode 0600. This
 * directory is the only place a granted value is written down, and the child's
 * adapter removes the file at the grant's ceiling or when the grant is revoked.
 */
export function secretsDir(childId: string): string {
  return path.join(bellwetherHome(), 'secrets', slug(childId));
}

/** The file a grant's value is written to on the child's machine. */
export function secretFilePath(childId: string, name: string): string {
  return path.join(secretsDir(childId), name);
}

/** One peer book per address: who a freed session or a parent may reach, with the token of that pair. */
export function peersDir(home = bellwetherHome()): string {
  return path.join(home, 'peers');
}

export function peerBookPath(address: string, home = bellwetherHome()): string {
  return path.join(peersDir(home), `${slug(address)}.json`);
}

/**
 * The knowledge entries, one file per agent keyed by its harness and session.
 * They sit outside `parents/` because a parent's record and its archive both
 * go, and an entry has to outlive them (issue #501).
 */
export function knowledgeDir(home = bellwetherHome()): string {
  return path.join(home, 'knowledge');
}

/**
 * One entry, named by the SHA-256 of its key. The key holds a harness name and
 * a session id with a colon between them, which is not a name every filesystem
 * takes as one, and a digest reads the same everywhere.
 */
export function knowledgePath(key: string, home = bellwetherHome()): string {
  return path.join(knowledgeDir(home), `${crypto.createHash('sha256').update(key).digest('hex')}.json`);
}

/** One record per observer, mode 0600, holding the SHA-256 of its token and never the token. */
export function observersDir(home = bellwetherHome()): string {
  return path.join(home, 'observers');
}

export function observerPath(name: string, home = bellwetherHome()): string {
  // An observer name is already a name a file can carry, so it is the file's name.
  return path.join(observersDir(home), `${name}.json`);
}

/** Where the daemon records the last prune, for `doctor`. */
export function hygienePath(home = bellwetherHome()): string {
  return path.join(home, 'hygiene.json');
}

/** What a parent's daemon learnt about each remote host it connects to: the last drain, the last error. */
export function relayHostsPath(home = bellwetherHome()): string {
  return path.join(relayDir(home), 'hosts.json');
}

/** The full output of each remote command that failed, so an error can quote one line and point at the rest. */
export function remoteLogDir(): string {
  return path.join(bellwetherHome(), 'logs', 'ssh');
}

/**
 * Every scheduled job's file, one per job, under a directory only its owner
 * may list: a brief can carry repository names and a route points at a key
 * file (docs/design/scheduled-spawns.md).
 */
export function schedulesDir(home = bellwetherHome()): string {
  return path.join(home, 'schedules');
}

/** One job's record, mode 0600. */
export function schedulePath(id: string, home = bellwetherHome()): string {
  return path.join(schedulesDir(home), `${slug(id)}.json`);
}

/** Every watch's directory: its record, its inbox, the bodies it spilled, its plugin's state and log (docs/design/watch-plugins.md). */
export function watchesDir(home = bellwetherHome()): string {
  return path.join(home, 'watches');
}

/** Every workflow's directory: its record and its journal (docs/design/workflows.md). */
export function workflowsDir(home = bellwetherHome()): string {
  return path.join(home, 'workflows');
}

/** One workflow's directory, mode 0700. */
export function workflowDir(workflowId: string, home = bellwetherHome()): string {
  return path.join(workflowsDir(home), slug(workflowId));
}

/** The workflow's record, mode 0600. */
export function workflowRecordPath(workflowId: string, home = bellwetherHome()): string {
  return path.join(workflowDir(workflowId, home), 'workflow.json');
}

/** The pid file of the workflow's runner, so a daemon that starts after a crash ends the runner an earlier one left. */
export function workflowRunnerPidPath(workflowId: string, home = bellwetherHome()): string {
  return path.join(workflowDir(workflowId, home), 'runner.pid');
}

/** The workflow's journal: one appended line per dispatch, spawn and settle. */
export function workflowJournalPath(workflowId: string, home = bellwetherHome()): string {
  return path.join(workflowDir(workflowId, home), 'journal.jsonl');
}

/** One watch's directory, mode 0700. */
export function watchDir(watchId: string, home = bellwetherHome()): string {
  return path.join(watchesDir(home), slug(watchId));
}

/** The watch's record, mode 0600. */
export function watchRecordPath(watchId: string, home = bellwetherHome()): string {
  return path.join(watchDir(watchId, home), 'watch.json');
}

/** The watch's inbox: one line per commit, each event with the cursor it carries. */
export function watchInboxPath(watchId: string, home = bellwetherHome()): string {
  return path.join(watchDir(watchId, home), 'inbox.jsonl');
}

/** The directory the plugin keeps its own files in, which `init` hands it as `stateDir`. */
export function watchStateDir(watchId: string, home = bellwetherHome()): string {
  return path.join(watchDir(watchId, home), 'state');
}

/** Where a body over the inline limit goes, one file per event, mode 0600. */
export function watchBodiesDir(watchId: string, home = bellwetherHome()): string {
  return path.join(watchDir(watchId, home), 'bodies');
}

/** The plugin's standard error, capped, with every secret value replaced by its name. */
export function watchStderrPath(watchId: string, home = bellwetherHome()): string {
  return path.join(watchDir(watchId, home), 'stderr.log');
}

/** The pid, start time and command of the plugin process, so a daemon after a crash ends a leftover. */
export function watchPidPath(watchId: string, home = bellwetherHome()): string {
  return path.join(watchDir(watchId, home), 'plugin.pid');
}

/** Each attached plugin's grant, mode 0600, keeping the SHA-256 of its token and never the token. */
export function attachedPluginsDir(home = bellwetherHome()): string {
  return path.join(home, 'plugins', 'attached');
}

export function attachedPluginPath(name: string, home = bellwetherHome()): string {
  return path.join(attachedPluginsDir(home), `${slug(name)}.json`);
}

/** The keys of resume requests this machine answered, one file per key, named by its digest. */
export function resumeKeysDir(home = bellwetherHome()): string {
  return path.join(home, 'resume-keys');
}

export function resumeKeyPath(key: string, home = bellwetherHome()): string {
  return path.join(resumeKeysDir(home), `${crypto.createHash('sha256').update(key).digest('hex')}.json`);
}
