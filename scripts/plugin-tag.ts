// The tag a release puts on its plugin-branch commit (issue #734). It sits in
// a module of its own, with no dependency, because the release script and the
// prose check load it on a machine that has not run `npm ci`.

/** The branch a marketplace install takes the plugin from. */
export const PLUGIN_BRANCH = 'plugin';

/** The tag on the plugin commit of a release, beside main's `v<version>`. */
export function pluginTag(version: string): string {
  return `plugin-v${version}`;
}
