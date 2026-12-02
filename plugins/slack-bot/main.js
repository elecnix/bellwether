// @ts-check
// slack-bot: one Slack app's direct messages, mentions and replies in joined
// threads, over the single Socket Mode connection the app's claim allows on
// this machine. The tokens come from a preset, and so does every value of the
// claim: its port, its lock path, its protocol string and its header.
import { runPlugin } from '../_lib/plugin1.js';
import { slackClient } from '../_lib/slack.js';
import { ParamsRefused, SlackBot, botParams } from './bot.js';
import { ClaimUnsupported, darwinLock } from './claim.js';

await runPlugin(async (host) => {
  const { init } = host;
  const botToken = init.secrets['SLACK_BOT_TOKEN'];
  const appToken = init.secrets['SLACK_APP_TOKEN'];
  if (!botToken || !appToken) return host.done('slack-bot needs SLACK_BOT_TOKEN and SLACK_APP_TOKEN, which only a preset supplies. Add the watch with preset=<name>.');
  let params;
  let lock;
  try {
    params = botParams(init.params);
    lock = darwinLock();
  } catch (error) {
    if (error instanceof ParamsRefused || error instanceof ClaimUnsupported) return host.done(error.message);
    throw error;
  }
  const onWait = (/** @type {string} */ method, /** @type {number} */ ms) => host.status('degraded', `Slack rate-limited ${method}; waiting ${Math.ceil(ms / 1000)} s`);
  const web = slackClient({ token: botToken, signal: host.signal, onWait });
  const app = slackClient({ token: appToken, signal: host.signal, onWait });
  const bot = new SlackBot({
    host,
    params,
    web,
    connectionUrl: async () => String((await app('apps.connections.open', {})).url),
    WebSocket: globalThis.WebSocket,
    lock,
    holder: { pid: process.pid, cwd: process.cwd(), startedAt: new Date().toISOString(), ...(init.owner ? { sessionId: init.owner } : {}) },
    stateDir: init.stateDir,
  });
  host.onCall((tool, args) => bot.call(tool, args));
  host.onFeedback((kind, id) => {
    if (kind === 'delivered') void bot.delivered(id);
  });
  const stopped = new Promise((resolve) => host.signal.addEventListener('abort', () => resolve(undefined), { once: true }));
  try {
    if ((await bot.start()) === 'connected') host.status('ok');
  } catch (error) {
    process.stderr.write(`slack-bot did not connect: ${/** @type {Error} */ (error).message}\n`);
    process.exit(1);
  }
  await stopped;
  await bot.drop();
});
