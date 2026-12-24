// The names of the tools whose handlers live in daemon modules (issue #712).
//
// An adapter offers these tools and never runs them, so it needs their names
// without the modules that serve them: retire.ts, restart.ts and the rest
// carry the daemon's code. Each handler module imports its name from here,
// and src/integrations/tool-definitions.ts builds the list from the same
// names, so the two never drift apart.

export const FREE_TOOL = 'agent_free';
export const PEER_SEND_TOOL = 'peer_send';
export const GIVE_TOOL = 'agent_give';
export const RETURN_TOOL = 'agent_return';
export const REQUEST_DEPTH_TOOL = 'agent_request_depth';
export const PEER_TOOL = 'agent_peer';
export const RESTART_TOOL = 'agent_restart';
export const COMPACT_TOOL = 'agent_compact';
export const RETIRE_TOOL = 'request_retirement';
export const SEARCH_AGENT_TOOL = 'search_agent';
/** One call patches an agent's depth, watch thresholds and knowledge paragraph (issue #593). */
export const AGENT_PATCH_TOOL = 'agent_patch';
/** The tool a child calls to ask for a value. */
export const SECRET_REQUEST_TOOL = 'secret_request';
/** The tool a parent calls to have a value sealed to a child, from its own environment or a ciphertext it already holds. */
export const SECRET_GRANT_TOOL = 'secret_grant';
/** The tool a parent calls to get the public key of a child's open request, for a card. */
export const SECRET_RECIPIENT_TOOL = 'secret_recipient';
/** The tool a parent calls to revoke one grant. */
export const SECRET_REVOKE_TOOL = 'secret_revoke';
export const WATCH_ADD_TOOL = 'watch_add';
export const WATCH_LIST_TOOL = 'watch_list';
export const WATCH_READ_TOOL = 'watch_read';
export const WATCH_REMOVE_TOOL = 'watch_remove';
export const WATCH_TOOL_NAMES = [WATCH_ADD_TOOL, WATCH_LIST_TOOL, WATCH_READ_TOOL, WATCH_REMOVE_TOOL] as const;
export const WORKFLOW_START_TOOL = 'workflow_start';
export const WORKFLOW_LIST_TOOL = 'workflow_list';
export const WORKFLOW_STOP_TOOL = 'workflow_stop';
export const WORKFLOW_TOOL_NAMES = [WORKFLOW_START_TOOL, WORKFLOW_LIST_TOOL, WORKFLOW_STOP_TOOL] as const;
/** The call a child's adapter makes when its harness opens or closes a dialog. */
export const PROMPT_NOTICE = 'child_prompt';
/**
 * The call a child's adapter makes for each event of its turn (issue #693). No
 * model sees it. The daemon folds the event into the clock of the caller's
 * child id and pane, as its hello named them, with no registry read, because
 * it comes once per tool call.
 */
export const ACTIVITY_NOTICE = 'child_activity';
/**
 * The call a session's own adapter makes when its harness names the session
 * after its hello, because pi runs the extension loaded with `-e` before the
 * extension that mints the name. It is not a tool any model sees, and a daemon
 * that predates it answers `unknown_tool`, which the adapter ignores.
 */
export const SESSION_NAME_CALL = 'session_name';

/**
 * The feature a daemon lists when it judges its children for a parent on
 * another machine and sends each verdict through its relay outbox (issue
 * #693). A parent's daemon that reads it from that machine offers no stuck,
 * inactive or idle event of its own for a child there.
 */
export const RELAY_VERDICT = 'relay-report.verdict';

/**
 * What a parent's daemon lists in its subscribe when it also takes the
 * `blocked` and `exited` verdicts (issue #762). A daemon that reads it from
 * the parent tells those two as well, and says in its `judging` entry that it
 * covers them, so the parent holds no subscription on its herdr.
 */
export const RELAY_VERDICT_ENDS = 'relay-report.ends';

/**
 * What a parent's daemon lists in its subscribe when it takes a depth request
 * that a child on the far machine forwards for its own child there, and sends
 * the answer back, a refusal included (issue #843). A far daemon refuses such
 * a forward, by name, to a parent's daemon that does not list it.
 */
export const RELAY_DEPTH_FORWARD = 'relay-report.depthForward';

/**
 * What a parent's daemon lists in its subscribe when it takes a restart
 * request from a child on another machine (issue #880). A far daemon refuses
 * such a request, by name, to a parent's daemon that does not list it, because
 * that daemon would take the entry as a report for its session and restart
 * nothing.
 */
export const RELAY_SELF_RESTART = 'relay-report.restart';

/**
 * What a parent's daemon lists in its subscribe when it takes a compaction
 * request from a child on another machine (agent_compact). A far daemon
 * refuses such a request, by name, to a parent's daemon that does not list it,
 * because that daemon would take the entry as a report and compact nothing.
 */
export const RELAY_SELF_COMPACT = 'relay-report.compact';

/** The scheduled-job tools (docs/scheduled-spawns.md, issue #630). */
export const CRON_ADD_TOOL = 'cron_add';
export const CRON_LIST_TOOL = 'cron_list';
export const CRON_REMOVE_TOOL = 'cron_remove';
export const CRON_TOOL_NAMES = [CRON_ADD_TOOL, CRON_LIST_TOOL, CRON_REMOVE_TOOL] as const;

/**
 * The agent_spawn arguments a scheduled job takes, each with the field of the
 * job's spawn that keeps it. cron_add's schema is agent_spawn's for these
 * names, and src/core/cron-preflight.ts reads a call by the same table.
 */
export const CRON_SPAWN_ARGS = [
  { arg: 'kind', field: 'kind' },
  { arg: 'machine', field: 'machine' },
  { arg: 'via', field: 'via' },
  { arg: 'model', field: 'model' },
  { arg: 'provider', field: 'provider' },
  { arg: 'key_file', field: 'keyFile' },
  { arg: 'cwd', field: 'cwd' },
  { arg: 'workspace', field: 'workspace' },
  { arg: 'workspace_label', field: 'workspaceLabel' },
] as const;
