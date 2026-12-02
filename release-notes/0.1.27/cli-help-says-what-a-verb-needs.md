---
prs: [588]
---
`bellwether help` now tells the verbs that answer from this machine apart from the verbs that act for a parent registry. `bellwether <verb> --help` prints one verb's lines alone. `spawn --parent` says its id must belong to a parent on this machine, which `bellwether parents` prints. A shell with no session gets a registry with its hostname filled in, so `bellwether list` answers there. A record that lacks a field gets a refusal that names it.
