---
prs: [434]
---
`bellwether doctor` splits what waits in the outbox into three counts, each with the age of its oldest entry: `delivered and unread`, `undelivered, and a parent session is connected`, and `undelivered, and no parent session is connected`. A `bellwether watch` parent never stamps a read, so its delivered events show their delivery age instead of hiding among the undelivered. An event a newer state replaced counts as superseded on a line of its own and stays out of the three. The state line no longer prints the number that mixed them.
