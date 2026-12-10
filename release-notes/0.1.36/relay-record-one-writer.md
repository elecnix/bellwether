---
prs: [725]
---
The daemon on a child's machine now writes that child's relay record alone. `bellwether relay-register` and `bellwether relay-cleanup` send their change to it, and they no longer replace the file themselves. Before, a cleanup that ran while the parent acknowledged the child's last report could leave a record that claimed a report still waited, so the prune never removed it. A resume also dropped what the daemon kept for the child's earlier run, such as the messages it had pushed and the secret grants it kept. When a daemon from before this release keeps running there, both commands refuse with the release they need and don't write the record.
