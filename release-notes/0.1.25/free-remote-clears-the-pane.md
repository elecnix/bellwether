---
prs: [566]
---
A parent that frees a child on another machine used to leave that child's pane held by the former parent there. The record has to stay. The pair's messages cross on it after the freeing. That record no longer makes any parent the holder of the pane, so another session takes the pane with no `relay-cleanup` by hand (issue [#564](https://github.com/elecnix/bellwether/issues/564)). A free of a far child now reports success only once that machine answers. A refusal gives the child and the machine, and says that this session still holds the child.
