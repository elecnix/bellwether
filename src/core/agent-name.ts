// herdr takes an agent NAME, which is a slug: a lowercase letter, then up to 31
// lowercase letters, digits, '-' or '_'. A herdr tab LABEL is free text, and a
// person renames a tab to whatever reads well: "First Mate", "PRI-2912 rebase".
// The two are different things, and a restart passes the label to the tab and a
// name to the agent, so a label can never fail a start (2026-12-07).

/** The name herdr takes for an agent. */
export const AGENT_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * Turn free text into a name herdr takes: lowercase, every run of other
 * characters a '-', and a leading digit or '_' behind `session-`. Undefined
 * when the text holds nothing that can start a name.
 */
export function slugForAgent(text: string): string | undefined {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  if (!slug) return undefined;
  const name = /^[a-z]/.test(slug) ? slug : `session-${slug}`.slice(0, 32);
  return AGENT_NAME.test(name) ? name : undefined;
}

/**
 * The name a restart gives herdr: the name the agent already has when herdr
 * would take it again, else one made from the first candidate that yields a
 * name. The caller passes the label first, then a name of last resort.
 */
export function agentNameFor(existing: string | undefined, ...candidates: (string | undefined)[]): string {
  if (existing !== undefined && AGENT_NAME.test(existing)) return existing;
  for (const candidate of candidates) {
    const slug = candidate === undefined ? undefined : slugForAgent(candidate);
    if (slug) return slug;
  }
  return 'session';
}
