---
prs: [748]
---
Parent records, outboxes and spools are now private to the account that runs Bellwether. They hold reports, messages and briefs in full. Bellwether used to create them with the process umask, which let another local account read them under the common umask 022. Bellwether now writes them at mode 0600 in directories at 0700, whatever the umask. At its start the daemon narrows the files and directories an earlier release left wider, and its log says how many it changed.
