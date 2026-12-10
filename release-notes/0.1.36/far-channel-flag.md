---
prs: [715]
---
A Claude Code child on another machine now gets each channel entry on the flag that machine's managed settings accept. Before, the parent's daemon read its own settings to build that line, so a child on a machine without managed settings got a plugin on `--channels` whenever its parent's allowlist named that plugin. Claude Code dropped it. The child's machine now lists the entries it accepts on `--channels`. Every other entry goes on `--dangerously-load-development-channels`. A machine on Bellwether 0.1.27 through 0.1.35 doesn't return that list, so its child gets every entry on the development flag, which loads under any settings, and the spawn or resume reply says why.
