---
prs: [453]
---
An error from a command on another machine now gives the invocation ssh ran, as in `ssh vandenberg bellwether relay-bridge exited with 255`. Before, the error gave only the machine. When the far process printed nothing that gives a cause, and a Node warning is all that remains, the error quotes the last two lines of its output. The real cause often sits there, such as `command not found` from a shell that never got to the command. An ssh exit of 255 gets one more clause, because ssh uses that code as well. Either ssh didn't get there, or the far process exited with 255 and the quoted lines are its own output (issue #445).
