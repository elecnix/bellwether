---
prs: [601]
---
The package now adds `gh-monitor`, a watch plugin for one GitHub pull request, issue or workflow run. `watch_add plugin=gh-monitor params={"target":"owner/repo#42"}` runs `gh monitor` under the watch's instance name, so a watch that passes the instance of an earlier `gh monitor --instance` resumes from its cursor. Each line becomes one event of its own kind, and a merge, a close or a completed run ends the watch.

The plugin keeps each line in a spool until the daemon has it on disk, so a crash or a pause doesn't drop the line that `gh monitor` already counted as delivered. See [watches](../../docs/watches.md#gh-monitor).
