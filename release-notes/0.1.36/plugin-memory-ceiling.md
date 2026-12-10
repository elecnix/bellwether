---
prs: [753]
---
A watch plugin's manifest can set `memoryMb`, a ceiling on the resident memory of its process group. Past it, the supervisor ends the plugin and starts it again after the usual wait, as after a crash. A manifest without the key runs as before. A manifest key the daemon doesn't know now raises a health warning that names it, where an older daemon ignored it without a word.
