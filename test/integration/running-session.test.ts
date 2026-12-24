// Tier 2: no start opens a second copy of a session that still runs outside
// herdr's panes (issue #1023), and the child's record decides for a session
// that is on it (issue #1028). A real daemon serves the hellos and every
// start, the harnesses are real processes, and herdr refuses each new tab, so
// a start that goes ahead shows as a tab it asked for.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { daemonLogPath } from '../../src/core/daemon-record.ts';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { newKnowledgeEntry } from '../../src/core/knowledge.ts';
import { localMachineId } from '../../src/core/machine-identity.ts';
import { RELAY_SCHEMA, saveRelayRecord } from '../../src/core/relay-records.ts';
import type { JobRecord } from '../../src/core/schedule-types.ts';
import { hostName } from '../../src/core/spawn.ts';
import { store } from '../../src/core/store/index.ts';
import type { ParentRecord } from '../../src/core/types.ts';
import { scheduleDeps } from '../../src/daemon/schedule-act.ts';
import { emptyParent, mutateParent, readParent, saveParent, updateChild } from '../../src/core/registry.ts';
import { processStartTime } from '../../src/core/process-start.ts';
import { CHILD, CHILD_ID, CLEARED, OUTSIDE, PARENT, childEnds, childNow, ends, idOf, places, processFile, resumedByHand, room, type ProcessInfoAnswer, type Places, type Room } from '../fixtures/session-room.ts';
import { until } from '../fixtures/until.ts';

type Start = (space: Room, session: string) => Promise<string>;

/** Each way a person or an agent starts a session by its id. */
const STARTS: Readonly<Record<string, Start>> = {
  'bellwether resume': (space, session) => space.resume(session),
  'a start from the inbox': (space, session) => space.inbox(`session:${idOf(session)}`),
  agent_restart: (space, session) => space.tool('agent_restart', { target: idOf(session) }),
  'agent_spawn with resume': (space, session) => space.tool('agent_spawn', { resume: session, kind: 'claude', name: 'again', cwd: space.root }),
};

/** The session outside herdr says hello, so it has a record, and the given evidence of its process stays. */
const RUNNING: Readonly<Record<string, (space: Room, at: Places) => Promise<unknown>>> = {
  'connected to the daemon': (space, at) => space.say(OUTSIDE, at.outside),
  "named by Claude Code's own process file": async (space, at) => {
    await (await space.say(OUTSIDE, undefined)).close();
    processFile(at.outside, OUTSIDE, { procStart: processStartTime(at.outside) as string, startedAt: Date.now() });
  },
};

const STILL_RUNS = /still runs/;
const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');

for (const [how, start] of Object.entries(STARTS)) {
  for (const [evidence, runs] of Object.entries(RUNNING)) {
    test(`${how} refuses a session that runs outside herdr, ${evidence}, and starts it once that process has ended`, async (t) => {
      const at = await places(t);
      const space = await room(t, at.shell);
      await runs(space, at);
      space.transcript(OUTSIDE);
      const answer = await start(space, OUTSIDE);
      assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
      assert.match(answer, STILL_RUNS);
      assert.match(answer, new RegExp(`process ${at.outside}\\b`));
      // The refusal says a new start is possible once it has ended: it goes ahead, with the file and the connection left behind.
      await ends(at.outside);
      const after = await start(space, OUTSIDE);
      assert.equal(space.opened.length, 1, `it asked herdr for no tab, and answered: ${after}`);
    });
  }
}

test('no start opens a second copy of the session a child ran before a /clear in its pane, resumed by hand outside that pane', async (t) => {
  for (const [how, start] of Object.entries(STARTS)) {
    await t.test(how, async (t) => {
      const at = await places(t);
      const space = await room(t, at.shell);
      await resumedByHand(space, at);
      space.transcript(CHILD.session);
      const answer = await start(space, how === 'agent_spawn with resume' ? CHILD_ID : CHILD.session);
      assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
      assert.match(answer, STILL_RUNS);
      assert.equal(childNow().exitedAt, undefined, 'the refusal marked the running child as ended');
    });
  }
});

test('an exited child does not come back on a session that still runs outside its pane', async (t) => {
  const ways: Readonly<Record<string, (space: Room) => Promise<string>>> = {
    'agent_spawn with resume': (space) => space.tool('agent_spawn', { resume: CHILD_ID }),
    'a start from the inbox, by its child id': (space) => space.inbox(`child:${CHILD_ID}`),
    'a start from the inbox, by its session': (space) => space.inbox(`session:${idOf(CHILD.session)}`),
    agent_restart: (space) => space.tool('agent_restart', { target: CHILD_ID }),
  };
  for (const [how, start] of Object.entries(ways)) {
    await t.test(how, async (t) => {
      const at = await places(t);
      const space = await room(t, at.shell);
      await resumedByHand(space, at);
      space.transcript(CHILD.session);
      childEnds(space);
      const before = childNow().exitedAt;
      const answer = await start(space);
      assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
      assert.match(answer, new RegExp(`still runs.*process ${at.outside}\\b`));
      assert.equal(childNow().exitedAt, before);
    });
  }
});

test('the inbox finds one agent for the session a child ran before a /clear, once the session resumed by hand has ended', async (t) => {
  const setUp = async (t: test.TestContext): Promise<Room> => {
    const at = await places(t);
    const space = await room(t, at.shell);
    const byHand = await resumedByHand(space, at);
    space.transcript(CHILD.session);
    await byHand.close();
    await ends(at.outside);
    await until('the session to leave', () => Boolean(readParent(idOf(CHILD.session))?.disconnectedAt));
    return space;
  };
  await t.test('a running child refuses, and the text claims nothing about the session', async (t) => {
    const space = await setUp(t);
    const answer = await space.inbox(`session:${idOf(CHILD.session)}`);
    assert.match(answer, /already live: orchestrator \(child c49dc49dc49dc49d\) still runs in pane w1:p1, and its record still names session sess-child-live1/);
    assert.match(answer, /That says nothing of whether session sess-child-live1 runs/);
    assert.deepEqual(space.opened, []);
  });
  await t.test('an exited child comes back under its child id', async (t) => {
    const space = await setUp(t);
    childEnds(space);
    const answer = await space.inbox(`session:${idOf(CHILD.session)}`);
    assert.equal(space.opened.length, 1, answer);
    assert.match(space.opened[0] as string, new RegExp(`"BELLWETHER_CHILD":"${CHILD_ID}"`));
  });
  await t.test('bellwether resume starts the session by its own record once the child has ended, as before', async (t) => {
    const space = await setUp(t);
    childEnds(space);
    const answer = await space.resume(CHILD.session);
    assert.equal(space.opened.length, 1, answer);
    assert.doesNotMatch(space.opened[0] as string, /"BELLWETHER_CHILD"/);
  });
  await t.test('bellwether resume leaves the session to the running child whose record names it', async (t) => {
    const space = await setUp(t);
    const answer = await space.resume(CHILD.session);
    assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
    assert.match(answer, /the record of orchestrator \(child c49dc49dc49dc49d\) still names session/);
    assert.doesNotMatch(answer, /session \S+ (still|already) runs/);
  });
});

test('bellwether resume on the session of an adopted child, which has a record of its own', async (t) => {
  const adopted = async (t: test.TestContext): Promise<Room> => {
    const at = await places(t);
    const space = await room(t, at.shell);
    updateChild(idOf(PARENT.session), CHILD_ID, (entry) => void Object.assign(entry, { origin: 'adopt' }));
    await (await space.say(CHILD.session, undefined)).close();
    await until('the session to leave', () => Boolean(readParent(idOf(CHILD.session))?.disconnectedAt));
    space.transcript(CHILD.session);
    return space;
  };
  await t.test('it refuses while the child runs, and points to the parent', async (t) => {
    const space = await adopted(t);
    const answer = await space.resume(CHILD.session);
    assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
    assert.match(answer, new RegExp(`Its parent, session ${idOf(PARENT.session)}`));
  });
  await t.test('it refuses once the child has ended while a program herdr names no session for still runs in its pane', async (t) => {
    const space = await adopted(t);
    childEnds(space);
    space.foreground(900_123);
    const answer = await space.resume(CHILD.session);
    assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
    assert.match(answer, /\(process 900123\) runs in pane w1:p1, where session sess-child-live1 last ran/);
  });
  await t.test('it starts the session by its own record once the child has ended, as before', async (t) => {
    const space = await adopted(t);
    childEnds(space);
    const answer = await space.resume(CHILD.session);
    assert.equal(space.opened.length, 1, answer);
  });
});

test('a root whose session a running child has, while the harness waits at a question and herdr names no session', async (t) => {
  const consulted = async (t: test.TestContext): Promise<Room> => {
    const at = await places(t);
    const space = await room(t, at.shell);
    await (await space.say(CHILD.session, undefined)).close();
    await until('the session to leave', () => Boolean(readParent(idOf(CHILD.session))?.disconnectedAt));
    space.shows(undefined);
    space.transcript(CHILD.session);
    return space;
  };
  const asks: Readonly<Record<string, (space: Room) => Promise<string>>> = {
    'bellwether resume': (space) => space.resume(CHILD.session),
    'a start from the inbox': (space) => space.inbox(`session:${idOf(CHILD.session)}`),
  };
  for (const [how, ask] of Object.entries(asks)) {
    await t.test(`${how} refuses, by the child's record`, async (t) => {
      const space = await consulted(t);
      const answer = await ask(space);
      assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
      assert.match(answer, /orchestrator \(child c49dc49dc49dc49d\).* still names session/);
    });
  }
});

test('a session that has ended starts, whatever it left behind', async (t) => {
  const left: Readonly<Record<string, (space: Room, at: Places) => Promise<unknown>>> = {
    'a process file whose process is gone': async (_space, at) => {
      processFile(at.outside, OUTSIDE, { procStart: processStartTime(at.outside) as string, startedAt: Date.now() });
      await ends(at.outside);
    },
    'a process file whose pid another process has now': async (_space, at) => processFile(at.outside, OUTSIDE, { procStart: '1', startedAt: Date.now() - 86_400_000 }),
    'a process file with no process start, whose pid went to a later process': async (_space, at) => processFile(at.outside, OUTSIDE, { startedAt: Date.now() - 86_400_000 }),
    'a connection whose harness is gone': async (space, at) => {
      await space.say(OUTSIDE, at.outside);
      await ends(at.outside);
    },
    'a connection that still names the session its harness has left for another one': async (space, at) => {
      await space.say(OUTSIDE, at.outside);
      processFile(at.outside, CLEARED, { procStart: processStartTime(at.outside) as string, startedAt: Date.now() });
    },
    'a connection that names no harness process': (space) => space.say(OUTSIDE, undefined),
  };
  for (const [what, leaves] of Object.entries(left)) {
    await t.test(what, async (t) => {
      const at = await places(t);
      const space = await room(t, at.shell);
      await (await space.say(OUTSIDE, undefined)).close();
      await leaves(space, at);
      space.transcript(OUTSIDE);
      const answer = await space.resume(OUTSIDE);
      assert.equal(space.opened.length, 1, answer);
    });
  }
});

test('a file an earlier process left does not hide a connected session that runs under the same pid', async (t) => {
  const at = await places(t);
  const space = await room(t, at.shell);
  await space.say(OUTSIDE, at.outside);
  processFile(at.outside, CLEARED, { procStart: '1', startedAt: Date.now() - 86_400_000 });
  space.transcript(OUTSIDE);
  const answer = await space.resume(OUTSIDE);
  assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
  assert.match(answer, new RegExp(`still runs.*process ${at.outside}\\b`));
});

test('a process file caught half written still shows the session', async (t) => {
  const at = await places(t);
  const space = await room(t, at.shell);
  await (await space.say(OUTSIDE, undefined)).close();
  processFile(at.outside, OUTSIDE, { procStart: processStartTime(at.outside) as string, startedAt: Date.now() });
  space.transcript(OUTSIDE);
  const read = fs.readFileSync;
  let halves = 0;
  t.mock.method(fs, 'readFileSync', ((...args: Parameters<typeof read>) => {
    const text = read(...args);
    if (halves || !String(args[0]).endsWith(`${path.sep}${at.outside}.json`)) return text;
    halves += 1;
    return text.slice(0, 12);
  }) as typeof read);
  const answer = await space.resume(OUTSIDE);
  assert.equal(halves, 1, 'the start read the file while half of it was there');
  assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
  assert.match(answer, new RegExp(`still runs.*process ${at.outside}\\b`));
});

/** Shows only half of a process file while `half`, which hears each read of it, answers true. */
function halfFile(t: test.TestContext, pid: number, half: () => boolean): void {
  processFile(pid, OUTSIDE, { procStart: processStartTime(pid) as string, startedAt: Date.now() });
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', ((...args: Parameters<typeof read>) => {
    const text = read(...args);
    return String(args[0]).endsWith(`${path.sep}${pid}.json`) && half() ? text.slice(0, 12) : text;
  }) as typeof read);
}

test('the daemon answers another agent while a process file that does not parse waits for its next read', async (t) => {
  const at = await places(t);
  const space = await room(t, at.shell);
  await (await space.say(OUTSIDE, undefined)).close();
  space.transcript(OUTSIDE);
  const another = await space.say('sess-another-agent', undefined);
  const order: string[] = [];
  let answered: Promise<void> | undefined;
  // The file stays broken until the other agent has its answer, and so does
  // the wait for the next read, so no time limit decides this case.
  const wait = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((run: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== 5 || !answered) return wait(run, ms, ...rest);
    void answered.then(run);
    return undefined;
  }) as typeof wait);
  halfFile(t, at.outside, () => {
    order.push('read');
    answered ??= another.tool('agent_list', {}).then(() => void order.push('answer'));
    return !order.includes('answer');
  });
  const answer = await space.resume(OUTSIDE);
  await answered;
  assert.deepEqual(order.slice(0, 3), ['read', 'answer', 'read'], 'the other agent had its answer before the next read');
  assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
});

test('the daemon log names each read of a process file that does not parse once, and a session found elsewhere waits for none', async (t) => {
  const at = await places(t);
  const space = await room(t, at.shell);
  await space.sayChild(at.harness);
  space.transcript(CHILD.session);
  childEnds(space, new Date());
  let reads = 0;
  halfFile(t, at.outside, () => {
    reads += 1;
    if (reads === 3) process.kill(at.harness, 'SIGKILL');
    return true;
  });
  const answer = await space.tool('agent_spawn', { resume: CHILD_ID });
  assert.equal(space.opened.length, 1, answer);
  const lines = fs.readFileSync(daemonLogPath(), 'utf8').split('\n').filter((line) => line.includes('did not parse'));
  assert.deepEqual(lines.map((line) => /\/(\d+)\.json, read (\d) of 4, (\d+) bytes$/.exec(line)?.slice(1)), ['1', '2', '3', '4'].map((read) => [String(at.outside), read, '12']));
  assert.ok(reads > 4, `the polls read the file ${reads} times`);
  assert.doesNotMatch(lines.join('\n'), /sessionId/);
});

test('a child that ended a moment ago comes back once its harness has left, 7 s later', async (t) => {
  const at = await places(t);
  const space = await room(t, at.shell);
  await space.sayChild(at.harness);
  space.transcript(CHILD.session);
  childEnds(space, new Date());
  setTimeout(() => process.kill(at.harness, 'SIGKILL'), 7_000);
  const answer = await space.tool('agent_spawn', { resume: CHILD_ID });
  assert.equal(space.opened.length, 1, answer);
  assert.throws(() => process.kill(at.harness, 0), 'its old harness had left before Bellwether asked for a tab');
});

test('a start that waited for the old harness to leave sees a copy herdr came to name meanwhile', async (t) => {
  const meanwhile = (space: Room, at: Places, session: string, pid: number): void => {
    setTimeout(() => space.stranger('w1:p9', session, at.shell), 1_000);
    setTimeout(() => process.kill(pid, 'SIGKILL'), 2_000);
  };
  await t.test('a child by its id', async (t) => {
    const at = await places(t);
    const space = await room(t, at.shell);
    await space.sayChild(at.harness);
    space.transcript(CHILD.session);
    childEnds(space, new Date());
    meanwhile(space, at, CHILD.session, at.harness);
    const answer = await space.tool('agent_spawn', { resume: CHILD_ID });
    assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
    assert.match(answer, /w1:p9/);
  });
  await t.test('a root session after a failed start', async (t) => {
    const at = await places(t);
    const space = await room(t, at.shell);
    await space.say(OUTSIDE, at.outside);
    space.transcript(OUTSIDE);
    mutateParent(idOf(OUTSIDE), (record) => void (record.restartFailed = { at: new Date().toISOString(), oldPane: '', session: OUTSIDE, error: 'an example failure', reopen: 'an example command' }));
    meanwhile(space, at, OUTSIDE, at.outside);
    const answer = await space.resume(OUTSIDE);
    assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
    assert.match(answer, /w1:p9/);
  });
});

test('a restart replaces the harness in its own pane as before', async (t) => {
  const quit = 'agent.send_keys';
  await t.test('when that harness is the only copy', async (t) => {
    const at = await places(t);
    const space = await room(t, at.shell);
    await space.sayChild(at.harness);
    const answer = await space.tool('agent_restart', { target: CHILD_ID });
    assert.ok(space.asked.includes(quit) || space.opened.length, answer);
  });
  await t.test('when another copy runs outside the pane, which issue #857 is about', async (t) => {
    const at = await places(t);
    const space = await room(t, at.shell);
    await space.sayChild(at.harness);
    processFile(at.outside, CHILD.session, { procStart: processStartTime(at.outside) as string, startedAt: Date.now() });
    const answer = await space.tool('agent_restart', { target: CHILD_ID });
    assert.ok(space.asked.includes(quit) || space.opened.length, answer);
  });
});

test('a restart refuses when herdr does not say which processes run in the pane, and the session runs somewhere', async (t) => {
  const answers: Readonly<Record<string, ProcessInfoAnswer>> = { 'herdr answers with an error': 'error', 'an older herdr has no such method': 'unknown method', 'its answer names no shell': 'no shell', 'herdr stays silent': 'silent' };
  for (const [how, processInfo] of Object.entries(answers)) {
    await t.test(how, async (t) => {
      const at = await places(t);
      const space = await room(t, at.shell);
      await resumedByHand(space, at);
      space.transcript(CHILD.session);
      space.herdr.processInfo = processInfo;
      // Not the session: the watcher follows the pane's own as soon as the parent connects.
      const run = (): unknown[] => (readParent(idOf(PARENT.session))?.children ?? []).map(({ paneId, exitedAt, restartFailed, closing }) => ({ paneId, exitedAt, restartFailed, closing }));
      const before = run();
      const answer = await space.tool('agent_restart', { target: CHILD_ID });
      assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
      assert.match(answer, /herdr did not say which processes run in pane w1:p1/);
      assert.deepEqual(run(), before);
    });
  }
});

/** A knowledge entry for the session outside herdr, and a Claude Code this machine can start. */
function consultable(t: test.TestContext, space: Room, transcript?: string): string {
  const bin = path.join(space.root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "2.1.357 (Claude Code)"\n', { mode: 0o755 });
  const saved = process.env['BELLWETHER_HARNESS_DIRS'];
  process.env['BELLWETHER_HARNESS_DIRS'] = bin;
  t.after(() => {
    if (saved === undefined) delete process.env['BELLWETHER_HARNESS_DIRS'];
    else process.env['BELLWETHER_HARNESS_DIRS'] = saved;
  });
  const at = new Date().toISOString();
  const entry = store().putKnowledge({
    ...newKnowledgeEntry({ kind: 'claude', session: OUTSIDE, host: hostName(), machineId: localMachineId(), cwd: space.root }),
    ...(transcript ? { transcript: { path: transcript, checkedAt: at, present: true } } : {}),
    description: { workedOn: 'a parser', canAnswer: 'why it backtracks', wouldReread: 'its grammar', doNotResume: 'for a release', text: 'a parser. why it backtracks. its grammar. for a release.', writtenAt: at, writtenBy: 'agent' },
  });
  return entry.key;
}

const OTHER_WAYS: Readonly<Record<string, (t: test.TestContext, space: Room, at: Places) => Promise<string>>> = {
  'a consultation': async (t, space) => space.tool('agent_spawn', { resume: consultable(t, space), name: 'asked', prompt: 'Why does it backtrack?' }),
  'bellwether knowledge consult': async (t, space) => space.consult(consultable(t, space, path.join(process.env['CLAUDE_CONFIG_DIR'] as string, 'projects', space.root.replace(/[^A-Za-z0-9]/g, '-'), `${OUTSIDE}.jsonl`))),
  'a consultation for a session on another machine': async (t, space) =>
    space.relay({ type: 'relay-knowledge-resume', id: 'r1', parentId: 'pi-far-parent', childId: 'c77dc77dc77dc77d', key: consultable(t, space), name: 'asked', caller: { address: 'pi-far-parent', name: 'far', host: 'far-box' }, depth: 1 }),
  'a restart for a parent on another machine': async (_t, space) => {
    saveRelayRecord({ schema: RELAY_SCHEMA, childId: 'c77dc77dc77dc77d', name: 'worker', kind: 'claude', parentId: 'pi-far-parent', cwd: space.root, registeredAt: new Date().toISOString(), session: OUTSIDE });
    return space.relay({ type: 'relay-restart', id: 'r1', parentId: 'pi-far-parent', childId: 'c77dc77dc77dc77d', child: { name: 'worker', kind: 'claude', harness: 'claude-code', paneId: '', cwd: space.root, depth: 1, session: { kind: 'id', value: OUTSIDE } } });
  },
  'a scheduled job that resumes its session': async (_t, space, at) => {
    const client = new HerdrClient({ socketPath: process.env['HERDR_SOCKET_PATH'] as string });
    const deps = scheduleDeps({ store: store(), log: () => {}, now: () => Date.now(), clientFor: async () => client, herdrAt: () => client, liveness: () => ({ connected: [], watched: [] }), connections: () => [{ harness: 'claude-code', session: OUTSIDE, pid: at.outside, start: processStartTime(at.outside) ?? '', seenAt: Date.now(), cwd: space.root }] });
    const job = { name: 'hourly', cron: '0 * * * *', brief: 'Look.', spawn: {} } as unknown as JobRecord;
    const owner = readParent(idOf(PARENT.session)) as ParentRecord;
    return deps.spawn({ job, owner, tick: Date.now(), name: 'again', resume: { harness: 'claude-code', kind: 'claude', session: OUTSIDE, cwd: space.root } }).then((done) => JSON.stringify(done), (error: Error) => error.message);
  },
};

test('bellwether knowledge consult starts nothing beside a running child whose record has the session, while herdr names none', async (t) => {
  const at = await places(t);
  const space = await room(t, at.shell);
  space.transcript(OUTSIDE);
  updateChild(idOf(PARENT.session), CHILD_ID, (entry) => void Object.assign(entry, { session: { kind: 'id', value: OUTSIDE } }));
  space.shows(undefined);
  const answer = await space.consult(consultable(t, space, path.join(process.env['CLAUDE_CONFIG_DIR'] as string, 'projects', space.root.replace(/[^A-Za-z0-9]/g, '-'), `${OUTSIDE}.jsonl`)));
  assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
  assert.match(answer, /orchestrator \(child c49dc49dc49dc49d\) still names session/);
});

test("a child's record whose pane is back at its shell", async (t) => {
  const left = async (t: test.TestContext): Promise<{ at: Places; space: Room }> => {
    const at = await places(t);
    const space = await room(t, at.shell);
    space.transcript(OUTSIDE);
    updateChild(idOf(PARENT.session), CHILD_ID, (entry) => void Object.assign(entry, { session: { kind: 'id', value: OUTSIDE } }));
    space.leaves();
    return { at, space };
  };
  const file = (space: Room): string => path.join(process.env['CLAUDE_CONFIG_DIR'] as string, 'projects', space.root.replace(/[^A-Za-z0-9]/g, '-'), `${OUTSIDE}.jsonl`);
  const ways: Readonly<Record<string, (t: test.TestContext, space: Room, at: Places) => Promise<string>>> = {
    'bellwether knowledge consult': (t, space) => space.consult(consultable(t, space, file(space))),
    'a consultation for a session on another machine': OTHER_WAYS['a consultation for a session on another machine'] as (t: test.TestContext, space: Room, at: Places) => Promise<string>,
  };
  for (const [how, start] of Object.entries(ways)) {
    await t.test(`${how} starts the session, since nothing runs there`, async (t) => {
      const { at, space } = await left(t);
      const answer = await start(t, space, at);
      assert.equal(space.opened.length, 1, answer);
    });
    await t.test(`${how} refuses when the session runs elsewhere`, async (t) => {
      const { at, space } = await left(t);
      processFile(at.outside, OUTSIDE, { procStart: processStartTime(at.outside) as string, startedAt: Date.now() });
      const answer = await start(t, space, at);
      assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
      assert.match(answer, STILL_RUNS);
    });
  }
});

test("only a session's own hello clears the pane its failed start left open", async (t) => {
  const at = await places(t);
  const space = await room(t, at.shell);
  const record = saveParent(emptyParent('claude-code', OUTSIDE, space.root, { workspaceId: 'w1', host: hostName(), machineId: localMachineId() }));
  mutateParent(record.id, (parentRecord) => void (parentRecord.restartFailed = { at: new Date().toISOString(), oldPane: '', session: OUTSIDE, error: 'an example failure', reopen: 'an example command', mayStillRun: 'w1:p20', start: true }));
  await space.say(CLEARED, at.harness, { paneId: CHILD.pane });
  assert.equal(readParent(record.id)?.restartFailed?.mayStillRun, 'w1:p20', "another session's hello leaves it");
  // The command says hello under the session's identity.
  const listed = await promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'list', '--parent', record.id], { env: process.env });
  assert.match(listed.stdout, /\S/, 'the command got its answer from the daemon');
  assert.equal(readParent(record.id)?.restartFailed?.mayStillRun, 'w1:p20', "a shell command's hello leaves it");
  await space.say(OUTSIDE, at.outside);
  assert.equal(readParent(record.id)?.restartFailed, undefined, "the session's own adapter clears it");
});

test('a consultation a parent on another machine asks for starts nothing while herdr names no session', async (t) => {
  const far = OTHER_WAYS['a consultation for a session on another machine'] as (t: test.TestContext, space: Room, at: Places) => Promise<string>;
  await t.test("and a program runs in the pane of the session's own record", async (t) => {
    const at = await places(t);
    const space = await room(t, at.shell);
    space.transcript(OUTSIDE);
    saveParent(emptyParent('claude-code', OUTSIDE, space.root, { paneId: CHILD.pane, workspaceId: 'w1', host: hostName(), machineId: localMachineId() }));
    space.shows(undefined);
    space.foreground(900_123);
    const answer = await far(t, space, at);
    assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
    assert.match(answer, /\(process 900123\) runs in pane w1:p1/);
  });
  await t.test('and the record of a running child has the session', async (t) => {
    const at = await places(t);
    const space = await room(t, at.shell);
    space.transcript(OUTSIDE);
    updateChild(idOf(PARENT.session), CHILD_ID, (entry) => void Object.assign(entry, { session: { kind: 'id', value: OUTSIDE } }));
    space.shows(undefined);
    const answer = await far(t, space, at);
    assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
    assert.match(answer, /orchestrator \(child c49dc49dc49dc49d\) still names session/);
  });
});

for (const [how, start] of Object.entries(OTHER_WAYS)) {
  test(`${how} refuses a session that runs outside herdr`, async (t) => {
    const at = await places(t);
    const space = await room(t, at.shell);
    await space.say(OUTSIDE, at.outside);
    space.transcript(OUTSIDE);
    const answer = await start(t, space, at);
    assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
    assert.match(answer, new RegExp(`still runs.*process ${at.outside}\\b`));
  });
}

test('agent_spawn with resume refuses a running session given as the path of its file', async (t) => {
  const at = await places(t);
  const space = await room(t, at.shell);
  processFile(at.outside, OUTSIDE, { procStart: processStartTime(at.outside) as string, startedAt: Date.now() });
  space.transcript(OUTSIDE);
  const file = path.join(process.env['CLAUDE_CONFIG_DIR'] as string, 'projects', space.root.replace(/[^A-Za-z0-9]/g, '-'), `${OUTSIDE}.jsonl`);
  const answer = await space.tool('agent_spawn', { resume: file, kind: 'claude', name: 'again', cwd: space.root });
  assert.deepEqual(space.opened, [], `it asked herdr for a tab, and answered: ${answer}`);
  assert.match(answer, new RegExp(`still runs.*process ${at.outside}\\b`));
});

test('a restart of a pane outside every registry refuses when its session runs in another place, and sends no key', async (t) => {
  const at = await places(t);
  const space = await room(t, at.shell);
  space.stranger('w1:p9', OUTSIDE, at.shell);
  processFile(at.harness, CLEARED, { procStart: processStartTime(at.harness) as string, startedAt: Date.now() });
  processFile(at.outside, OUTSIDE, { procStart: processStartTime(at.outside) as string, startedAt: Date.now() });
  space.transcript(OUTSIDE);
  const answer = await space.tool('agent_restart', { target: 'w1:p9' });
  assert.ok(!space.asked.includes('agent.send_keys') && !space.asked.includes('pane.send_keys'), `it sent keys to the pane, and answered: ${answer}`);
  assert.match(answer, new RegExp(`still runs outside pane w1:p9: process ${at.outside}\\b`));
});

test('a restart takes the processes in the pane from herdr', async (t) => {
  const outsideNamed = async (t: test.TestContext): Promise<{ at: Places; space: Room }> => {
    const at = await places(t);
    const space = await room(t, at.shell);
    processFile(at.outside, CHILD.session, { procStart: processStartTime(at.outside) as string, startedAt: Date.now() });
    space.transcript(CHILD.session);
    return { at, space };
  };
  await t.test('herdr still names the session in the pane, and the harness there runs another one: the restart refuses', async (t) => {
    const { at, space } = await outsideNamed(t);
    processFile(at.harness, CLEARED, { procStart: processStartTime(at.harness) as string, startedAt: Date.now() });
    space.foreground(at.harness);
    const answer = await space.tool('agent_restart', { target: CHILD_ID });
    assert.match(answer, new RegExp(`still runs outside pane w1:p1: process ${at.outside}\\b`));
    assert.deepEqual(space.opened, []);
  });
  await t.test('herdr names the session in the pane, and no harness there runs another one: the restart goes ahead', async (t) => {
    const { space } = await outsideNamed(t);
    const answer = await space.tool('agent_restart', { target: CHILD_ID });
    assert.ok(space.asked.includes('agent.send_keys') || space.opened.length, answer);
  });
  await t.test('a leftover process file whose pid a process in the pane has now does not count: the restart goes ahead', async (t) => {
    const { at, space } = await outsideNamed(t);
    processFile(at.harness, CLEARED, { procStart: '1', startedAt: Date.now() - 86_400_000 });
    const answer = await space.tool('agent_restart', { target: CHILD_ID });
    assert.ok(space.asked.includes('agent.send_keys') || space.opened.length, answer);
  });
  await t.test('a connected session outside the pane stops a restart, while the pane runs another one', async (t) => {
    const at = await places(t);
    const space = await room(t, at.shell);
    space.shows(CLEARED);
    space.transcript(CHILD.session);
    await space.say(CHILD.session, at.outside);
    const answer = await space.tool('agent_restart', { target: CHILD_ID });
    assert.match(answer, /still runs outside pane w1:p1/);
    assert.deepEqual(space.opened, []);
  });
});
