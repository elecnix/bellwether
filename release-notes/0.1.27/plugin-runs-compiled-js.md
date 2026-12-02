---
prs: [608]
---
The Claude Code plugin now runs compiled JavaScript from its own copy of this repository. A marketplace install copies that copy into Claude Code's plugin cache and doesn't install anything beside it, so the server used to exit before the handshake with `ERR_MODULE_NOT_FOUND` for `@modelcontextprotocol/sdk`. The plugin offered tools whose every call failed. `plugin/dist/` now holds the daemon, the Claude channel, the stand-down server, the command and the pi extension, each with its dependencies bundled in, and `.claude-plugin/plugin.json` starts the channel there. Claude Code's own dependency install no longer matters to the plugin. `npm run plugin:build` writes the tree, and the unit tier fails while it is behind `src/`. See [install](../../docs/install.md).
