---
prs: [789]
---
A child whose pane herdr moved can call `parent_report` again. `herdr pane move` gives a pane a new id, and the processes inside keep the environment they started with. The child's adapter calls in with the pane's old id. The child's record has the new one, and the pane check refused every such report as stale. The daemon accepts the call now when herdr resolves both ids to the same terminal, and it records the id herdr reports for that pane. A call from two different terminals still refuses. Its refusal gives the line that works from the child's shell, `bellwether report --child <child id> --status done --text "<what it did>"`.
