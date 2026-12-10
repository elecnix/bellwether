---
prs: [688]
---
An agent can now find another live agent by keywords with `search_agent`, without reading herdr. It ranks each agent on this machine and on every saved herdr machine with BM25, so the best match comes first. Search covers the tab label, the name, the child ids, the session, the pane, the knowledge paragraph, the folder, the branch and the machine. Each result says whether the caller reaches the agent as its child, as its peer, or neither. A caller gets the session that holds the agent, or the target that `agent_adopt` takes. The reply reports a machine that does not answer. Bellwether keeps searching the others.
