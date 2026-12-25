// What each daemon serves, and since when. A client never refuses a daemon on
// its version alone: it tries, and only when the daemon answers that it lacks
// something does this table turn the refusal into a message that names the
// operation and the release that brought it. `bellwether doctor` reads the
// same table to say what a pairing of client and daemon loses.
//
// Each entry records the first release that served it, found with
// `git log -S` on the request's parser or the tool's definition and checked
// against the release commits with `git merge-base --is-ancestor`. A daemon
// from 0.1.5 on lists what it serves in its hello, which this table only
// stands in for when a daemon is older than that.
//
// A change in behavior that adds nothing to the wire has no entry here: it is
// written in the draft GitHub release for its version, which no daemon reads.

import { descriptors, type HarnessDescriptor } from '../core/harnesses/kinds.ts';

export interface Feature {
  name: string;
  /**
   * A tool a model calls, a request on the wire, a notice an adapter sends as
   * a call that no model sees, or an argument of a tool, named `tool.argument`.
   * An older daemon ignores an argument it does not know rather than refusing
   * it, so the client checks an argument before it sends the call.
   */
  kind: 'tool' | 'request' | 'notice' | 'argument';
  /** The first protocol whose daemons serve it. */
  protocol: number;
  /** The first release that served it. */
  version: string;
  /**
   * One sentence for a person reading the release: what the feature lets
   * someone do.
   */
  summary: string;
  /**
   * The pull requests that brought it. The release script stops on a pull
   * request merged since the last release that neither the draft release body
   * links nor an entry under that version names, so a wire change records its
   * own pull requests here.
   */
  prs?: readonly number[];
}

/** The features one release brought on one protocol, each name with its summary. */
function brought(kind: Feature['kind'], protocol: number, version: string, summaries: Record<string, string>, prs?: readonly number[]): Feature[] {
  return Object.entries(summaries).map(([name, summary]) => ({ name, kind, protocol, version, summary, ...(prs ? { prs } : {}) }));
}

/** The pull request that brought the packaged slack-bot plugin and the owner in a plugin's init frame. */
const PR_SLACK_BOT = 604;
const PR_INBOX_SPAWNER = 621;
/** The pull request that has a far child judged on its own machine (issue #693). Set when it opens. */
const PR_FAR_JUDGE = 768;
/** The pull request that has the far judge tell a far child's dialogs and the end of its pane, and say when a far daemon stops answering (issue #762). */
const PR_FAR_ENDS = 783;
/** The pull request that has the daemon on a child's machine gate a parent's message before typing it (issue #828). */
const PR_RELAY_PANE_GATE = 831;
/** The pull request that has a far child forward its own child's depth request across the relay (issue #843). */
const PR_DEPTH_FORWARD = 845;
/** The pull request that lets a child on another machine restart itself (issue #880). */
const PR_FAR_SELF_RESTART = 884;
/** The pull request that has a far daemon say a compaction's result is unknown. */
const PR_FAR_COMPACT_UNKNOWN = 990;
/** The pull request that adds agent_compact and bellwether compact. */
const PR_AGENT_COMPACT = 906;
/** The pull request that carries the bare model across a restart of a child on another machine (issue #883). */
const PR_FAR_RESTART_BARE_MODEL = 887;
const PR_CLAIM_NESTING = 894;
/** The pull request that finds a resume target in a child record or its transcript (issue #861). Set when it opens. */
const PR_RESUME_TRANSCRIPT = 865;
/** The pull request that has a restart nudge the session it brought back. */
const PR_RESTART_NUDGE = 856;

/** The pull request that made agent_peer ask a session the caller does not hold before it links (issue #836). */
const PR_PEER_CONSENT = 839;

/** The pull request that let a session report the name its own harness gave it. */
const PR_SESSION_NAME = 421;

/** The pull request that let a job tick the session that set it, or a child (issue #809). */
const PR_SCHEDULE_SELF = 812;
/** The pull request that made a scheduled job's tick message its agent or spawn a new one (issue #629). */
const PR_SCHEDULE_TICK = 649;

/** The pull request that brought the knowledge write, its rule set and the lineage stages (issue #501). */
const PR_KNOWLEDGE_WRITE = 525;

/** The pull request that brought channels a person adds once and a restart changes (issue #561). */
const PR_CHANNELS = 567;

/** The pull request that let another tool push knowledge entries through the daemon (issue #501). */
const PR_KNOWLEDGE_PUT = 901;
/** The pull request that lets a restart add and remove launch arguments (issue #884). */
const PR_RESTART_ARGS = 903;

/** The pull request that brought the knowledge search and the consultation (issue #501). */
const PR_KNOWLEDGE_CONSULT = 557;

/** The pull request that let `agent_spawn` resume an entry as a consulting child, on the machine its card names (issue #501). */
const PR_KNOWLEDGE_RESUME = 607;


/** The pull request that let a session with no adapter adopt a pane from its own shell (issue #575). */
const PR_ADOPT_SHELL = 578;

/** The pull request that made a channel resolve on the machine that runs the child (issue #574). */
const PR_CHANNELS_WHERE_CHILD_RUNS = 589;

/** The pull request that made the daemon the only writer of a relay record (issue #486). */
const PR_RELAY_RECORD_WRITER = 725;

/** The pull request that brought a give, which moves a child to another session in one call (issue #600). */
const PR_GIVE = 611;

/** The pull request that brought freeing (issue #262). */
const PR_FREE = 282;

/** The pull request that let a child end its supervision itself. */
const PR_TWO_WAY = 331;

/** The pull request that brought secrets sealed to a child's per-request key (issue #209). */
const PR_SECRETS = 316;

/** The pull request that made a revocation wait for the delete it can see (issue #321). */
const PR_REVOKE = 324;

/** The pull request that lets a relay peer read what a machine serves at the connect (issue #318). */
const PR_RELAY_HELLO = 418;

/** The pull request that keeps a freed child out of its former parent's supervision on the wire (issue #322). */
const PR_FREEING_WIRE = 329;

/** The pull request that gave a secret grant the one adapter process that can open it, and a refusal its next connection (issues #319, #320). */
const PR_SECRET_PROCESS = 368;

/** The pull request that made the relay speak the lower of two daemon protocols (issue #414). */
const PR_NEGOTIATION = 417;

/** The pull request that lets a parent session teleport itself, with the destination taking its registry (issues #235, #383). */
const PR_PARENT_TELEPORT = 389;

/** The pull request that brought watch plugins: the supervisor, the store group, the tools and the push (issue #536). */
const PR_WATCHES = 539;

/** The pull request that brought plugin tools, attached plugins and their messages (issue #536). */
const PR_PLUGIN_TOOLS = 542;

/** The pull request that brought resume on request (issue #536). */
const PR_RESUME = 545;

/** The pull request that lets a person's answer bring a session back where its parent link says (issue #596). */
const PR_RESUME_PERSON = 620;
/** The pull request that marks each resume before it starts, so the next daemon runs one that waited (issue #971). */
const PR_RESUME_MARKS = 1020;
/** The process of the command that asks for a start. SET-BEFORE-PUSH: this is the issue's number, and `prs` needs the pull request's. */
const PR_COMMAND_PID = 1024;
/** The folder of `bellwether resume --cwd` reaches the daemon. SET-BEFORE-PUSH: this is the issue's number, and `prs` needs the pull request's. */
const PR_RESUME_CWD = 1032;
/** A resume registers a live far child again. SET-BEFORE-PUSH: this is the issue's number, and `prs` needs the pull request's. */
const PR_FAR_REGISTER = 1045;

const BASE: readonly Feature[] = [
  // In 0.1.3 or earlier, on protocol 2, the oldest a daemon serves.
  ...brought('request', 2, '0.1.3', {
    hello: 'A session connects to the daemon and receives its protocol number.',
    call: 'A session calls a tool through the daemon.',
    receipt: 'An adapter marks an event read once it reaches the parent.',
    bye: 'A session leaves the daemon.',
    drain: 'The daemon stops taking connections and exits once its calls in flight answer.',
    watch: 'A session follows the status of one pane, such as its own.',
  }),
  ...brought('tool', 2, '0.1.3', {
    agent_spawn: 'A parent starts a child agent in a herdr tab.',
    agent_adopt: 'A parent takes on an agent that already runs as its child.',
    agent_list: 'A parent lists its children and their states.',
    agent_read: 'A parent reads what a child shows or wrote.',
    agent_send: 'A parent sends a message to a child.',
    agent_stop: 'A parent stops a child.',
    parent_report: 'A child reports to its parent.',
    request_retirement: 'A child asks the daemon to retire it once its pane exits.',
  }),
  // 0.1.4, protocol 3: `bellwether report` posts without a session.
  ...brought('request', 3, '0.1.4', {
    report: '`bellwether report` posts a report without a session.',
  }),
  // 0.1.5, protocol 4: the relay turned round, and doctor lists sessions.
  ...brought('request', 4, '0.1.5', {
    'relay-subscribe': "A parent's daemon collects the reports waiting on another machine.",
    'relay-ack': "A parent's daemon acknowledges a report, so the other machine deletes its copy.",
    'relay-read': "A parent's daemon reads a child on another machine over the open connection.",
    'relay-status': '`bellwether doctor` shows the state of each relay connection.',
    sessions: '`bellwether doctor` lists the sessions connected to the daemon.',
  }),
  ...brought('tool', 4, '0.1.5', {
    agent_restart: 'A parent restarts a child, or a session restarts itself, under the same child id.',
    agent_move: "A parent moves a child's session to another machine.",
    // A child at its depth ceiling asks for more, and a parent grants or refuses.
    agent_request_depth: 'A child that reached its depth ceiling requests a higher one.',
    agent_grant_depth: 'A parent grants or refuses a request for more depth.',
  }),
  // A pi child's extension reports an open dialog; an older daemon refuses it, and the extension ignores the refusal.
  ...brought('notice', 4, '0.1.5', {
    child_prompt: "A pi child's extension reports an open dialog.",
  }),
  // A Claude Code child's Notification hook names its source. An older daemon
  // would record the dialog as pi's, which only pi's own closing notice clears.
  ...brought('argument', 4, '0.1.5', {
    'child_prompt.source': "A Claude Code child's Notification hook names the harness whose dialog is open.",
  }),
  // An older daemon would start the child in the parent's workspace and say nothing.
  ...brought('argument', 4, '0.1.5', {
    'agent_spawn.workspace': 'A spawn starts the child in a named workspace, or in a new one.',
    'agent_spawn.workspace_label': 'A spawn sets the label of the workspace it creates.',
  }),
  // An older daemon would start the child bare, off the route it was asked for, and say nothing.
  ...brought('argument', 4, '0.1.5', {
    'agent_spawn.via': 'A spawn starts the child through a route from the routes file.',
    'agent_spawn.key_file': "A spawn passes a key file to the route, and the record keeps only the file's path.",
    'agent_restart.via': 'A restart starts the child again through a route from the routes file.',
    'agent_restart.model': 'A restart starts the child again on another model.',
    'agent_restart.key_file': 'A restart passes a key file to the route.',
    'agent_restart.provider': 'A restart starts the child again on another provider.',
  }),
  // 0.1.6: another program asks for the agent tree instead of reading the registry files.
  ...brought('request', 4, '0.1.6', {
    ancestry: "`bellwether ancestry <agent> --json` answers an agent's tree from the daemon, so another program no longer reads the registry files.",
  }),
  // After 0.1.5: a parent's daemon adopts a pane on another machine and asks that machine who watches it.
  ...brought('request', 4, '0.1.6', {
    'relay-adopt': "`agent_adopt` takes a pane on another machine, and that machine's daemon answers who already watches it.",
  }),
  // An older daemon would start the child without the paths, and its read of them would be asked about.
  ...brought('argument', 4, '0.1.7', {
    'agent_spawn.reads': "A spawn adds paths to the child's read set, which its launch settings list.",
    'agent_restart.reads': "A restart replaces the paths in the child's read set.",
  }, [150]),
  // A child's adapter acknowledges a parent's message that entered its session, rather than its pane.
  ...brought('request', 4, '0.1.7', {
    'message-ack': "A parent's message enters a Claude Code, pi or omp child's session, where herdr used to type it into the pane, and the child's adapter acknowledges it.",
  }, [136]),
  // A far daemon that predates it answers unknown_type, and the parent types the message.
  ...brought('request', 4, '0.1.7', {
    'relay-message': "The daemon on a child's machine puts a parent's message in that child's session, where herdr used to type it into the far pane.",
  }, [144]),
  // An older daemon ignores the argument, and moves without checking what stays behind.
  ...brought('argument', 4, '0.1.10', {
    'agent_move.accept_loss': 'A move goes ahead even though the child would leave a background job or unpushed worktree work behind, and the reply lists them.',
  }, [232]),
  // A far daemon that predates it answers unknown_type, and the parent refuses the restart by name.
  ...brought('request', 4, '0.1.10', {
    'relay-restart': "`agent_restart` restarts a child on another machine: the daemon there closes its pane, opens a new tab and resumes the same session under the same child id.",
  }, [203]),
  // A far daemon that predates it ignores the field and answers only the request, as before.
  ...brought('argument', 4, '0.1.10', {
    'relay-restart.requestId': "When a connection ends before a restart's answer arrives, the parent's daemon takes that answer from the far machine's relay outbox once the connection returns.",
  }, [214]),
  // A far daemon that predates it answers unknown_type, and the parent keeps the message in doubt rather than type a second copy.
  ...brought('request', 4, '0.1.10', {
    'relay-message-again': "When a connection ends before a message's answer arrives, the parent's daemon sends the message again once the connection returns, and the far machine pushes it only if it never did.",
  }, [221]),
  // A parent's daemon that predates it takes the entry as a needs-input report, and the child's daemon tells the child so.
  ...brought('argument', 4, '0.1.10', {
    'relay-report.retire': "A child on another machine calls request_retirement, and the request waits in that machine's relay outbox for the parent's daemon, which retires the worktree a moved child left on its own machine.",
    'relay-ack.answer': "The acknowledgement of a retirement request from another machine brings the parent daemon's reply back to the child.",
  }, [239]),
  // A parent's daemon that predates it takes the entry as a needs-input report, and the child's daemon tells the child so.
  ...brought('argument', 4, '0.1.10', {
    'relay-report.teleport': "A child on another machine calls agent_teleport for itself, and the request waits in that machine's relay outbox for the parent's daemon, which teleports the child once its turn ends.",
  }),
  // A far daemon that predates it answers unknown_type, and the parent leaves that worktree in place, refused by name.
  ...brought('request', 4, '0.1.11', {
    'relay-retire': "Once a child's pane closes, the daemon on each other machine where the child worked retires its worktree there at the parent's request, after retirement's checks on that machine.",
  }, [288]),
  ...brought('argument', 4, '0.1.11', {
    'relay-report.retireAnswer': "A far retirement's answer waits in that machine's relay outbox until the parent's daemon writes it on the child's record.",
  }, [288]),
  // A far daemon that predates it answers unknown_type, and the parent leaves its started child there as it is.
  ...brought('request', 4, '0.1.11', {
    'relay-confirm': "Once the relay to a machine is back, the daemon there reports whether each child the parent started there still runs in its pane. A child whose pane went elsewhere ends with the reason.",
  }, [306]),
  // A daemon that predates it answers unknown_type, and the sender keeps the report in its outbox.
  ...brought('request', 4, '0.1.11', {
    'relay-forward': "A report whose parent's daemon never dials this machine goes out over a link this machine already has to the parent's machine, so a child that resumed after its parent marked it exited still reaches the parent.",
  }, [314]),
  // A parent seals a value to a child's per-request key, and the child reads it
  // from a file (issue #209). An older daemon does not list the tools, and the
  // adapter refuses each by name.
  ...brought('tool', 4, '0.1.11', {
    secret_request: 'A child requests a named secret from its parent. The request gives a purpose and a recipient key that the child\'s adapter made for that one attempt.',
    secret_grant: 'The parent seals a value to a request\'s key, taking the value from its own environment or from a ciphertext that a card produced.',
    secret_recipient: 'The parent reads a child\'s recipient key, so a card can seal a value to that key.',
    secret_revoke: 'The parent revokes a granted value, which leaves its record and deletes the child\'s file.',
  }, [PR_SECRETS]),
  // The six calls an adapter and the daemon trade over a secret. No model
  // sees them; an older daemon answers unknown_tool, and the adapter's tool
  // says what went wrong.
  ...brought('notice', 4, '0.1.11', {
    secret_open: 'The parent\'s adapter opens or reuses a request and receives the recipient key that the child\'s adapter made.',
    secret_find: 'The parent\'s adapter reads the request a child made for a name, without opening a new one.',
    secret_seal: 'The parent\'s adapter hands the daemon a sealed value for one request.',
    secret_decline: 'The parent\'s adapter refuses a request, with its reason.',
    secret_key: 'The child\'s adapter answers a key request with the public half of a fresh pair.',
    secret_taken: 'The child\'s adapter reports the path where it wrote the value, or why the ciphertext did not open.',
  }, [PR_SECRETS]),
  // A revocation closes only on the delete it can see (issue #321).
  ...brought('notice', 4, '0.1.11', {
    secret_dropped: 'The child\'s adapter reports that it deleted a revoked value, or why it could not, so the parent\'s record closes the grant only on a confirmed delete.',
  }, [PR_REVOKE]),
  // A far daemon that predates them answers unknown_type, and the parent refuses the grant by name, changing nothing.
  ...brought('request', 4, '0.1.11', {
    'relay-secret-open': 'The daemon on a child\'s machine answers a key request from the parent\'s daemon with the key that the child\'s adapter made.',
    'relay-secret': 'Sealed ciphertext crosses to the machine where the child runs, so its adapter can write the plaintext there.',
    'relay-secret-revoke': 'A revocation crosses to the machine where the child runs, and that machine deletes the file.',
  }, [PR_SECRETS]),
  ...brought('argument', 4, '0.1.11', {
    'relay-report.secretRequest': 'A request from a child on another machine waits in that machine\'s relay outbox for the daemon that keeps its record.',
    'relay-report.secretTaken': 'The path where the child\'s adapter wrote the value crosses back to the machine that keeps its record, and so does the reason a ciphertext failed.',
  }, [PR_SECRETS]),
  ...brought('argument', 4, '0.1.11', {
    'relay-report.secretDropped': 'Whether a child on another machine deleted a revoked value, and why not, crosses back so the parent\'s record closes the grant only on a confirmed delete.',
  }, [PR_REVOKE]),
  // A peer reads what a machine serves at the connect, so a request it lacks never goes out (issue #318).
  ...brought('argument', 4, '0.1.16', {
    'relay-hello.features': 'The daemon on a child\'s machine answers the relay subscribe with the list of requests it serves. A parent then refuses one that machine lacks, quoting the build it runs, and every report on that link keeps arriving.',
  }, [PR_RELAY_HELLO]),
  // A daemon that predates it answers unknown_type, and `bellwether resume` names the release that brought it.
  ...brought('request', 4, '0.1.10', {
    resume: '`bellwether resume <session>` brings back a session that has lost its pane, from its own record, and reports the pane and tab it opened.',
  }, [208]),
  // A client from 0.1.15 on names the pi model a teleported child runs on where the pair it used is not offered.
  // A daemon that predates it ignores the table, so the client checks the argument before it sends the call.
  ...brought('argument', 6, '0.1.15', {
    'agent_teleport.model_map': 'A teleport takes the provider and model a pi child runs on at the destination, for a destination that does not offer the pair its session used, and the child record keeps the change.',
  }, [400]),
  // A parent session teleports itself, and the destination takes its record (issues #235, #383).
  // A daemon that predates these answers unknown_type, and the source refuses the crossing by name.
  ...brought('argument', 6, '0.1.15', {
    'agent_teleport.parent': 'A parent session moves itself to another machine, and the destination takes its record and everything beside it. Each machine that runs a child of the session then records which machine serves the tree.',
    // A parent teleports a child that works, and withdraws the request before the crossing claims it (issue #398).
    'agent_teleport.cancel': 'A parent withdraws the teleport it asked for on a child that still works, and the child stays where it runs. The request waits for the child\'s turn to end, and the cancel ends that wait. A daemon that predates the argument ignores it and teleports the child at once, so a client refuses the call by name instead.',
  }, [PR_PARENT_TELEPORT]),
  // A freeing drops the freed session's own record of the session that freed it, matched on every address the request carries (issue #394).
  // A daemon that predates the field matches only the address the request already named, and keeps the mirror.
  ...brought('argument', 6, '0.1.15', {
    'relay-free.byAddresses': "A freeing on a far machine lists the addresses that name the freeing session, so the freed session's own registry there drops it as a child of its own, whichever of them that record stores.",
  }, [395]),
  ...brought('request', 6, '0.1.15', {
    'crossing-copy': 'The machine a parent session moves to writes the crossing list and verifies every byte of it.',
    'crossing-take': 'The machine a parent session moves to takes its record and starts the session there. It then tells every child machine and commits the crossing.',
    'crossing-tell': 'A machine that runs a child of a moved parent records which machine serves the tree now.',
  }, [PR_PARENT_TELEPORT]),
  // A daemon that predates it does not list the tool, and the client refuses agent_teleport by name.
  ...brought('tool', 4, '0.1.10', {
    agent_teleport: "A parent moves a live or stopped child to another machine, and the child's first input there is a notice that gives where it came from and where it is now.",
  }, [240]),
  // Freeing a child (issue #262). A daemon that predates them does not list the tools, and a client refuses them by name.
  ...brought('tool', 4, '0.1.11', {
    agent_free: 'A parent frees a child, which leaves its registry and becomes a peer with an address: its turns no longer wake the parent, and its briefs and reports are no longer the parent\'s.',
    peer_send: "A parent and the child it freed send each other messages, and the target's own daemon checks each message's token against the target's record.",
  }, [PR_FREE]),
  // A far daemon that predates relay-free answers unknown_type, and the freeing is refused with nothing changed.
  ...brought('request', 4, '0.1.11', {
    'relay-free': "The daemon on a freed child's machine writes the child's own record of the freeing, with its former parent as a peer.",
  }, [PR_FREE]),
  ...brought('argument', 4, '0.1.11', {
    'relay-message.peer': "A message to a freed child on another machine carries the pair's token, which that machine's daemon checks.",
    'relay-report.peer': "A freed child's message to its former parent waits in its machine's relay outbox, and the parent's daemon checks the pair's token.",
  }, [PR_FREE]),
  // A child on another machine frees itself. The request is a field of a
  // relay-forward entry, sent only to a daemon that stated protocol 5 in its
  // relay-subscribe; one on protocol 4 gets it marked refused by name, because
  // it would take the entry as the report its text describes.
  ...brought('argument', 5, '0.1.11', {
    'relay-report.free': 'A child on another machine asks the daemon with its parent\'s registry to free it, and that daemon writes both peer records and tells both sides.',
    'relay-free.askedBy': "A freeing that a child asked for says so on the freed child's machine, so doctor there reads who asked. A daemon that predates it records the freeing without that fact.",
  }, [PR_TWO_WAY]),
  // A spawn claims its cwd as the child's worktree, and a child names one it made.
  // An older daemon ignores the claim and retires the directory as it always did,
  // which is the loss these issues record, so a client refuses each by name (issues #341, #328).
  ...brought('argument', 6, '0.1.15', {
    'agent_spawn.owns_worktree': "A spawn claims the directory in its cwd as the child's worktree, which retirement removes with its branch once the child exits.",
    'request_retirement.worktree': 'A child names the worktree it made itself, which retirement removes in place of the directory where it stands.',
  }),
  // A parent's daemon that predates the field retires the directory the record holds instead.
  ...brought('argument', 6, '0.1.15', {
    'relay-report.retire-worktree': "A child on another machine names the worktree its retirement removes, and a parent's daemon that serves protocol 5 would remove the directory its record names instead.",
  }),
  // A freeing records the child's harness session, so a read that names only a session is refused once the child is freed (issue #322).
  ...brought('argument', 5, '0.1.11', {
    'relay-free.session': 'A freeing records which harness session the child ran in. The machine that runs the child refuses a transcript read for that session after the freeing.',
  }, [PR_FREE, PR_FREEING_WIRE]),
  // A secret grant belongs to one adapter process of the child's session, and
  // a refusal waits for the child rather than its expiry (issues #319, #320).
  // A daemon that predates these ignores the hello's process id and ends
  // nothing, so a grant it holds stays as it did.
  ...brought('argument', 5, '0.1.15', {
    'hello.instance': "A session's hello specifies the adapter process behind it, so a daemon ends the secret requests and grants an earlier process of the same session left open.",
    'relay-report.secretEnded': "The news that a child's adapter process ended, and which one said hello in its place, crosses to the machine that keeps its record.",
    'relay-secret.kept': "A machine that runs a child keeps a refusal for the child's next connection while no adapter holds one, and reports it in its answer.",
  }, [PR_SECRET_PROCESS]),
  // A far daemon that predates it answers unknown_type, and the doubt stays on the parent's record, because asking that machine to act again could start the session twice (issue #366).
  ...brought('request', 4, '0.1.15', {
    'relay-restart-again': 'The daemon on a child\'s machine answers what a restart left, from the answer it kept or, when it stopped before keeping one, from the panes its herdr shows, so a restart in doubt settles once the relay returns.',
  }, [370]),
  // An observer connection reads the fleet's topology and is refused every act. A daemon that predates it answers unknown_type, and `bellwether observe` names the release that brings it (issue #332).
  ...brought('request', 6, '0.1.15', {
    observe: 'An observer watches the fleet\'s topology change, and the daemon refuses it every request that acts.',
  }),
  // A far daemon that predates the field answers the adoption without it, and the parent then names the resume alone (issue #149).
  ...brought('argument', 6, '0.1.15', {
    'relay-adopt.nextStart': "A far machine's answer to an adoption gives the line that starts the adopted session there with a Bellwether adapter, and the reason it has no such line.",
  }, [381]),
  // A daemon that predates the field reads the session's own child record instead, and a session on another machine then starts its bare pi child without a route (#401).
  ...brought('argument', 6, '0.1.15', {
    'call.route': 'A session reports the route it runs on with each call, so a child of its own inherits the route of that session.',
  }, [403]),
  // A parent changes a live child's watch thresholds, and an adoption sets the
  // inactivity one. A daemon that predates the tool does not list it, so the
  // client refuses it by name, and one that predates the argument ignores it.
  ...brought('tool', 6, '0.1.15', {
    agent_watch: "A parent changes how closely Bellwether watches a live child: its stuck and inactivity thresholds take effect at the next watcher pass, and the record keeps them across a restart.",
  }, [402]),
  // A daemon from before it refuses a subscribe that states a newer protocol, and a fixed dialer steps down on the same connection to what that machine serves (issue #414).
  ...brought('argument', 6, '0.1.17', {
    'relay-subscribe.protocol': 'A daemon and a machine a release behind keep the lower protocol, so one upgraded machine keeps collecting reports from children on machines that run an older release.',
  }, [PR_NEGOTIATION]),
  ...brought('argument', 6, '0.1.15', {
    'agent_adopt.inactive_minutes': "An adoption sets the child's inactivity threshold, as a spawn already does.",
  }, [402]),
  // A session's own harness names it after its hello, and the record and the
  // topology keep that name. An older daemon answers unknown_tool, and the
  // adapter ignores the refusal, so the record carries no name as before.
  ...brought('notice', 6, '0.1.16', {
    session_name: "A session's adapter reports the name its harness gave the session, so an observer reads that name instead of a session id prefix.",
  }, [PR_SESSION_NAME]),
  // A machine that keeps a relay record reads the child ids its parent's registry
  // holds, so a record for a child that parent dropped is provably stale. A daemon
  // that predates the field keeps every record, as it does today (issue #428).
  ...brought('argument', 4, '0.1.17', {
    'relay-subscribe.children': "A parent's daemon names the live children its registry holds on another machine, and that machine removes a relay record for a child its parent no longer names or runs.",
    'relay-subscribe.drain': "A parent's daemon says when its subscribe only updates the child list, so the machine there sends only what that parent has not taken yet.",
  }),
  // A freeing answers with the mirror records it dropped on the freed session's machine, so the machine that ran it releases the
  // adoption claims those ids name (issue #397). A daemon that predates the field answers `freed` alone, and the claim stays as it did.
  ...brought('argument', 6, '0.1.17', {
    'relay-free.mirrors': "A freeing on a far machine lists the freed session's records it dropped there, so the machine that ran the freeing releases the adoption claims those ids stand for.",
  }, [460]),
  // A start's brief waits on the child's machine for its session rather than
  // being typed into a pane that may still draw its startup screen (issue
  // #459). A daemon that predates the field answers without `held`, and the
  // parent types, then requires a turn from herdr after the typing.
  ...brought('argument', 4, '0.1.21', {
    'relay-message.hold': "A start's brief waits on a child's machine for its session when the harness is still starting there, so the keystrokes stay out of a pane that may still draw its startup screen.",
  }, [472]),
  // A restart of a parent session takes a route and a model, as a child's does.
  // An older daemon refuses them for a parent, and the client names the release
  // that serves them for a session restarting itself.
  ...brought('argument', 6, '0.1.23', {
    'agent_restart.session_route': 'A parent session restarts itself on another route, or on none, and on another model, and the record keeps what it started on.',
    // An older daemon ignores the list, and the restart it serves carries only
    // Bellwether's own channel entry, so every other channel a session loaded
    // is dropped (issues #516, #517).
    'hello.channels': 'A session reports every channel entry its command line loaded, so a restart rebuilds all of them and keeps each channel the session had.',
  }),
  // A restart adds or removes the channels a session's launch line names, and
  // the user-level list in Bellwether's home gives every session the channels a
  // person wrote once (issue #561). A daemon that predates the arguments
  // ignores them, and the restart it serves drops every channel the session had
  // beyond Bellwether's own, so the client refuses them by name.
  ...brought('argument', 6, '0.1.25', {
    'agent_restart.add_channels': "A restart adds channel entries to a session's launch line, and its record keeps them for every later restart.",
    'agent_restart.remove_channels': "A restart takes channel entries off a session's launch line, and its record keeps them off every later restart.",
    'relay-restart.channels': 'A restart of a child on another machine loads the channel entries the parent decided, and Bellwether refuses it by name when that machine predates the field.',
  }, [PR_CHANNELS]),
  // A channel resolves on the machine that runs the child, as a route does
  // (issue #574). A spawn names the entries it adds, and the machine that runs
  // the child resolves each against its own settings and refuses one it cannot
  // load. A restart on another machine carries the change, and that machine
  // decides from its own list. A daemon that predates either ignores it, and
  // the launch it serves carries this machine's list instead, so the client
  // refuses each by name.
  ...brought('argument', 6, '0.1.27', {
    'agent_spawn.add_channels': "A spawn adds channel entries to a child's launch line, and the machine that runs the child resolves each one against its own settings before the tab opens.",
    'relay-restart.channel-change': 'A restart of a child on another machine sends a channel change from its caller, and that machine resolves the entries against its own list and its own installs.',
  }, [PR_CHANNELS_WHERE_CHILD_RUNS]),
  // A restart adds arguments to a session's launch line and removes flags from
  // it, and the record keeps what it decided so every later launch carries the
  // same line (issue #884). A daemon that predates the arguments ignores them,
  // and the restart it serves drops the arguments the session was spawned with,
  // so the client refuses them by name.
  ...brought('argument', 6, '0.1.47', {
    'agent_restart.add_args': "A restart adds arguments to a session's launch line, and its record keeps them for every later restart and resume.",
    'agent_restart.remove_args': "A restart takes flags off a session's launch line, and its record keeps them off every later restart and resume.",
    'relay-restart.args': 'A restart of a child on another machine carries the launch arguments the parent decided, and Bellwether refuses it by name when that machine predates the field.',
  }, [PR_RESTART_ARGS]),
  // A job's notice to its owner is an outbox event that names the job, which a
  // daemon from before it never writes (issue #629).
  ...brought('argument', 6, '0.1.36', {
    'outbox.event=schedule': 'A scheduled job that holds, or that pauses after three spawns without a report, tells the session that owns it once, in an event that gives the job rather than a child.',
  }, [PR_SCHEDULE_TICK]),
  // A give moves a child to another session in one step (issue #600). A daemon
  // that predates the tools does not list them, so no session is offered one.
  // A child on another machine needs that machine to move its relay record, and
  // a daemon there that predates the request answers unknown_type, which the
  // giving session refuses by name, with nothing changed.
  ...brought('tool', 6, '0.1.28', {
    agent_give: 'One call gives a child to another session, and everything its record holds goes with it, under the same child id.',
    agent_return: 'The session that took a child can return it to the giver, naming a reason. A return is rare and discouraged.',
  }, [PR_GIVE]),
  ...brought('request', 6, '0.1.28', {
    'relay-give': "A give works for a child on another machine: that machine routes its reports to the new parent from then on.",
  }, [PR_GIVE]),
  // A session registers a watch at runtime, and each event of its plugin
  // reaches the session through the adapter it already loaded
  // (docs/design/watch-plugins.md, issue #536). A daemon that predates the
  // tools does not list them, so no session is offered one; an adapter that
  // predates the push never accepts `watch`, so the events wait in the inbox.
  ...brought('tool', 6, '0.1.25', {
    watch_add: 'A session starts watching an outside source, such as a pull request, a Slack app or a log query, through a plugin the daemon runs and a cursor it keeps.',
    watch_list: "A session lists its watches with each one's state, unread count and restarts, and the plugins and presets its machine offers.",
    watch_read: 'A session reads the events that wait in its watches, fenced as data, and marks them read.',
    watch_remove: 'A session stops a watch and drops its cursor and unread events.',
  }, [PR_WATCHES]),
  // The push is no request a daemon parses: an adapter asks for it by naming `watch` in its hello.
  ...brought('argument', 6, '0.1.25', {
    'hello.accepts=watch': "The daemon pushes a watch's events, as `watch-event`, to an adapter that accepts them, which puts them in the session as data rather than typing them into a pane.",
  }, [PR_WATCHES]),
  ...brought('request', 6, '0.1.25', {
    'watch-ack': 'An adapter tells the daemon when a watch event enters the harness queue and when the model reads it, so the inbox shrinks and a paused plugin resumes.',
    'relay-watch': "A parent adds a watch for a child on another machine, and that machine's daemon runs the plugin and delivers to the child there.",
    'watch-remove': '`bellwether watch remove` ends a watch for a person, whichever session owns it.',
  }, [PR_WATCHES]),
  // A parent's daemon asks the machine that holds a knowledge entry to resume
  // it as a consultation there, which is one request rather than a local half
  // that would turn away every entry a card places elsewhere (issue #501). A
  // daemon that predates it answers unknown_type, and the parent refuses by
  // machine, version and the release that serves it.
  ...brought('request', 6, '0.1.27', {
    'relay-knowledge-resume': 'An `agent_spawn` with a knowledge entry key brings that session back as a consulting child of the caller, where the session ran, and a start on another machine crosses as one relay request that answers with the pane.',
  }, [PR_KNOWLEDGE_RESUME]),
  // A plugin's tools join a session's list while it runs, and an attached
  // service connects with a token a person granted (docs/plugins.md). A daemon
  // that predates these answers unknown_type, and the plugin or the command
  // names the release that brings them.
  ...brought('request', 6, '0.1.27', {
    'plugin-hello': 'An attached plugin, a service that runs on its own, connects to the daemon with the token a person granted and declares its tools.',
    'plugin-tools': 'An attached plugin declares its whole tool list again, and each session it serves gets the change without a restart.',
    'tool-result': "An attached plugin sends the result of a session's call to one of its tools.",
    message: 'An attached plugin sends a message to one session, which arrives fenced as data, waits while the session is away and keeps per-plugin limits.',
    heartbeat: 'An attached plugin says it is alive.',
    'plugin-grant': '`bellwether plugin grant` records a grant with the hash of a token it prints once.',
    'plugin-revoke': '`bellwether plugin revoke` ends a grant, closes its connection and takes its tools out of every list.',
  }, [PR_PLUGIN_TOOLS]),
  // A trusted plugin asks the daemon to bring a retired agent back with an
  // answer as its first message (docs/plugins.md). A daemon that predates it
  // answers unknown_type, and the plugin keeps the answer for a person.
  ...brought('request', 6, '0.1.27', {
    'resume-request': 'A trusted plugin brings a retired agent back with an answer as its first message, under the parent that owned it, rebuilding a removed worktree at the head retirement recorded.',
  }, [PR_RESUME]),
  // A request a person's act asked for brings back a session whose parent link
  // is gone, as a root or a freed session, where another plugin's is refused
  // (issue #596). A daemon that predates the field drops it and keeps the refusal.
  ...brought('argument', 6, '0.1.28', {
    'resume-request.by': "A plugin says a person's own act asked for the resume, so a freed session comes back at its peer address and one whose adopter's record this machine dropped as a root, and the lineage records the card.",
  }, [PR_RESUME_PERSON]),
  // A person's request for a session no record answers starts it as a root
  // from its transcript, when the request names this machine and carries no
  // text (issue #861). An older daemon ignores `host` and answers no such agent.
  ...brought('argument', 6, '0.1.41', {
    'resume-request.host': "A plugin names the machine a resume request starts the session on, so a person's request for a session no record answers brings it back as a root from its transcript on that machine, when the request carries no text.",
  }, [PR_RESUME_TRANSCRIPT]),
  // The daemon marks a resume it starts, so a plugin may keep a request with
  // no outcome and send it to the next daemon (issue #971). A plugin that hears
  // no `resumeMarks` keeps none, and an older daemon ignores `asked`.
  ...brought('argument', 6, '0.1.49', {
    'init.resumeMarks': 'The daemon tells a watch plugin that it marks each resume it starts, so the plugin can send a request with no outcome to the next daemon under the same key, and a marked key never starts anything again.',
    'resume-request.asked': 'A plugin says when a request was made, for one that waited before it reached the daemon. When an earlier start of the same session, one that is not a child, was cut off, a request made before that answer gets `cut off` too, and a later one may start the session.',
    'resume-result.cut-off': 'The daemon refuses with `cut off` when an earlier daemon stopped while it started the session and herdr does not show it, and with `not started` when it could not record the start first.',
  }, [PR_RESUME_MARKS]),
  // An agent writes the paragraph a reader sees months later, and a parent
  // writes one for a child it holds (issue #501). A daemon that predates it
  // does not list the tool, and the adapter refuses it by name.
  ...brought('tool', 6, '0.1.24', {
    knowledge_write: 'An agent writes the four-part paragraph that tells a reader when to resume it, and a parent writes one for a child of its own, which the entry marks as the parent\'s words.',
  }, [PR_KNOWLEDGE_WRITE]),
  // A shell in a session with no adapter writes its own paragraph, and a daemon
  // that predates the request answers unknown_type, which the command names.
  ...brought('request', 6, '0.1.24', {
    knowledge: 'A session writes its knowledge entry from its shell, naming the child id its record goes by, so a session whose Bellwether adapter never loaded leaves a paragraph before its session ends.',
  }, [PR_KNOWLEDGE_WRITE]),
  // Another tool pushes entries from outside, one JSON line per session, and
  // Bellwether stores only what a line gives it (issue #501). A daemon that
  // predates the request answers unknown_type, which the command names.
  ...brought('request', 6, '0.1.47', {
    'knowledge-put': 'A tool outside Bellwether pushes knowledge entries through the daemon, one JSON line per session, and a pushed paragraph never replaces one the agent or its parent wrote.',
  }, [PR_KNOWLEDGE_PUT]),
  // A retired agent comes back to answer questions from the entry that
  // outlives every record about it, and the entry records the stage. A daemon
  // that predates the request answers unknown_type, which the command names.
  ...brought('request', 6, '0.1.25', {
    'knowledge-consult': 'A person resumes a retired agent as a consultation from its knowledge entry, which no prune removes, and the entry records the session that asked without changing its description.',
  }, [PR_KNOWLEDGE_CONSULT]),
  // A session whose adapter never loaded adopts a pane from its own shell,
  // and the daemon finds that session by the child id it reports under
  // (issue #575). A daemon that predates the request answers unknown_type,
  // which the command names.
  ...brought('request', 6, '0.1.26', {
    adopt: 'A session whose Bellwether adapter never loaded adopts a pane from its own shell, naming the child id it reports under, and the new child goes into its own registry rather than into its parent\'s.',
  }, [PR_ADOPT_SHELL]),
  // A session that spawned children names what becomes of them when it
  // retires, and a parent names the same when it closes such a child. An older
  // daemon ignores the field and retires the session anyway, leaving those
  // children reporting to a record that is gone, so the client refuses each by
  // name before the call (the orphan rule).
  ...brought('argument', 6, '0.1.25', {
    'request_retirement.children': "A session that spawned children says what becomes of them when it retires: it frees them, or it hands them to its own parent or to a peer.",
    'agent_stop.children': "A parent that closes a child holding children of its own says what becomes of them. It may free them, and it may hand them to a peer. The default takes them as its own.",
    'relay-report.retire-children': "A retirement that crosses from the machine a child runs on carries what became of its children there, so the daemon with the record keeps it.",
  }, [541]),
  // A supervised plugin's init frame names the watch's owner, so a plugin that
  // tells other clients who holds a shared resource can name the session. A
  // plugin that reads an older daemon's frame finds no owner and leaves it out.
  ...brought('argument', 6, '0.1.28', {
    'watch-init.owner': "A supervised plugin's `init` frame gives the owner's registry id as `owner`, so a plugin can tell other clients which session it serves.",
  }, [PR_SLACK_BOT]),
  // A watch the daemon owns serves the machine, such as the inbox spawner, and
  // hears which other machines hold child records (issue #595). A plugin that
  // reads an older daemon's frames finds no list and serves this machine only;
  // an older daemon ignores the preset's owner, so no session-owned watch
  // starts from it until a session adds it.
  ...brought('argument', 6, '0.1.28', {
    'watch-init.machines': "A daemon watch's `init`, and then a `machines` frame, list the other machines where the daemon holds child records.",
    'watch-preset.owner': 'A preset with `owner: "daemon"` gives its watch to the daemon, which starts it at each of its own starts and keeps it across a hand-over.',
  }, [PR_INBOX_SPAWNER]),
  // An adoption takes a pane from a parent session that no longer runs, and
  // the far machine names what it took. A daemon that predates the field
  // answers the adoption without it, and the reply then says nothing about a
  // takeover, which is what it did before.
  ...brought('argument', 6, '0.1.29', {
    'relay-adopt.takenFrom': "A far machine's answer to an adoption says it took the pane from a parent session that no longer ran, and gives that session, the child it held, and why the daemon found it gone.",
  }),
  // An agent finds another live agent by keywords, on this machine and each
  // saved machine, and learns how it reaches it (issue #687). A daemon that
  // predates it does not list the tool, and the adapter refuses it by name.
  ...brought('tool', 6, '0.1.36', {
    search_agent: 'An agent finds a live agent by keywords, ranked with BM25 over its tab label, name, ids, session, knowledge paragraph, folder, branch and machine. Each result says whether the agent is a child or a peer the caller can contact.',
   }, [688]),
  // Two running sessions link as peers with no parent or child step between
  // (issue #686). A daemon that predates the tool does not list it, so no
  // session is offered one. A target on another machine needs that machine to
  // write its side, and a daemon there that predates the request answers
  // unknown_type, which the caller refuses by name, with nothing written.
  // A session starts a script the daemon runs in a supervised runner, whose
  // steps are ordinary children of the workflow's own record, and which
  // resumes from its journal after a crash (docs/design/workflows.md, issue
  // #716). A daemon that predates the tools does not list them, so no session
  // is offered one.
  ...brought('tool', 6, '0.1.36', {
    workflow_start: "A session starts a workflow from a script, which starts each step as a child of the workflow's own record, under the lower of the machine's caps and the request's.",
    workflow_list: "A session lists its workflows with each one's state, phase, steps and budget used, and reads one workflow's journal.",
    workflow_stop: 'A session ends one of its workflows and every step that workflow started, and hears of the end once.',
  }, [774]),
  ...brought('tool', 6, '0.1.36', {
    agent_peer: "A session links with any running agent, here or on another machine, as a peer it reaches with peer_send, and neither side's parent or children change.",
  }, [689]),
  // A child's own adapter reports each event of its turn: a start, a call, a
  // result and an end, so the classifier reads activity from the harness and
  // not from the screen (issue #693). An older daemon answers unknown_tool,
  // and the adapter ignores the refusal, so the child is judged as before.
  ...brought('notice', 6, '0.1.36', {
    child_activity: "A child's adapter reports when its turn starts and ends and when a tool call starts and returns, so a call that never returns raises one stuck event with the tool and its age, and a redraw on the screen resets nothing.",
  }, [746]),
  // The daemon on a child's machine judges that child for a parent on another
  // machine, from the harness's own record of the turn, and sends each verdict
  // through its relay outbox (issue #693). A parent's daemon that reads this
  // name from that machine offers no stuck, inactive or idle event of its own
  // for a child there. An older daemon there does not list it, and the parent
  // judges the child as before.
  ...brought('argument', 6, '0.1.36', {
    'relay-report.verdict': "The machine a child runs on judges its turns, and the parent on another machine hears one stuck event per call and one idle event per turn, with the turn's outcome, from that machine alone.",
  }, [PR_FAR_JUDGE]),
  // The same machine also reads the dialog a far child waits on and the end of
  // its pane, and tells each as a verdict (issue #762). A parent's daemon that
  // reads `covers` in the machine's `judging` entry holds no herdr
  // subscription there, and types an answer through `relay-answer`. An older
  // daemon there says nothing of it, and the parent keeps its subscription.
  ...brought('argument', 6, '0.1.38', {
    'relay-report.ends': "The machine a child runs on reads the child's dialogs and the end of its pane, and the parent on another machine hears each as a blocked or exited event from that machine, with no herdr subscription of its own there.",
  }, [PR_FAR_ENDS]),
  ...brought('request', 6, '0.1.38', {
    'relay-ping': "The daemon on a far child's machine answers a ping, so the parent's daemon can tell a daemon that halted from a machine that is merely quiet.",
  }, [PR_FAR_ENDS]),
  ...brought('request', 6, '0.1.38', {
    'relay-answer': "The daemon on a far child's machine types the answer to a startup question into its own pane, when the parent's daemon asks.",
  }, [PR_FAR_ENDS]),
  ...brought('request', 6, '0.1.36', {
    'relay-thresholds': "agent_patch's watch field hands a far child's new thresholds to the machine that judges it, which uses them from its next look.",
  }, [PR_FAR_JUDGE]),
  ...brought('request', 6, '0.1.36', {
    'relay-peer': "The daemon on a linked agent's machine writes that agent's side of the pair, and tells it once who linked with it.",
  }, [689]),
  // The daemon becomes the only writer of a relay record (issue #486, decision
  // 2 of docs/storage.md). `bellwether relay-register` and `relay-cleanup` start
  // this machine's daemon, which hands over an older one, and send it the
  // record. A daemon that still predates the request answers unknown_type, and
  // the verb refuses by name rather than write the record beside it.
  ...brought('request', 6, '0.1.36', {
    'relay-register': "`bellwether relay-register` hands a far child's relay record to its machine's daemon, which keeps what it held for an earlier run of the same child.",
    'relay-cleanup': "`bellwether relay-cleanup` asks its machine's daemon to remove a gone child's files and settle its relay record, so the daemon keeps an acknowledgement that arrives meanwhile.",
  }, [PR_RELAY_RECORD_WRITER]),
  // One tool patches an agent's depth, watch thresholds and knowledge
  // paragraph, and takes over agent_grant_depth, agent_watch and
  // knowledge_write (issue #593). A daemon that predates it does not list the
  // tool, and the adapter refuses it by name. This daemon translates an older
  // adapter's call to one of the three names at its boundary.
  ...brought('tool', 6, '0.1.36', {
    agent_patch: "One call patches an agent's metadata: a parent grants its child depth or sets how closely Bellwether watches it, and a session or its parent writes the knowledge paragraph. An omitted field keeps its value, and null clears one.",
  }, [749]),
  // A depth grant crosses machines (issue #610). The parent's daemon saves the
  // grant on the child's record before it sends relay-depth, and a far daemon
  // that predates the request answers unknown_type, so the grant is refused by
  // name and nothing waits. A far child's request crosses back in its
  // machine's relay outbox, as a secret request does.
  ...brought('request', 6, '0.1.36', {
    'relay-depth': "The daemon on a child's machine writes a depth grant from the parent on another machine, once by its request id, and never lowers the ceiling its spawns check.",
  }, [770]),
  // Each adapter reports the gateway its session's requests go through (issue #813).
  ...brought('request', 6, '0.1.38', {
    'gateway': "A session's adapter says which gateway its model requests go through now, as when pi changes model.",
    'relay-gateways': "A parent's agent_list asks the daemon on a child's machine which gateway each child there reports.",
  }, [815]),
  // search_agent finds a session by its signing handle on every machine,
  // whether or not a record names it (issue #838). A far daemon that predates
  // the request is named in the reply as one that gave no handles.
  ...brought('request', 6, '0.1.39', {
    'relay-search-handles': "A parent's search_agent asks the daemon on another machine for the signing handle each live session there starts its transcript with.",
  }, [841]),
  // A child that crosses machines takes its own child list with it (issue
  // #817). A daemon that predates the request answers unknown_type, and the
  // crossing of a child that has children is refused before anything moves.
  ...brought('request', 6, '0.1.38', {
    'crossing-tree': "A teleport or a move of a child that has children of its own hands their list and relay records to the destination.",
  }, [818]),
  // Only the daemon that serves a parent may refuse a far child's report for
  // good (issue #819). A daemon that predates the fields answers as it always
  // did, which is the one pairing the owner rule cannot settle.
  ...brought('argument', 6, '0.1.38', {
    'relay-subscribe.owner': "A parent's daemon names the parents whose registry it serves, so the machine that keeps the child learns which daemon may refuse its report.",
    'relay-ack.owner': 'A daemon answering a relayed report says whether it serves the parent, so a refusal from the machine the parent left leaves the entry waiting for the daemon that serves it.',
  }, [820]),
  // A parent's agent_stop of a child on another machine asks that machine's
  // daemon for the departure check before it closes anything (issue #717). A
  // far daemon that predates it has no workflows to stop, so the parent skips it.
  ...brought('request', 6, '0.1.36', {
    'relay-departure': "A parent's agent_stop of a child on this machine asks first whether the child owns running workflows here. The check refuses with each one named or marks the owner. A later stop lists them again and stops them, and a release clears the mark when the stop fails.",
  }, [784]),
  ...brought('argument', 6, '0.1.36', {
    'relay-report.depthRequest': "A depth request from a child on another machine waits in that machine's relay outbox for the daemon that keeps its record, which puts it in the parent's spool.",
  }, [770]),
  // A link that no live work needs closes, and the daemon remembers why until a
  // spawn opens it again or the daemon stops (issue #699). It lists that close
  // only to a reader that asks, so an older doctor reads the open links it
  // always did, and a daemon that predates the field ignores it.
  ...brought('argument', 6, '0.1.36', {
    'relay-status.closed': '`bellwether doctor` says why the daemon closed the connection to a machine: no child runs there and nothing waits, and it gives when the link closed.',
  }, [755]),
  // A session schedules, lists and ends its jobs, and a person does the same
  // from the shell through the daemon (issue #630). A daemon from before them
  // never lists the tools, so no session is offered one, and it answers the
  // request unknown_type, which the command reports by name.
  ...brought('tool', 6, '0.1.36', {
    cron_add: 'A session schedules a job, or replaces one of its jobs by name, which the daemon ticks: a message to the running agent, or the next agent once the last has ended.',
    cron_list: "A session lists its scheduled jobs with each one's schedule, state, current agent and last tick.",
    cron_remove: 'A session ends one of its scheduled jobs at once, with a last message to the agent and, on request, its stop.',
  }, [763]),
  ...brought('request', 6, '0.1.36', {
    cron: '`bellwether cron list`, `remove` and `resume` read and end every job on the machine, and resume a paused one, through the daemon, which tells the owner that a person acted.',
  }, [763]),
  // A job may tick the session that set it, or one of its children, and end
  // or replace that agent (issue #809). A daemon from before would start a
  // spawning job instead, so the client refuses each argument by name.
  ...brought('argument', 6, '0.1.38', {
    'cron_add.target': 'A job ticks the session that set it, or one of its own children, instead of starting agents of its own.',
    'cron_add.respawn': 'A target job starts one replacement once its agent has ended.',
  }, [PR_SCHEDULE_SELF]),
  // A person's message to a child on another machine is typed by that
  // machine's daemon, after the same pane gate as a local one (issue #828). A
  // daemon that predates the field never proves its pane is at rest, and the
  // parent types nothing in its place.
  // agent_peer asks a session that the caller neither holds nor is held by,
  // and links once that session accepts (issue #836). A daemon from before
  // answers a probe without the consent marker and would link at once on the
  // write, so the caller stops after the probe and names this release.
  ...brought('argument', 6, '0.1.39', {
    'agent_peer.decline': 'A session declines a link request another session made of it, and the asker hears once and may not ask again for 24 hours.',
    'relay-peer.consent': "The daemon on a far target's machine records a link request there in place of a link, and the target's answer crosses back through that machine's relay outbox.",
  }, [PR_PEER_CONSENT]),
  ...brought('argument', 6, '0.1.39', {
    'relay-message.expectIdle': "The daemon on a child's machine types a parent's message into the child's pane only when its own herdr reports the pane at rest, and answers a refusal instead of letting the parent type.",
  }, [PR_RELAY_PANE_GATE]),
  // A far child forwards its own child's depth request past its ceiling to its
  // parent on another machine (issue #843). A parent's daemon that predates the
  // forward would take it as the far child's own request and never send a
  // refusal back, so it does not list the feature in its relay-subscribe, and
  // the far daemon refuses the forward by name instead of sending it.
  // A restart nudges the session it brought back (restart nudge). An older
  // daemon ignores both arguments and sends no nudge, so a call that asks for
  // one is refused by name; nudge false asks for what such a daemon does anyway.
  ...brought('argument', 6, '0.1.41', {
    'agent_restart.nudge=true': 'A restart sends the session it brought back "You were restarted. Please continue." once that session connects, so it carries on without a prompt, and the reply says whether the session took it.',
    'agent_restart.nudge_text': 'A restart sends the session it brought back the words the caller names in place of the default nudge.',
  }, [PR_RESTART_NUDGE]),
  ...brought('argument', 6, '0.1.39', {
    'relay-report.depthForward': "A child on another machine forwards its own child's depth request past its ceiling, and the request waits in that machine's relay outbox for its parent's daemon. The answer, a grant or a refusal, crosses back and settles the request once.",
  }, [PR_DEPTH_FORWARD]),
  // A child on another machine restarts itself (issue #880). A parent's daemon that predates the request would take the
  // entry as a report and restart nothing, so it does not list the feature in its relay-subscribe, and the child's daemon refuses by name.
  ...brought('argument', 6, '0.1.44', {
    'relay-report.restart': "A child on another machine calls agent_restart for itself, and the request waits in that machine's relay outbox for the parent's daemon, which restarts the child once its turn ends, under the same child id.",
  }, [PR_FAR_SELF_RESTART]),
  // A restart of a child on another machine replays the bare model its last launch named (issue #883). A far daemon
  // that predates the field starts the child without it, and the reply says the restart ran without it.
  ...brought('argument', 6, '0.1.44', {
    'relay-restart.bareModel': "A restart of a child on another machine starts the child on the harness model its last bare launch named, as a local restart does, and the parent's record keeps that model.",
  }, [PR_FAR_RESTART_BARE_MODEL]),
  // A hello gives its harness's process, so the daemon refuses a claim on a child id only when that process runs under
  // another harness (issue #893). A daemon that predates the field ignores it, and an older adapter's hello leaves it out.
  ...brought('argument', 6, '0.1.45', {
    'hello.harnessPid': "A session's hello specifies its harness's process, so a daemon keeps a child's claim on its id when the session changed in place, as after a /clear, and refuses it from a run nested under the child's harness.",
  }, [PR_CLAIM_NESTING]),
  // A session compacts itself, or its parent compacts a child (agent_compact). A daemon that predates the tool
  // answers unknown_tool, so the client refuses the call by name with the release that brings it.
  ...brought('tool', 6, '0.1.47', {
    agent_compact: 'A parent compacts a child, or a session compacts itself, once its turn ends, and hears how it ended only once the new boundary is in the transcript.',
  }, [PR_AGENT_COMPACT]),
  ...brought('argument', 6, '0.1.47', {
    'agent_compact.instructions': 'A compaction keeps the text the caller names, as /compact <instructions> takes it or pi\'s compaction.',
    'agent_compact.nudge=true': 'A compaction sends the session it compacted "Your session was compacted. Please continue." once the compaction ran.',
    'agent_compact.nudge_text': 'A compaction sends the session it compacted the words the caller names in place of the default nudge.',
  }, [PR_AGENT_COMPACT]),
  // A pi session's adapter takes the daemon's compact push, and a far child asks to be compacted through its
  // parent's daemon, which asks the machine that runs it. A daemon that predates the request answers unknown_type,
  // and a parent's daemon that predates the report would take it as a report and compact nothing, so the
  // child's machine refuses it by name.
  ...brought('request', 6, '0.1.47', {
    'compact-ack': "A pi session's adapter answers the daemon's compact push, once pi finished the compaction or could not run one.",
    'relay-compact': "A parent's daemon asks the daemon on a child's machine to compact the child there, and that daemon proves it by the new boundary in the transcript.",
  }, [PR_AGENT_COMPACT]),
  ...brought('argument', 6, '0.1.47', {
    'relay-report.compact': 'A child on another machine calls agent_compact for itself, and the request waits in that machine\'s relay outbox for the parent\'s daemon, which has the machine running it compact the child once its turn ends.',
  }, [PR_AGENT_COMPACT]),
  // The far daemon's answer says whether it may have asked the session. A parent's daemon that predates the field
  // ignores it and reads "did not run", and an answer without it is read as unknown.
  ...brought('argument', 6, '0.1.49', {
    'relay-compact.unknown': "A compaction the daemon on a child's machine asked for and never saw finish reaches the parent as an unknown result, so nobody compacts that session a second time on a wrong \"did not run\".",
  }, [PR_FAR_COMPACT_UNKNOWN]),
  // The two commands that start a root session name their own process (issue #1024). A daemon that predates the field
  // ignores it, and one that serves it takes an older command's request without it.
  ...brought('argument', 6, '0.1.49', {
    'resume.commandPid': "`bellwether resume` typed in the session's own old pane starts the session, because the daemon knows the command from a program that may be the session.",
    'knowledge-consult.commandPid': "`bellwether knowledge consult` typed in the session's own old pane starts the consultation, for the same reason.",
  }, [PR_COMMAND_PID]),
  // A daemon that predates the field drops it, and refuses the resume because the folder on the record is gone.
  ...brought('argument', 6, '0.1.49', {
    'resume.cwd': '`bellwether resume --cwd` starts a session in the folder it runs in now, when the one on its record is gone, and the record keeps that folder.',
  }, [PR_RESUME_CWD]),
  // A far daemon that predates the field would drop it and write nothing, so the parent's daemon refuses it by name.
  ...brought('argument', 6, '0.1.49', {
    'relay-confirm.register': "A resume that finds a child alive on another machine has that machine write its missing relay record again, so the child's reports and messages get through.",
  }, [PR_FAR_REGISTER]),
];

/**
 * One argument per harness kind whose registry entry names the release that
 * first starts it as the entry says, `agent_spawn.kind=<kind>`. An older
 * daemon would start such a child the old way or not at all, so the client
 * refuses the kind by name instead.
 */
export function kindFeatures(entries: readonly HarnessDescriptor[] = descriptors()): Feature[] {
  return entries.flatMap((entry) => (entry.since ? [{ name: `agent_spawn.kind=${entry.kind}`, kind: 'argument' as const, protocol: entry.since.protocol, version: entry.since.version, summary: `A spawn starts a child that runs ${entry.label}.`, ...(entry.since.prs ? { prs: entry.since.prs } : {}) }] : []));
}

export const FEATURES: readonly Feature[] = [...BASE, ...kindFeatures()];

/**
 * The argument an older daemon refuses for a session that restarts itself,
 * or undefined when it serves it or when the call may name a child.
 *
 * `agent_restart.via` and its neighbours were a child's arguments before they
 * were a parent's, so an older daemon lists them and would restart a parent
 * under its route without a word. Only a call with no target, from a session
 * holding no child id, is certainly a session restarting itself, and only
 * that call is checked here; a call that names a target and turns out to be a
 * parent is refused by the daemon's own answer.
 */
export function unservedSessionRestart(daemon: DaemonOffer, tool: string, args: Record<string, unknown>, childId: string | undefined): string | undefined {
  if (tool !== 'agent_restart' || childId) return undefined;
  if (typeof args['target'] === 'string' && args['target'].trim()) return undefined;
  const named = ['via', 'model', 'key_file', 'provider'].some((key) => {
    const value = args[key];
    return typeof value === 'string' && value.trim().length > 0;
  });
  const feature = named ? featureNamed('agent_restart.session_route') : undefined;
  return feature && !serves(daemon, feature) ? feature.name : undefined;
}

/**
 * The first argument of a call that the daemon would ignore or misread,
 * because it predates it, or undefined when the daemon serves every argument
 * passed. A feature named `tool.argument=value` covers one value of an
 * argument the daemon already knows, such as a harness kind, or one value of
 * a boolean argument whose other value an older daemon already gives.
 */
export function unservedArgument(daemon: DaemonOffer, tool: string, args: Record<string, unknown>): string | undefined {
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null || value === '') continue;
    const names = [`${tool}.${key}`, ...(typeof value === 'string' ? [`${tool}.${key}=${value.trim()}`] : typeof value === 'boolean' ? [`${tool}.${key}=${value}`] : [])];
    for (const name of names) {
      const feature = featureNamed(name);
      if (feature && !serves(daemon, feature)) return feature.name;
    }
  }
  return undefined;
}

/** What a client knows of the daemon it reached. */
export interface DaemonOffer {
  protocol: number;
  version?: string;
  /** The names the daemon's hello listed, from 0.1.5 on. */
  features?: readonly string[];
  /** The oldest client protocol the daemon serves, when it said. A pairing refused for an older one must not read as served. */
  minClientProtocol?: number;
}

export function featureNamed(name: string): Feature | undefined {
  return FEATURES.find((feature) => feature.name === name) ?? kindFeatures().find((feature) => feature.name === name);
}

/**
 * Whether a daemon serves a feature. Its own list decides when it sent one.
 * Without a list, its protocol decides, never its version: a build between
 * two releases carries the number of the release before it, so a version
 * cannot say which features such a build has.
 */
export function serves(daemon: DaemonOffer, feature: Feature): boolean {
  if (daemon.features) return daemon.features.includes(feature.name);
  return daemon.protocol >= feature.protocol;
}

/** The features this install offers that a daemon does not serve, tools first. */
export function missingFrom(daemon: DaemonOffer, kind?: Feature['kind']): Feature[] {
  return FEATURES.filter((feature) => (!kind || feature.kind === kind) && !serves(daemon, feature));
}

/** The names a daemon lists that this install does not know: what updating this install would gain. */
export function unknownTo(daemon: DaemonOffer): string[] {
  return (daemon.features ?? []).filter((name) => !featureNamed(name));
}

function described(daemon: DaemonOffer): string {
  return `protocol ${daemon.protocol}${daemon.version ? ` (Bellwether ${daemon.version})` : ''}`;
}

/**
 * The error a client gives for an operation the daemon refused as unknown:
 * the operation, the protocol and release that brought it, and what this
 * daemon serves. The session keeps working, so the upgrade can wait.
 */
export function missingFeatureMessage(name: string, daemon: DaemonOffer): string {
  const feature = featureNamed(name);
  // A daemon already on the feature's protocol is a build from before the release that added it.
  const needs = !feature ? 'is not served by the running daemon' : daemon.protocol >= feature.protocol ? `needs Bellwether ${feature.version} (protocol ${feature.protocol}); this daemon is an earlier build on` : `needs protocol ${feature.protocol} (Bellwether ${feature.version}); this daemon serves`;
  return `\`${name}\` ${needs}${feature ? '' : '; this daemon serves'} ${described(daemon)}. Upgrade the machine holding the daemon when convenient. Every other tool keeps working.`;
}
