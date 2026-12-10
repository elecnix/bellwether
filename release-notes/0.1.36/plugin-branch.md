---
prs: [744]
---
The Claude Code plugin now installs from a `plugin` branch that each release builds, and `main` contains only the sources. A release builds the plugin's compiled tree from its tagged commit, commits it to that branch and tags it `plugin-v<version>`. It then installs from that tag with no `node_modules` and starts the plugin's server, and only then pins the marketplace entry's `ref` and `sha` to the tag.

An install from the marketplace keeps working, and its owner doesn't need to do anything: `claude plugin marketplace update elecnix-plugins` and `claude plugin update bellwether@elecnix-plugins` pick up the new tag as they picked up each earlier release. To try the plugin from a checkout, run `npm run plugin:build` first. See [releasing](../../docs/releasing.md#the-plugin-branch).
