// What a spawning session's own Claude Code settings say, which limits what a
// caller's --settings document, or a route's, may give a child (issue #909).
// The sources are the ones src/core/channel-env.ts reads, with the session's
// route and the --settings on its own line.
//
// The check is an allow list. A key passes from any session only for one of
// these reasons:
//
//   $schema                    names the editor's schema, and Claude Code doesn't act on it
//   model                      picks the model, as the spawn's model parameter does
//   effortLevel                sets how long the model reasons
//   alwaysThinkingEnabled      turns extended thinking on or off
//   showThinkingSummaries      changes what the screen shows of thinking
//   language                   sets the language of the replies
//   theme                      colors the screen
//   verbose                    shows more of each tool call on screen
//   spinnerTipsEnabled         shows tips beside the spinner
//   showTurnDuration           shows how long a turn took
//   prefersReducedMotion       stills the screen's animation
//   includeCoAuthoredBy        adds or drops a commit trailer
//   attribution                words the commit and pull request trailers
//   autoCompactEnabled         says when the conversation is summarized
//   permissions.deny, .ask     each rule only takes something away or asks first
//   permissions.disableBypassPermissionsMode: "disable"   removes a mode
//
// A sandbox value that tightens passes too. Every other key passes only when
// it stays within the spawning session's own settings: a list by its entries,
// an autoMode value and a hook by being the same, and anything else by being
// identical. That holds for the keys that run a command (apiKeyHelper,
// statusLine, hooks) and those that change what runs (env, enabledPlugins):
// an identical value gives the child no command the spawner doesn't already
// run, and refusing it would stop a session from handing its launcher's
// settings to its child (issue #837). A relative path in such a command still
// resolves in the child's directory. modelPicker and modelOverrides aren't on
// the list, because nothing here shows that they run nothing. The rules
// themselves are in src/core/settings-widening.ts.
import fs from 'node:fs';
import path from 'node:path';
import { splitSettingsArgs } from './caller-settings.ts';
import { claudeSettingsSources } from './channel-env.ts';
import { policyDir, policyFiles } from './channel-policy.ts';
import { foldSettings, readSettingsDocument, type SettingsDocument } from './claude-hooks.ts';
import { givenSettingsRefusal } from './launch-args.ts';
import { LOCAL_HOST } from './machine.ts';
import { ownLine } from './own-line.ts';
import { localParentOf } from './report.ts';
import { routeSettings, routeSettingsArgs, routesFor, type RouteConfig } from './routes.ts';
import type { ChildRoute, ParentRecord } from './types.ts';

export type OwnSettings = { settings: SettingsDocument } | { unreadable: string };

/** A settings file of Claude Code's, or nothing when there is no such file. */
function fileSettings(file: string): SettingsDocument[] {
  if (!fs.existsSync(file)) return [];
  return [readSettingsDocument(file, 'of this session')];
}

/**
 * The session's settings, folded in the order Claude Code applies them, with
 * the managed policy last because it wins. A source that exists and can't be
 * read gives the reason instead, since what it says is unknown.
 */
export function ownSettings(record: ParentRecord): OwnSettings {
  const held = record.childId ? localParentOf(record.childId)?.child : undefined;
  const line = record.argv ?? held?.argv ?? [];
  const route = held?.route ?? record.route;
  const policy = policyFiles(policyDir());
  const local = claudeSettingsSources({ env: process.env, ...(record.cwd ? { cwd: record.cwd } : {}) }).filter((file) => !policy.includes(file));
  try {
    const documents = local.flatMap(fileSettings);
    if (route) {
      const config = routesFor(route.name).routes[route.name];
      if (!config) throw new Error(`this session runs on route ${route.name}, which the routes file doesn't define`);
      documents.push(...routeSettingsArgs(config, 'claude').documents.map((value) => readSettingsDocument(value, route.name)));
    }
    for (const value of splitSettingsArgs(line).documents) {
      const inline = value.trim().startsWith('{');
      documents.push(readSettingsDocument(inline ? value : path.resolve(record.cwd ?? '.', value), 'of this session'));
    }
    documents.push(...policy.flatMap(fileSettings));
    return { settings: foldSettings({}, documents) };
  } catch (error) {
    return { unreadable: (error as Error).message.replace(/^route of this session's/, "this session's") };
  }
}

/**
 * Why a spawn or a resume may not start a child on this route, or undefined
 * when the route's --settings gives nothing the spawning session lacks. A
 * settings file a route names on another machine can't be read here, so it
 * refuses.
 */
export function routeSettingsRefusal(lead: string, record: ParentRecord, kind: string, config: RouteConfig | undefined, route: ChildRoute, host: string): string | undefined {
  const settings = routeSettings(config, route, kind);
  if (!settings) return undefined;
  const what = `route ${route.name}'s --settings`;
  const documents: string[] = [];
  for (const value of settings.values) {
    if (host !== LOCAL_HOST && !value.trim().startsWith('{')) return `${lead} ${what} names a file on machine ${host}, which Bellwether can't read here to compare with this session's own settings. Give the route its settings as inline JSON.`;
    try {
      documents.push(JSON.stringify(readSettingsDocument(value, route.name)));
    } catch (error) {
      return `${lead} ${(error as Error).message}`;
    }
  }
  return givenSettingsRefusal(lead, ownLine(record), kind, documents, () => ownSettings(record), what, false);
}
