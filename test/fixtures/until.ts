// The shared wait (issue #481). A case that waits for an event takes its
// deadline from the per-test timeout the suite runs under, which
// scripts/test-run.ts passes to each file as BELLWETHER_TEST_TIMEOUT_MS. A
// fixed wait of a few seconds measures the runner: on a machine loaded at
// twice its core count, a 3 s wait failed nine runs in ten while the
// watcher's path itself was sound. The wait takes half the test's timeout, so
// when it does run out, its message names what it waited for before the
// runner ends the test with a bare timeout.

/** The per-test timeout the package scripts give, used when a file runs without the runner. */
const SUITE_TEST_TIMEOUT_MS = 120_000;

/** How long one wait may take: half the per-test timeout this file runs under. */
export function waitBudgetMs(): number {
  const named = Number(process.env['BELLWETHER_TEST_TIMEOUT_MS']);
  const timeout = Number.isFinite(named) && named > 0 ? named : SUITE_TEST_TIMEOUT_MS;
  return Math.floor(timeout / 2);
}

/** Wait until `check` holds, and fail by naming `what` once the suite's deadline passes. */
export async function until(what: string, check: () => boolean, pollMs = 5): Promise<void> {
  const budget = waitBudgetMs();
  const deadline = Date.now() + budget;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${budget} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
