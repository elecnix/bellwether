// The route a session reports about itself (issue #712). An adapter reads it
// at its hello, so it lives apart from routes.ts, which reads the harness
// registry.
import type { ChildRoute } from './types.ts';

// What a session says about its own route. A tab Bellwether opens carries
// these in its environment, so the adapter of a session on any machine can
// report the route it runs on, even when the daemon it talks to holds no child
// record of it (#401). The names only ever hold a route name, its tier and a
// key file's path: never a key.
export const ROUTE_ENV = 'BELLWETHER_ROUTE';
export const ROUTE_TIER_ENV = 'BELLWETHER_ROUTE_TIER';
export const ROUTE_KEY_FILE_ENV = 'BELLWETHER_ROUTE_KEY_FILE';

/** The route a session reports about itself, from the environment its tab was opened with. */
export function reportedRoute(env: NodeJS.ProcessEnv = process.env): ChildRoute | undefined {
  const name = env[ROUTE_ENV]?.trim();
  if (!name) return undefined;
  const tier = env[ROUTE_TIER_ENV]?.trim();
  const keyFile = env[ROUTE_KEY_FILE_ENV]?.trim();
  return { name, ...(tier ? { tier } : {}), ...(keyFile ? { keyFile } : {}) };
}
