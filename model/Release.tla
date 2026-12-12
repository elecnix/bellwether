---- MODULE Release ----
\* A release whose notes are the draft GitHub release body (scripts/release.ts,
\* scripts/release-draft.ts, scripts/release-publish.ts). The script copies the
\* draft body into the release pull request, and the release workflow publishes
\* the pull request body only when the draft still matches it.
\*
\* The draft is the only notes source. A merged pull request is covered by a
\* link in the body, by a FEATURES entry under the version, or by the
\* release-note: none label. The model leaves FEATURES out, as the earlier one did.
EXTENDS Naturals

CONSTANTS PRs, MaxV,
          \* Calibrations: allow the failure each invariant must catch.
          AllowMismatch, AllowEmpty, SkipCoverage

VARIABLES
  opened,          \* PR -> BOOLEAN
  mergedAt,        \* PR -> position on main's first-parent history, 0 while open
  draftLink,       \* PR -> the current draft body links it
  bodyLink,        \* PR -> the release pull request body links it
  draftText,       \* the current draft release has a body
  bodyText,        \* the release pull request has a body
  label,           \* PR -> carries "release-note: none"
  cur,             \* the version the next release cuts
  published,       \* versions npm serves
  relAt,           \* version -> position of its "release: V" commit, 0 if unreleased
  phase,           \* "idle", "checked", "merged", "tagged"
  clock,
  shippedUnlinked, \* ghost: PRs a published release carried without a link or label
  publishedMismatch, \* ghost: a release published when the draft and PR body differed
  publishedEmpty   \* ghost: a release published with an empty body

vars == <<opened, mergedAt, draftLink, bodyLink, draftText, bodyText, label, cur,
          published, relAt, phase, clock, shippedUnlinked, publishedMismatch, publishedEmpty>>

LastRel == IF cur = 1 THEN 0 ELSE relAt[cur - 1]

Init == opened = [p \in PRs |-> FALSE] /\ mergedAt = [p \in PRs |-> 0]
     /\ draftLink = [p \in PRs |-> FALSE] /\ bodyLink = [p \in PRs |-> FALSE]
     /\ draftText = FALSE /\ bodyText = FALSE /\ label = [p \in PRs |-> FALSE]
     /\ cur = 1 /\ published = {} /\ relAt = [v \in 1..MaxV |-> 0]
     /\ phase = "idle" /\ clock = 0 /\ shippedUnlinked = {}
     /\ publishedMismatch = FALSE /\ publishedEmpty = FALSE

\* A person writes or edits the draft body before or after the release pulls it.
DraftEdit(p, linked) ==
  /\ phase \in {"idle", "checked", "merged", "tagged"}
  /\ draftLink' = [draftLink EXCEPT ![p] = linked]
  /\ draftText' = TRUE
  /\ UNCHANGED <<opened, mergedAt, bodyLink, bodyText, label, cur, published, relAt, phase, clock, shippedUnlinked, publishedMismatch, publishedEmpty>>

\* A person fixes a late pull request in both bodies, as the late error asks.
LinkBoth(p, linked) ==
  /\ phase \in {"merged", "tagged"}
  /\ draftLink' = [draftLink EXCEPT ![p] = linked]
  /\ bodyLink' = [bodyLink EXCEPT ![p] = linked]
  /\ draftText' = TRUE /\ bodyText' = TRUE
  /\ UNCHANGED <<opened, mergedAt, label, cur, published, relAt, phase, clock, shippedUnlinked, publishedMismatch, publishedEmpty>>

Open(p, lab) ==
  /\ ~opened[p] /\ opened' = [opened EXCEPT ![p] = TRUE]
  /\ label' = [label EXCEPT ![p] = lab]
  /\ UNCHANGED <<mergedAt, draftLink, bodyLink, draftText, bodyText, cur, published, relAt, phase, clock, shippedUnlinked, publishedMismatch, publishedEmpty>>

Merge(p) ==
  /\ opened[p] /\ mergedAt[p] = 0
  /\ clock' = clock + 1 /\ mergedAt' = [mergedAt EXCEPT ![p] = clock + 1]
  /\ UNCHANGED <<opened, draftLink, bodyLink, draftText, bodyText, label, cur, published, relAt, phase, shippedUnlinked, publishedMismatch, publishedEmpty>>

RecordedDraft(upto) ==
  \A p \in PRs : (mergedAt[p] > LastRel /\ mergedAt[p] <= upto) => (draftLink[p] \/ label[p])
RecordedBody(upto) ==
  \A p \in PRs : (mergedAt[p] > LastRel /\ mergedAt[p] <= upto) => (bodyLink[p] \/ label[p])

\* Check 1, refuseUnrecorded, over main as it stands when the release PR opens.
StartRelease ==
  /\ phase = "idle" /\ cur <= MaxV
  /\ (draftText \/ AllowEmpty)
  /\ (SkipCoverage \/ RecordedDraft(clock))
  /\ bodyLink' = draftLink /\ bodyText' = draftText
  /\ phase' = "checked"
  /\ UNCHANGED <<opened, mergedAt, draftLink, draftText, label, cur, published, relAt, clock, shippedUnlinked, publishedMismatch, publishedEmpty>>

MergeRelease ==
  /\ phase = "checked"
  /\ clock' = clock + 1 /\ relAt' = [relAt EXCEPT ![cur] = clock + 1]
  /\ phase' = "merged"
  /\ UNCHANGED <<opened, mergedAt, draftLink, bodyLink, draftText, bodyText, label, cur, published, shippedUnlinked, publishedMismatch, publishedEmpty>>

\* Check 2, refuseLateUnrecorded, over the body the release publishes.
Tag ==
  /\ phase = "merged"
  /\ (SkipCoverage \/ RecordedBody(relAt[cur] - 1))
  /\ phase' = "tagged"
  /\ UNCHANGED <<opened, mergedAt, draftLink, bodyLink, draftText, bodyText, label, cur, published, relAt, clock, shippedUnlinked, publishedMismatch, publishedEmpty>>

\* The release workflow publishes the PR body only when it equals the draft.
Publish ==
  /\ phase = "tagged"
  /\ (AllowMismatch \/ (draftText = bodyText /\ draftLink = bodyLink))
  /\ (SkipCoverage \/ RecordedBody(relAt[cur] - 1))
  /\ publishedMismatch' = IF publishedMismatch THEN TRUE
       ELSE IF draftText = bodyText THEN draftLink /= bodyLink ELSE TRUE
  /\ publishedEmpty' = IF publishedEmpty THEN TRUE ELSE ~bodyText
  /\ shippedUnlinked' = shippedUnlinked \cup
       { p \in PRs : mergedAt[p] > LastRel /\ mergedAt[p] < relAt[cur] /\ ~bodyLink[p] /\ ~label[p] }
  /\ published' = published \cup {cur} /\ cur' = cur + 1 /\ phase' = "idle"
  /\ bodyLink' = [p \in PRs |-> FALSE] /\ draftLink' = [p \in PRs |-> FALSE]
  /\ bodyText' = FALSE /\ draftText' = FALSE
  /\ UNCHANGED <<opened, mergedAt, label, relAt, clock>>

Next == \/ \E p \in PRs, n \in BOOLEAN : DraftEdit(p, n)
        \/ \E p \in PRs, n \in BOOLEAN : LinkBoth(p, n)
        \/ \E p \in PRs, l \in BOOLEAN : Open(p, l)
        \/ \E p \in PRs : Merge(p)
        \/ StartRelease \/ MergeRelease \/ Tag \/ Publish
Spec == Init /\ [][Next]_vars

\* Every merged PR a published release carried has a body link or the label.
ShippedHasLink == shippedUnlinked = {}
\* A published release had equal draft and PR bodies.
PublishedMatchesDraft == ~publishedMismatch
\* A published release had a nonempty body.
NoEmptyReleasePublished == ~publishedEmpty
====
