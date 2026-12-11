---
prs: [791]
---
A spawner keeps its pairing when macOS renames the machine, as it does after a Bonjour name collision. The hello now lists the machine id the person approved, under the host label from the pairing, so a card from a session on the renamed machine finds its spawner again. An inbox address that moves between a loopback name and the LAN one under the same inbox id keeps the pairing too, and the plugin stops asking for a new pairing card at each serve restart.
