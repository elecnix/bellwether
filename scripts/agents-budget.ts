// The byte budget on AGENTS.md. The file is read by every agent that works in
// this repository, so its size is capped. A change that adds text must remove
// or move text first, into docs/ or into a module header. Issue #868 cut the
// file from 19,300 words to 12,850, and this budget keeps it from growing back.
//
// The budget is the file's size when it was set, in bytes of UTF-8. Raise it
// only in a pull request that says why the file has to grow.

export const AGENTS_BUDGET_BYTES = 85613;

export interface BudgetResult {
  ok: boolean;
  bytes: number;
  budget: number;
  message: string;
}

/** Checks the text of AGENTS.md against the budget. */
export function checkAgentsBudget(text: string, budget = AGENTS_BUDGET_BYTES): BudgetResult {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= budget) {
    return { ok: true, bytes, budget, message: `AGENTS.md is ${bytes} bytes, within its ${budget}-byte budget.` };
  }
  const over = bytes - budget;
  return {
    ok: false,
    bytes,
    budget,
    message:
      `AGENTS.md is ${bytes} bytes, ${over} over its ${budget}-byte budget. ` +
      'Before adding text, remove or move at least that many bytes: move detail into docs/ ' +
      'or into a module header, and link to it from AGENTS.md.',
  };
}
