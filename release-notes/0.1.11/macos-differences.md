---
prs: [313]
---
`bellwether doctor` on macOS now finds pi under `~/.local/share/pi-node`, where its installer keeps it. It fails the versions line when an upgrade deleted the directory a running daemon came from, and names the command that replaces it. Each Bellwether home keeps an id for its machine, so a hostname that follows a DHCP lease no longer makes a record look foreign. A session's hello writes that id on a record an older release left without one.
