Through `watch_add`, a session can now follow an outside source, for example a pull request, a Slack app or a log query. The Bellwether adapter that the session already loaded delivers each event, so the session doesn't need a new channel or a restart.

The daemon runs the source's plugin as a separate process. It commits each event with its cursor before it acknowledges the event, and it restarts a plugin that crashes or stalls. A health event says so.

Each event arrives as data between two markers. Events wait in an inbox while the session is busy or away, and they replay at its next hello without arriving twice. A plugin that needs a token runs only from a preset written on that machine.

`watch_list`, `watch_read`, `watch_remove` and `watch_act` complete the set, and `bellwether watch list`, `bellwether watch remove` and `bellwether doctor` show and end watches for a person. A child with a watch registered under its id can't move or teleport yet, and both refuse it by name. See [watches](../../docs/watches.md).
