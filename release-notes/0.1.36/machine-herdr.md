---
prs: [751]
---
Every daemon on a machine now watches the herdr session recorded in `~/.config/bellwether/machine.json`. A service unit and a session can no longer start daemons that watch two different sessions. Until a person sets it with `bellwether machine herdr --session NAME`, the first daemon fills the file from the daemon it replaces, from its starter, or from the only session that answers. With several sessions and nothing to choose by, it starts without herdr.
