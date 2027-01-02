# Domain: planner-tools

`planner-tools` lets **an AI agent that is not the Planner app** read and change a user's planner in OneDrive without being able to damage it. It exposes eleven tools — find, read, add, prioritise, move, re-parent, journal, tick a todo, complete, and read/publish Docs — as a command-line program and a stdio MCP server. Every change is the same edit the Planner app itself would make, applied through the app's own formatting code, guarded by an allowlist of files, and written with optimistic-concurrency preconditions so it can never overwrite a newer copy. See [Architecture](Architecture) for where OneDrive sits among the storage providers, [Data-Formats](Data-Formats) for the files touched, and [Domain-docs](Domain-docs) for the Docs contract the two Docs tools defer to.

## The problem and the rejected alternatives

An agent that edits `planner.md` directly will eventually corrupt it: the board is a table whose `Wake`/`Linked ID` columns are positional, ids must not be reused, removed rows must be *tombstoned* or the sync engine resurrects them, and journal notes must never pose as the user. Two alternatives were rejected:

- **Give the agent raw file access.** Rejected: nothing stops it writing policy files (`agent-gate.md`, `user-settings.md`, `AGENTS.md`) or forging user-attributed notes.
- **Re-implement board and journal formatting inside the tool.** Rejected: a second implementation drifts. The tools import the UI's board operations and journal-chat code and the sync engine's record codec, so the agent cannot produce a row the app would not.

## Two executors, one planner

Every tool is a pure function of file **snapshots**. Given the files it needs, it returns either "read these files first", a read result, the exact ordered writes still required, or `already_applied`. Nothing in the planning step performs HTTP or sees a credential.

- **Broker mode (tokenless).** The caller — a sandboxed agent host whose credential broker holds the refresh token — fetches the listed Graph files, sends snapshots back, and executes the returned conditional writes by having the broker add the Authorization header on egress. The tool only ever exposes one MCP tool, `planner_plan`, which is read-only from the host's point of view.
- **Direct mode.** The same plans are executed by the tool itself against Microsoft Graph, signed in by device code or by a token placed in the process environment. Tokens live only in process memory; they are never written, printed or accepted as arguments.

One planning path with two executors was chosen over two implementations so the guardrails cannot differ between them.

### Retry and verification

After any write attempt — success, conflict or timeout — the caller discards every snapshot, re-reads, and calls the same tool with the same arguments and `operationId`. An empty write list means the change is already on OneDrive, so the re-plan *is* the verification: only `already_applied` means "saved". Each write carries `If-Match` (existing file, with the eTag it was read with) or `If-None-Match: *` (new file), never neither. A 409 or 412 triggers a fresh read and plan rather than resending a stale body, up to six attempts, after which the tool reports `CONCURRENT_UPDATE` and claims nothing. Reads re-check the item version after downloading so content and eTag belong together.

## What an agent may touch

A fixed allowlist is the guardrail boundary; every supplied snapshot, planned write and Graph request is checked against it.

| Files | Read | Write |
| --- | --- | --- |
| `planner.md`, `planner.md.sync.json` (sync sidecar), `planner-completed.md` | yes | yes |
| `journal/task-<id>.md` | yes | yes |
| `task-settings.json` | yes (for id-allocation parity) | no |
| `docs/index.json`, publisher-owned Docs files (`doc.md`, `response.json`, `history/r<N>.md`) | yes | yes — only through `docs_publish` |
| a Docs `review.json` | yes | never (app-owned) |
| `agent-gate.md`, `user-settings.md`, `AGENTS.md`, `settings.json`, plugin/skill/MCP configuration | no | no |

Anything else is refused as `POLICY_DENIED`. Policy files are absent from the allowlist rather than listed and blocked, so there is no way to add them by mistake.

## Behaviour of the tools

- **find_tasks / get_task** are read-only. `find_tasks` is the mandatory first step: it resolves ids, parents, sections and wake dates and stops duplicate adds. `get_task` returns recent journal text and the todo list with the index/text pairs `set_todo` needs.
- **add_task** allocates an id past every journal, task setting, archive row and sync record — a freed id is never reused. An active task with the same title is reported, not duplicated, so the call is idempotent. Rows that would break the table are rejected. A concurrent edit (412) is re-applied on a fresh read, keeping both changes.
- **set_priority / move_task** change the priority icon, or move between Today and Deferred keeping the Wake cell aligned; `wakeOn` is valid only when deferring.
- **set_parent** changes only the `Linked ID`; section, wake, priority, journal and children stay. It refuses a parent that is the task itself or a descendant (`PARENT_CYCLE`), tasks not on the board, and a hand-written non-numeric link (`LINKED_VALUE_CONFLICT`).
- **append_journal** writes a note attributed to the agent's own lowercase name, rendering as an agent bubble, never as the user. Reserved authors (`me`, `overnight-agent`, `oa`, `shiv`, `user`, `human`) are refused. Outside code fences the text may not contain HTML comments (which carry attribution and provenance) or `#`/`##` headings (which start titles and day groups) — that is what keeps an agent note from posing as user approval. An absent journal is created with `If-None-Match`. Replay is detected by a marker derived from the `operationId` and a hash of the request; `operationId` may not contain the words "auto" or "agent" because those are journal block sentinels.
- **set_todo** addresses a todo by index **and** exact text; if the journal changed, it returns `STALE_TODO_REF` with the current list rather than ticking the wrong item.
- **complete_task** archives the row under this week, removes it from the board, and re-parents its children to its parent, exactly like the app. It writes the tombstone into the sync sidecar *before* the board, because the sync engine never infers a delete from a missing row (that is what stops stale replicas erasing tasks); without the tombstone the next device sync would resurrect the task. An outcome/comment becomes a journal note from the named author. It stays completed even if the app later syncs a stale replica. Confirmation with the user before completing is the caller's duty.
- **docs_read / docs_publish** run the sanctioned publisher and `docs-core` unchanged against an in-memory view of the OneDrive files; the publish becomes the set of files it would have written, and conditional PUTs replace the publisher's local process lock. Docs must be enabled (`DOCS_DISABLED` otherwise); a stale base revision is refused; an interrupted multi-file publish is **rolled forward**, not guessed at (`DOCS_TORN`). In broker mode the review set is requested in batches and configuration is never read. See [Domain-docs-publisher](Domain-docs-publisher).

## Failure modes

Errors are structured JSON with a stable code and are scrubbed: an unexpected exception becomes `INTERNAL_ERROR` with the instruction to re-read and retry with the same `operationId`, never a stack or token. Other codes include `INVALID_INPUT`, `TASK_NOT_FOUND`, `BOARD_UNAVAILABLE`, `INVALID_DATA` (an unreadable sync sidecar — the tools refuse to change the board until the Planner app repairs sync), `DUPLICATE_TASK_ID`, `ARCHIVE_ID_CONFLICT`, `AUTH_REQUIRED`, `ONEDRIVE_ERROR`, `NETWORK_ERROR`, `OPERATION_CONFLICT` and `DOCS_REFUSED`. On 401/403 the caller must stop and ask the user to reconnect.

## Principal modules

> [!NOTE]
> **Technical detail: module paths and exports.** Optional implementation detail; the sections above state the behaviour.

<details>
<summary><strong>Show modules and exports</strong></summary>

| Path | Exports | Role |
| --- | --- | --- |
| `packages/planner-tools/bin/planner.js` | — | CLI entry: `plan`, `mcp`, `mcp --broker`, and one-shot `<tool>` commands. |
| `packages/planner-tools/src/operations.js` | `OPERATIONS`, `VERSION` | The eleven operations, validation, tombstoning. |
| `packages/planner-tools/src/plan.js` | `APPROOT`, `GRAPH`, `MAX_ATTEMPTS`, `planTool`, `runTool`, `writeRequest` | Tokenless planner and the direct retry loop. |
| `packages/planner-tools/src/protocol.js` | `BROKER_TOOL`, `TOOL_DEFINITIONS`, `protocol` | MCP tool schemas and JSON-RPC handling. |
| `packages/planner-tools/src/paths.js` | `BOARD`, `BOARD_SIDECAR`, `COMPLETED`, `DOCS_INDEX`, `JOURNAL_DIR`, `TASK_SETTINGS`, `assertReadable`, `assertWritable`, `encodePath`, `isListing`, `isReadable`, `isWritable`, `journalPath` | The allowlist. |
| `packages/planner-tools/src/docs.js` | `DOCS_APP_URL`, `SnapshotIo`, `docUrl`, `docsNeedsJournal`, `docsRead`, `draftSource`, `makeDocsPublish` | Docs tools over snapshots. |
| `packages/planner-tools/src/graph.js` | `graphClient` | Direct Graph executor; writes only allowlisted files, keyed by item ids it read itself. |
| `packages/planner-tools/src/auth.js` | `CLIENT_ID`, `SCOPES`, `deviceAuth`, `environmentAuth` | Delegated sign-in scoped to the app's own folder (`Files.ReadWrite.AppFolder`). |
| `packages/planner-tools/src/errors.js` | `ToolError`, `requireValue`, `safeError` | Structured, scrubbed errors. |
| `packages/planner-tools/scripts/pack.mjs` | `buildRelease`, `importClosure` | Deterministic, dependency-free release archive. |
| `packages/planner-tools/test/fakeGraph.js` | `APPROOT`, `BOARD`, `COMPLETED`, `GRAPH`, `JOURNAL_31`, `fakeGraph` | In-memory Graph app folder with eTags and preconditions, for tests. |

</details>

> [!NOTE]
> **Technical detail: the plan/execute conversation.** Optional implementation detail.

<details>
<summary><strong>Show the request and response states</strong></summary>

```text
request   { "tool": "add_task", "arguments": {…, "operationId": "muse:2026-10-21:<uuid>"}, "snapshots": { "planner.md": {content,id,etag}, "journal/": {names:[…]} } }

response  state: "read_required"  → reads[]: GET urls + instructions (a missing file is {content:null,id:null,etag:null})
          state: "read_complete"  → result (read-only tools)
          state: "write_required" → writes[]: { filename, purpose, preview, request:{method:"PUT",url,headers:{If-Match|If-None-Match},body} }
          state: "already_applied"→ result  (the only state that means "saved")
```

Write order for `complete_task`: archive row, optional close-out journal note, sync-sidecar tombstone, then `planner.md`. Snapshot size is capped at 5,000,000 characters; CLI input at 6 MB. A release is a deterministic archive of the import closure of `bin/planner.js`, with a `MANIFEST.json` of per-file hashes, so the SHA-256 reproduces from the same commit and the shipped modules are byte-identical to the ones the UI imports.

</details>

## Behavioural requirements

From the package's tests:

| Area | Requirement |
| --- | --- |
| Reads | `find_tasks` resolves ids, parents and sections; `get_task` returns journal todos with indexes. |
| add_task | Allocates an id past journals, task settings, archive and sync records; idempotent by title; re-applies on a fresh read after a concurrent 412 keeping both changes; rejects rows that would break the table. |
| Priority & moves | Priority is set by header cell; moves between sections keep Wake aligned. |
| set_parent | Changes only the link; replays as `already_applied`; refuses cycles and non-active tasks without writing; a broker re-plan verifies as `already_applied`. |
| append_journal | Writes agent-attributed, idempotent notes under the owner's day; creates a missing journal with `If-None-Match`; refuses forged attribution, headings and reserved authors. |
| set_todo | Sets by index and exact text; reports stale references. |
| complete_task | Archives, tombstones, removes and re-parents (including Deferred rows) then verifies; stays completed when the app syncs a stale replica afterwards, even mid-way. |
| Guardrails | Rejects snapshots and writes outside the allowlist; never plans a write without a precondition. |
| Broker | Walks `read_required` → `write_required` → `already_applied` without credentials; serves MCP `tools/list` and `planner_plan`. |
| CLI | Prints its version and runs `plan` from stdin. |
| Docs | Create, read comments, publish a revision with dispositions and stay consistent with `fp-docs`; roll an interrupted publish forward; refuse a stale base revision or disabled Docs; broker mode asks for the review set in batches and never reads configuration. |
| Release | The archive is reproducible, self-contained and runs outside the repository. |
