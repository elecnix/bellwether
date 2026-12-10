// The depth ceiling a spawn put in a session's environment (issue #712). An
// adapter reads it at its start, so it lives apart from report.ts, which
// carries the daemon's code.

/** The ceiling the spawn put in this session's environment, when it put one. */
export function maxDepthFromEnv(): number | undefined {
  const value = Number.parseInt(process.env['BELLWETHER_MAX_DEPTH'] ?? '', 10);
  return Number.isFinite(value) ? value : undefined;
}
