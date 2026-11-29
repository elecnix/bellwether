---
prs: [402]
---
`agent_watch` changes how closely Bellwether watches a live child, with no restart. It sets the stuck threshold, 10 minutes by default, and the inactivity threshold, 5 minutes by default. Called with neither, it reports the current values. The child record keeps both, so `agent_list` names each child whose thresholds differ from the defaults and a daemon that starts again keeps them, and `agent_adopt` takes `inactive_minutes` as a spawn already did. A turn end arrives without any setting: herdr's turn signal already raises an `idle` event about five seconds after each one. The inactivity threshold stops at one minute, and nothing switches it off. Its documentation says plainly that a tight threshold on a dozen children becomes a firehose rather than a closer watch.
