---
prs: [417]
---
The relay now speaks the lower of the two daemon protocols, so upgrading one machine no longer cuts it off from the children on machines that run a release behind (issue #414). A serving daemon accepts a subscribe that states a newer protocol and records the choice in its log. `bellwether doctor` prints the protocol each machine speaks and the one the pair agreed. Bellwether still refuses by name a subscribe below the relay's floor of protocol 4, and it keeps a message the lower protocol cannot carry with the reason.
