// pest, a headless coding agent. One `rattle-agent serve` process holds every
// session in a state folder, so a pest child has no pane and herdr never hears
// of it. The spawn creates the session under an id Bellwether chooses, with
// the brief as its first prompt; the watcher reads its turns from pest's own
// status, woken by changes in the session's folder; a message goes in with
// `rattle-agent deliver`. The child gets parent_report from Bellwether's child
// server, which pest's MCP client starts while the session calls it.
// pest-store.ts holds the command-line code, and docs/pest.md the contract.
import { LOCAL_HOST } from '../machine.ts';
import { ensurePestServer, pestDeliver, pestStateDir, pestLast, pestNew, pestReceived, pestSessionFolder, pestSessionId, pestStatus, pestStop, writePestMcpConfig } from './pest-store.ts';
import { noTranscript } from './shared.ts';
import type { HarnessEntry } from './types.ts';
import { PEST } from './kinds.ts';

const PANELESS = 'a pest session runs on pest\'s own server and has no pane';

export const pest: HarnessEntry = {
  ...PEST,
  // `rattle-agent new --prompt-file` takes the brief file as the session's first prompt.
  brief: { where: 'prompts' },
  // pest reads the brief from its file, so no launch line carries it.
  launchArgs: () => [],
  chosenBy: 'flag',
  /**
   * pest's own configuration picks the provider and supplies its key, so a
   * route or a provider has nothing to carry. The session runs on this
   * machine only for now, and pest needs a working directory for it.
   */
  async preflight({ name, cwd, host, args }) {
    if (host !== LOCAL_HOST) throw new Error(`${name} was not started: a pest child runs on this machine only for now, because its server and its state folder are read where it runs. Omit machine.`);
    if (!cwd) throw new Error(`${name} was not started: a pest session needs cwd, the directory its tools work in.`);
    if (args.length) throw new Error(`${name} was not started: a pest child takes no extra arguments, because nothing launches it on a command line. Drop args.`);
  },
  session: {
    from: 'store',
    storePath: (hooks) => hooks.store ?? pestStateDir(),
    mint: (child) => pestSessionId(child.id),
    // The paneless spawn confirms the session itself, from `rattle-agent new`.
    async confirm({ session }) {
      if (!session) throw new Error('the spawn chose no pest session id');
      return session;
    },
  },
  adoption: { can: false, reason: 'a pest session has no pane to adopt, and only a spawn gives it a Bellwether server' },
  reports: {
    via: 'mcp-config',
    local: (child, { env }) => {
      if (!child.store) throw new Error('a pest child needs a state folder on its record');
      return { mcpConfigFile: writePestMcpConfig(child.id, pestSessionId(child.id), { ...env }), toolSource: { server: 'per-child', suppressed: [] } };
    },
    remoteRefusal: 'a pest child runs on this machine only for now, because its server and its state folder are read where it runs',
  },
  // The daemon runs `rattle-agent deliver`, and `rattle-agent received` is the receipt.
  inbox: {
    via: 'command',
    adopted: { adapter: 'server', why: () => 'cannot be adopted', reply: 'A pest session cannot be adopted.' },
  },
  conversation: {
    locate: noTranscript('pest'),
    pending: (child) => ({ note: `pest holds no answer from session ${child.session?.value ?? 'unknown'} yet.`, withScreen: false }),
  },
  // pest has no dialog Bellwether reads, and its own status numbers each turn.
  classify: { status: 'server', dialogs: { from: 'extension' }, activity: 'store' },
  runs: {
    where: 'server',
    adapter: 'on-demand',
    folder: pestSessionFolder,
    ensure: (child) => ensurePestServer(child),
    async start(input) {
      await pestNew(input);
      await ensurePestServer(input.child);
    },
    deliver: pestDeliver,
    received: pestReceived,
    status: pestStatus,
    last: pestLast,
    stop: pestStop,
  },
  movable: false,
  spawnNote: () => `It runs on pest's own server, not in a pane: ${PANELESS}, so agent_read reads its answers and agent_stop stops its session.`,
};
