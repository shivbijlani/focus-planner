# Domain: docs-publisher

`docs-publisher` is the **only sanctioned writer** of the publisher-owned Docs files. It ships as the `fp-docs` command line and as a small library, and it is what turns an agent's Markdown draft into a published, validated revision, answers the user's comments with recorded dispositions, and reports document status. Nothing else is allowed to write a document body, a response file, the history snapshots or the index entry. The normative contract — file formats, threshold, lifecycle, error table, write protocol and test vectors — is [Domain-docs](Domain-docs); the format library it builds on is [Domain-docs-core](Domain-docs-core). Remote agents reach the same code through [Domain-planner-tools](Domain-planner-tools).

## Responsibility

| Command | Job |
| --- | --- |
| `publish` | Validate a draft, carry block ids from the previous revision, write the next revision, snapshot the previous one, update the index entry, and record dispositions for every open comment. Can create linked supporting documents in the same call. |
| `lint` | Validate a draft against the catch-up and grammar rules without modifying any file. |
| `status` | Report the document's revision and the shared threshold result for one task, or a batch of tasks from one registry read. |
| `comments` | Print open and reopened comments grouped by review-set document, with re-anchored placements. Read-only. |
| `ack` | Acknowledge a submitted review without publishing a revision (a linked batch is acknowledged once, and earlier work is never skipped). |

## Why a single sanctioned writer

A catch-up document is a human-facing surface that an agent rewrites repeatedly. If any caller could write the files, each would need to re-implement block-id carry-over, encoding checks, revision snapshots and the consistency between the index, the body and the response file, and each would eventually get one wrong. The publisher makes that consistency one piece of code. Three rules follow from the design:

- **Reader-valid by construction.** A published revision is checked against the same validators the app uses to read it. A draft that would be refused by the reader is refused before any write.
- **No silent adoption of a hand edit.** If the document on disk no longer matches the publisher's stamp and last snapshot, publish refuses unless the caller explicitly adopts the external edit. A body-only edit that leaves the stamp intact is also detected. The rejected alternative — overwriting — would destroy the user's edit; the opposite, trusting the edit, would let unvalidated text become a published revision.
- **Evidence-linked claims.** The catch-up contract forbids an unlinked "verified/fixed/done" claim and bare `#NNN` references, which is why `D03 catch-up` exists. This pushes the agent to link the evidence for what it claims rather than assert it.

## Write safety

- **Atomic multi-file write.** Changes are staged and renamed into place; if a rename is interrupted the earlier files are restored, and directories created for a failed publish are removed. Rejected alternative: writing files one by one, which can leave a body at a new revision with an index at the old one.
- **Exclusive lock.** Publish and acknowledge run under a per-root lock using the same exclusive-file-and-process-ID protocol as the agent's own lock, with no plugin dependency. A live holder's lock is never reclaimed; a dead holder's may be. The remote planner tools replace this local lock with the file store's conditional-write preconditions.
- **Retention.** Only twenty prior revision snapshots are kept. Block ids that have rotated out of retention are still never reused.
- **Size ceilings.** An oversized index, review file, or review-set body aggregate (including across the depth-three traversal) is refused rather than truncated.
- **Base revision.** Updating an existing document requires and checks the revision the caller based its draft on; linked documents carry their own base revision. A stale base is a concurrency error.

## Behaviour required by the tests

- Feedback loop: a linked batch is acknowledged once without a revision and never skips earlier work; primary and supporting answers are published with anchored dispositions and every comment is preserved; a task cannot evade linked comments by unlinking, and partial work is named explicitly; a `needs-you` disposition is visible to badges, and invalid blocks are rejected without writes; an actually empty review is distinguished from corrupt or unreadable reviews; the normative below-threshold result is reported without creating a primary.
- Batch status reads and validates one registry snapshot, caches files and preserves per-task read errors.
- Lint: supported drafts are checked without modifying files; a malformed index is a data error; `--check-links` does not probe local addresses.
- Publish: a first revision is reader-valid and republishing carries block ids; only twenty prior snapshots are retained; retired ids are not reused; a changed publisher stamp or a body-only hand edit is refused unless adopted; the end-to-end sample validates through the existing reader validators; a supporting document is created from a new alias and `doc:new` links are rewritten; a Telegram deep link from task journal metadata is copied into the primary index entry; updating a linked document requires and checks its base revision; comments are returned grouped by review-set document with re-anchored placements; status reports the shared threshold result and primary revision; the configured threshold is used for the first publication.
- Command line: prints grouped comments as JSON without modifying files; prints JSON status and rejects non-canonical task IDs; runs publish with the documented new-linked-document flag.
- Size and atomicity: the three size ceilings, the two-MiB review set across depth three, restoration after an injected rename failure, and cleanup of new directories after a failed publish.
- Standalone: the package packs and installs with only its declared `docs-core` dependency, without the plugin tree; a live publisher lock is never reclaimed; the consumer launcher refuses sandbox escapes without publisher writes.
- Agent loop (Node): scanning 464 journals costs one publisher invocation and one registry read; the inclusive threshold is recorded at turn end and wakes the next turn once; a planner without the index gate gets no Docs behaviour; parked primary and linked reviews wake, acknowledged unfinished work is kept, then the loop goes quiet; corrupt transport is reported explicitly rather than as quiet or empty; Docs reviews never bypass closed, snoozed, paused or session-ownership guards; a fresh publish and a one-line journal pointer are required, and `needs-you` is blocking.

## Failure modes

Every failure is a coded error with a stated remedy; the codes (`D01 encoding` through `D11 linked input`) and their meanings are tabulated in [Domain-docs](Domain-docs). The ones that matter operationally: encoding corruption (`D01`) is refused rather than repaired, because silently "fixing" mojibake would hide the upstream defect (see the UTF-8 corruption class in [Reliability](Reliability)); a stale revision (`D06`) means re-read and republish; an external edit (`D10`) means a human decision. Corrupt files are reported as errors, never as an empty review.

## Gaps

The tracker still lists the publisher CLI (#852), the span-comment and review-merge slice (#854) and the app-side library, reader and trio of links (#845) as open slices of one Docs initiative, together with its behaviour spec and schemas (#838), although the code described on this page exists. Defects open against the Docs surface include remote revisions creating sync-conflict copies without refreshing the open document (#868) and soft-wrapped lines splitting blocks in the renderer (#867). See [Roadmap](Roadmap).

> [!NOTE]
> **Technical detail: modules, exports and command line.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show modules and command line</strong></summary>

| Path | Exports | Role |
| --- | --- | --- |
| `packages/docs-publisher/src/publisher.js` | `DocsPublisherError`, `acknowledgeReview`, `acknowledgeReviewUnlocked`, `lintDraft`, `publish`, `publishUnlocked`, `readComments`, `readStatus`, `readStatuses`, `writeAtomically` | Validation, block-id carry, atomic write, status and comments. The `Unlocked` variants run without the local lock, for callers that supply their own concurrency control. |
| `packages/docs-publisher/src/lock.js` | `acquireLock`, `releaseLock` | Exclusive-file lock holding the process ID. |
| `packages/docs-publisher/src/index.js` | same as `publisher.js` | Package entry. |
| `packages/docs-publisher/bin/fp-docs.js` | `main` | The `fp-docs` command line. |

```text
fp-docs publish --task N --draft FILE --summary TEXT [--base-rev R]
                [--linked new:<alias>=FILE | <id>=FILE] [--linked-base-rev R]
                [--force] [--adopt-external-edit] [--check-links]
                [--disposition [DOC/]COMMENT=STATUS:bN,@N:NOTE | --dispositions FILE]
                [--partial --reason TEXT]
fp-docs lint --draft FILE [--check-links]
fp-docs status --task N [--json]      |   fp-docs status --tasks N,N,... --json
fp-docs comments --task N [--json]
fp-docs ack --task N --review ID [--doc ID]
```

Task IDs must be canonical positive integers; options may not repeat except `--linked`, `--linked-base-rev` and `--disposition`.

</details>
