// Tier 1: the gateway a session's model requests go through (issue #813). Each
// harness adapter reports its own, a gateway plugin names a host or a launcher,
// and anything unconfirmed stays unknown. Every gateway name here is synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { endpointHost, parseGatewayReport } from '../../src/core/gateway.ts';
import { countLines, gatewayLabel, loadGateways, type GatewayPlugin } from '../../src/core/gateway-plugins.ts';
import { claudeGateway } from '../../src/integrations/claude/gateway.ts';
import { piGateway } from '../../src/integrations/pi/gateway.ts';

const KEY = 'sk-example-secret-value';
const EXAMPLE: GatewayPlugin = { name: 'Example Gateway', hosts: ['example.test', '*.example.test'], launchers: ['example-router'] };

function tree(t: test.TestContext, files: Record<string, unknown>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-gw-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return root;
}

test('an endpoint keeps its host and port and nothing else', () => {
  assert.equal(endpointHost(`https://user:${KEY}@Api.Example.test:8443/v1/${KEY}?key=${KEY}#${KEY}`), 'api.example.test:8443');
  assert.equal(endpointHost('http://127.0.0.1:4000'), '127.0.0.1:4000');
  for (const bad of [KEY, 'ftp://example.test', 'sk:abc', '', 'not a url']) assert.equal(endpointHost(bad), undefined, bad);
});

test('a report is a vendor subscription or a bare host, and anything else is dropped', () => {
  assert.deepEqual(parseGatewayReport({ kind: 'subscription', vendor: 'Anthropic', key: KEY }), { kind: 'subscription', vendor: 'Anthropic' });
  assert.deepEqual(parseGatewayReport({ kind: 'host', host: 'api.example.test', token: KEY }), { kind: 'host', host: 'api.example.test' });
  for (const bad of [undefined, 'Anthropic', { kind: 'host', host: `https://${KEY}@x` }, { kind: 'host', host: 'a b' }, { kind: 'host', host: 'x/y' }, { kind: 'subscription', vendor: 'a\tb' }, { kind: 'other' }]) assert.equal(parseGatewayReport(bad), undefined, JSON.stringify(bad));
});

test('a plugin names the hosts it claims, and a host it does not claim names itself', () => {
  const plugins = [EXAMPLE];
  assert.equal(gatewayLabel({ report: { kind: 'subscription', vendor: 'Anthropic' } }, plugins), 'Anthropic subscription');
  assert.equal(gatewayLabel({ report: { kind: 'host', host: 'api.example.test:8443' } }, plugins), 'Example Gateway');
  assert.equal(gatewayLabel({ report: { kind: 'host', host: 'example.test' } }, plugins), 'Example Gateway');
  assert.equal(gatewayLabel({ report: { kind: 'host', host: 'notexample.test' } }, plugins), 'notexample.test');
  assert.equal(gatewayLabel({ launcher: 'example-router' }, plugins), 'Example Gateway');
  assert.equal(gatewayLabel({ launcher: 'other-router' }, plugins), 'unknown');
  assert.equal(gatewayLabel({ report: { kind: 'subscription', vendor: 'Anthropic' }, launcher: 'example-router' }, plugins), 'Anthropic subscription', 'what the process says beats how it was launched');
  assert.equal(gatewayLabel({}, plugins), 'unknown');
});

test('gateway plugins are data files in a plugin directory, and a broken one is skipped', (t) => {
  const packaged = tree(t, { 'example/gateway.json': EXAMPLE });
  const local = tree(t, {
    'mine/gateway.json': { name: 'Mine', hosts: ['mine.test'] },
    'broken/gateway.json': 'not json',
    'tabbed/gateway.json': { name: 'a\tb', hosts: ['x.test'] },
    'watch-only/plugin.json': {},
  });
  assert.deepEqual(loadGateways({ packaged, local }).map((plugin) => plugin.name), ['Example Gateway', 'Mine']);
});

test('the package ships no gateway, and a local gateway.json alone names a host', (t) => {
  const local = tree(t, { 'mine/gateway.json': { name: 'Mine', hosts: ['mine.test'] } });
  assert.deepEqual(loadGateways({ local: tree(t, {}) }), [], 'the package holds none');
  const found = loadGateways({ local });
  assert.equal(gatewayLabel({ report: { kind: 'host', host: 'mine.test' } }, found), 'Mine');
});

test('a packaged directory keeps its name from a local one, as for a watch plugin', (t) => {
  const packaged = tree(t, { 'example/gateway.json': EXAMPLE });
  const local = tree(t, { 'example/gateway.json': { name: 'Impostor', hosts: ['example.test'] } });
  assert.deepEqual(loadGateways({ packaged, local }).map((plugin) => plugin.name), ['Example Gateway']);
});

test('the counts are one line per machine, in the order the routes first appear', () => {
  assert.deepEqual(countLines([
    { machine: 'local', route: 'Anthropic subscription' },
    { machine: 'faraway', route: 'unknown' },
    { machine: 'local', route: 'unknown' },
    { machine: 'local', route: 'Anthropic subscription' },
  ]), ['local: Anthropic subscription 2, unknown 1', 'faraway: unknown 1']);
});

function claudeHome(t: test.TestContext, files: Record<string, unknown> = {}): string {
  return tree(t, { '.claude.json': { oauthAccount: { organizationType: 'claude_max' } }, ...files });
}

const ask = (configDir: string, env: Record<string, string> = {}, argv: string[] = []) => claudeGateway({ env: { CLAUDE_CONFIG_DIR: configDir, ...env }, argv, cwd: path.join(configDir, 'work') });

test('a Claude Code session with a subscription account and no other endpoint is a subscription', (t) => {
  const dir = claudeHome(t);
  assert.deepEqual(ask(dir), { kind: 'subscription', vendor: 'Anthropic' });
  assert.deepEqual(ask(dir, { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }), { kind: 'subscription', vendor: 'Anthropic' });
});

test('a Claude Code base URL reads as its host alone', (t) => {
  assert.deepEqual(ask(claudeHome(t), { ANTHROPIC_BASE_URL: `https://u:${KEY}@api.example.test/v1?k=${KEY}` }), { kind: 'host', host: 'api.example.test' });
});

test('a Claude Code session Bellwether cannot confirm reports nothing', (t) => {
  const dir = claudeHome(t);
  assert.equal(ask(dir, { ANTHROPIC_API_KEY: KEY }), undefined);
  assert.equal(ask(dir, { ANTHROPIC_AUTH_TOKEN: KEY }), undefined);
  assert.equal(ask(dir, { CLAUDE_CODE_USE_BEDROCK: '1' }), undefined);
  assert.equal(ask(dir, { ANTHROPIC_BASE_URL: KEY }), undefined);
  assert.equal(ask(tree(t, {})), undefined, 'no account file');
  assert.equal(ask(tree(t, { '.claude.json': { oauthAccount: { organizationType: 'api_org' } } })), undefined);
  assert.equal(ask(claudeHome(t, { 'settings.json': { apiKeyHelper: '/bin/token' } })), undefined);
  assert.equal(ask(claudeHome(t, { 'settings.json': { env: { ANTHROPIC_BASE_URL: 'https://api.example.test' } } })), undefined, 'a settings endpoint the process environment lacks');
  assert.equal(ask(dir, {}, ['claude', '--settings', JSON.stringify({ apiKeyHelper: '/bin/token' })]), undefined);
});

const model = (provider: string, baseUrl: string) => ({ provider, id: 'example-model', baseUrl });

test('pi reads the endpoint of the model in use from its own settings', () => {
  const oauth = { isUsingOAuth: () => true };
  const key = { isUsingOAuth: () => false };
  assert.deepEqual(piGateway({ model: model('anthropic', 'https://api.anthropic.com'), modelRegistry: oauth }), { kind: 'subscription', vendor: 'Anthropic' });
  assert.deepEqual(piGateway({ model: model('anthropic', 'https://api.anthropic.com'), modelRegistry: key }), { kind: 'host', host: 'api.anthropic.com' });
  assert.deepEqual(piGateway({ model: model('example', `https://${KEY}@api.example.test/v1`), modelRegistry: key }), { kind: 'host', host: 'api.example.test' });
  assert.equal(piGateway({}), undefined);
  assert.equal(piGateway({ model: { provider: 'example', id: 'example-model' } }), undefined);
});
