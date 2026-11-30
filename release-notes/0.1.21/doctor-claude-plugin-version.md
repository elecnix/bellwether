---
prs: [451]
---
`bellwether doctor` now compares the version of the Claude Code plugin it runs as with the running daemon's. When the plugin is older, doctor warns once with both versions and the command that updates it. Sessions on an older adapter take one line that counts them instead of a line each, and `bellwether doctor --debug` lists each. A Claude Code plugin install now names the commit Claude Code recorded for it, so `upgrade:` can say whether an upgrade finished for a Claude session, as it already could for a Pi one.
