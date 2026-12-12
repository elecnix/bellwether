// Gateway plugins (issue #813): data files, `gateway.json` in a plugin
// directory, that name the hosts and launchers a gateway owns, so core holds no
// gateway's name. What nothing confirms reads `unknown`: Bellwether never
// guesses a route.
import fs from 'node:fs';
import path from 'node:path';
import type { GatewayReport } from './gateway.ts';
import { localPluginsDir, packagedPluginsDir } from './watch-plugins.ts';

export interface GatewayPlugin {
  /** The name a route reads, such as the gateway's own. */
  name: string;
  /** Host names it claims: exact, or `*.example.test` for every name under one. */
  hosts: string[];
  /** Program names of launchers that route through it. */
  launchers: string[];
}

export const UNKNOWN_GATEWAY = 'unknown';

const LABEL = /^[\p{L}\p{N} ._-]{1,64}$/u;

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : []);

function readGateway(file: string): GatewayPlugin | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const name = raw['name'];
    if (typeof name !== 'string' || !LABEL.test(name)) return undefined;
    return { name, hosts: strings(raw['hosts']).map((host) => host.toLowerCase()), launchers: strings(raw['launchers']) };
  } catch {
    return undefined;
  }
}

/**
 * Every gateway plugin on this machine. Precedence is that of watch plugins:
 * directories are read by name, and a packaged one keeps its name from a local
 * one. A file that cannot be read is skipped.
 */
export function loadGateways(roots: { packaged?: string; local?: string } = {}): GatewayPlugin[] {
  const found = new Map<string, GatewayPlugin>();
  for (const root of [roots.packaged ?? packagedPluginsDir(), roots.local ?? localPluginsDir()]) {
    let names: string[];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (found.has(name)) continue;
      const file = path.join(root, name, 'gateway.json');
      const plugin = readGateway(file);
      if (plugin) found.set(name, plugin);
    }
  }
  return [...found.values()];
}

/** The plugin that claims a launcher program, named by its path or its name. */
export function launcherGateway(program: string | undefined, plugins: readonly GatewayPlugin[]): GatewayPlugin | undefined {
  if (!program) return undefined;
  const name = path.basename(program);
  return plugins.find((plugin) => plugin.launchers.includes(name));
}

function hostGateway(host: string, plugins: readonly GatewayPlugin[]): GatewayPlugin | undefined {
  const name = host.replace(/:\d+$/, '');
  return plugins.find((plugin) => plugin.hosts.some((pattern) => (pattern.startsWith('*.') ? name.endsWith(pattern.slice(1)) : name === pattern)));
}

/**
 * The route a session reads. What its process reports comes first, then the
 * launcher it started behind when a plugin claims that program.
 */
export function gatewayLabel(known: { report?: GatewayReport | undefined; launcher?: string | undefined }, plugins: readonly GatewayPlugin[]): string {
  const { report, launcher } = known;
  if (report?.kind === 'subscription') return `${report.vendor} subscription`;
  if (report?.kind === 'host') return hostGateway(report.host, plugins)?.name ?? report.host;
  return launcherGateway(launcher, plugins)?.name ?? UNKNOWN_GATEWAY;
}

/** One line per machine that has a live agent, counting each route there. */
export function countLines(agents: readonly { machine: string; route: string }[]): string[] {
  const machines = new Map<string, Map<string, number>>();
  for (const { machine, route } of agents) {
    const routes = machines.get(machine) ?? new Map<string, number>();
    machines.set(machine, routes.set(route, (routes.get(route) ?? 0) + 1));
  }
  return [...machines].map(([machine, routes]) => `${machine}: ${[...routes].map(([route, count]) => `${route} ${count}`).join(', ')}`);
}
