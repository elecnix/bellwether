// The limits a secret request and a grant must keep (issue #712). An adapter
// checks a call against them before it asks the daemon, so they live apart
// from secrets.ts, which reads the registry.

/** The shape of the name a grant sets: a shell variable the child's command can read. */
export const SECRET_NAME_RULE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The longest purpose a request may give, in characters. */
export const MAX_PURPOSE_CHARS = 500;

/** A request's life when the child names no ttl. */
export const SECRET_TTL_DEFAULT_MIN = 10;
/** The shortest and longest life a request may ask for, in minutes. */
export const SECRET_TTL_MIN = 1;
export const SECRET_TTL_MAX = 60;

/** A grant's life when the parent names no ceiling. */
export const SECRET_GRANT_DEFAULT_MIN = 15;
/** The longest a grant may live, in minutes. */
export const SECRET_GRANT_MAX_MIN = 24 * 60;
