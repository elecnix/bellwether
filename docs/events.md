# Events a parent receives

A session with Bellwether receives these events about its children. [tools.md](tools.md) gives the tools a session has.


Each event below starts a new turn for the parent. herdr reports the state, and Bellwether then waits out the settle time.

| Event | Signal | Settle |
| -- | -- | -- |
| report | The child calls `parent_report`. | none |
| idle | herdr reports `idle` or `done` for a new turn, no `done` or `needs-input` report covered that turn, and no dialog is open. The text is the last message of the turn, or the error that ended it (see [A turn that failed](#a-turn-that-failed)). | 5 s |
| blocked | The child waits on a dialog. herdr reports `blocked`, or a pi child says a dialog is open. When herdr reports `idle` or `done`, the screen can also show one. Claude Code's startup questions don't count, nor its read and dangerous-rm questions in a child Bellwether started, because Bellwether answers them. | 3 s |
| stuck | The child's harness shows one tool call open past the threshold, whatever herdr reports, and the event gives the tool, the call's command and how long it has run. Or herdr has no status for the child and its turn has been quiet past the threshold, and the event gives herdr's status, the transcript's size and growth since the last look, and how long the child has been quiet. A working child outside any call is mid-turn and never stuck. The `inactive` event carries that news. | 10 min |
| inactive | No status change, output, new turn or report for the child's inactivity threshold, which the `watch` field of `agent_patch` changes on a live child. | none |
| exited | The pane exits or closes, or the harness ends and leaves its pane open. | none |
| resumed | A plugin a person trusted brought the child back without this parent asking, such as for an answer on a card ([authority](authority.md#the-landing-of-a-resume-on-request)). The text gives the plugin, the card and the pane. A parent that runs nowhere then reads it once it comes back. | none |
| schedule | A scheduled job of this session held because it cannot tell whether its agent still runs, or paused after three spawns in a row ended without a report ([scheduled spawns](design/scheduled-spawns.md)). It gives the job rather than a child. | none |
| mute | A live child on this machine doesn't have a connection that offers `parent_report`, a minute after the daemon started, refused the child's hello, or saw its last such connection close. See [A child that cannot report](#a-child-that-cannot-report). | 1 min |
| unreachable | The daemon on the machine of a far child stopped answering its ping, while ssh still forwards and its socket accepts connections. The event specifies the machine and every far child left unobserved there, and gives when it last answered and why it is silent. A timeout never brings the parent's own subscription back. See [remote machines](remote-machines.md#dialogs-and-the-end-of-a-pane). | none |
| reachable | That machine answers again. The event names it and its far children, and tells the parent that verdicts waiting there now arrive. | none |

A harness can end and leave its pane open on the shell that ran it, as pi does when it can't read its brief. herdr then releases the agent, and the parent gets `exited` at once. When the harness ends before herdr ever detects it, herdr keeps it as pending. Twenty seconds after the start, Bellwether checks such a child once. If the shell is the pane's foreground process again, the parent gets `exited`. A child that ended before it reported anything gets an `exited` event that says it never started, so a dead child and a child still thinking don't look the same. Bellwether leaves its tab open on what the harness printed: `agent_read` shows that screen, and `agent_stop` closes the tab.

An unread `blocked` or `stuck` event drops out once the child moves on, so a dialog someone already answered never reaches the parent's next turn.

## A child that cannot report

After a restart, a daemon refuses the hello of a live child whose adapter is older than it. A restart can also leave a Claude Code child whose own Bellwether server never connects again, while the plugin's server in that session reconnects without the child id. Either child keeps working while its session doesn't offer `parent_report`, so to its parent its silence looks like the silence of a child that has nothing to say ([#552](https://github.com/elecnix/bellwether/issues/552)). Bellwether calls such a child mute.

The daemon checks each live child on its machine a minute after it starts. It checks a child again a minute after it refuses the child's hello, and a minute after the child's last connection that offered `parent_report` closes. A child is mute when its harness reports through a Bellwether adapter, no start, restart or crossing is under way, and no connection of its session offers `parent_report`. Then:

- its parent gets one `mute` event for that run of the child. The event gives the child, what the daemon saw, and each tool the session no longer offers. It gives `agent_restart`, which starts the harness again in its pane with this machine's adapter, and the shell report the child can use until then.
- `agent_list` shows `cannot report since <time>` in the child's row.
- `bellwether doctor` prints one `mute:` line for the child.
- the daemon's refusal of the child's hello says that its adapter predates the daemon. It gives what restores the channel, and the `bellwether report` line that works meanwhile.

The mark goes once a connection of the child offers `parent_report` again, and every new run of the child clears it. An adopted child that never had an adapter keeps its `no adapter` mark instead, because its parent read that at the adoption. A child on another machine is for that machine's daemon to check, and this release doesn't carry the finding across the relay.

## A turn that failed

Sometimes no answer comes, and the turn ends on a provider error instead. A key can be missing or refused. A token can expire, and a provider can answer 5xx. A harness writes that turn to its session file as an assistant message. pi sets `stopReason` to `error` with an `errorMessage`. Claude Code writes a synthetic message flagged `isApiErrorMessage`, with the provider's line as its content. Bellwether reads the failure from the transcript before the `idle` event goes out.

The record keeps the failure as `turnFailed`, with the moment, the provider's own words, the provider and model where the harness names them, and whether the provider refused the credential. `agent_list` then shows `last turn failed` in the child's state column, or `last turn failed (auth)` for a refused credential. So a child whose every turn fails never reads as idle and well. A later turn that finished clears it, so the record always speaks of the newest turn.

The `idle` event for that turn leads with the failure instead of an answer, then quotes what the harness reported. It also tells the parent what to do. Start the child with the credential its provider reads, on the route whose launcher supplies it. Or give the child a provider and model whose key its shell holds. Bellwether reads the failure only for a child on this machine, because a child elsewhere keeps its transcript on that machine's disk.

## One event per turn

The parent hears about each turn once. When a child ends its turn with a `done` or `needs-input` report, the parent gets only the `report` event. A `progress` report leaves the turn open. One `idle` event still follows when that turn ends, and it quotes the turn's own last message, from the transcript or the screen, never a report.

When a child has not called `parent_report` since its latest start, resume or adoption, its `idle` event says so in the first line: `builder (w1:p3) went idle after 4 min, and it has not called parent_report since it started at 2026-11-27T14:02:10Z:`. A harness that refuses the child's report ends the turn like a quiet finish, and so does a model that never calls the tool. Read the child with `agent_read` to learn which.

That clause states the fact without a reason, because the child record doesn't keep one, and it doesn't wake the parent a second time.

Its limits:

- An adopted child counts from its adoption, so a report it sent to another parent before then doesn't count.
- When the daemon reads a report after the `idle` event settled, the report arrives as a `report` event of its own, and the earlier `idle` event still carries the clause.
- When a harness doesn't keep a transcript, the clause comes before the screen lines, which may be all the parent has to read.

Bellwether compares each finished turn with the last turn it told the parent about, not with herdr's current status. The child record keeps that turn as `turnNotified`, with the pane that ran it, so herdr repeating a status doesn't resend the turn. Nor does a later snapshot of the same turn, or a daemon that takes over. An adopted child starts from the turns its pane had already finished, and its first event is the end of its next turn.

A restart, a resume, a move or a teleport gives a child a new pane. herdr numbers each pane's turns separately, and the parent has already heard about every turn from before the crossing. In the new pane:

- The parent hears nothing until the child works there, even when herdr marks the resumed session's first screen done.
- The record keeps that starting point as `turnBaseline`, so a daemon that takes over in between keeps it too.

When herdr ends a turn without a number and gives the number a moment later, the parent gets one `idle` event for that turn, not two.

For the same child, a newer event replaces an older unread one, except for a report, which stays until the parent reads it.

## A child waiting on a dialog

A `blocked` event names the dialog in one line of at most 100 characters, such as `Bash command: Do you want to proceed?`, so a parent can tell a trust question from a permission question. `agent_read` shows the whole screen. Bellwether never approves a permission: that is the operator's decision. To answer such a dialog, the parent sends keys with `agent_send`, or a person types in the pane.

## Questions Bellwether answers for a child it started

A Claude Code child starts with its reads settled. Its settings file lists the Bellwether home, which holds its brief, as a directory the session may read beside its working directory: `permissions.additionalDirectories` for the file tools, and `sandbox.filesystem.allowRead` for sandboxed shell commands. So the child never asks whether it may read its own brief, on any machine. Claude Code adds the operator's own settings to these lists, so a machine can let a child read more, but none can take the home away. The operator's home and other checkouts stay outside the list.

The read set is what a child reads without a question. It is not a limit. Whether Claude Code asks about a read outside the set depends on the machine, and Bellwether can decline only what Claude Code asks. In auto mode, Claude Code 2.1.332 offers the question only until the machine has shown it once, which it records as `hasSeenAutoModeOutsideReadPrompt` in `~/.claude.json`. A machine can also allow such reads in its own settings. On such a machine a child reads outside its set without asking. With nothing on the screen to answer, Bellwether stays out of it: the record and the parent's events show only what the child itself says about the read. A live check on 2026-11-27 showed it: a child whose set named one skill directory read a file in another, with no dialog. No settings file controls that flag, so the same child can ask on one machine and read freely on another.

On a machine that still asks, Claude Code can put either of these to the child while it works, and Bellwether picks a No for it:

| Question | Answer | Why |
| -- | -- | -- |
| `Allow this read outside the working directories?` | `No, and ask again next time` | The read is beyond what the launch gave the child. The other No would save a block into the operator's settings, and both Yes answers grant the read. |
| A shell command under `Dangerous rm operation not ruled out` | `No, and tell Claude what to do differently` | Claude Code's parser could not rule out a dangerous rm. Only a person approves such a command, never Bellwether. |

Two more questions come from flags on the launch line. Bellwether answers Yes to both, since the caller asked for what each one confirms:

| Question | Answer | When it comes |
| -- | -- | -- |
| `Adding a new directory:` | `Yes, add it` | Once for each directory that `--add-dir` names and that the session has not trusted. |
| `WARNING: Claude Code running in Bypass Permissions mode` | `Yes, I accept` | When the line includes `--dangerously-skip-permissions` or `--permission-mode bypassPermissions`, until the machine's settings record the acceptance. |

Bellwether never adds either flag itself, so a launch that names neither brings neither question. Each answer goes on the child record as a decision, which the reply to the spawn, resume or restart names. The daemon log keeps one line for it as well. The daemon log also keeps one line for each harness Bellwether starts, with its pane, its directory and its arguments.

In a folder that Claude Code has not trusted, it shows `Trust this folder?`, or `Trust this repository?` in a worktree, with `No, exit` selected. The spawn moves to the Yes option by its label and presses Enter only once the screen shows that option selected. When herdr refuses a key for an agent it doesn't know yet, Bellwether reads the screen again and retries within the startup bound.

A declined read doesn't end in a page. The child hears No and finds another way or ends its turn. If it reaches for the same path again, Bellwether declines it again and counts it. So on such a machine, a brief that needs a path outside the floor has to say so at launch. `agent_spawn` takes `reads`, a list of absolute paths the child reads beside its worktree and the Bellwether home. A path is a directory with everything under it, or one file. Its launch settings list each one, and a resume keeps them. `agent_restart` takes the same `reads` for a child that already runs, replacing its list on the same session, and `[]` clears it. Bellwether refuses the filesystem root, the operator's home and any directory above it, and a path written with `~`. It also refuses `reads` for a harness whose launch takes no read set.

The answer goes on the child's record under `decisions`. Each entry keeps the question as the screen asked it and the option chosen. It also keeps the keys sent, in order, with the time and the part of Bellwether that answered. Each entry has an `outcome`. Both questions above record `declined`, and a declined read also keeps the `path` that the dialog showed. No `blocked` event goes out. The parent's next event about the child names the answer under its first line. A declined read leads with the path and with the field that widens the set: `Bellwether declined builder (w1:p3)'s read of /srv/other/eslint.config.js: …. If the brief needs that path, widen the child's read set rather than send the instruction again: agent_restart with reads ["/srv/other"] keeps its session, and agent_spawn takes the same field.` The second decline of one path adds `This is the second time Bellwether declined that path for it, so the brief needs it.` A declined command reads like this: `Bellwether declined for builder (w1:p3): the dangerous-rm question, "Do you want to proceed?", answered "No, and tell Claude what to do differently" (keys 2). It declined the shell command, which Claude Code could not prove safe and asks a person to approve. The child was told No and goes on without it; tell it another way with agent_send.` The entries live in the parent's registry, not in the worktree, so retirement leaves them in place. When the parent hasn't heard of a decline yet, the child's `exited` event carries it. A spawn's reply lists any answer it gave during the start. Claude Code tells the child that the answer was No, and the parent can suggest another way with `agent_send`.

A startup question that Bellwether doesn't know fails the spawn within a second. The error quotes the question, and Bellwether closes the pane it opened and removes the record, as for any failed spawn. herdr drops the tab with its last pane, so a pane someone opened beside it stays. When a question that matches no entry comes while the child works, the parent gets a `blocked` event, as before.

A pi child starts with its folder approved. pi 1.6 stops on `Trust project folder?` when the working directory, or one above it, holds `.agents/skills` or project pi settings, and it asks before `session_start`, which is when the Bellwether extension connects. A child stopped there stays before its daemon hears anything, so its brief waits out every bound and the spawn fails with `BriefNotTaken` (issue [#508](https://github.com/elecnix/bellwether/issues/508)). The launch passes pi's `--approve`, which accepts the folder for that process and doesn't save a decision, so the question comes to a child Bellwether started and to no other. It goes on the launch line of a spawn, and on the resume or restart of a child Bellwether spawned. An adopted pi child carries none of it, because its session and pane are the person's, and neither does another harness.

Bellwether never answers a dialog in an adopted child's pane. Someone else started that session under settings Bellwether didn't choose, and a parent types only into panes it started. The parent gets a `blocked` event for each of its dialogs, including the two above.

herdr reports `idle` for a harness that waits on a dialog it never reported, so Bellwether checks three sources before it sends `idle`:

- A pi child's own Bellwether extension tells the daemon when pi opens and closes a dialog, from pi's `ui_prompt_start` and `ui_prompt_end` events, which pi 0.84.4 added. That covers any dialog an extension raises through `ctx.ui`.
- A Claude Code child starts with settings of its own, passed with `--settings`, that add one `Notification` hook. Claude Code runs it for a permission dialog (`permission_prompt`) and for an MCP server's form or link (`elicitation_dialog`, `elicitation_url_dialog`), about 6 s after the dialog opens if nobody answered it first. The hook tells the daemon, and the `blocked` event carries Claude Code's own line, such as `Claude needs your permission to use Bash`. The record keeps the dialog open until herdr reports the child working again, or leaving `blocked`. The settings add to the operator's `~/.claude/settings.json` without editing it, and since the hook doesn't print a decision, the dialog waits for the operator. A route that supplies a settings document of its own merges that document into this file, so the child still gets one `--settings` ([settings for a harness on a route](routes.md#settings-for-a-harness-on-a-route)).
- When neither source has named a dialog, the watcher reads the screen once before it sends `idle`. It recognizes a selection list with a marked option, or a y/n question, near the bottom of the screen. It also recognizes Claude Code's account-mismatch question, whose two unnumbered choices have no confirm or cancel hint, and reports it as blocked when herdr says the child is idle or done. Bellwether never answers it: which account a session uses is the operator's choice.

The screen check has four limits:

- It misses a dialog with no marked option, such as a free-text box, apart from the account-mismatch question above.
- It reads the screen once per turn, so it misses a dialog that opens after `idle` went out. The Claude Code hook reports that one.
- A dialog it found counts as open until herdr reports a new status, even after someone answers it.
- A finished answer that ends in a y/n question reads as a dialog.

A child on another machine has neither the pi notice nor the hook, because each reaches only the daemon on the child's own machine, so its dialogs come from the screen.

A child that answers its dialog and works on stays in the same turn. Closing the dialog doesn't send an event, and the parent gets one `idle` event when the turn ends.

## Text a child's harness suggests

Claude Code shows a suggested next message in its input box, and Codex shows a placeholder there. Both draw that text faint. herdr's plain text read drops the styling, so a suggestion looks like a message somebody typed. Bellwether reads every screen in herdr's ANSI format, and it treats faint text as a suggestion and never as content.

- Bellwether first checks whether a question is on screen, and it reads every line for that, faint ones too, because a dialog often dims the options it has not selected. The selection marker and a `(y/n)` question must be solid, though. A faint `(y/n)` suggestion in the input box leaves the child `idle`.
- A screen with a question on it has no input box. Its `❯` line is the selected option, so it never reads as a draft or a suggestion.
- The spawn walks to an accepting option even when the dialog dims it, and it presses Enter only when a solid marker is on that option. A faint line is never a startup answer or a fatal error.
- A screen that a parent reads leaves faint text out. This covers `agent_read`, the screen lines in a `stuck`, `inactive` or `idle` event, the dialog after a refused `agent_send`, and the screen `agent_stop` shows. The parent never sees the words of a suggestion.
- That screen ends with one line about the input box. `Input box: EMPTY.` means nothing is in it. `Input box: GHOST.` means it holds a suggestion that nobody typed. `Input box: DRAFT.` means someone typed the text on its line and did not send it. Typed text beside a faint tail counts as a draft, and the screen shows the typed part.
- When a dialog covers the box, or the screen has no box, Bellwether omits the line. An older herdr that answers without styling gives `Input box: unknown.`, because there a suggestion and a draft look the same. An empty box still reads `EMPTY`.

The rule treats every harness alike. A harness that draws nothing faint never shows `GHOST`. Bellwether finds the box with the same method as the herdr skill's `herdr-box-state.sh`. That is the last line that starts with Claude Code's `❯` or Codex's `›`, or, for pi, the lines between its two rules when pi's cursor sits there.

## Delivery to the parent

A busy parent gets each event at its next turn: after the tool calls in flight, before the next model call. For an idle parent, the event starts a turn. Several events from one burst arrive together in one message, oldest first, and an event more than a minute old gets a note such as `(late by 4m34s: it happened at 07:25:46 UTC)` after its receipt.

A report event specifies the path that sent it:

- `sent through the parent_report tool` means the session called the tool.
- `sent from the shell, because no session of this child that offers parent_report is connected` means the child ran `bellwether report`, and no session of that child had the tool. The report proves only that the child had a shell.
- `sent from the shell, although its session offers parent_report` means the child ran `bellwether report` while a session of it had the tool.

The daemon on the child's machine picks the shell line from the sessions connected to it when the report arrives.

The child's `lastReport` keeps the path as `via` and that finding as `toolOffered`, and `agent_list` prints both under `Last reports`.

Bellwether marks an event read once its own message is in front of the model. A shell read of the outbox file under `~/.bellwether/outbox/` shows the same receipts, but it leaves them unread, and the notification still arrives. That file stores the read flag, so a restarted daemon replays only the unread events.

The inactivity threshold defaults to 5 minutes. Pass `inactive_minutes` to `agent_spawn` to change it for one child, from 1 minute to 24 hours. No setting turns this notice off.

A quiet spell repeats its notice rather than sending it once. The first comes at the threshold, and each gap after it is twice the one before, so a child quiet for an hour at the default hears at 5, 10, 20 and 40 minutes. Each gap stops growing at a day. Each notice counts its place, `Notice 3, and the next 20 min after it unless the child moves first`, and the event says how long the child has been quiet when the parent reads it. Output or a report ends the spell, and the next one starts at the threshold again.

Once 15 minutes of quiet have passed, a notice does not wake the parent on its own. It waits for the parent's next other event, or for 15 minutes to pass, whichever comes first. The roster line and the event's own text say when it will arrive. Past that point a child may have finished, and a parent woken for every quiet child has nothing to act on. The short gaps at the start still arrive alone, because a parent set the threshold to hear about them.

Bellwether sends nothing about an idle child that finished its turn, because it is where the parent left it. Only a child that works or waits on somebody gets an inactivity notice, and so does a child on a machine that answers nothing, since that silence belongs to the link.

## The other children

Events mention only the children that changed. For a parent with other children still running, one more line about them can precede the closing line:

```
children 5: 2 working, 1 idle 12m, 1 blocked
```

The first number counts each child that has not exited, including those the message names. Everything else counts the other children by state: working, idle, blocked, unknown. One age appears, on the state of the child that has waited longest, because that number tells a parent whether a call is worth making. The states leave out each child the message names, and the line leaves out each child that exited.

Each child's state comes from its record, read when the alert goes out. A child with a dialog open reads `blocked`, and a child whose turn ended reads `idle`.

Both harnesses share one rule for when an alert gets the line, and the daemon enforces it:

- With no other child running, the message reads as before. A parent with one child never sees the line.
- A line that matches the last one the parent received, ignoring the age, stays out.
- After a line goes out, the next one waits at least 10 minutes, so a burst of alerts gets one line.

A restarted daemon follows the same rule because the parent record keeps the last line and its time as `rosterSent`. Claude Code's channel sends one notification per event, and the line goes on the last notification of a flush.

The inactivity notice handles a quiet child, naming it at doubling gaps so a long quiet reaches its parent without a message per threshold. A late notice arrives with its own event, and it only hints that a call to `agent_list` or `agent_read` may be worth making.
