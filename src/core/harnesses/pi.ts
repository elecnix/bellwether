// Pi. herdr reports its session as the path of its session file. A child
// loads the Bellwether extension of the package that spawned it with -e, and
// runs on a provider and model pair, which it inherits from its parent unless
// the caller names both.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { argValue } from '../args.ts';
import { LOCAL_HOST } from '../machine.ts';
import { piExtensionEntry, piExtensionForLine, piFallback, piSavedDefault, piSettingsLoad, piSourceIsBellwether, resolvePiExtension } from '../pi-extension.ts';
import { lastTranscriptModel, lastTurnError, locatePiSession, locatePiTranscript, piSessionModel, transcriptHandle } from '../transcript.ts';
import type { ModelPair } from '../types.ts';
import { modelFlag } from './shared.ts';
import type { ChannelForm, HarnessArguments, HarnessEntry } from './types.ts';
import { PI } from './kinds.ts';

/** How a pi extension entry reads in the user's list and on a record. */
const PI_CHANNEL_PREFIX = 'extension:';

/** The source a pi extension entry names, or undefined for an entry in another harness's form. */
function piEntrySource(entry: string): string | undefined {
  const value = entry.trim();
  return value.startsWith(PI_CHANNEL_PREFIX) ? value.slice(PI_CHANNEL_PREFIX.length).trim() : undefined;
}

/**
 * A pi extension source as pi itself would read it from the directory the
 * session runs in (docs/cli.md): an npm, git, builtin or other scheme source
 * stays as written, and a path becomes absolute, because the next launch may
 * run in another directory.
 */
function piSource(source: string, cwd: string | undefined): string {
  if (!source) throw new Error(`extension: names no extension. Write extension:<source>, such as extension:builtin:mcp or extension:/path/to/extension.ts.`);
  if (/^[a-z]+:/i.test(source)) return source;
  const expanded = source.replace(/^~(?=\/)/, os.homedir());
  if (path.isAbsolute(expanded)) return path.resolve(expanded);
  if (!cwd) throw new Error(`extension:${source} is a relative path, and pi reads it from the directory it runs in, which the next launch may change. Write the path in full, or as an npm:, git: or builtin: source.`);
  return path.resolve(cwd, expanded);
}

/**
 * How pi loads an extension beside Bellwether's own (issue #561): the `-e`
 * flag, which pi takes once per extension. Pi has no channel of its own and no
 * per-extension switch that a launch can turn off, so Bellwether says what it
 * cannot do here rather than approximating it.
 */
const piChannels: ChannelForm = {
  syntax: '`extension:<source>`, such as `extension:builtin:mcp` or `extension:npm:example-tools`',
  accepts: (entry) => piEntrySource(entry) !== undefined,
  canonical(entry, cwd) {
    const source = piEntrySource(entry);
    if (source === undefined) throw new Error(`${entry.trim()} is not a pi extension entry, which reads as extension:<source>.`);
    return `${PI_CHANNEL_PREFIX}${piSource(source, cwd)}`;
  },
  own: [],
  namesOwn: (entry) => {
    const source = piEntrySource(entry);
    return source !== undefined && piSourceIsBellwether(source);
  },
  secondCopy: 'a second copy registers the same tools twice, and pi exits when two extensions do',
  // A path is the one pi source this machine can check: an npm, git or builtin
  // source is resolved by pi itself at every start, and Bellwether does not
  // read pi's installed packages (issue #574).
  installed(entry, where) {
    const source = piEntrySource(entry);
    if (source === undefined || !path.isAbsolute(source)) return undefined;
    if (fs.existsSync(source)) return undefined;
    return `${entry} does not exist on machine ${where.machine}: pi would load ${source} there, and that file is not on its disk. Install the extension there, or drop the entry from add_channels.`;
  },
  loadedBySettings(entry, where) {
    const source = piEntrySource(entry);
    return source === undefined ? undefined : piSettingsLoad(source, where.cwd);
  },
  args: (entries) => entries.flatMap((entry) => {
    const source = piEntrySource(entry);
    return source === undefined ? [] : ['-e', source];
  }),
  // The entry the launch names comes off, but pi's own settings can list the
  // same extension for every session, and no launch flag switches one of those off.
  removalLimit: "An extension pi's own settings list, in `extensions` or in a package it installed, loads in every pi session whatever its launch line names, so neither this restart nor `bellwether channels remove` takes that one away. Run `pi remove <source>` there, which changes every session on this machine.",
};

/** pi's own arguments, which a restart may add or remove (issue #884). */
const piArguments: HarnessArguments = {
  values: ['--provider', '--model', '-e', '--extension', '--session', '--thinking', '--tools', '-t', '--exclude-tools', '-xt', '--system-prompt', '--append-system-prompt', '--mode', '--cwd', '--skill', '--prompt-template', '--theme', '--use-theme', '--tui-mode', '--models', '--name', '-n', '--api-key', '--session-id', '--session-dir', '--agent-dir', '--fork', '--export'],
  // pi 1.7.0 hands any --name=value to its extensions, so it exits on one of
  // its own flags in that form: `Unknown option: --thinking` (issue #933).
  readsEquals: false,
  repeats: ['--append-system-prompt', '--skill', '--prompt-template', '--theme'],
  resume: { '-e': 'apply', '--extension': 'apply' },
  owned: {
    '--provider': 'use provider',
    '--model': 'use model',
    '-e': 'use add_channels and remove_channels',
    '--extension': 'use add_channels and remove_channels',
    '--session': 'Bellwether names the session the harness reopens, and to start another session, use agent_spawn with resume',
  },
};

export const pi: HarnessEntry = {
  ...PI,
  // The brief arrives through the child's Bellwether extension as a message.
  brief: { where: 'prompts' },
  chosenBy: 'pair',
  launchArgs({ model, provider, extra = [], resume = [], origin, files, channels }) {
    return [
      // pi needs both flags. A flag the caller already put in its arguments is not repeated.
      ...(provider && argValue(extra, '--provider') === undefined ? ['--provider', provider] : []),
      ...modelFlag(model, extra),
      // A pi child loads the extension it is given, whatever the host's pi settings hold.
      ...(files.piExtension ? ['-e', files.piExtension] : []),
      // The extensions beyond Bellwether's own, from the user's list, the
      // session's own command line, or a restart that added one (issue #561).
      ...(channels?.length ? piChannels.args(channels) : []),
      // pi 1.6 asks `Trust project folder?` before `session_start` when the
      // folder, or one above it, holds `.agents/skills` or project pi settings,
      // and the extension connects only at `session_start`, so an unanswered
      // question is a child that never reaches its daemon (issue #508). `--approve`
      // trusts the folder for this process and saves no decision. The spawn is
      // the approval, so it goes on a child Bellwether started, and never on an
      // adopted one, whose session and pane are the person's.
      ...(origin === 'adopt' ? [] : ['--approve']),
      ...resume,
      ...extra,
    ];
  },
  // herdr learns the session from its pi extension, which `herdr integration install pi` writes.
  // Pi loads an extension per `-e`, which is the equivalent of a channel, and
  // it has no per-extension switch: a restart can name one, and cannot turn off
  // one that pi's own settings load (issue #561).
  channels: piChannels,
  arguments: piArguments,
  session: { from: 'herdr', kind: 'path', integration: 'pi' },
  adoption: {
    can: true,
    // Pi loads an extension at its start, from -e, and the extension of this
    // install answers for the pane in a session Bellwether did not start (issue #149).
    adapterArgs: () => ['-e', piExtensionForLine()],
  },
  reports: {
    via: 'extension',
    // Resolved before anything else is written, so a missing extension writes nothing.
    local: (_child, context) => ({ piExtension: resolvePiExtension((context.piExtension ?? piExtensionEntry)()) }),
    remote: 'piExtension',
  },
  // The child's extension hands a parent's message to pi.sendMessage. From
  // 0.1.8 on, it does so in any session, so an adopted one takes messages too.
  inbox: {
    via: 'pi-message',
    adopted: {
      adapter: 'extension',
      why: () => 'predates 0.1.8 and takes no message in a session Bellwether did not start',
      reply: 'Its Bellwether extension predates 0.1.8 and takes no message in a session Bellwether did not start, so agent_send types into its pane until pi starts again with 0.1.8 or later.',
    },
  },
  // A turn pi could not take ends its assistant message on `stopReason: error`
  // with an `errorMessage`, which is where a missing key shows up (#401).
  conversation: { locate: (session) => locatePiTranscript(session), foundTranscript: locatePiSession, modelOf: piSessionModel, turnError: lastTurnError, lastModel: lastTranscriptModel, signingHandle: transcriptHandle },
  resume: { args: (session) => ['--session', session.value], fromTranscript: (file) => ({ value: file, kind: 'path' }) },
  resumesOwnSession: true,
  classify: { status: 'herdr', dialogs: { from: 'extension' }, activity: 'events' },
  // pi 1.6 prints `Error: No API key found for <provider>.` for a provider it
  // has no key for, then waits at its prompt without taking the brief.
  startupFatal: /^\s*Error: \S/,
  // pi's own `app.exit` key, which quits it only when its editor is empty.
  quit: { keys: ['ctrl+d'] },
  // The daemon asks the session's Bellwether extension, which calls pi's
  // `ctx.compact()`, and proves it by the compaction entry pi writes to its
  // session file.
  compact: { via: 'adapter', boundary: /"type"\s*:\s*"compaction"/ },
  movable: true,
  // With no pair from the caller or the parent, the spawn passes pi's saved
  // default, so the child never lands on the first entry of enabledModels by accident (issue #189).
  savedPair: (cwd) => piSavedDefault(cwd),
  /**
   * Which provider account and model a pi child runs on, since the account is
   * what pays. With no pair passed and no session file yet, it names the
   * default pi's settings point to, where they set it, and that the pair is
   * unverified. On a route the launcher decides the pair, so the note says so
   * rather than naming a default the route never uses (issue #330).
   */
  modelNote(child) {
    const model = child.model;
    const on = (pair: ModelPair): string => `provider account ${pair.provider}, model ${pair.id}`;
    if (child.route) {
      const tier = child.route.tier ? ` on tier ${child.route.tier}` : '';
      // A pair read from the session file is the route's own answer, so it is named; nothing guessed is.
      if (model) return `${child.name} runs on ${on(model)}, the provider and model route ${child.route.name}${tier} gave it, read from its session file.`;
      return `${child.name} runs on route ${child.route.name}${tier}, and the launcher picks the provider and model there, so Bellwether names no pair it guessed. The child's session file records the pair once it starts, and agent_list shows it from then on.`;
    }
    if (model?.source === 'caller') return `${child.name} runs on ${on(model)}, as the spawn named.`;
    if (model?.source === 'parent') return `${child.name} runs on ${on(model)}, the same account and model as this session.`;
    if (model?.source === 'saved') {
      const where = model.setting ? `, defaultProvider and defaultModel in ${model.setting}` : '';
      const instead = model.over ? ` Without those flags pi would have started it on ${model.over}.` : '';
      return `This session did not say which provider and model it runs on, so Bellwether passed pi's saved default${where}: ${child.name} runs on ${on(model)}.${instead}`;
    }
    const head = 'This session did not say which provider and model it runs on, so Bellwether passed none.';
    if (model) return `${head} ${child.name} runs on ${on(model)}, pi's own default, read from its session file.`;
    const tail = 'This is unverified until pi writes its session file, and agent_list shows the pair pi chose once it does.';
    if ((child.host ?? LOCAL_HOST) !== LOCAL_HOST) return `${head} ${child.name} starts on pi's own default on machine ${child.host}, set in that machine's ~/.pi/agent/settings.json, which Bellwether cannot read from here. The pair is unverified, and its session file stays on that machine.`;
    const fallback = piFallback(child.cwd);
    const target = fallback.provider && fallback.id ? on({ provider: fallback.provider, id: fallback.id }) : undefined;
    return `${head} ${child.name} starts on pi's own default${target ? `, ${target}` : ''}: ${fallback.reason}. ${tail}`;
  },
};
