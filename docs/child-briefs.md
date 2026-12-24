# Rules for a child's pull request

A person who runs Bellwether often briefs a child to open a pull request and see it merged. The child's last mile, from a green pull request to a merged one, is where children stop early: four children ended a turn on a green pull request on the night of 2026-12-01, because nothing in their briefs said the green notice meant merge. These rules say what the last mile takes. Point a brief at this page rather than copying the rules into it, so every child reads the same text and an edit here serves all of them.

## Start a long-lived app without the child's identity

A desktop app or a server that a child starts from its shell inherits the child's id and pane, and a harness inside that app can then pass for the child while the child is away. Start it with every `BELLWETHER_` and `HERDR_` variable and `CLAUDE_CODE_SESSION_ID` unset. [The authority page](authority.md#a-process-that-inherits-a-childs-identity) gives the command.

## The green notice is the instruction

When the watch reports that the pull request is green, the child's next action is the merge command, in the turn that notice starts. A green pull request left open behind an idle child is a defect, whatever the child reports.

Before it ends any turn that followed a watch event, the child runs `gh pr view <n> --json state,mergeStateStatus`. When the state is `OPEN` and the checks passed, it merges in that turn.

## Arm a watch that wakes the child

On pi, the child uses the `ghpr-monitor` tool with `action: "start"`. That tool starts a turn on every event by default, so the green notice starts a turn of its own. Leave `wakeOn` out, and never pass it an empty list. On another harness, the child uses whichever monitor wakes its session, with the same rule: an event starts the child's turn on its own, without a reply from the child.

Never arm a passive watch for the green. A passive event waits for the child's next reply, and a child that just finished a turn sends none, so the pull request sits green behind an idle agent.

## The merge itself

- Merge with a squash commit, and never with `--admin`.
- Answer every review thread on its own thread before the merge.
- Read the merge commit's CI once afterwards, so a red merge commit reaches the child.
- Send `parent_report` with status `done` and the merge sha, in the same turn as the merge.
- Arm no further monitor after the merge, because the parent reads the merge commit.

## The exact commands

```sh
gh pr merge <n> --repo <owner>/<repo> --squash
gh pr view <n> --json state,mergeCommit --jq '.state + " " + .mergeCommit.oid[0:7]'
```

The first merges the pull request. The second prints `MERGED` and the short sha that goes in the report.
