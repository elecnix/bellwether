// Tier 1: the memory watch the daemon keeps over the process groups it
// supervises (docs/design/workflows.md, "The runner"). One timer samples every
// kept group at once, a group past its ceiling is reported once and dropped,
// and no timer runs while nothing is kept.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { MemoryWatch, groupResidentKib } from '../../src/daemon/process-keeper.ts';

function fakeTimers(): { set: (fn: () => void, ms: number) => NodeJS.Timeout; clear: (timer: NodeJS.Timeout) => void; live: () => number; fire: () => void } {
  const timers = new Map<number, () => void>();
  let next = 1;
  return {
    set: (fn) => {
      const id = next++;
      timers.set(id, fn);
      return id as unknown as NodeJS.Timeout;
    },
    clear: (timer) => {
      timers.delete(timer as unknown as number);
    },
    live: () => timers.size,
    fire: () => {
      for (const fn of [...timers.values()]) fn();
    },
  };
}

test('one timer watches every kept group, and none runs while nothing is kept', () => {
  const timers = fakeTimers();
  const watch = new MemoryWatch({ sample: () => new Map(), setTimer: timers.set, clearTimer: timers.clear });
  assert.equal(timers.live(), 0);
  watch.keep(101, 64, () => {});
  watch.keep(202, 64, () => {});
  watch.keep(303, 512, () => {});
  assert.equal(timers.live(), 1, 'one timer for three groups');
  watch.release(101);
  watch.release(202);
  assert.equal(timers.live(), 1);
  watch.release(303);
  assert.equal(timers.live(), 0, 'the timer stops with the last group');
});

test('a stop drops every kept group and its timer, so a daemon that closes leaves nothing behind', () => {
  const timers = fakeTimers();
  const over: number[] = [];
  const watch = new MemoryWatch({ sample: () => new Map([[101, 900 * 1024]]), setTimer: timers.set, clearTimer: timers.clear });
  watch.keep(101, 64, (mb) => over.push(mb));
  watch.keep(202, 64, () => {});
  watch.stop();
  assert.equal(timers.live(), 0, 'no timer after the stop');
  watch.check();
  assert.deepEqual(over, [], 'a group kept before the stop is not reported after it');
});

test('a group past its ceiling is reported once with its size, and the others are left alone', () => {
  const timers = fakeTimers();
  let sizes = new Map([
    [101, 70 * 1024],
    [202, 10 * 1024],
  ]);
  const over: string[] = [];
  const watch = new MemoryWatch({ sample: () => sizes, setTimer: timers.set, clearTimer: timers.clear });
  watch.keep(101, 64, (mb) => over.push(`101:${mb}`));
  watch.keep(202, 64, (mb) => over.push(`202:${mb}`));
  timers.fire();
  assert.deepEqual(over, ['101:70']);
  timers.fire();
  assert.deepEqual(over, ['101:70'], 'a group reported once is no longer watched');
  sizes = new Map([[202, 65 * 1024]]);
  timers.fire();
  assert.deepEqual(over, ['101:70', '202:65']);
  assert.equal(timers.live(), 0, 'nothing is left to watch');
});

test('a group that has gone reads as no size, and is not reported', () => {
  const timers = fakeTimers();
  const over: number[] = [];
  const watch = new MemoryWatch({ sample: () => new Map(), setTimer: timers.set, clearTimer: timers.clear });
  watch.keep(404, 16, (mb) => over.push(mb));
  timers.fire();
  assert.deepEqual(over, []);
  watch.release(404);
});

test('the resident size of a real process group counts every process in it', async () => {
  const child = spawn(process.execPath, ['-e', 'const kept = []; for (let n = 0; n < 48; n += 1) kept.push(Buffer.alloc(1 << 20, 1)); process.stdout.write("ready\\n"); setInterval(() => kept.length, 1000);'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()));
    const kib = groupResidentKib().get(child.pid ?? -1) ?? 0;
    assert.ok(kib > 40 * 1024, `the group holds ${kib} KiB, more than the 48 MiB it allocated less a margin`);
  } finally {
    process.kill(-(child.pid ?? 0), 'SIGKILL');
  }
});
