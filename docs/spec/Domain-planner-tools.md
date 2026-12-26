# Domain: planner-tools

`planner-tools` lets an agent that is **not** the Overnight Agent — a chat assistant, another agent host, any process that can run Node 22 — change the planner without driving the web UI. It offers eleven operations (find, read, add, prioritise, move, re-parent, journal, todo, complete, and two for Docs), exposed as a command line, as a stdio MCP server, and as a **tokenless planning transport** for hosts that keep the user's credentials to themselves. It has no hosted service and no npm dependencies. The work is tracked by issue #836.

The package's central design claim is **one mutation core**: an agent edit to the board is produced by the same code the board UI uses, so an agent cannot write a row, a journal bubble or a tombstone that the app would write differently. See [Domain-app](Domain-app) for that core, [Domain-folder-sync](Domain-folder-sync) for the record metadata it reuses, [Domain-docs](Domain-docs) for the Docs contract, and [Data-Formats](Data-Formats) for the files it touches.

## What an agent can do

| Operation | Kind | What it does |
| --- | --- | --- |
| `find_tasks` | read | Searches the active board (Today and Deferred) by words or ID. It is the mandatory first step: it resolves which task the user means and prevents duplicates. |
| `get_task` | read | One task with recent journal text and its todo list, each with the index and exact text `set_todo` needs. |
| `add_task` | write | Adds a row with a newly allocated ID, optional priority, section and parent. An active task with the same title is reported rather than duplicated. |
| `set_priority` | write | Changes the priority icon. |
| `move_task` | write | Moves a task between Today and Deferred; with a wake date it is deferred until then and returns by itself. |
| `set_parent` | write | Changes only the `Linked ID`, or clears it. Refuses a parent that is the task or one of its descendants, and tasks not on the board. |
| `append_journal` | write | Appends an agent-attributed note (an agent bubble, never the user's). Creates the journal if the task has none. |
| `set_todo` | write | Checks or unchecks one journal todo, by index **and** exact text; a changed journal returns a stale-reference error carrying the current list. |
| `complete_task` | write | Completes a task exactly as the app does: archives the row under the current week, removes it from the board, re-parents its children to its parent, and optionally records a close-out note. Asks for the user's confirmation first by contract. |
| `docs_read` | read | The task's Docs set (primary plus linked supporting docs): ids, revisions, links, editable draft Markdown, block ids, and every open user comment. |
| `docs_publish` | write | Publishes the next revision (or the first) through the sanctioned Docs publisher, answering each open comment with a disposition. |

## Core design: plan, then execute

Every operation is a pure function of file snapshots. An operation declares which files it needs; given snapshots of them, it returns a result plus the **ordered list of writes** that would bring OneDrive to the requested state. An empty write list means the change is already applied. Three consequences follow, and they are the reason the design is shaped this way:

- **The same call is the planner and the verifier.** After writing, the caller re-reads and calls again; `already_applied` is the only state that means "saved". Retries are therefore safe, and an agent must never report a pending write as done.
- **Idempotency by `operationId`.** Each intended change carries one stable operation ID that the caller reuses on every retry. Journal writes stamp the ID plus a hash of the request into the note, so a replay is recognised and a reused ID with different content is not mistaken for the original.
- **One planning path, two executors.** A *broker* executor lets a host that holds the credentials perform the requests (substituting the authorisation header on its own egress), so the tool never sees a token. A *direct* executor performs the same requests itself. The alternative — separate code for each mode — was rejected because the two would drift, and the verifier guarantee would then differ between them.

The planner's states are `read_required` (fetch these files and call again — it can ask more than once as it discovers files), `read_complete` (a read result), `write_required` (execute these conditional writes in order, then discard all snapshots, re-read and call again) and `already_applied`.

## Conflict safety

Writes are always conditional. An update to an existing file carries the eTag the snapshot was read with (`If-Match`); a create carries `If-None-Match: *`. A conflict (409 or 412) is never answered by resending the old body: everything is re-read and the change is **re-planned against fresh content**, so a concurrent edit from the app survives alongside the agent's. After six attempts without convergence the tool reports a concurrent-update error and claims nothing. Reads re-check the item's version after download so that content and eTag always belong together. An unconditional write is refused outright.

## The guardrail: an allowlist, not a policy file

The complete set of files the tools may touch is a fixed allowlist, checked on every snapshot a caller supplies, every write a tool plans, and every request the direct client sends:

- Readable and writable: the board, its sync sidecar, the completed archive, each `journal/task-<id>.md`, and publisher-owned Docs files (the Docs index, each document, its response file and its history snapshots).
- Readable only: the task-settings file (so IDs are allocated the way the UI allocates them), each Docs `review.json` (it belongs to the user's app), and the journal and Docs-history listings.
- Everything else — `agent-gate.md`, `user-settings.md`, `AGENTS.md`, settings, plugin, skill and MCP configuration — is simply absent from the list, so no tool can read, write, rename or delete it.

The rejected alternative is a deny-list of sensitive files. A deny-list fails open when a new policy file appears; an allowlist fails closed. This is the same principle as the agent-gate floor described in [Domain-config](Domain-config): an agent must not be able to widen its own authority.

## Agents never speak as the user

Journal text from an agent is validated before it is written. The author must be the agent's own lowercase name; `me`, `overnight-agent`, `oa`, `shiv`, `user` and `human` are reserved and refused. Outside code fences the text may contain neither HTML comments (they carry attribution, ask and sentinel markers) nor `#` or `##` headings (they start journal titles and day groups). An operation ID may not contain the words `auto` or `agent`, which are journal block sentinels. The effect is that an agent note can never pose as the user's approval — the same *authority of signal* rule that runs through [Prioritisation](Prioritisation).

## Docs over OneDrive

`docs_read` and `docs_publish` run the **real publisher and `docs-core`, unchanged**, against an in-memory view of the OneDrive files; they never re-implement the Docs format. The publish becomes the exact set of files the publisher would have written, which the normal plan loop turns into conditional writes. The publisher's local process lock is replaced by those preconditions. Reading a review set may take several rounds, because the planner asks for linked documents in batches as it discovers them, and it never reads configuration. A publish interrupted between files is **rolled forward** rather than guessed at: a response without its body is rolled back to the history snapshot; a body and response written without the index are rolled forward into the index. A stale base revision is refused, and a planner without Docs enabled is told so. See [Domain-docs-publisher](Domain-docs-publisher).

## Sign-in and distribution

The broker mode needs no credentials in the tool at all. The direct mode signs in with the device-code flow, using the same public client as the web app, scoped to the app's own folder, or reads an access token once from the runtime environment (and removes it); tokens live only in memory and are never written, printed or accepted as arguments. The release is a deterministic, dependency-free archive: it mirrors repository paths for the exact import closure of the command line, so the shipped files are the very modules the UI imports; entries are sorted with fixed times and owners so the SHA-256 is reproducible from the same commit; a manifest records each file's hash.

## Behaviour required by the tests

- `find_tasks` resolves IDs, parents and sections; `get_task` returns journal todos with indexes.
- `add_task` allocates an ID past journals, task settings, the archive and sync records; is idempotent by title; re-applies on a fresh read after a concurrent edit (412) and keeps both changes; and rejects rows that would break the table.
- Priority is set by header cell; moves between sections keep the wake column aligned.
- `set_parent` changes only the link, keeping section, wake, priority, journal and children; replays as `already_applied`; refuses cycles and inactive tasks without writing; verifies a broker re-plan.
- `append_journal` writes an agent-attributed, idempotent note under the owner's header; creates a missing journal with `If-None-Match`; refuses forged attribution, headings and reserved authors.
- `set_todo` addresses by index and exact text and reports stale references.
- `complete_task` archives, tombstones, removes and re-parents (including Deferred rows) and then verifies; the task **stays completed** when the app later syncs a stale replica, even part-way through.
- Guardrails reject snapshots and writes outside the allowlist, and never plan a write without a precondition.
- Broker transport walks `read_required`, `write_required`, `already_applied` without credentials; serves MCP `tools/list` and the single `planner_plan` tool in broker mode; the CLI prints its version and runs `plan` from standard input.
- Docs: create, read comments, publish a revision with dispositions and stay consistent with `fp-docs`; roll an interrupted publish forward; refuse a stale base revision; ask for the review set in batches in broker mode.
- The release archive is reproducible, self-contained and runs outside the repository.

## Failure modes

| Situation | Behaviour |
| --- | --- |
| Board missing or without a Today section | A board-unavailable error naming the likely cause (a token for the wrong app folder). |
| Same task ID on the board twice | Refused; a human must repair it before agents change it. |
| Task both on the board and in the archive | Refused as an archive ID conflict. |
| 401 or 403 | Authentication or access error; the caller stops and asks the user to reconnect. |
| Network or non-2xx response | The tool claims nothing; retry with the same `operationId`. |
| Unexpected internal error | A generic message that claims no change; internals are not leaked. |

> [!NOTE]
> **Technical detail: modules and the protocol surface.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show modules, command line and MCP surface</strong></summary>

| Path | Exports | Role |
| --- | --- | --- |
| `packages/planner-tools/src/operations.js` | `OPERATIONS`, `VERSION` | The eleven operations as `needs(args)` / `compute(args, snapshots, ctx)` pairs. |
| `packages/planner-tools/src/plan.js` | `APPROOT`, `GRAPH`, `MAX_ATTEMPTS`, `planTool`, `runTool`, `writeRequest` | The tokenless planner and the direct run loop. |
| `packages/planner-tools/src/paths.js` | `BOARD`, `BOARD_SIDECAR`, `COMPLETED`, `DOCS_INDEX`, `JOURNAL_DIR`, `TASK_SETTINGS`, `assertReadable`, `assertWritable`, `encodePath`, `isListing`, `isReadable`, `isWritable`, `journalPath` | The allowlist. |
| `packages/planner-tools/src/graph.js` | `graphClient` | Direct Graph executor; refuses writes to files it did not read, and unconditional writes. |
| `packages/planner-tools/src/auth.js` | `CLIENT_ID`, `SCOPES`, `deviceAuth`, `environmentAuth` | Delegated sign-in, tokens in memory only. |
| `packages/planner-tools/src/docs.js` | `DOCS_APP_URL`, `SnapshotIo`, `docUrl`, `docsNeedsJournal`, `docsRead`, `draftSource`, `makeDocsPublish` | Docs operations over an in-memory snapshot view. |
| `packages/planner-tools/src/protocol.js` | `BROKER_TOOL`, `TOOL_DEFINITIONS`, `protocol` | JSON-RPC 2.0 over stdio (MCP). |
| `packages/planner-tools/src/errors.js` | `ToolError`, `requireValue`, `safeError` | Coded, non-leaking errors. |
| `packages/planner-tools/bin/planner.js` | — | The command line. |
| `packages/planner-tools/scripts/pack.mjs` | `buildRelease`, `importClosure` | Reproducible release archive. |
| `packages/planner-tools/test/fakeGraph.js` | `fakeGraph` and constants | In-memory Graph app folder with eTags and preconditions, for tests. |

```text
planner plan < request.json        tokenless: {"tool","arguments","snapshots"} -> plan
planner mcp --broker               stdio MCP exposing one tool, planner_plan
planner mcp [--device-code]        stdio MCP with direct Graph access
planner <tool> [--device-code] < arguments.json   one-shot direct call
planner --version
```

```text
snapshot of a file : { "content": "<utf-8>", "id": "<graph item id>", "etag": "<eTag>" }
missing file       : { "content": null, "id": null, "etag": null }     (only a confirmed 404)
listing            : { "names": ["task-12.md", ...] }                  (key ends in "/")
write_required     : { state, tool, expectedResult, writes: [ { filename, purpose, preview, request } ], afterWrite }
operationId        : 16-120 chars of [A-Za-z0-9:_-], e.g. "muse:2026-10-21:<uuid>"
```

Direct mode reads `PLANNER_ACCESS_TOKEN` from the environment or signs in with `--device-code`; output is JSON on standard output, and errors are JSON on standard error with exit code 1. The MCP server dispatches one request at a time.

</details>

## Gaps

The cross-platform tools are the agent-side half of the convergence work: the same mutation core as the UI, written conditionally (#836). The remaining convergence slices, including an opt-in Node journal-write command (#754), are tracked in [Roadmap](Roadmap).
