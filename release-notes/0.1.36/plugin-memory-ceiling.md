---
prs: [753]
---
A watch plugin's manifest can set `memoryMb`, a ceiling on the resident memory of its process group. Past it, the supervisor ends the plugin and starts it again after the usual wait, as after a crash. A manifest without the key runs as before.
