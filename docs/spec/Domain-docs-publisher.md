# Domain: docs-publisher

`docs-publisher` is the **only sanctioned writer** of the publisher-owned Docs files. An agent that wants to give the user a catch-up document, or answer the user's comments on one, never edits `docs/` directly: it hands a draft to `fp-docs` (a command-line program and a library), which validates it, carries block ids forward, writes every file atomically under an exclusive lock, and refuses anything that would lose a user's comment. The format it writes is defined in [docs-core](Domain-docs-core); the full normative contract and test vectors are in [Domain-docs](Domain-docs); the remote-agent wrapper that runs the same code over OneDrive is in [Domain-planner-tools](Domain-planner-tools).

## Why a single writer

One-writer-per-file is the design's concurrency answer: the app owns `review.json`, the publisher owns `doc.md`, `response.json` and history, so no file ever has two writers to reconcile. The alternatives — letting the agent write the files, or letting each agent framework ship its own publisher — were rejected because the first produces torn or corrupt documents and the second lets formats drift. The publisher has no plugin dependency and only the docs-core library, so it can be packed and installed standalone.

## Operations

| Command | Purpose |
| --- | --- |
| `fp-docs publish` | Publish the next revision (or the first) for a task from a draft, with a one-line summary. For a reply, it takes one disposition per open comment, and may publish linked supporting documents (new ones by alias, existing ones by id and base revision). |
| `fp-docs lint` | Validate a draft without touching any file; optionally check links without probing local addresses. |
| `fp-docs status` | Report a task's state and primary revision, or a batch of tasks from one registry snapshot, as JSON. |
| `fp-docs comments` | List open and reopened comments grouped by review-set doc, re-anchored to the current revision. Read-only. |
| `fp-docs ack` | Acknowledge a review batch once, without publishing a revision, and never skipping earlier unacknowledged work. |

## Rules the publisher enforces

- **Threshold.** A first document is created only when the journal's visible word count meets the shared catch-up threshold (inclusive); below it the publisher reports the normative "below threshold" result and creates no primary. A configured threshold is honoured, and an explicit force allows a first doc for a short journal.
- **Draft validity.** A draft must satisfy the required sections, carry no raw HTML, and show no text-corruption markers (mis-decoded UTF-8 sequences and the replacement character are rejected, error class `D01 encoding`). Invalid blocks are rejected with no writes.
- **Revisions.** Republishing carries block ids forward and never reuses retired ids, even after their snapshots rotate out. Only the **twenty** most recent prior revision snapshots are retained. Updating a linked doc requires and checks its base revision.
- **Stamp protection.** A changed publisher stamp, or a hand edit to the body with the stamp left intact, is refused unless the operator explicitly adopts the external edit (`D10 external edit`).
- **Comments are never dropped.** Publishing primary and supporting answers preserves every comment, anchored to dispositions; a publisher cannot evade linked comments by unlinking them, and partial work is named explicitly with a reason. `needs-you` dispositions are visible to badges and treated as blocking.
- **Empty versus broken.** A genuinely empty review is distinguished from a corrupt or unreadable one; corruption is reported, not shown as quiet.
- **Telegram link.** A Telegram deep link recorded in the task journal's metadata is copied into the primary's index entry.
- **Size limits.** An oversized index, review file, or review-set body aggregate (two MiB across the depth-three traversal) is refused.
- **Atomic, recoverable writes.** Changes are staged then renamed; if a rename fails partway, the earlier files are restored, and directories created by a failed publish are removed. Publishing takes an exclusive PID lock file; a live publisher's lock is never reclaimed, and a lock whose holder is dead may be.
- **Errors.** Failures are `DocsPublisherError`s carrying a class such as `D03 catch-up`, `D04 link`, `D05 disposition`, `D06 concurrency`, `D07 size`, `D08 binding`, `D09 data` or `D11 linked input`, a message and a remedy; the CLI exits non-zero and rejects unknown, repeated or value-less options and non-canonical task ids.

## The agent loop

A Node agent loop uses the publisher to keep the user's reviews moving without flooding them. It scans hundreds of journals with a single publisher invocation and one registry read; records the threshold crossing at turn end and wakes the next turn exactly once; wakes parked primary and linked reviews, keeps acknowledged-but-unfinished work awake, and then goes quiet; and reports corrupt transport explicitly rather than quiet or empty. It adds no Docs behaviour to a planner without the `docs/index.json` gate, never lets a review bypass closed, snoozed, paused or session-ownership guards, and requires a fresh publish plus a one-line journal pointer for a review to count as answered (`needs-you` counts as blocking). See [Domain-docs](Domain-docs) for the contract and [Prioritisation](Prioritisation) for how such wakes enter the worklist.

## Failure modes

Crash mid-publish is the central risk: the publisher's write protocol stages and renames so a crash leaves either the old or the new revision, and over OneDrive an interrupted multi-file publish is rolled forward on the next call instead of guessed at. The lock is local to one machine, so remote agents replace it with conditional writes (see [Domain-planner-tools](Domain-planner-tools)). A consumer launcher refuses sandbox escapes without any publisher write.

## Principal modules

> [!NOTE]
> **Technical detail: module paths and exports.** Optional implementation detail; the sections above state the behaviour.

<details>
<summary><strong>Show modules and exports</strong></summary>

| Path | Exports | Role |
| --- | --- | --- |
| `packages/docs-publisher/src/publisher.js` | `DocsPublisherError`, `acknowledgeReview`, `acknowledgeReviewUnlocked`, `lintDraft`, `publish`, `publishUnlocked`, `readComments`, `readStatus`, `readStatuses`, `writeAtomically` | The publish, lint, status, comments and acknowledge logic. The `*Unlocked` variants let a caller that already holds exclusion (for example planner-tools with conditional writes) skip the local lock. |
| `packages/docs-publisher/src/lock.js` | `acquireLock`, `releaseLock` | Exclusive-file/PID lock with optional dead-holder reclaim; same protocol as the consumer agent lock, no plugin dependency. |
| `packages/docs-publisher/src/index.js` | same as `publisher.js` | Package entry. |
| `packages/docs-publisher/bin/fp-docs.js` | `main` | CLI: option parsing, JSON output, exit codes. |

</details>

> [!NOTE]
> **Technical detail: command-line usage.** Optional implementation detail.

<details>
<summary><strong>Show the fp-docs usage text</strong></summary>

```text
fp-docs publish --task N --draft FILE --summary TEXT [--base-rev R]
                [--linked new:<alias>=FILE|<id>=FILE] [--linked-base-rev R]
                [--force] [--adopt-external-edit] [--check-links]
                [--disposition [DOC/]COMMENT=STATUS:bN,@N:NOTE] [--dispositions FILE]
                [--partial --reason TEXT]
fp-docs lint     --draft FILE [--check-links]
fp-docs status   --task N [--json]      |  --tasks N,N,... --json
fp-docs comments --task N [--json]
fp-docs ack      --task N --review ID [--doc ID]
```

A new linked doc is referenced from the primary as `doc:new:<alias>` and rewritten to its assigned id on publish.

</details>

## Behavioural requirements

From the package's tests:

| Area | Requirement |
| --- | --- |
| Feedback loop | Acknowledges a linked batch once without a revision and never skips earlier work; publishes primary and supporting answers with anchored dispositions, preserving every comment; cannot evade linked comments by unlinking and names partial work; makes `needs-you` visible to badges and rejects invalid blocks without writes; distinguishes empty from corrupt reviews; reports the below-threshold spelling without creating a primary. |
| Batch status | Reads and validates one registry snapshot, caches files, preserves per-task read errors. |
| Lint | Lints supported drafts without modifying any file; identifies a malformed index as a data error; does not probe local addresses under `--check-links`. |
| Publish | Publishes a reader-valid first revision carrying block ids on republish; retains only twenty prior snapshots; does not reuse retired ids after rotation; refuses a changed stamp or body-only hand edit unless adopted; validates the e2e sample through the reader validators; creates a supporting doc from a new alias and rewrites `doc:new` links; copies a Telegram deep link into the primary entry; requires and checks the base revision for linked docs; returns open and reopened comments grouped by doc with re-anchored placements; status reports the shared threshold result and primary revision; honours a configured threshold. |
| CLI | Prints grouped comments as JSON without modifying files; prints JSON status and rejects non-canonical task ids; runs publish with the documented new-linked-doc flag. |
| Limits and atomicity | Refuses an oversized index, review file, and review-set aggregate, including a review set over two MiB across the depth-three traversal; restores earlier files after an injected rename failure; removes newly created directories after a failed atomic publish. |
| Packaging | Packs and installs with only the declared docs-core dependency, without the plugin tree; never reclaims a live publisher lock; the consumer launcher refuses sandbox escapes without publisher writes. |
| Agent loop | Scans 464 journals with one publisher invocation and one registry read; records the inclusive threshold at turn end and wakes the next turn once; adds no behaviour without the index gate; wakes parked primary and linked reviews, keeps acknowledged unfinished work, then goes quiet; reports corrupt transport explicitly, including compact scans; honours closed, snoozed, paused and session-ownership guards; requires a fresh publish and one-line pointer, treating needs-you as blocking. |
