---
prs: [403]
---
A pi child spawned with no provider, model or route inherits the route of the session that spawned it, so the launcher supplies the key its inherited provider reads. The route comes from the session's own child record, or from the route its tab reports when that record is on another machine. Bellwether refuses a bare pi spawn whose provider reads its key from a variable that only a route's launcher exports, before it writes a record, and the refusal gives the route to pass. A turn that ends on a provider or authentication error no longer reads as an idle child that looks well: the record keeps it as `turnFailed`, `agent_list` shows `last turn failed`, and the parent's idle event quotes the error and gives the route that can supply the key.
