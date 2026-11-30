---
prs: [458]
---
A parent record now keeps only the children that still matter, because `childVerdict` in `src/core/hygiene.ts` judges each child on its own rather than letting the parent's own activity hold the whole list. One record on vandenberg held 358 children, 356 of them exited, in 1,415,571 bytes, and every `updateChild` on it cost a median of 20.42 ms. The prune archives an exited child, and a resume by name finds it there.
