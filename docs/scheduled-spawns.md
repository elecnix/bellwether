# Scheduled jobs

The daemon runs a scheduled job for the session that added it. At each due time, a running agent gets a message, and once the last agent has ended the daemon starts the next. The agents are children of that session, which reads their reports as it reads any child's.

```text
cron_add name=nightly-triage cron="0 7 * * 1-5" zone=America/Toronto until=2026-12-31T23:59:00Z kind=claude cwd=/work/repo brief="Triage the issues opened since your last tick." tick_text="Triage what arrived since the last tick." retire_when="the issue list holds no untriaged issue"
cron_list
cron_remove name=nightly-triage stop_agent=true
```

The design behind it, with its reasons, is in [the design page](design/scheduled-spawns.md).

## A job for a running agent

A job can also tick an agent that already runs. `target: "self"` ticks the session that calls `cron_add`, and `target` with a child's name or id ticks that child. Another session's child stays out.

```text
cron_add name=hourly-check every=1h until=never target=self respawn=true kind=claude cwd=/work/repo brief="Check the build queue on each tick." tick_text="Check the queue." retire_when="the queue stays empty for a week"
```

While the target runs, the daemon sends it each tick and starts nothing. A session reads a tick for itself as a `schedule` event, and a child reads it as a message. Without `respawn`, the job ends once its target has ended.

With `respawn`, the next tick starts one replacement. All the jobs a session sets for itself share one agent. When several fall due together, only one agent starts. A job for `self` resumes that session when its transcript is on the machine. Otherwise it starts from the brief, as a job on a child always does. The session that held the old agent holds the new one. A job keeps the agent itself when that session has retired, and also when it never had a parent, so you find such an agent with `cron_list` because it is absent from every session's `agent_list`.

A retirement or a stop of such an agent goes through, and the reply lists every job that will bring it back. Run `cron_remove` first when nothing should come back.

## The tools

| Tool | What it does |
| --- | --- |
| `cron_add` | Schedules a job, or replaces the session's job of that name with `replace: true`. |
| `cron_list` | Lists the session's jobs: schedule, state, next due time, current agent, last tick, and why a paused job paused. |
| `cron_remove` | Ends a job at once. Its running agent gets one last message, and `stop_agent: true` stops it as `agent_stop` without force does, so an agent in a turn keeps running. |

`cron_add` takes the name, the schedule, the end, the brief, the tick text and the retire condition. The schedule is `cron`, a five-field expression read in `zone` (UTC when absent), or `every`, an interval such as `15m` or `2h`. For a running agent, add `target`. A job without `respawn` ends when its target does, so you can leave out its brief, kind and `cwd`. The job's agents start with the arguments `agent_spawn` takes: `kind`, `cwd`, `machine`, `via`, `model`, `provider`, `key_file`, `workspace` and `workspace_label`, under the same descriptions.

## What `cron_add` refuses

`cron_add` checks everything before it writes, so a refused call doesn't leave a job behind.

- A job with no `until`, or an `until` already past. `until` is an ISO time or `never`.
- `respawn` on a job with no `target`, or without a brief, a kind and a `cwd`.
- A `target` that is neither `self` nor one of your children.
- A second job that would replace the same child.
- A schedule due more often than every five minutes.
- A name the session already uses. The refusal quotes that job's schedule and end. Pass `replace: true` to replace it.
- An eleventh job, while the session holds ten that are active or paused.
- A `cwd` that is relative, or that does not exist on the agent's machine.
- A start `agent_spawn` would refuse for the job's first agent, such as an unknown kind or a route the machine does not list. The refusal uses `agent_spawn`'s own words.

## Replacing a job

With `replace: true`, the job takes the new schedule, end, brief, tick text and retire condition. Its id, its history and its running agent stay. A paused job resumes. So does an ended one.

A replace refuses to move a running agent to another machine or harness. Remove the job with `stop_agent: true` first, then add it again.

## Each tick

The tick reads what the registry knows about the job's current agent:

- An agent that runs gets the tick text as a message, through the path `agent_send` takes. A tick behind an unread message counts itself coalesced, and doesn't send.
- An agent with proof that it ended gives way to a new one, named `<job name>-<tick>`.
- Anything else holds, and the tick neither sends nor starts. The owner hears of a hold once, when it has lasted three ticks and at least an hour.

When the job's route no longer resolves, the tick holds in the same way, and the notice quotes the route's refusal. Put the route back, or replace the job with another `via`.

The job pauses when its last three agents each ended without a `parent_report`, and the owner hears why. `cron_list` lists those agents by name. Resume the job with `cron_add`, the same name and `replace: true`.

## Ending a job

A job ends at its `until`, or when `cron_remove` ends it. Either way, no tick fires for it again, and `cron_list` keeps showing it for a week. A running agent gets one last message telling it to finish, report and retire. That message keeps one id, so it never reaches the agent twice.

An hour after a job ends at its `until`, Bellwether stops an agent that still runs. It stops the agent as `agent_stop` does without force, and only once the agent is idle and its work is safe elsewhere: committed, pushed, and with any pull request closed or merged. An agent in a turn, or one whose worktree contains a change, a stash, an unpushed commit or an open pull request, keeps running, and you hear which check kept it. Stop it yourself with `agent_stop` when you want it gone. Either way you get one event about the stop, even when your session had disconnected by then.

A `cron_add` with the same name, `replace: true` and a later `until` brings the job back before that hour is up. That cancels the stop, and the job keeps its agent. A `cron_remove` leaves the agent running, unless you pass `stop_agent: true`, which stops the agent at once. When your session retires, its jobs end with it, except a job you set for yourself with `respawn`. The retirement's `children` answer decides what becomes of each agent.

## From the shell

A person reads and acts on every job on the machine, whoever owns it:

```sh
bellwether cron list
bellwether cron remove nightly-triage --stop-agent
bellwether cron resume nightly-triage
```

The commands go through the daemon, which alone ticks the jobs. When a person ends or resumes a job, its owner hears which command did it. Name a job by its id when two sessions use the same name.
