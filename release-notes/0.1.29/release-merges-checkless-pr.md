---
prs: [653]
---
The release no longer waits an hour on a pull request with an empty check rollup. `gh monitor` answers nothing for one, so the watch added for the 0.1.28 fix would sit out its timeout, and the 0.1.28 marketplace pin stalled exactly that way until a person merged it. The release now reads the pull request's check rollup once, and an empty rollup counts as settled: it merges at once, with nothing to wait for.
