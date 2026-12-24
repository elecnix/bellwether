# Who may end an agent, close a pane or type into one

Bellwether restarts, stops and moves agents. Each of those acts ends a program, closes a pane or types into one, and by then somebody else's agent (a "stranger") can sit in that pane.

A session id identifies a conversation. It doesn't identify a running process, so the proof must be the process Bellwether itself started. A "proof" is what Bellwether records about that process and checks before it acts.

The rules below keep Bellwether off a stranger. With them come the facts they rest on and the slices that build them. A "slice" is one pull request of the build. Each part exists only once its slice has merged.

## Where this holds

**Never a wrong close, end or typed line; at worst a refusal, or an agent that stays down and says so.**

That holds for Claude and pi children on Linux, once their slices have merged. The exceptions are the gaps in section 8. Everywhere else today's path stays, and with it today's weakness: a close can end a program or an agent that isn't ours.

This is an exception, taken as a staged rollout and approved as one. A card, a note or a doc may say only "holds for Claude and pi on Linux", never "restarts are safe".

Slice 6 is the first to use the proof. With it, the README or a docs page it links gets one line per harness. Each line says which children get the proof and which keep today's path. The release note says the same.

| Still on today's path | Missing | Slices it waits for |
|---|---|---|
| codex, omp, kilo, cline | handshake, detection, SIGTERM, resume. Not installed on the machines measured here. Until then a restart takes the pane where herdr reports the child's session, or the recorded pane when herdr reports it in none. It closes that pane without checking which agent runs there, and the whole tab as long as [#998](https://github.com/elecnix/bellwether/issues/998) is open. A stop or a move closes the whole tab | 6 to 10 |
| opencode | SIGTERM in a turn, and what to do with the server that goes on running. Its screen can't use a scripted model | 6 to 10 |
| macOS, every harness | start time finer than a second, a peer's pid without `ss`, R4's session and tty check, `exec` keeping pid and start time | 2 to 10 |
| A far machine with an older Bellwether | a daemon there that knows the look of R5. Only the start line keeps today's check, and a signal or a close refuses | an update there |
| Parent sessions | a proof from the session's own connection, and a way out when that connection is dead, which is when people restart one | own version. Slice 2 does change their start: `agent.start` for a bare restart, and the start line, get R5's look |
| Panes outside every registry | who writes a proof when there is no record | own version. Their start gets R5's look in slice 2 too |

Harness kind and system choose the path, never a missing proof. A Claude or pi child without proof refuses. It doesn't fall back, apart from the startup questions R6 names.

## 1. The rules

**R1. The proof.** Right before each act, the kernel must confirm these facts about one process:

- The recorded pid exists.
- Its start time (`/proc/<pid>/stat`) and boot id are the recorded ones.
- Its executable is the recorded file (device and inode).

A session id, the environment, herdr's word and `ps lstart` never count. For pi the executable is only `node`, so pid and start time carry the proof.

**R2. The binding.** A proof comes from the handshake of a launch (section 2) or from the prove or adopt call (section 3). Every other start clears it.

**R3. Ending.** Bellwether ends only a proven process, by SIGTERM to its pid.

- A restart or teleport refuses in a turn, with a draft or background work, and for a stopped process (way out: `fg`). Bellwether checks the turn again right before the signal. A dialog doesn't stop the restart or teleport, because herdr's `blocked` is not a turn.
- When Bellwether can't read an input box:
  - It restarts a child that it started, as today, and the reply warns of a possibly lost draft.
  - An adopted child refuses.
- `agent_stop` refuses only `working` and `blocked`, and `force` lifts both, as today. It doesn't check a draft or background work today, and it doesn't start to.
- If the process still runs after 10 s, the reply says so without suggesting `kill`. Record and pane stay.

**After either signal,** two separate questions:

- *The agent.* The record says exited once the proven process has ended **and** the pane's shell is alone at its prompt (the look of R5), or the pane has closed. A wrapper that pauses between two runs has no harness in the pane, yet it brings the agent back.
- *The pane.* Before a start, apply R5. Before a close, apply R4.

**When the agent has ended but the look fails,** the record says "agent ended, pane still in use". `agent_list` shows those words and never calls the child working. The reply gives the program in front and says how the record settles: once that program ends, or once the pane closes.

A harness in front can be the child again, started by its wrapper. The reply then says so and offers the explicit call.

When the pane closes, the record settles by itself, and otherwise at the next act on the child. A harness that runs there again stays on that record until it ends or the parent proves it (section 3).

**The wait for that look has a bound,** the same setting as in R5: 30 s unless the machine file says otherwise. When it runs out, nothing starts. The reply gives the pane, the program in front and the measured time. It also says that the agent has ended, that Bellwether didn't start it again, and how to resume it.

| Act | What the timeout leaves |
|---|---|
| restart in its pane | the agent has ended, the pane stays, and the record has `restartFailed` |
| restart in a new tab | the same. The new tab's pane closes only under R4. Otherwise it stays, and the reply gives its id |
| move, teleport | the source's agent has ended, and nothing runs at the destination. Bellwether takes the copy there back, and the record stays with the source |
| stop | the agent has ended, and the pane stays |
| resume | nothing new: a resume ends no agent, and it starts none |

**SIGKILL** happens in one case: `agent_stop` with `kill: true` (`bellwether stop --kill`), on a proven process that SIGTERM didn't end. `kill` doesn't include `force`, so a busy agent needs both. No caller inside Bellwether sets `kill`. A timeout, a retry or a failed undo doesn't set it either.

- The stop holds the child lock until it has answered the pane question. Its own cleanup comes after that (slice 7). The act captures the process and the pane at the SIGTERM. The second look and the close compare with those, never with the record.
- The reply lists the agent's children that still run. The record says "killed without cleanup" (`incarnation.ts` is the writer of the mark), and the next resume opens a new tab.
- An older daemon refuses `kill` by name (`FEATURES`).

**R4. Closing.** A pane closes only when it is empty. All five must hold:

1. The shell's pid is the recorded one, and it has the foreground. The daemon reads the pane's shell from its own herdr.

2. Its program is a shell with a prompt that Bellwether can see (so far bash and zsh). Bellwether compares the resolved file, and it must be the same file as at the first settled look.

3. Its arguments don't include a script or a command.

4. No other process is in its session or on its tty.

5. It is at its prompt: the tty is not in canonical mode. During `read` or a loop typed into the shell it is.

Bellwether never closes a tab or a workspace. R4 has one exception: with `accept_loss`, the jobs it listed may be in the pane (section 4). The reply reports what the check found.

**When Bellwether can't see the prompt** (dash, `sh` as dash, and fish, ksh and nu until measured), it never closes. Bellwether ends the agent, and its record says exited once the shell is alone and unchanged for two looks.

The reply gives the pane and the worktree it leaves behind, and says that something still runs there. It doesn't tell anyone to close the pane. Until that program ends or the pane closes, the pane counts as left behind (section 4), and the child's worktree also remains, because the shell still stands in it.

**R5. Typing the start line.** The look before typing is all of R4 except point 4, because a background job can't receive the text. The shell must be alone in the foreground group. The reply reports such a job, because it will later keep the pane open.

- **First a bounded wait, then one look, then one attempt.**
  - The wait lasts up to 30 s and looks every 100 ms. It ends at the first two equal looks that show a settled shell.
  - The machine file can set another bound, up to 2 minutes. The act holds the child lock while it waits, and that lock goes stale after 5 minutes. Bellwether refuses a larger value and gives this reason. The cap can change once slice 5 has settled the lock. The refusal gives the measured time, as in "the shell didn't settle within 30 s, waited 30.2 s".
  - For `agent.start`, main allows up to 60 s of retries.
- **A pane Bellwether has just opened** may run any shell except a known multiplexer (tmux, screen, zellij). If Bellwether can't see its prompt, the shell counts as settled when it is alone and unchanged for two looks.
- **A kept pane** is one that a restart reuses. When Bellwether can't see the prompt of a kept pane, it doesn't type into that pane. The restart decides this before the signal and opens a new tab.
- **Exception for `agent.start`:** if herdr itself answers that the pane isn't ready, it has refused the start and typed nothing. Then one more try after one fresh look. A second "not ready", or any other error, abandons.

R5 applies where the pane's machine can answer it. That means Linux, with a Bellwether there that knows the look. On macOS, and on a far machine whose Bellwether is older, a start keeps today's check, and the reply says so. This is the one exception to 'older or silent: refuse', and it covers only the start line, never a signal or a close.

The rule for a kept pane where Bellwether can't see the prompt starts with slice 6, and only for Claude and pi children on Linux. Until then, such a pane counts as settled when the shell is alone in the foreground and unchanged for two looks. The same always applies for parent sessions, unmanaged panes and other kinds.

**R6. Any other text or key** needs R1, with that process in the pane's foreground. The exceptions keep today's checks:

- The startup questions of a launch Bellwether itself just made, within its start window and in the pane it launched into, when that launch is `pending` or has no proof.
- Everything outside the scope above, which includes a parent session's own compact and its startup questions.

**R7. The caller.** When a session requests an act on itself, the caller must also be the agent.

- The walk starts at the calling process itself and goes up. The first process that either is the proven one or matches any harness decides, and it must be the proven one.
- Bellwether recognises a harness by its command line as well as its program, never by `node` alone.
- The act takes the caller's proof at the point where it knows which child it acts on, near and far, and not where the call comes in.
- The daemon on the caller's own machine does this look. If the walk finds none, the daemon refuses.
- The adapter connects to a fresh path for this call, and `ss` reports its pid, as in section 2.

**R8. Without proof, Bellwether doesn't act.** Finding a session in another pane grants nothing. It is still reason enough to start nothing.

herdr gives a moved pane a new id. So Bellwether first asks herdr which pane the recorded id means now, and "another pane" is any but that one.

When herdr shows this session in any other pane, a restart refuses, and so does a move or a teleport. Before a move signals the agent at the source, Bellwether looks at the panes of the destination too. Bellwether looks before the signal, and again right before the start line or the start on the other machine. Before a resume starts anything, Bellwether looks the same way at every pane.

herdr can list a session whose agent has already ended. So Bellwether also looks at that other pane, the way R4 does:

- When its shell is alone at its prompt, no agent runs there, and the pane doesn't count. That goes for the child's own last pane too, where an old listing isn't a live child.
- When the look finds anything else, or can't tell, Bellwether refuses. That includes a pane it can't read and a shell whose prompt it can't see.

**The child's own pane is a case apart,** because the agent there is most likely the child. Its own pane is the one the recorded id means now, or the one where the proven process runs.

- A resume that finds the child's session live there starts nothing. As on main, it takes the child as alive, clears a wrong end and delivers the prompt.
- When the agent there has no proof and another act needs one, the reply offers the explicit call of section 3 first.
- When herdr can't tell which pane the recorded id means, Bellwether refuses and says so. It gives the panes that show the session and doesn't advise closing or quitting anything, since any of them can be the child's.

For a pane that is not the child's own, the refusal gives its id and what the look found. It says that the start works once the session doesn't run there any more. It doesn't tell anyone to quit an agent or close a pane, and it doesn't suggest the explicit call.

A stop starts nothing, so it goes on. Its reply says which other pane shows the session.

| Check | Missing | Unreadable | Different |
|---|---|---|---|
| pid | the agent has ended: ask R3's two questions | refuse | - |
| start time, boot | refuse | refuse | another process: the agent has ended, leave this one |
| executable | refuse | refuse | refuse, name both |
| R4 or R5 | leave the pane | leave the pane | leave the pane |

A refusal says what it expected, what it found, and one safe step that has a test.

A refusal comes before Bellwether writes or stops anything, the child's workflows included. The record on disk is a cache for a restarted daemon. The daemon checks it the same way, and a mismatch gets a log line and an alarm.

**Advice that ends an agent.** A refusal advises quitting or restarting an agent, or closing its pane, only under all of these conditions:

- The text gives the agent and its pane.
- It says that the step ends this agent, and what goes with it.
- It gives a way back that somebody has run.
- Bellwether has already established who runs there.
- It offers a step that doesn't end anything, or says that none exists.

No refusal on this page needs such advice today.

**A Claude or pi child without proof that asks for itself:**

| Act | Answer |
|---|---|
| restart, teleport | refuses: they end and close. Way out: its parent proves it (section 3). When the caller's session differs from the record, the refusal has the words for `/clear` instead |
| compact | refuses: it types. Way out: a person types `/compact` |
| retirement | goes through, as today, with a line in the reply and the counter of [#980](https://github.com/elecnix/bellwether/issues/980): it ends no agent in a pane and closes and types nothing itself. It does stop the child's workflows and dispose of its children, as today. The line lists both |

A child with proof whose caller is another agent refuses all four.

## 2. The binding at a launch

On the pane's machine, the daemon opens a listening socket at a fresh path in a 0700 directory. Each launch line starts a small launcher with that path. This launcher connects, waits for the answer, then becomes the harness by `exec`, which keeps pid and start time.

On a first connection, that daemon closes its listener. It also closes the listener once the launch is over, or a line run again from history could bind a stranger. A launch is over once its process has ended. It is also over once a prove call gives the proof or the record moves to another run. `ss -x` gives the peer's inode, and that inode's pid. More than one pid refuses. Then the daemon requires all three:

1. the process descends from this launch's pane shell;
2. it is our launcher, with this path in its arguments;
3. after the answer, its executable is the harness and the path has left its arguments (for pi both programs are `node`).

Until the daemon sees the third, the record says `pending`. A `pending` record doesn't prove anything.

- **If anything goes wrong,** the harness runs without proof and the reply says so. Examples are one of the three that Bellwether can't read, a missing `ss` or socket, an older Bellwether, an answer that doesn't come in time, and a stranger that connected first. The line run again from history ends the same way.
- **A route** is a launcher wrapper. One that execs doesn't change anything.
- A route that **doesn't exec** is itself the bound process. The harness counts only as its descendant, inside the start window, as the one candidate. No process announces a new pid, because a successor speaks only after the old one has ended.
- **A failed start** with a bound process that still lives reports that process. Until slice 7 Bellwether doesn't end it. From slice 7 on the undo ends it, but only when R1 passes. `abandon` keeps the record until the undo settles.
- **The launcher** can be node. Its `process.execve` exists since 22.15 and is experimental.

**tmux.** An agent under tmux doesn't get a proof, so Bellwether won't end or restart it. That takes nothing from a child that works today, because Bellwether can neither start nor adopt one there (from the code and one lab run with Claude, and nobody tried pi). It is not a regression.

## 3. The explicit calls

**Prove (a field of `agent_patch`).** It takes a pid and start time, for the pane already on the record. That process must meet both of these conditions:

- It is the harness. In that pane, it runs below the shell and in the foreground.
- **And** by its own word it is this child. If it reports a session, that must be the record's. Its arguments (`mcp/<child id>.json` for Claude) count only while it reports none, because a launch line run again from history has them too.

`BELLWETHER_CHILD` doesn't count, because a shell passes it on. This call doesn't write the session or the pane. It logs the pid and start time it accepted and marks the record "proven by hand", apart from a proof by the launch.

- **A child from before the upgrade that has done `/clear`** passes this call when its record has followed. On today's path the record takes the session herdr reports for the pane. When herdr goes on naming the old session, the child's own report differs from the record, and the call refuses.
  - **The refusal's words:** "The agent in pane P reports session X, and the record of this child has session Y. Bellwether can't tell whether it is your child after a `/clear`, so nothing changed, and the agent goes on. Once it has ended, `agent_spawn` with `resume` X, `kind` and `cwd` brings back session X." It gives the child's own kind, directory, machine and route. It doesn't advise ending the agent, and never offers to confirm the process anyway.
  - **What comes back:** session X with the work since the `/clear`. Bellwether records it as a new child with a new id. The old record stays as an ended child. A resume of the old child by its name or id opens session Y instead, and the work since the `/clear` stays in session X alone.
  - The release note of the version where this refusal first lands says the same.
- **When that evidence is missing,** the call refuses. A process that doesn't report a session and whose arguments don't identify the child gets the general text: what Bellwether expected and what it found. A refusal over a new pid offers this call as the way out only when the process there identifies the child or its session. Otherwise it says that a resume works once that process has ended. When the process reports another session than the record's, the words for `/clear` apply.
- **Adopt.** As today, this takes over another pane. Now it also records pid and start time. When this parent already has the pane, adoption binds instead of answering "already" (`adopt.ts`), under the same evidence. Its log line and record mark match those of the prove call.
  - Adoption refuses when a live record places the session on another machine, and the refusal gives that child and that machine.
  - A crossing that failed can leave a wrong record. The adoption goes ahead once the herdr there doesn't show the session in any pane. **Open:** what clears a wrong record while that machine doesn't answer ([#984](https://github.com/elecnix/bellwether/issues/984)).

Only the session that holds the child may call. The record keeps who confirmed what. Open: a person who reopens the child's own session in the child's own pane looks exactly like a child resumed by hand.

## 4. Decisions of the operator this keeps

- **An adopted pane at a teleport closes by default** ([#858](https://github.com/elecnix/bellwether/issues/858)). When Bellwether can't prove the agent, the act refuses BEFORE the copy, or the session would run twice.
  - Before the other side starts, the source pane must pass the look of R5, within the bound of R3. When anything but the shell alone at its prompt is there, such as a wrapper between two runs, nothing starts elsewhere and the reply says so.
- **`accept_loss`:** the act lists the jobs by pid and start time when it begins.
  - A job that isn't on the list right before the signal makes the act refuse. Such a job right before the close keeps the pane.
  - **Changed:** when the job check can't answer, the pane stays. Today it closes. That pull request says so, and why: an open pane can still close later, but nobody can bring back an ended job.
  - What a close does to a job is mostly chance. In five rounds on herdr 0.9.5, closing a pane, a tab or a workspace always ended `exec cmd` and never ended a `setsid` job. Jobs from `cmd &`, `(cmd &)` and `nohup` sometimes survived. So a listed job may still run after the close, and the reply lists each one that does.
- **A pane left behind** goes on the child's record with the reason and the worktree that stays with it. `agent_list` and `doctor` show it until the pane no longer exists. R4 looks again at the next act on that child and at the daemon's start, and no timer drives it.

**The session on the record** comes from the launch, from the act in which a parent chose it, and from what the proven process itself reports. So a child keeps its proof after `/clear` and restarts on its new session ([#957](https://github.com/elecnix/bellwether/issues/957)). For an unproven child nothing changes.

## 5. Measurements

Machine A ran Linux 7.0, herdr 0.9.5, Claude Code 2.1.358, pi 1.7.0, node 26.13.1 and tmux 3.6. Machine B ran Linux 6.11 with the same herdr and harnesses, and someone else measured it. **Nobody took a macOS measurement for any row.** If macOS ever answers differently, R1 changes.

| Rule | Fact | Machine A | Machine B |
|---|---|---|---|
| R1 | Same pid and start time through `/clear` or `/new`, `/branch` or `/fork`, `/compact` | Yes, one run each; the end of `/compact` not checked | Yes, both. Claude: one process through all three, and `/branch` got a new session id in it. pi: three separate runs, one per step. pi's `/compact` has a confirmed finish |
| R1 | Quit and start again is a new process | Yes (Claude 6 times, pi twice (second run; in the first its quit failed)) | Yes. Claude once; pi five starts, five new pids, each with a later start time |
| R2 | Launcher waits, then execs: same pid and start time, herdr detects the agent | Yes (one run each of Claude, pi and opencode) | - |
| R2 | `ss` names the kernel's peer pid | Yes, 12 of 12, 49 to 146 ms | - |
| R2 | Typed line to detection, two each | none 633, 633 ms; perl 665, 590; node 581, 578 | - |
| R2 | tmux: the launcher is below its server, never the pane's shell; herdr doesn't list an agent | Yes, four ways, Claude | - |
| R2 | Panes whose shell is tmux | 0 of 27, all bash | 0 of 47, all bash |
| R3 | SIGTERM ends an idle agent, the shell comes back | Yes, within 0.15 s (Claude twice and pi once) | - |
| R3 | The ended session resumes | pi: yes. Claude: yes, in a review's own run | - |
| R3 | `SessionEnd` hooks run with reason `other`, exit code 143, no question about background work | Yes, Claude, in a review's own run | - |
| R3 | SIGTERM ends Claude while it waits for its model, inside a shell command, with a background shell, and on a permission question | Yes, once or twice each, within 0.28 s. No child process went on running, the transcript had no broken line, and the resumed session had both the first and the cut prompt | - |
| R3 | SIGTERM ends pi while it waits for its model and inside a shell command | Yes, once each, within 0.28 s, transcript intact, resumed with the cut prompt | - |
| R3 | Claude with a background agent; pi idle, then resumed with its first prompt | **not measured** | - |
| R3 | SIGTERM ends an idle opencode | Yes, once. Its `opencode serve --service` goes on running | - |
| R4 | Without points 2 to 5 "empty" is wrong after `exec claude`, `exec tmux`, `(sleep &)`, during `read` | Yes, each seen | - |
| R4 | At its prompt bash and zsh are not canonical, during `read` they are; dash always is | Yes, bash and dash twice, zsh once | - |
| R4 | The workspace goes with its last pane | Yes. The tab too, but without a saved log | - |
| R5 | A new tab is a bare shell at the first look | 8 of 8, after 102 to 319 ms; `sh` without startup files | - |

Also unmeasured:

- an update of Claude Code
- a sandbox with its own pid space
- a prompt helper
- routes under SIGTERM

## 6. The list

Listed here: every place that closes, signals, types, or moves a record to a run. Each entry has its own test, `spares-<name>`. In it, a stranger's process sits in the pane and that path runs. The test passes when Bellwether doesn't close, signal or type anything.

**All are open until their slice.** "Gone" means for measured kinds. The others keep the call until someone fills their row. On another machine the daemon there acts. If that daemon is older or silent, refuse.

| Name | Where | Will do | Asks | Slice |
|---|---|---|---|---|
| `start-line` | `spawn.ts` `startHarness` | type the launch line | R5 | 2 |
| `start-cd` | `restart.ts` `restartParentLocked` | type `cd` | R5 | 2 |
| `start-api` | `spawn.ts` `startWithRetry` | `agent.start`, at most twice | R5 each time | 2 |
| `restart-quit`, `far-restart` | `restart.ts` `restartInPlace` | signal instead of keys | R1 | 6 |
| `restart-close` | same | gone | - | 6 |
| `stop` | `tools.ts` `agent_stop`; also from `workflow-host.ts` with `force`, and schedules | signal, close the pane, not the tab | R1, R4 | 7 |
| `stop-kill` | same, with `kill` | SIGKILL after SIGTERM | R1 twice | 7 |
| `undo` | `workspace.ts` `undoChildTab` | from slice 7: signal, close; the pane, not the tab, once slice 0 has merged. An empty workspace that Bellwether made closes after it, as in `workspace-release` | R1, R4 | 7 |
| `workspace-release` | `workspace.ts` `closeIfEmpty` | gone, herdr drops it | - | 7 |
| `far-stop` | `tools.ts` `agent_stop` | the daemon there does it | R1, R4 | 8 |
| `move-source`, `move-rollback` | `carry.ts` `carryChild` | signal, close the pane | R1, R4 | 9 |
| `move-recovery` | `recover-crossing.ts` `closeOpened` | the same | R1, R4 | 9 |
| `startup-answer`, `late-answer`, `far-answer` | `startup-dialogs.ts` `watchStartup`, from a start, `watcher.ts`, `server.ts` | keys | R6 before each | 10 |
| `brief`, `send`, `far-send` | `send.ts` `typeAfterGate`, `server.ts` `typeForRelay` | text | R6 | 10 |
| `keys`, `compact` | `tools.ts` `agent_send`, `compact.ts` `compactAct` | keys, `/compact` | R6 | 10 |
| `quit-keys`, `quit-question` | `pane-reuse.ts` `quitHarness` | stay for parents and unmanaged panes | today's checks | exception |
| `parent-restart`, `unmanaged-restart`, `parent-move-source` | `restart.ts`, `parent-crossing.ts` | today's path | today's checks | exception |

**Writers of a proof, a pane or a run.** Each takes the child lock, or an act that holds it calls the writer. The proof changes in slice 5 for all of them.

| Name | Where | The proof | The lock on main | Takes it from |
|---|---|---|---|---|
| `handshake` | section 2 | written | - | inside the launch, slice 3 |
| `prove` | `agent_patch` | written | no | slice 5 |
| `adopt` | `adopt.ts` | written | only for a child it already has | slice 5 |
| `back-in-pane` | `backInPane`: from `adopt.ts`, and from `watcher.ts` | dropped | the adoption yes, the watcher no | slice 5 |
| `watcher-exit` | `watcher.ts` `markExited` | dropped | no | slice 5 |
| `watcher-session` | `watcher.ts`, three calls of `sessionSeen` | kept; the session moves when the proven process reports a new one | no | slice 5 |
| `stop` | `tools.ts` `agent_stop` | dropped | no | slice 7 |
| `unmanaged-pane` | `restart.ts` `restartUnmanagedPane` | dropped | no. It doesn't create a record, but it writes the pane on a child's record when one has that session | slice 5 |
| `run-continues` | `spawn-resume.ts` `spawnResume`, `recover-crossing.ts` `runContinues` | dropped | yes | - |
| `crossing-found` | `recover-crossing.ts` `runStarts` | the one the destination's launch bound, else none | yes | - |
| `move` | `carry.ts` `relocated` | dropped | yes | - |
| `joined` | `duplicates.ts` `joinDuplicate` | the one that passes R1 now; two different ones that pass: none | from a restart, for the record that goes. At the daemon's start no, before any service runs | slice 5, both records |
| `new-parent` | `dead-holder.ts` `takeFromDeadHolder` | travels, it is the same process | yes | - |
| `caller-pane` | `caller-pane.ts` `settleCallerPane`, at a tool call from a pane that moved | kept when the proven process runs there, else dropped | no | slice 5 |
| `restart-follow` | `restart.ts`, when herdr shows the session in another pane. From slice 6 on only for the child's own moved pane | kept when the proven process runs there, else dropped | yes | - |
| `handed-on` | `disposition.ts` `adoptHeld`, when a parent retires, and `adoptArchived`, at a later resume of an archived child | travels, it is the same process | no | slice 5 |
| `given` | `give.ts` `giveUnderLock` | travels | yes | - |
| `crossing-children` | `child-tree.ts`, when a parent moves to another machine | travels for a child that stays where it runs | no | slice 5 |
| `parent-follow`, `parent-hello` | `parent-pane.ts` `paneVerdict`, the hello in `server.ts` | parents have none in this version | - | - |

The child lock doesn't wait. A second taker gets a refusal, also from inside the same daemon.

On main, another call can take over a lock older than 5 minutes, even while its holder works. Slice 5 lists what that leaves open.

- **Inside an act.** A writer that an act calls gets the act's hold as an argument and never takes the lock again. The handshake is one: it writes the proof while the restart or resume that launched it holds the lock.
- **From outside.** The watcher keeps the event and looks again once the lock is free, because herdr doesn't send an event twice. A prove call refuses and names the act that holds the lock.
- **The session.** On main, only a resume holds a lock on the session too. Slice 6 adds that lock to the restart, and slice 9 to the move.

**The gate test** compares code and both lists both ways. For a writer it also checks that the code there takes the lock, or gets the hold as an argument. An unlisted call fails, and so does an entry without a call or, once its slice has merged, without its test.

It looks for the client's calls, herdr's raw method names and `process.kill`, and for callers where paths share one call. `runs.stop` for pest doesn't specify a pane or process, so it has no entry.

## 7. The model

`RunEnd.tla` has these parts:

- the child's pane and the pane beside it in its tab
- a pane that a person opens and a pane that a resume opens
- the child
- a stranger, and the launch line run again
- an agent the child started
- jobs
- a wrapper that starts the agent again after a pause
- a shell busy by itself
- the acts and the record's writers
- sessions that herdr still lists after their agent has ended

**No step** may do any of these:

- end a stranger
- close a pane with something in it
- type to a stranger
- record a stranger's session
- run a session twice

The model also requires these:

- SIGKILL goes only to the process this same act sent SIGTERM.
- The proven process is really the child's.
- A restart or a move goes on in the last session of the agent it ended.
- No restart or move ends an agent when the look before its signal already shows the session in another pane.
- An empty shell never stops a start, even when herdr still lists the session there.
- A record doesn't say that an agent has ended while it still runs.
- Every act ends, also behind a program that never leaves the foreground, and nothing starts once the act has said that it gave up.

A switch is a model setting that removes a safeguard. **Each switch must break one:** `ProofBySession`, `KeepOldAfterFork`, `CloseTab`, `SessionFromPane`, `EmptyByPid`, `EmptyByChildren`, `StartAfterSignal`, `EmptyWhileBusy`, `ProveAnyone`, `ProveByArguments`, `PidOnly`, `KillByRecord` (together with `StopUnlocked` or `ProveUnlocked`), `CallerBelow`, `BindTwice`, `ListenOn`, `BindPending`, `KeepProofOnFollow`, `CopyUnproven`, `NoFirstLook`, `NoSecondLook`, `ResumeBlind`, `TrustListing`, `MoveBlind`, `MoveHarnessOnly`, `AcceptAnyJob`, `EndBlind`, `WaitForever`, `LateStart`, `RetryTyping`.

- `KeepOldAfterFork` breaks two rules. With a session as proof, it ends a stranger. Even with the process as proof, a restart goes on in the old session, and the child loses what it did since the fork.
- The child lock guards SIGKILL, and so does the second look, which compares with what the act captured. Either one is enough in the model, and the lock only while every writer in section 6 takes it. Without both, SIGKILL reaches a process that this act never sent SIGTERM.
- The child lock alone keeps a record from saying that an agent has ended while it runs. In the model, that goes wrong when a stop doesn't hold the lock, or when a person confirms a process while another act is under way. On main, `agent_stop` doesn't take the lock, and slice 7 gives the sequences there. So the prove call and the stop take the lock from the first slice that has them.

**The model leaves out these rules.** Reviews and each slice's tests have to cover them:

- The child lock's age, and everything slice 5 still has to settle about it. In the model, a lock lasts exactly as long as its act.
- R1: the executable and the boot id, and what Bellwether does when it can't read them.
- R2: the three checks of a launch. The model checks the listener of the child's first launch only, and every later launch starts out proven.
- R3: `force`, and an agent that is busy, stopped, or has a draft or background work. The model has no clock, so the bound of the wait is a step that can come at any time.
- R4: a shell that runs a script, or whose prompt Bellwether can't see. A pane left behind isn't in it either.
- R5: the restart in a new tab and the second try of `agent.start`. A shell that starts slowly isn't in it either.
- R6: every text and key apart from the start line.
- R7: the walk from the caller up to its agent. The model takes its result as given, so "an act on oneself runs only for the child's own agent" holds there by definition and proves nothing about the walk.
- Section 3: an adoption as an act of its own, and evidence from the arguments of a process that doesn't report a session.
- Section 4: a move without `accept_loss`, and a job check that can't answer. The refusal over a new job before the signal isn't in it either.
- Section 6: the writers `joined`, `new-parent`, `crossing-found`, `caller-pane`, `unmanaged-pane`, `restart-follow`, `handed-on`, `given` and `crossing-children`. The spec has one record under one parent, so the lock on the session isn't in it either.
- R8 for a child's own pane that somebody moved, and the look at a move's destination before the signal. Panes keep their ids in the spec. On the other machine, the move is the one way to start an agent.
- A loop in a pane other than the child's.
- The undo of a failed start.
- A second start. After one restart or resume, later ones don't start anything in the model.
- A loop that starts the agent more than once, and a restart or a move of a child that has already ended.
- A second herdr server on the machine that uses the same pane ids.
- A daemon that stops in the middle of an act, and a start at a move's destination that fails.

## 8. What remains open

- **Between look and close or typing.** herdr takes no condition. Look plus close took 0.22 s, median of 40, at most 0.32 s, with a shorter look than R4's. A restart of a measured kind closes no pane.
- **A terminal left raw** by a program on the same typed line as `read` makes a busy bash look as if it is at its prompt, with exit code 0 and 143 (tried in a review).
- **`read -e` in bash** looks like the prompt, also for a close. **A half-typed command** joins the start line, as on main.
- **The child's session opened by hand in another pane.** R8's look can miss it in the moment before the start, and it never finds an agent that herdr doesn't list.
- **An agent outside its pane's terminal,** such as one in a detached tmux. Its pane shows a shell alone at its prompt, so R8 takes a listing there for an old one, and the session can run twice.
- **An adoption here of a session whose record says it runs on another machine.** R8 asks only the herdr of the machine that has the pane, so a restart after such an adoption can run the session twice. From slice 5 on, the adoption refuses.
- **A loop in another pane.** Someone's own pane runs a loop that starts the child's session again and again. During its pause herdr doesn't list an agent there, so R8's looks pass, and the session can run twice.
- **The same session under two records.** While a restart or a move here waits, a second parent resumes the session by its id or from a record of its own. The resume takes a lock on the session. Restart and move take that lock only from slices 6 and 9 on.
- **The session resumed by hand on another machine.** For a restart or a resume here, Bellwether looks only at this machine's panes, and for a move at those of its two machines. So the session can run twice.
- **A startup question of another agent.** Bellwether answers startup questions in a pane it has just opened (R6). When its own agent quits at once and a person starts one there, that agent gets the answer.
- **Between the last look and the signal.** The signal cuts off a turn or a draft that begins in that moment.
- **An agent that has ended and stays down.** After the signal, the start can still fail. The record and the reply say so, and a person or the parent resumes it.
- **A failed start at a move's destination.** When Bellwether can't close its pane there, a process may still run in it, and a resume at the source could run the session twice. Slice 9 has the red test.
- **A person's agent in the child's own session,** opened in the child's pane and confirmed by the parent, counts as the child from then on. Nothing Bellwether can read tells the two apart.
- **A fork whose report never arrives.** The record keeps the session from before the fork, and a restart goes on there.
- **A loop typed into a shell whose prompt Bellwether can't see.** Between two commands the shell is alone, and two looks can both fall there.
- **A moved pane reads as closed.** herdr's list can miss the pane of a running child after a person has moved it, and Bellwether then records that child as ended. That is on main today, until slice 4.
- **A pane id alone doesn't identify a pane.** Another herdr server can have the same id, and a check that compares only the id can take its pane for the child's. Slice 4 compares the server too.
- **An unusual shell, or a helper that stays:** the pane is never empty and stays.

## 9. The slices

In each slice, "Red" lists its test cases ("red" as in red, green, refactor).

**Where each slice stands,** at the commit that last changed this table. Whoever goes on updates it. Work stops between two slices, never inside one.

| Slice | Done | Next step, or what to settle first |
|---|---|---|
| 0 | not merged | its own pull request, then one for [#998](https://github.com/elecnix/bellwether/issues/998) |
| 1 | the spec and this page, merged | - |
| 2 | code and tests written, not merged | the related tests, a review |
| 3 | - | its first red test |
| 4 | - | the lab run with a restart of herdr, and two rules for older installs |
| 5 | - | the child lock, with its model, the evidence's connection, two records that join, and a wrong record while the other machine is silent |
| 6 | - | the two missing SIGTERM measurements, the order with a new tab, an adopted child there, and the proof at the call against the proof at the act |
| 7 | - | the lock against the stop's own cleanup, a child without proof that has already ended, and the terminal after SIGKILL |
| 8 | - | its first red test, after slice 7 |
| 9 | - | `Crossing.tla`, and the proof at the call against the proof at the act |
| 10 | - | its first red test |

**What each slice changes for you.** These lines hold for Claude and pi children on Linux, with the gaps in section 8. Slice 1 changes nothing for you.

| Slice | What it gives you | What to do by hand until then |
|---|---|---|
| 0 | A failed start leaves the other panes in the child's tab open | Keep your own panes out of a child's tab |
| 2 | A start refuses when a program or a busy shell has the pane, and types nothing | Don't run your own programs in a child's pane, above all right before a restart |
| 3 | A failed start tells you when it left an agent running | After a failed start, look in herdr for an agent it left behind |
| 4 | A child whose pane you moved stays on the list as running | Don't move a child's pane. If you did, look in herdr whether the child still runs before you resume it |
| 5 | You can confirm that a process is your child, such as one you resumed by hand. On its own it doesn't make any act safer | Resume a child through Bellwether, not by hand |
| 6 | Restarting a child no longer ends another agent, and the start line doesn't go to one | Before a restart, look whether the pane still holds your child. As long as [#998](https://github.com/elecnix/bellwether/issues/998) is open, look at every pane in its tab, because a restart can close all of it |
| 7 | Stopping a child ends that child alone. Bellwether doesn't close its pane while something else is in it | Before a stop, look at the whole tab, because a stop closes all of it. Wait for a resume, a restart or a move to finish before you stop its child ([#988](https://github.com/elecnix/bellwether/issues/988)) |
| 8 | The same for a stop of a child on another machine | Look at the child's tab on that machine before you stop it |
| 9 | Moving a child ends that child alone, and closes its old pane once it is empty, apart from jobs you accepted to lose | Before a move, look at every pane in your child's tab |
| 10 | Text, keys and a compaction that you send go to your child alone | Before you send keys or ask for a compaction, look whether the pane still holds your child |

**Rules for the slices:**

- A slice that reads a pane, a socket or a process has at least one test through the real daemon entry point. The daemon's own herdr client isn't built like a test's client, so a unit test can pass on code that never works in a daemon.
- herdr servers reuse the same pane ids. So Bellwether compares the server together with the pane, and never the pane id alone.

0. The undo of a failed start closes the pane and not the tab. After it, a pull request of its own does the same for a restart of any kind of child ([#998](https://github.com/elecnix/bellwether/issues/998)).

1. The model.

2. R5 with the three start entries, plus the gate test. Red:

   - a shell replaced by `exec claude` or `exec tmux`

   - a shell busy in `read`

   - a shell that starts slowly

   - `exec fish` in a startup file

   - an unknown shell in a new tab

   - a second "not ready" abandons with `restartFailed`

   - any other error abandons at once

   - a bound from the machine file

   - a refusal that gives the measured time

   - *To settle first.* What "abandons" leaves for each caller. A restart writes `restartFailed`. A spawn returns an error, Bellwether undoes it, and it has no `restartFailed`.

   - *To settle first.* A parent restart without a route goes through `agent.start` (`startParentSession` in `restart.ts`), whether it keeps the pane or opens a new tab. So this slice changes parents. Their wait drops from 60 s to 30 s, after the old session has already quit.

3. Handshake and record, plus `abandon`. The failed start also reports its process. The record stays when the undo leaves the pane open, or when Bellwether can't tell whether the pane has closed. No act uses the proof yet. Links [#980](https://github.com/elecnix/bellwether/issues/980). Red:

   - the line run again

   - a second and a late connection

   - a launch line run again after its process ended, after the record moved, and after a prove call

   - two pids

   - pi's launcher still waiting

   - a daemon that stops in between

   - an agent left behind by a failed start. If this case fails on main, it gets its issue then.

   - a scheduled job whose failed start left its pane open: the record stays, so a later tick finds that child and doesn't start a second agent ([#1002](https://github.com/elecnix/bellwether/issues/1002))

4. Pane identity. One function says for a pane: there, closed or can't tell. It asks `pane.get` for the stored id on the herdr server that ran at the start, and checks that server's identity before and after. A pane missing from a list doesn't count as closed. The record gets the server's identity at every start.

   **First step, before any code: a lab run with a restart of herdr.** After it the server is another one for every child. The question is which panes herdr keeps, and whether anything identifies a pane on both sides.

   If nothing does, every child reads "can't tell" at once. In that case this slice merges only after two additions: a rule on this page for a restart of herdr, and a recovery that somebody has run.

   Red, through a real daemon:

   - a running child whose pane a person has moved to another tab: its record goes on

   - another herdr server with the same pane id, whose pane isn't taken for the child's

   - a server that changes between the two checks: can't tell

   - a child whose pane has closed, and a resume that still answers "already live"

   - *In the model.* A second herdr with the same pane ids, and a switch that compares the pane id alone.

   - *To settle first.* A child from before the upgrade has no server on its record. It keeps main's behaviour until its next start.

   - *To settle first.* Only a child's own machine can read its server's identity. So Bellwether runs a command there over SSH, as the look of R5 does. A machine with an older install keeps main's behaviour, and the reply says so.

5. The explicit calls and the writers, with the session from the proven process. Red:

   - a resume by hand in the same pane

   - a stranger's agent in the child's pane

   - a wrong start time

   - `/branch`

   - a fork

   - the log line and the mark of a proof by hand, for the call and for an adoption

   - the call leaves the session and the pane unwritten

   - a launch line run again from history, with the child's arguments and a session of its own: the call refuses

   - a child from before the upgrade after `/clear`, with a record that followed and with one that didn't

   - that second refusal gives both sessions and doesn't offer to confirm the process, and a process that identifies nothing gets the general text

   - the step it gives works: after the agent has ended, `agent_spawn` with `resume` X starts session X as a new child, also while herdr still lists the old session

   - each writer of section 6 while another act holds the lock: the watcher looks again, and the prove call refuses

   - *To settle before the build.* No act does a step that can't be undone unless it holds the child lock at that moment. Open:

     - a lock that expires during a long act
     - an act that loses its lock after the signal
     - a rollback that writes over a new holder's record
     - busy children during a move, or when a retiring parent hands them on
     - a tool call from a moved pane while an act holds the lock
     - two daemons at one stale lock

   - *In the model.* Slice 5 comes with a model change of its own for these.

   - an act that writes a run inside its own hold doesn't refuse itself

   - an adoption here of a session whose live record says it runs on another machine

   - the same with a wrong record: the herdr there doesn't show the session in any pane

   - *To settle first.* **Open:** what clears a wrong record when that machine doesn't answer ([#984](https://github.com/elecnix/bellwether/issues/984)).

   - *To settle first.* "The session in its own report" comes from a connection whose peer is the process that Bellwether is proving, over the fresh path of section 2.

   - *To settle first.* When two records join, `pending` counts as no proof.

6. Child restart, and R7 for it. A restart of an exited child spares the agent that now runs in its old pane ([#992](https://github.com/elecnix/bellwether/issues/992)). It merges with the scope line in the README or docs, and in the release note. Red:

   - a stranger that opened the child's session, with and without a fork before

   - an exited child whose pane id herdr has given to another agent's pane, here and on another machine ([#992](https://github.com/elecnix/bellwether/issues/992))

   - a child whose pane a person has moved: the restart takes that pane and doesn't refuse

   - a resume of a child that runs, with and without a wrong end on its record: the prompt arrives without a second start, and the reply doesn't advise quitting anything

   - a recorded id that herdr can't resolve: the refusal doesn't advise closing a pane

   - another parent that resumes the session by its id during the restart

   - a pane that shows a stranger's session

   - a wrapper that starts the agent again, at once and after a pause, in the kept pane and, under dash, with a new tab

   - a program that stays in front: the restart gives up at its bound, and nothing starts after its reply

   - a resume while herdr shows the session in another pane, and while it still lists it in the child's own last pane

   - a restart after `/clear`

   - a child on a dialog

   - a job left in the shell

   - dash

   - an agent started from the child's shell that asks for the restart

   - herdr shows the session in another pane, before the signal and again before the start line:

     - a live agent there blocks

     - a pane still listed after its agent has ended doesn't block

     - a pane that Bellwether can't read blocks

   - a new pid with and without the evidence and the way out each refusal names

   - *To settle first.* The order when Bellwether can't see the prompt:

     1. Open the new tab.

     2. Signal.

     3. Confirm that the old process has ended and that the old pane's shell is alone, unchanged for two looks.

     4. Start.

     If the old process still runs after 10 s, or the old shell isn't alone within the bound, start nothing. The new tab's pane closes under R4, like any other close.

   - *To settle first.* **Open:** what happens there to an adopted child. Today it restarts in its own pane, and a new tab changes that.

   - *To settle first.* Bellwether checks the caller at the call, but the act comes after the turn. The request keeps the proven pid and start time, and the act refuses if the proof has changed by then.

7. R4, `agent_stop` with `kill`, the undo, retirement's caller. The stop takes the child lock ([#988](https://github.com/elecnix/bellwether/issues/988)). Red:

   - a stop that overlaps with a resume, one during a restart before the new tab opens, and one while a move copies the session. Those are the three sequences on main; the one in the model needs a record that follows a running child into another pane, which main's watcher doesn't do

   - a stop that Bellwether refuses because of the lock: the reply says which act is running, and a second stop after it works

   - *To settle before the build.* A stop never answers "Closed" about a crossing that Bellwether can still finish. Open: what the stop does with the `moving` mark, also when a stopped daemon left it behind or the other machine doesn't answer.

   - an agent started with `exec`

   - an orphaned job

   - a busy shell

   - a stranger instead of the child

   - a wrapper with a pause, and a program that stays in front. The record says "agent ended, pane still in use", and `agent_list` doesn't call the child working. It settles when the pane closes, and at the next act

   - `force` alone never sends SIGKILL

   - Bellwether reports a workflow step that ignores SIGTERM and doesn't kill it

   - `kill` without `force` refuses a busy agent

   - a resume during the 10 s

   - a reused pid

   - the mark

   - with dash, the reply gives pane and worktree, and the worktree goes once a person has closed the pane

   - *To settle first.* The lock against the stop's own cleanup: `reapChild` takes the same lock, and when it is busy it leaves the retirement pending until the next exit event or daemon start, while the stop waits up to 10 s for that pass (`STOP_RETIRE_WAIT_MS`). So the stop releases the lock after the pane question and before `childStopped`, and a pane-closed event that hit the lock runs again. Red: a normal stop with a worktree removes it in the same call.

   - *To settle first.* A child without proof whose agent has already ended: if R4 passes there is nothing to end, so the stop closes the pane rather than ask for a prove call that can't succeed.

   - *To settle first.* A terminal left raw can fool R4's point 5 (section 8). Measure the terminal after SIGKILL too, where the agent can't restore it.

8. The far stop. Red: an older daemon, a lost answer.

9. Moves, teleport's caller, `accept_loss` ([#977](https://github.com/elecnix/bellwether/issues/977), without the parent's move). Red:

   - without proof, Bellwether never copies an agent

   - a refusal leaves the source as it was

   - the reply lists a job that still runs after the close

   - a wrapper starts the agent again before the other side starts, at once and after a pause

   - a program that stays in front at the source. Bellwether doesn't start the other side, and it takes the copy there back. The record stays with the source

   - herdr shows the session in another pane, before the signal and again before the other side starts, with the same three cases as in slice 6

   - the session already runs at the destination: the move refuses before the signal

   - another parent that resumes the session by its id during the move

   - what the session wrote between the copy and its end arrives as well, as on main

   - the start at the destination fails, and Bellwether can't close its pane there: nothing resumes at the source while that process may still run, and the reply says so

   - a daemon starts again during a move, and a person has moved the destination's pane to another tab: recovery finds the pane by its id and doesn't take it for gone

   - *To correct in the model.* `Crossing.tla` assumes that a failed start always closes its tab, so it can't show that case.

   - *To settle first.* As in slice 6: compare the proof at the call with the proof at the act.

10. Text and keys, compact's caller. With it [#980](https://github.com/elecnix/bellwether/issues/980) has a stated answer for each of its four acts.

   - Red, for R6's exceptions: a start without `ss` still gets its startup answer, and a parent can still compact itself.

**Condition before 6:** measurements for the open SIGTERM rows, which are Claude with a background agent and an idle pi with the resume after it.

**Is any slice alone worse than main?**

- Slice 2 refuses a start where the text would go to another program, or after 30 s without a settled shell.
- Slices 3 and 5 only add. What slice 5 settles about the lock can change that.
- Slice 4 changes when a record ends. A child whose pane Bellwether can't judge stays on record as running, and the reply or `agent_list` says so.
- From slice 6 on, a Claude or pi child without proof loses its own restart. That includes every child already running when the slice merges.
- From slice 9 such a child loses its teleport, and from slice 10 its compact.
- The way out for each of these losses is the explicit call of section 3. When that call refuses, the agent goes on, and those acts work again after it has ended and come back through Bellwether.
- The parent of such a child needs one call before a restart (slice 6) or a stop (slice 7).
- An adapter from before slice 6 can't prove its caller either, until its session has started again.

- Today a restart follows the child's session into another pane and restarts it there. From slice 6 on it does so only for the child's own pane that somebody moved. For a session that a person resumed in another pane, it refuses.

We don't know of any other loss.
