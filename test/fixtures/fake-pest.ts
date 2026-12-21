// A stand-in for the `pest` program, written as a script under the case's
// temporary root, which speaks the command line Bellwether's pest entry calls
// (docs/pest.md): new, deliver, received, status, last, stop and serve. A
// session is a folder under <state>/sessions/<id>/ holding `meta` (JSON),
// `journal` and `inbox/`. No model runs: the case plays the model's part with
// `pestWorks` and `pestAnswers`, which write the folder as pest's server would.
import fs from 'node:fs';
import path from 'node:path';

const SCRIPT = String.raw`#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const [command, ...rest] = process.argv.slice(2);
const flags = {};
const positional = [];
for (let i = 0; i < rest.length; i++) {
  const arg = rest[i];
  if (arg.startsWith('--')) { flags[arg.slice(2)] = rest[i + 1]; i++; } else positional.push(arg);
}
const state = flags.state || process.env.PEST_STATE;
if (!state) { process.stderr.write('pest: no state folder\n'); process.exit(2); }
fs.mkdirSync(path.join(state, 'sessions'), { recursive: true });
fs.appendFileSync(path.join(state, 'calls.log'), JSON.stringify([command, ...rest]) + '\n');
const dir = (id) => path.join(state, 'sessions', id);
const read = (id) => JSON.parse(fs.readFileSync(path.join(dir(id), 'meta'), 'utf8'));
const write = (id, meta) => fs.writeFileSync(path.join(dir(id), 'meta'), JSON.stringify(meta));
const exists = (id) => fs.existsSync(path.join(dir(id), 'meta'));
const served = () => {
  try { process.kill(Number(fs.readFileSync(path.join(state, 'serve.pid'), 'utf8')), 0); return true; } catch { return false; }
};
const missing = (id) => { process.stderr.write('pest: no agent has the id or name ' + id + '\n'); process.exit(2); };
if (command === 'new') {
  const id = flags.id;
  if (!exists(id)) {
    fs.mkdirSync(path.join(dir(id), 'inbox'), { recursive: true });
    const prompt = fs.readFileSync(flags['prompt-file'], 'utf8');
    write(id, { id, name: flags.name, cwd: flags.cwd, model: flags.model || 'example-default', mcp: flags['mcp-config'] || null, prompt, state: 'idle', turn: 0, failed: null, answer: null, activity: Date.now() });
    fs.writeFileSync(path.join(dir(id), 'journal'), 'prompt\n');
  }
  process.stdout.write(id + '\n');
} else if (command === 'deliver') {
  const id = positional[0];
  if (!exists(id)) missing(id);
  if (read(id).state === 'stopped') { process.stderr.write('pest: ' + id + ' is stopped\n'); process.exit(2); }
  const text = fs.readFileSync(0, 'utf8');
  const name = 'd-' + flags.id;
  fs.writeFileSync(path.join(dir(id), 'inbox', name), JSON.stringify({ from: flags.from, text }));
  process.stdout.write(name + '\n');
} else if (command === 'received') {
  const [id, name] = positional;
  if (!exists(id)) missing(id);
  const journal = fs.readFileSync(path.join(dir(id), 'journal'), 'utf8');
  if (journal.split('\n').includes('received ' + name)) { process.stdout.write('received\n'); process.exit(0); }
  process.stdout.write('waiting\n');
  process.exit(1);
} else if (command === 'status') {
  const ids = positional.length ? positional : fs.readdirSync(path.join(state, 'sessions'));
  for (const id of ids) {
    if (!exists(id)) missing(id);
    const meta = read(id);
    const inbox = fs.readdirSync(path.join(dir(id), 'inbox')).length;
    process.stdout.write(JSON.stringify({ id, name: meta.name, parent: null, cwd: meta.cwd, model: meta.model, served: served(), state: meta.state, doing: '', turn: meta.turn, inbox, failed: meta.failed, activity: meta.activity }) + '\n');
  }
} else if (command === 'last') {
  const id = positional[0];
  if (!exists(id)) missing(id);
  const meta = read(id);
  if (meta.failed) { process.stderr.write(meta.failed + '\n'); process.exit(1); }
  if (!meta.answer) { process.stderr.write('pest: no answer yet\n'); process.exit(1); }
  process.stdout.write(meta.answer + '\n');
} else if (command === 'stop') {
  const id = positional[0];
  if (!exists(id)) missing(id);
  const meta = read(id);
  meta.state = 'stopped';
  meta.activity = Date.now();
  write(id, meta);
  fs.appendFileSync(path.join(dir(id), 'journal'), 'stopped\n');
} else if (command === 'serve') {
  if (served()) { process.stderr.write('pest: another server holds ' + state + '\n'); process.exit(1); }
  fs.writeFileSync(path.join(state, 'serve.pid'), String(process.pid));
  const end = () => { try { fs.rmSync(path.join(state, 'serve.pid')); } catch {} process.exit(0); };
  process.on('SIGTERM', end);
  process.on('SIGINT', end);
  // The case's root goes before its own hooks run, and the pid file with it, so the server ends when the file does.
  setInterval(() => { if (!fs.existsSync(path.join(state, 'serve.pid'))) process.exit(0); }, 100);
} else {
  process.stderr.write('pest: unknown command ' + command + '\n');
  process.exit(2);
}
`;

export interface FakePest {
  /** The script, which BELLWETHER_PEST_BINARY names. */
  binary: string;
  /** The state folder the case's children use. */
  state: string;
  /** Every call the script took, as its argv after the program. */
  calls(): string[][];
  /** The session's meta file, as the script keeps it. */
  meta(session: string): Record<string, unknown>;
  /** Stop the server a case's spawn started. */
  stopServer(): void;
}

/** Write the script under `root` and point Bellwether at it for the length of the case. */
export function fakePest(t: { after: (fn: () => void) => void }, root: string): FakePest {
  const bin = path.join(root, 'fake-pest-bin');
  fs.mkdirSync(bin, { recursive: true });
  const binary = path.join(bin, 'pest');
  fs.writeFileSync(binary, SCRIPT, { mode: 0o755 });
  const state = path.join(root, 'fake-pest-state');
  const before = { binary: process.env['BELLWETHER_PEST_BINARY'], state: process.env['PEST_STATE'] };
  process.env['BELLWETHER_PEST_BINARY'] = binary;
  process.env['PEST_STATE'] = state;
  const stopServer = (): void => {
    try {
      process.kill(Number(fs.readFileSync(path.join(state, 'serve.pid'), 'utf8')), 'SIGTERM');
    } catch {
      // No server runs.
    }
  };
  t.after(() => {
    stopServer();
    for (const [name, value] of [['BELLWETHER_PEST_BINARY', before.binary], ['PEST_STATE', before.state]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  return {
    binary,
    state,
    calls: () => {
      try {
        return fs.readFileSync(path.join(state, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
      } catch {
        return [];
      }
    },
    meta: (session) => JSON.parse(fs.readFileSync(path.join(state, 'sessions', session, 'meta'), 'utf8')) as Record<string, unknown>,
    stopServer,
  };
}

function metaFile(pest: FakePest, session: string): string {
  return path.join(pest.state, 'sessions', session, 'meta');
}

/** The model's part: the session takes every message in its inbox into its journal and starts a turn. */
export function pestWorks(pest: FakePest, session: string): void {
  const dir = path.join(pest.state, 'sessions', session);
  const taken = fs.readdirSync(path.join(dir, 'inbox'));
  for (const name of taken) {
    fs.appendFileSync(path.join(dir, 'journal'), `received ${name}\n`);
    fs.rmSync(path.join(dir, 'inbox', name));
  }
  const meta = pest.meta(session);
  fs.writeFileSync(metaFile(pest, session), JSON.stringify({ ...meta, state: 'working', turn: Number(meta['turn']) + 1, activity: Date.now() }));
}

/** The model's part: the turn under way ends with this answer, or fails with `failed`. */
export function pestAnswers(pest: FakePest, session: string, answer: string, failed?: string): void {
  const meta = pest.meta(session);
  fs.writeFileSync(metaFile(pest, session), JSON.stringify({ ...meta, state: 'idle', answer, failed: failed ?? null, activity: Date.now() }));
  fs.appendFileSync(path.join(pest.state, 'sessions', session, 'journal'), `answer ${meta['turn']}\n`);
}
