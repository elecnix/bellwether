// @ts-check
// slack-channel: polls `conversations.history` of the channels a preset names
// and emits one event for each rule a new message matches. It keeps one cursor
// per channel, which the daemon stores with each event, and sends nothing to
// Slack. The rules come from the preset; the plugin has none of its own.
import { runPlugin } from '../_lib/plugin1.js';
import { AUTH_CODES, SlackError, slackClient } from '../_lib/slack.js';
import { ParamsRefused, compileRules, pollOnce, startCursor } from './channel.js';

/** @param {number} ms @param {AbortSignal} signal */
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve(undefined);
    }, { once: true });
  });

await runPlugin(async (host) => {
  const { init } = host;
  const token = init.secrets['SLACK_TOKEN'];
  if (!token) return host.done('slack-channel needs SLACK_TOKEN, which only a preset supplies. Add the watch with preset=<name>.');
  let rules;
  try {
    rules = compileRules(init.params['rules']);
  } catch (error) {
    if (error instanceof ParamsRefused) return host.done(error.message);
    throw error;
  }
  /** @type {string[]} */
  const channels = init.params['channels'] ?? [];
  if (!channels.length) return host.done('channels names at least one channel id.');
  const intervalMs = (init.params['intervalSeconds'] ?? 60) * 1000;
  let cursor = startCursor(channels, init, Date.now());
  if (!init.hasCursor) host.cursor(cursor);
  // Set by a channel refusal or a rate limit; the next clean poll clears both.
  let degraded = false;
  const call = slackClient({
    token,
    signal: host.signal,
    onWait: (method, ms) => {
      degraded = true;
      host.status('degraded', `Slack rate-limited ${method}; waiting ${Math.ceil(ms / 1000)} s`);
    },
  });
  while (!host.signal.aborted) {
    if (host.paused()) {
      await new Promise((resolve) => {
        host.onResume(() => resolve(undefined));
        host.signal.addEventListener('abort', () => resolve(undefined), { once: true });
      });
      continue;
    }
    /** @type {string[]} */
    const problems = [];
    /** @type {Awaited<ReturnType<typeof pollOnce>>} */
    let frames = [];
    try {
      frames = await pollOnce({
        channels,
        rules,
        cursor,
        call,
        onChannelError: (channel, error) => {
          if (error instanceof SlackError && AUTH_CODES.has(error.code)) return false;
          problems.push(`${channel}: ${error instanceof SlackError ? error.code : error.message}`);
          return true;
        },
      });
    } catch (error) {
      if (host.signal.aborted) return;
      if (error instanceof SlackError && AUTH_CODES.has(error.code)) {
        // No retry helps until someone fixes the token, and a start reads the preset's secret again.
        process.stderr.write(`${error.message}. Fix the preset's SLACK_TOKEN; the next start reads it again.\n`);
        process.exit(1);
      }
      problems.push(/** @type {Error} */ (error).message);
    }
    for (const frame of frames) {
      if (host.signal.aborted) return;
      if (frame.type === 'event') {
        const { type: _type, ...event } = frame;
        await host.emit(event);
      } else host.cursor(frame.cursor);
      cursor = frame.cursor;
    }
    if (problems.length) {
      degraded = true;
      host.status('degraded', `Slack refused a read: ${problems.join('; ')}`);
    } else if (degraded) {
      // A rate limit inside this poll still ended in a full read, so it clears too.
      degraded = false;
      host.status('ok');
    }
    await sleep(intervalMs, host.signal);
  }
});
