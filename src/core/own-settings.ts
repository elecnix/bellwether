// What a spawning session's own Claude Code settings say, which limits what a
// caller's --settings document may give a child (issue #909). The sources are
// the ones src/core/channel-env.ts reads, with the session's route and the
// --settings on its own line.
import fs from 'node:fs';
import path from 'node:path';
import { splitSettingsArgs } from './caller-settings.ts';
import { claudeSettingsSources } from './channel-env.ts';
import { policyDir, policyFiles } from './channel-policy.ts';
import { foldSettings, readSettingsDocument, type SettingsDocument } from './claude-hooks.ts';
import { localParentOf } from './report.ts';
import { routeSettingsArgs, routesFor } from './routes.ts';
import type { ParentRecord } from './types.ts';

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
    return { unreadable: (error as Error).message };
  }
}
