// The rules on what an agent may write into its knowledge entry (issue #501).
//
// Four parts, joined by `describeKnowledge` in `src/core/knowledge.ts`, and
// then three refusals. A part is required, because a reader who is deciding
// whether to spend a resume needs all four answers. The paragraph has a cap,
// and Bellwether refuses a longer one rather than cut it, because the last
// clause is the one a reader needs most. A paragraph that reads as a status
// report is refused, because months later a list of pull requests says nothing
// about what the agent knows. And a credential is refused outright.
//
// No pattern finds a private repository name, so the entry never leaves the
// machine (mode 0600), and the tool's description tells a caller not to quote
// one into a pull request.
//
// A rule can change after an entry was written. Each description keeps the
// `rules` count it passed, so `bellwether knowledge check` reports one written
// before a change that it now refuses, and nothing rewrites a paragraph on its
// own: the finding goes to its author to repair.

import { KNOWLEDGE_DESCRIPTION_MAX, describeKnowledge, joinKnowledge, type KnowledgeDescription, type KnowledgeParts } from './knowledge.ts';

/**
 * The rule set a description was written under. Bump it whenever a rule below
 * changes so that a stored entry which once passed is checked again.
 */
export const KNOWLEDGE_RULES = 1;

/** One thing the rules refuse, in words a caller can act on. */
export interface KnowledgeFinding {
  /** The rule that refused: a missing part, the cap, a status report, a credential. */
  rule: 'missing-part' | 'too-long' | 'status-report' | 'credential';
  /** The part the finding is about, named as the tool names it. */
  part: keyof KnowledgeParts;
  /** One sentence for the caller, which never quotes a credential it found. */
  message: string;
}

/** A paragraph the rules refuse, raised before anything is written. */
export class KnowledgeRefused extends Error {
  readonly findings: readonly KnowledgeFinding[];

  constructor(findings: readonly KnowledgeFinding[]) {
    super(findings.map((finding) => finding.message).join(' '));
    this.name = 'KnowledgeRefused';
    this.findings = findings;
  }
}

/** The tool's name for a part, which a refusal uses so a caller knows what to change. */
const TOOL_NAME: Record<keyof KnowledgeParts, string> = {
  workedOn: 'worked_on',
  canAnswer: 'can_answer',
  wouldReread: 'would_reread',
  doNotResume: 'do_not_resume',
};

/**
 * A status report: what the agent did, rather than what it knows. Two pull
 * request or issue references in one part is the clearest sign, and one such
 * reference in a sentence that also says how it stands. A checklist, a list
 * with a status word in it, and a line that starts `Status:` are the rest.
 */
const PULL_REFERENCES = /(?:^|[\s(,;[])(?:pull request|pr|issue)?\s*#\d+/gi;
const PULL_WORDS = /(?:^|[\s(,;[])(?:pull request|pr|issue)\s*#\d+|#\d+/i;
const STATUS_WORD = /\b(?:merged|merge|CI|checks?|green|red|failing|passing|failed|passed|in progress|waiting on|blocked on|pending|shipped|landed|done|todo|wip)\b/i;
const CHECKLIST = /(?:^|\n)\s*[-*+]\s*\[[ xX]\]/;
const MARKED_LINE = /(?:^|\n)\s*[-*+]\s+\S/;
const STATUS_LINE = /(?:^|\n)\s*(?:status|progress|todo|done|next steps?|remaining)\s*:/i;

const CREDENTIALS: { what: string; pattern: RegExp }[] = [
  { what: 'an RSA, DSA, EC, OpenSSH or PGP private key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { what: 'a GitHub token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { what: 'a GitHub fine-grained token', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { what: 'an AWS access key id', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { what: 'a Slack token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { what: 'an OpenAI or Anthropic key', pattern: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/ },
  { what: 'a Google API key', pattern: /\bAIza[0-9A-Za-z_-]{30,}/ },
  { what: 'a GitLab token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { what: 'an npm token', pattern: /\bnpm_[A-Za-z0-9]{30,}/ },
  { what: 'a bearer token', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i },
];

/** Every rule, run over the four parts, in the order a caller should fix them. */
export function checkKnowledgeShape(parts: KnowledgeParts): KnowledgeFinding[] {
  const findings: KnowledgeFinding[] = [];
  for (const part of Object.keys(TOOL_NAME) as (keyof KnowledgeParts)[]) {
    const value = typeof parts[part] === 'string' ? parts[part].replace(/\s+/g, ' ').trim() : '';
    if (!value) {
      findings.push({
        rule: 'missing-part',
        part,
        message: `A knowledge description needs ${TOOL_NAME[part]}. Say it in one clause${part === 'doNotResume' ? ', naming when a reader should skip this agent' : ''}.`,
      });
      continue;
    }
    if (statusReport(value)) {
      findings.push({
        rule: 'status-report',
        part,
        message: `${TOOL_NAME[part]} reads as a status report rather than what this agent knows. Name what it worked on and what it can answer months from now, not the pull requests, checks or checklist of the day it finished.`,
      });
    }
    const credential = CREDENTIALS.find((entry) => entry.pattern.test(value));
    if (credential) {
      findings.push({
        rule: 'credential',
        part,
        message: `${TOOL_NAME[part]} looks like ${credential.what}, which is a credential and never goes into an entry. Describe the agent without the value, and keep the value where it lives.`,
      });
    }
  }
  const joined = joinKnowledge(parts);
  if (joined.length > KNOWLEDGE_DESCRIPTION_MAX) {
    findings.push({
      rule: 'too-long',
      part: 'doNotResume',
      message: `The four parts join into ${joined.length} characters and the limit is ${KNOWLEDGE_DESCRIPTION_MAX}. Shorten them rather than have Bellwether cut the last clause, which is the one a reader needs most.`,
    });
  }
  return findings;
}

/** Whether one part reads as a status report. */
function statusReport(value: string): boolean {
  if (CHECKLIST.test(value) || STATUS_LINE.test(value)) return true;
  const references = value.match(PULL_REFERENCES)?.length ?? 0;
  if (references >= 2) return true;
  if (references >= 1 && STATUS_WORD.test(value) && PULL_WORDS.test(value)) return true;
  // A list of short lines that says how things stand is a report even with no pull request in it.
  if (MARKED_LINE.test(value) && STATUS_WORD.test(value)) return true;
  return false;
}

/**
 * A description the rules accept, ready to write, or a `KnowledgeRefused` that
 * names every finding at once so the caller fixes them in one turn.
 */
export function shapeKnowledge(parts: KnowledgeParts, writtenBy: KnowledgeDescription['writtenBy'], at?: string): KnowledgeDescription {
  const findings = checkKnowledgeShape(parts);
  if (findings.length) throw new KnowledgeRefused(findings);
  const description = describeKnowledge(parts, writtenBy, at ?? new Date().toISOString());
  return { ...description, rules: KNOWLEDGE_RULES };
}

/**
 * The findings a stored description draws under today's rules. One written
 * under older rules and still clean is not a finding, so only a paragraph
 * today's rules refuse comes back, and the finding says its rules changed.
 */
export function knowledgeFindings(key: string, description: KnowledgeDescription): (KnowledgeFinding & { key: string })[] {
  const findings = checkKnowledgeShape(description).map((finding) => ({ ...finding, key }));
  if (!findings.length) return findings;
  const stale = (description.rules ?? 0) < KNOWLEDGE_RULES;
  return findings.map((finding) => ({ ...finding, key, message: stale ? `${finding.message} This entry was written under an older rule set, so it passed when it was written.` : finding.message }));
}
