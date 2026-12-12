// The gateway this Claude Code process sends its model requests through (issue
// #813), read from the environment Claude Code gave this server, its settings
// files and its account file. Only a host name or the word subscription leaves
// here, and whatever those cannot confirm is left unreported.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { endpointHost, type GatewayReport } from '../../core/gateway.ts';

const ANTHROPIC_HOST = 'api.anthropic.com';
const CLOUD_SWITCHES = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];
const CREDENTIALS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
/** The account kinds whose login is a subscription. */
const SUBSCRIPTIONS = ['claude_pro', 'claude_max', 'claude_team', 'claude_enterprise'];

export interface ClaudeAsk {
  env: NodeJS.ProcessEnv;
  /** Claude Code's own command line, for a `--settings` it was given. */
  argv: string[];
  cwd: string;
}

function json(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function readJson(file: string): Record<string, unknown> {
  try {
    return json(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/** The settings files Claude Code merges here: managed, user, project and project-local. */
function settingsFiles(ask: ClaudeAsk): string[] {
  const managed = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code';
  return [
    path.join(ask.env['BELLWETHER_CLAUDE_POLICY_DIR'] || managed, 'managed-settings.json'),
    path.join(ask.env['CLAUDE_CONFIG_DIR'] || path.join(os.homedir(), '.claude'), 'settings.json'),
    path.join(ask.cwd, '.claude', 'settings.json'),
    path.join(ask.cwd, '.claude', 'settings.local.json'),
  ];
}

/** Each settings document this session merges, from its files and its command line. */
function settingsDocuments(ask: ClaudeAsk): Record<string, unknown>[] {
  const given = ask.argv.flatMap((arg, index) => (arg === '--settings' ? [ask.argv[index + 1] ?? ''] : arg.startsWith('--settings=') ? [arg.slice('--settings='.length)] : []));
  return [
    ...settingsFiles(ask).map(readJson),
    ...given.map((value) => (value.trimStart().startsWith('{') ? json(value) : readJson(path.resolve(ask.cwd, value)))),
  ];
}

/** Whether a settings file points requests somewhere or signs them with a key, which the environment here may not show. */
function settingsOverride(document: Record<string, unknown>): boolean {
  const env = (typeof document['env'] === 'object' && document['env'] !== null ? document['env'] : {}) as Record<string, unknown>;
  return Boolean(document['apiKeyHelper']) || ['ANTHROPIC_BASE_URL', ...CREDENTIALS, ...CLOUD_SWITCHES].some((name) => Boolean(env[name]));
}

function subscribed(env: NodeJS.ProcessEnv): boolean {
  const account = readJson(path.join(env['CLAUDE_CONFIG_DIR'] || os.homedir(), '.claude.json'))['oauthAccount'];
  const kind = (account as { organizationType?: unknown } | undefined)?.organizationType;
  return typeof kind === 'string' && SUBSCRIPTIONS.includes(kind);
}

export function claudeGateway(ask: ClaudeAsk): GatewayReport | undefined {
  const { env } = ask;
  if (CLOUD_SWITCHES.some((name) => env[name] && env[name] !== '0')) return undefined;
  const base = env['ANTHROPIC_BASE_URL'];
  if (base) {
    const host = endpointHost(base);
    if (!host) return undefined;
    if (host !== ANTHROPIC_HOST) return { kind: 'host', host };
  }
  if (CREDENTIALS.some((name) => env[name])) return undefined;
  const documents = settingsDocuments(ask);
  // With the endpoint in this environment, a settings file naming it too adds nothing new.
  if (documents.some((document) => (base ? Boolean(document['apiKeyHelper']) : settingsOverride(document)))) return undefined;
  return subscribed(env) ? { kind: 'subscription', vendor: 'Anthropic' } : undefined;
}
