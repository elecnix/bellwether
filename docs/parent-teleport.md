# Teleporting a parent session

`agent_teleport` with no child moves a parent session to another machine, and its registry follows it. The destination machine takes the parent's list, and a destination that cannot contact a child machine refuses the whole move, naming that machine. A refused move leaves the session where it runs, and the old machine forwards nothing. The operator chose that answer on [#235](https://github.com/elecnix/bellwether/issues/235), and [#383](https://github.com/elecnix/bellwether/issues/383) tracks the build.

## The state a parent's daemon keeps

A parent record describes the session and its herdr pane and machine. It lists the children and how far into the child spool the parent has read. The record's id comes from the harness and the session, so the same session on another machine computes the same id there. The file is at `~/.bellwether/parents/`.

Beside that record, the daemon keeps three things:

- the spool of reports the children appended, and the outbox of events with one read flag per entry;
- one SSH connection to each machine that runs a child, which collects that machine's relay outbox;
- the herdr subscriptions, and the remote herdr bridges, that watch the children's panes.

The parent's adapter connects to that daemon. A parent is not a child of anyone, so its hello omits the child id.

## What runs, step by step

A machine serves a child when its daemon watches that child and routes its reports to the parent. One machine serves the whole tree before the move, and another serves it after. The order below keeps the two apart.

1. **Reach.** The old machine tests whether the destination can contact every machine that runs a child of the tree. One that it cannot contact ends the move there, and the caller hears that machine's name.

2. **Ask.** The destination requests the list, and its own record shows a mark from then on, with the crossing's stage in it. The list is the parent record with its spool offset, the spool, the outbox with a read flag on each entry, each child's standing, and the peer books of any child this parent freed.

3. **Copy.** The destination writes the list and verifies the copy. Nothing on the old machine has changed yet.

4. **Relay.** The parent's old machine writes a relay record for each child its registry listed. A child on another machine already has one.

5. **Release.** The old machine marks its record released. Its doctor stops printing that tree, and a resume there no longer brings the parent back.

6. **Take.** The destination's record becomes the live one, showing the mark as taken. Its registry lists the children from the copied list, and its daemon dials every child machine itself. Every connection still starts at the parent's machine, which is now the destination.

7. **Tell.** The destination tells each child machine which machine serves the tree now. That machine answers who watches a pane from that message.

8. **Commit.** With every child machine told, the mark goes. The destination's record is the one in force, and nothing on the old machine can serve that parent again.

## What it refuses

- A destination that cannot contact a machine which runs a child, named in the refusal.
- A folder that does not exist at the destination, or a harness it does not have.
- A session that already runs at the destination, with the pane that holds it.
- A pi session on a provider and model the destination does not offer, with the pair and the file that would add it there.
- A live session that would leave work behind here. One cause is a background job, which the closed pane ends. Another is a worktree whose changes, stash or commits exist only on this machine. The refusal gives each one, and `accept_loss` carries the session across anyway.

Each refusal comes before the copy, so a refused move leaves the session running where it is.

A parent that is itself a child of another session moves as a child does. [teleporting.md](teleporting.md#a-child-that-has-children) says how its list follows it.

## An interrupted crossing

A stopped daemon leaves its records and the mark on disk, and each step above begins again from one of them.

- A crossing whose old machine still serves the parent is undone. The destination drops the mark and the copy on its disk, the old owner stands as before, and a person resumes the parent there.
- A crossing the old machine has already released is one the destination's next daemon finishes, from the verified list and its mark.
- A record released while the destination's copy fails its check shows as a `fail` line in `bellwether doctor`, never as silence.

## A child that reports during the move

A child on a third machine gives its report to the daemon of its own machine, and that daemon keeps the entry until a daemon of the parent answers it. Before the release, the daemon on the old machine answers. After it, only the daemon on the destination answers.

A report that arrives after the release waits for the destination. The answer tells the child that the report waits in the outbox and that no daemon acknowledged it, so the child never reads a refusal as lost work. The same rule covers a retirement request, a teleport request, a freeing and a depth request, because each crosses as an entry of the same outbox.

- The release leaves a tombstone, and the old daemon stops collecting for that id at once.
- Only the daemon that serves the parent can answer a report, with a refusal or with an acceptance. An answer from a stale live record never reaches the child: the entry waits for the destination, with or without that daemon there.
- A machine running a release older than this rule cannot say whether it holds the record, so a refusal from it leaves the report waiting instead of refusing the child.

## Reading a crossing afterwards

On the machine a session left, `bellwether doctor` prints an `info` line for its tombstone. The line gives the machine that serves it now, and the time. When a crossing stopped after the release, the line is a `fail` one instead: what went wrong, and the `bellwether resume` that finishes it. Doctor then exits nonzero until the session runs there.

A session that starts at its destination reads a notice first. It gives the machine it came from, the machine it runs on now, and the children that stayed where they were.

## The model's invariants

`model/ParentCrossing.tla` states three invariants, and a configuration breaks each one by turning its guard off.

| Invariant | What it says | What breaks it |
| --- | --- | --- |
| `NoChildOrphaned` | A child keeps a machine that serves it, and, when it runs elsewhere, a relay record its owner can collect once that machine knows which machine serves the tree. | A move that skips the connectivity check, or an old machine that releases before its children's relay records exist. |
| `NoTwoOwners` | One machine serves the tree, and one machine's registry lists a child. | A destination that writes its live record before the old machine releases. |
| `ParentUnmoved` | A destination that never has a verified copy leaves the old record serving, with its children listed. | An old machine that releases as soon as the destination asks. |

## The rejected answers

The source daemon could keep the registry, with the parent connecting back through an SSH proxy. That takes less code. It also leaves the person's old machine with a permanent role. A reboot there ends a session that no longer runs there, and every act on the parent's own pane needs a remote herdr.

The third answer keeps the refusal, and a person starts a fresh parent at the destination with an empty tree. That loses the children, their depth ceilings and their event history.

## What does not change

Children keep their ids, names and sessions. A child's adapter still calls the daemon on its own machine. A child's machine never dials the parent's. Retirement, depth and freeing read the same records as before, and the crossing copies the peer books of freed children with the parent's record.
