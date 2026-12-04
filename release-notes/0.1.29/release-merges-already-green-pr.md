---
prs: [650]
---
The release no longer waits an hour on a pull request that was already green. Before watching a pull request, `npm run release` reads the state it is in with `gh monitor --once` and merges at once when CI has already passed. A watch with `--until` counts only what changes after its first poll, so an already-green pull request never fired `ci-all-green`: the 0.1.28 run resumed its release pull request two minutes after that pull request went green, sat out the watch's hour, and failed without staging anything. The script watches a pull request that is still waiting on CI, as before.
