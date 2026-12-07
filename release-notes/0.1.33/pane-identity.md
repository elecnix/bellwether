---
prs: [673]
---
An act on a pane or tab confirms the session before it does anything. herdr reuses a closed pane's or tab's id for the next one it opens, and Bellwether addressed a release, a read and a stop by the id alone. A release now refuses a child that is working, with what it measured, and it refuses a pane that holds another session, naming that session. A read and a stop refuse the same pane or tab. Restarts, resumes and adoptions already read the session herdr reports, and they are unchanged.
