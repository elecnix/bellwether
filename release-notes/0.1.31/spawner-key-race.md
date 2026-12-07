---
prs: [664]
---
The inbox spawner waits for another client's machine key to finish writing, then reads it. Before, a client that arrived between the create and the write reported the key as unreadable, and following that message removed the key its cards already name. The spawner's own mint is atomic too: of two clients starting together on a fresh home, each returns the id of whichever client wrote first.
