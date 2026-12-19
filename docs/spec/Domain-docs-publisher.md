# Domain: docs-publisher

`docs-publisher` is the **only sanctioned writer** of Docs files. Its CLI `fp-docs` publishes a new revision of a task's catch-up Doc, lints a draft, reports status, lists open comments, and acknowledges a review. Agents never hand-write `docs/` files; they go through the publisher so that every write is atomic, validated by the same code the Docs app uses to read, and safe against two writers. The file formats are in [Domain-docs](Domain-docs) and the library in [Domain-docs-core](Domain-docs-core).

## Responsibility and decisions

- **Atomic publish.** A publish stages all files, renames them into place, and on any failure restores the earlier files and removes directories it created. Rejected: writing files one by one, which leaves a reader seeing a new Doc with an old index.
- **Validated by the reader's own code.** Every publish is checked through the `docs-core` validators, and an invalid block or malformed index is refused with a data error and no writes. A format the reader would reject must never reach disk.
- **Hand edits are protected.** A publish refuses a changed publisher stamp unless explicitly adopted, and refuses a body-only hand edit even if the stamp is left intact. The user's edit is never silently overwritten.
- **Bounded history.** Only twenty prior revision snapshots are kept; retired block ids are not reused even after their snapshots rotate out.
- **Comments are never dropped.** A publish carries a disposition for every comment (answered, done, needs-you, declined), preserves every comment, and cannot be evaded by unlinking a supporting Doc: linked comments are still returned, and partial work must be named explicitly with a reason. A `needs-you` disposition is visible to the app's badges.
- **Acknowledge without a revision.** `ack` acknowledges a linked batch once without publishing, and never skips earlier unacknowledged work.
- **Linked documents.** A supporting Doc is created from a new alias, and `doc:new` links are rewritten to real ids; updating a linked Doc requires and checks its base revision.
- **Below-threshold journals.** When a journal is under the catch-up threshold, status reports the normative below-threshold result and creates no primary Doc.
- **Batch status.** One registry snapshot is read and validated once, files are cached, and per-task read errors are preserved, so a scan of hundreds of journals costs one registry read.
- **Explicit corruption.** A corrupt or unreadable review is reported as such, distinct from an actually empty review. "Quiet" is never produced by a failure.
- **Locking.** A single exclusive-file lock records the holder's process id; a live holder's lock is never reclaimed. The lock protocol is a private copy so the publisher has no plugin dependency. Callers with their own concurrency control (the agent tools over OneDrive) use the unlocked variants and rely on conditional writes instead.
- **Sandbox.** The consumer launcher refuses paths that escape the planner root, without any publisher write. The planner root comes from the `PLANNER_PATH` environment variable.

## Principal modules

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Path | Exports | Role |
| --- | --- | --- |
| `packages/docs-publisher/src/publisher.js` | `DocsPublisherError`, `acknowledgeReview`, `acknowledgeReviewUnlocked`, `lintDraft`, `publish`, `publishUnlocked`, `readComments`, `readStatus`, `readStatuses`, `writeAtomically` | All publisher logic. |
| `packages/docs-publisher/src/lock.js` | `acquireLock`, `releaseLock` | Exclusive-file process lock. |
| `packages/docs-publisher/src/index.js` | (re-exports the publisher) | Package entry. |
| `packages/docs-publisher/bin/fp-docs.js` | `main` | CLI. |

</details>

> [!NOTE]
> **Technical detail: CLI usage.** Optional command forms.

<details>
<summary><strong>Show the fp-docs commands</strong></summary>

```
fp-docs publish --task N --draft FILE --summary TEXT [--base-rev R]
                [--linked new:<alias>=FILE|<id>=FILE] [--linked-base-rev R]
                [--force] [--adopt-external-edit] [--check-links]
                [--disposition [DOC/]COMMENT=STATUS:bN,@N:NOTE] [--dispositions FILE]
                [--partial --reason TEXT]
fp-docs lint --draft FILE [--check-links]
fp-docs status --task N [--json]
fp-docs status --tasks N,N,... --json
fp-docs comments --task N [--json]
fp-docs ack --task N --review ID [--doc ID]
```

Task ids must be canonical positive integers. Unknown or repeated options are data errors. `--check-links` never probes local addresses.

</details>

## Behavioural requirements

From `publisher.test.js`, `agent-loop.test.js` and `standalone.test.js`:

- First publication writes a reader-valid revision and republication carries block ids; the configured threshold applies to first publication.
- Publishing primary and supporting answers anchors dispositions and preserves every comment; comments are grouped by review-set Doc with re-anchored placements.
- The lint command validates supported drafts without modifying files and identifies a malformed index as a data error.
- A Telegram deep link from task journal metadata is copied into the primary index entry.
- Size limits refuse an oversized index, review file and review-set body aggregate (including a review set over two MiB across the depth-three traversal).
- The Node agent loop scans 464 journals with one publisher invocation and one registry read; records the inclusive threshold at turn end and wakes the next turn once; adds no Docs behaviour to a planner without the index gate; wakes parked primary and linked reviews, keeps acknowledged unfinished work, then goes quiet; reports corrupt transport explicitly (including compact scans); never lets Docs reviews bypass closed, snoozed, paused or session-ownership guards; and requires a fresh publish plus a one-line pointer, treating needs-you as blocking.
- The package packs and installs with only the declared `docs-core` dependency, never reclaims a live publisher lock, and its consumer launcher refuses sandbox escapes.

## Failure modes

- A malformed input fails with a categorised `DocsPublisherError` and an actionable hint; nothing is written.
- An interrupted publish restores prior files; a crashed holder's lock is reclaimable only when the process is dead.
- Open work: the CLI's slice issues #852 and #854 (publish, lint, status, then span comments and `review.json` merge via `fp-docs comments`) and app-side slices #845 and #838 remain open; see [Roadmap](Roadmap).
