# Domain: docs-publisher

`docs-publisher` is the only code allowed to write the published files of a native catch-up document. It validates a draft, assigns and carries block ids, records a disposition for every user comment, snapshots the previous revision, and commits the new one atomically. It ships both as a library and as the `fp-docs` command. The formats and rules it enforces are in [Domain-docs](Domain-docs); the reader library it builds on is [Domain-docs-core](Domain-docs-core).

## Responsibility

| Command | Purpose |
| --- | --- |
| `fp-docs publish` | Create or update a task's primary and supporting documents from a draft, with a summary and optional dispositions |
| `fp-docs lint` | Run draft validation without writing anything |
| `fp-docs status` | Report threshold state, revisions and open counts, for one task or a batch |
| `fp-docs comments` | List open and reopened comments over the review set, re-anchored for display |
| `fp-docs ack` | Claim a submitted review batch so the document shows as being worked on |

Principal modules: `packages/docs-publisher/src/publisher.js` (all behaviour), `packages/docs-publisher/src/lock.js` (the process lock), `packages/docs-publisher/src/index.js` (the package surface) and `packages/docs-publisher/bin/fp-docs.js` (the command line, also reachable through `scripts/fp-docs.js`).

## Design decisions

**A single sanctioned writer.** Published files have exactly one writer, so the app can take the remote copy of them without ever forking a conflict (an open gap in this area is tracked as issue #868). The rejected alternative, letting agents edit files directly, makes validation, block ids and revision consistency impossible to guarantee.

**Validate everything before writing anything.** Encoding, grammar, link, size, disposition and concurrency checks all run first; every refusal exits non-zero, leaves the last complete revision readable, and names the file or comment and a corrective action. Silent truncation is rejected in favour of a hard size refusal.

**Atomic, ordered, recoverable commits.** Each file is staged then renamed. Files commit in the order body, response, index, and the same revision number appears in all three. On the next run a disagreement is a torn write and is repaired from the latest complete history and response pair; the publisher never invents a revision from a half-written body. A failed publish restores earlier files and removes directories it newly created. Only the newest twenty history snapshots are kept.

**Optimistic concurrency, not last-writer-wins.** A publish supplies the revision it was based on; a mismatch is refused. A hand edit to a published body, even one that leaves the stamp intact, is refused unless explicitly adopted.

**Comments cannot be evaded.** Every open or reopened comment anywhere in the linked review set needs a disposition, or an explicit partial-publish reason. Unlinking a document does not hide its comments. A disposition of `needs-you` counts as blocking and is visible to badges.

**The lock is local and recoverable.** `lock.js` uses an exclusive-file/PID protocol with no plugin dependency; a live publisher's lock is never reclaimed. Remote agents replace it with conditional writes (see [Domain-planner-tools](Domain-planner-tools)).

## Required behaviour

- First publication respects the configured threshold; below it the publisher reports the normative below-threshold spelling and creates nothing unless forced.
- A first revision is reader-valid; republishing carries block ids; retired ids are not reused after their snapshots rotate out.
- A supporting document is created from a new alias, with `doc:new:<alias>` references rewritten to its generated id; updating an existing linked document requires and checks its base revision.
- A Telegram deep link in task journal metadata is copied into the primary's index entry.
- `lint` never modifies files; `--check-links` never probes local addresses; a malformed index is a data error.
- Size ceilings are enforced on the index, a review file and the whole review set across the depth-three traversal.
- `status` over many tasks reads one registry snapshot, caches files and keeps per-task read errors separate.
- The packed publisher installs with only its declared core dependency, and the consumer launcher refuses sandbox escapes.

> [!NOTE]
> **Technical detail: command line and error codes.** Optional; the sections above state the behaviour.

<details>
<summary><strong>Show the usage line, exports and error codes</strong></summary>

```text
fp-docs publish --task N --draft FILE --summary TEXT [--base-rev R]
                [--linked new:<alias>=FILE | <id>=FILE] [--linked-base-rev R]
                [--force] [--adopt-external-edit] [--check-links]
                [--disposition [DOC/]COMMENT=STATUS:bN,@N:NOTE | --dispositions FILE]
                [--partial --reason TEXT]
fp-docs lint --draft FILE [--check-links]
fp-docs status --task N [--json]          # or --tasks N,N,... --json
fp-docs comments --task N [--json]
fp-docs ack --task N --review ID [--doc ID]
```

Library exports: `publish`, `publishUnlocked`, `lintDraft`, `writeAtomically`, `readStatus`, `readStatuses`, `readComments`, `acknowledgeReview`, `acknowledgeReviewUnlocked`, `DocsPublisherError`.

Error codes (`DocsPublisherError`): `D01 encoding`, `D02 grammar`, `D03 catch-up`, `D04 link`, `D05 disposition`, `D06 concurrency`, `D07 size`, `D08 binding`, `D09 data`, `D10 external edit`, `D11 linked input`. The full refusal table and recovery guidance are in [Domain-docs](Domain-docs).

</details>

## Failure modes

An interrupted write is rolled back or forward on the next run, never guessed. A malformed or empty review file is an explicit `D09 data` error, distinct from "no review yet". Documents the app has hand-edited are refused until adopted. See [Reliability](Reliability) for how unattended agents rely on these guarantees.
