# Workflows

A workflow is a script that the daemon runs for the session that started it, its owner. The script is the body of an async function. Each call to `agent(prompt, options)` starts a step and resolves to that step's report. A failed step, or one a cap refused, gives null. `parallel`, `pipeline` and `phase` arrange those calls, and `log` adds a line to the daemon's log. Inside its own process, the script can reach only these calls, its `args` and its `budget`. That makes it deterministic: a replay gives each call the same answer.

Every step is a child of the workflow's own record, not of the owner. `agent_list` leaves the steps out, and `workflow_list` names each running step with its id, which `agent_read` reads. A step can't start a workflow of its own.

The daemon keeps a journal of every call. After a crash of the runner, or a restart of the daemon, it starts the script again and answers each call that already settled from the journal, so a finished step never runs twice.

A step runs on this machine unless its `agent` call names one with `machine`, and that name goes through the same lookup and checks `agent_spawn` uses, so a saved machine works and a typo settles the call as null with the reason. A step on another machine opens there, under the workflow's own record here, and its report crosses the relay as any far child's does.

A step that also passes `isolation: 'worktree'` gets a worktree of its own, built on its machine from the commit recorded at the workflow's start, in a `.bellwether-worktrees` directory beside the repository. That machine must already have the repository at that commit, and Bellwether clones nothing. The step's record claims the worktree, retirement removes it under the usual proofs, and the workflow's end event names each worktree it kept, once, with the reason.

The caps come from `workflows.json` beside the machine's `config.json`, in `~/.config/bellwether` unless `BELLWETHER_CONFIG` names another document: `maxSteps`, `maxConcurrent` and `wallMinutes`, 20, 4 and 240 when the file leaves one out. A start can lower each one with `max_steps`, `max_concurrent` and `wall_minutes`, and never raise it. A call past a cap settles as null, with the reason in the journal.

A `label` names one running workflow of its owner, so `workflow_start` refuses a label that one of the caller's running workflows already has, and names that workflow. Once that workflow ends, a new one can take the label, and `workflow_list` and `workflow_stop` then read the label as the running one.

The owner hears of the end once, as a `workflow` event with the script's return value or its error. That holds after a return, a throw and a `workflow_stop` alike.

When the owner leaves, its running workflows need a decision. `agent_stop` and `request_retirement` take `workflows: "stop"`, and the daemon then stops each one with its steps before it writes the retirement. Without that argument, the daemon refuses the call and lists each workflow, and it doesn't write anything. `agent_move` and `agent_teleport` refuse to carry a child while one of its workflows runs, because a workflow stays on its owner's machine.

A workflow runs on the machine of the session that started it, so a child on another machine has its workflows in that machine's daemon. `agent_stop` asks that daemon first. Unless you pass `workflows: "stop"`, the daemon refuses and names each workflow. With it, the daemon marks the owner and stops nothing yet. It gives that mark a bound: one relay read, plus the stop's own window after the answer.

After every local check passes, the far daemon lists its workflows again and stops them. The mark ends with the retirement's write, or with a stop that fails. Only then does the tab close, and a machine that doesn't answer stops nothing. A machine older than the release that brought this check has no workflows, so the stop goes on.

A session that retires or stops can't start a workflow meanwhile. Its daemon holds it from the check that lists its workflows until it records the retirement or refuses it. On a far machine, the hold ends at the bound its parent sends.

`workflow_start` refuses `name` and `schema`. A saved script and a result's schema come with [#718](https://github.com/elecnix/bellwether/issues/718). [design/workflows.md](design/workflows.md) gives the design.
