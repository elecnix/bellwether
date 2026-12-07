---
prs: [674]
---
A pane that a restart reported keeping still ends when its harness leaves afterwards, and the child's exit event now says so. On 2026-12-07 a pi child's restart reported `kept pane`, the pane closed, and herdr removed the workspace. The exit event was the only sign of it. That event now gives the closed pane's time and the restart that kept it, so the line that reported keeping the pane is not the last word. `bellwether resume` brings the session back from its record, as it did for each of the pi children that lost their pane.
