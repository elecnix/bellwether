---
prs: [744]
---
The Claude Code plugin now installs from the tag `plugin-v<version>` on a `plugin` branch, which each release builds from its tagged commit and checks by starting the plugin's server from a clean install before it pins the marketplace entry there. `main` contains only the sources. A marketplace install keeps working and picks up the tag through the usual `claude plugin update bellwether@elecnix-plugins`. See [releasing](../../docs/releasing.md#the-plugin-branch).
