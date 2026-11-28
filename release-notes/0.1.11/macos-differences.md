---
prs: [313]
---
`bellwether doctor` on macOS now finds pi under `~/.local/share/pi-node`, where its installer keeps it. It fails the versions line when an upgrade deleted the directory a running daemon came from, and names the command that replaces it. Each Bellwether home keeps an id for its machine, so a hostname that follows a DHCP lease no longer makes a record look foreign. The upgrading guide gives the absolute-path probe that works everywhere.
