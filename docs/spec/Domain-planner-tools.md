# Domain: planner-tools

`planner-tools` gives AI agents on any operating system a safe way to read and change the planner. It is a dependency-free Node 22 program (`planner`) that works as a command line, as a stdio MCP server, and as a **tokenless planner** that returns the exact writes still needed so that a credential broker can perform them. Its guiding decision (issue #836) is that agents must change the planner through the **same modules the UI uses**, never through a second implementation of board or journal formatting.

## What it does

| Tool | Behaviour |
| --- | --- |
| `find_tasks` | Finds tasks, resolving ids, parents and sections. |
| `get_task` | Returns a task with its journal todos and their indexes. |
| `add_task` | Adds a row. The id is allocated past every id already used by journals, task settings, the archive and sync records; the call is idempotent by title. |
| `set_priority` | Sets priority by header cell. |
| `move_task` | Moves between sections, keeping Wake alignment. |
| `append_journal` | Appends an agent-attributed, idempotent note under the owner's date; creates a missing journal with a create-only precondition. Forged attribution, headings and reserved authors are refused. |
| `set_todo` | Sets a todo by index and exact text; reports stale references. |
| `complete_task` | Archives, tombstones, removes and re-parents (including Deferred rows), then verifies. A stale replica synced afterwards cannot resurrect it. |
| `docs_read` / `docs_publish` | Read comments on, and publish the next revision of, a native catch-up Doc. See [Domain-docs](Domain-docs). |

## Design decisions

- **One planner, two executors.** Every operation is a pure function: it declares which files it needs, and, given snapshots of them, returns a result plus the ordered writes that would bring OneDrive to the requested state. An empty write list means "already applied". Consequences: the same call is both the planner and the post-write verifier, and retries are safe. The rejected alternative is a tool that reads, mutates and writes in one step, which cannot be verified or safely retried.
- **No token in the tool.** `plan` never performs HTTP and never sees credentials; it replies with read requests, a read result, the conditional writes still needed, or `already_applied`. A broker substitutes the Authorization header on its own egress. The direct CLI and MCP mode execute the very same requests through a Graph client after signing in (device code, or an access token in the process environment — never an argument; tokens are held in memory only).
- **Conditional writes only.** Every write carries a precondition (If-Match on the eTag read, or If-None-Match for a new file). On a precondition failure (412) the loop re-reads and re-applies, up to six attempts, so a concurrent edit is kept alongside the agent's change rather than overwritten.
- **Allowlist guardrail.** The set of files the tools may touch is a fixed allowlist: the board, its sidecar, the completed archive, journals, the Docs index and Docs files, and task settings (read-only, for id parity). Policy and configuration files — the agent gate, user settings, `AGENTS.md`, plugin and MCP config — are simply not in the list, so no tool can read, write, rename or delete them. Supplied snapshots, planned writes and sent requests are all checked against it.
- **Docs reuse.** Docs reads and publishes run the sanctioned `fp-docs` publisher and `docs-core` unchanged against an in-memory view of the OneDrive files; the publish becomes the set of files it would have written, which the normal loop turns into conditional PUTs. The publisher's local process lock is replaced by those preconditions. See [Domain-docs-publisher](Domain-docs-publisher).
- **Pinned release.** `pack` builds a deterministic, dependency-free archive of exactly the import closure of the CLI (sorted entries, fixed mtimes, reproducible SHA-256, per-file hashes in a manifest), so shipped files are byte-identical to what the UI imports.

## Principal modules

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Path | Exports | Role |
| --- | --- | --- |
| `packages/planner-tools/src/operations.js` | `OPERATIONS`, `VERSION` | The pure operations. Imports the board and journal logic from `src/focusPlanOps.js` and `src/journalChat.js`, plus the sync engine's `mdTable` codec and `merge`. |
| `packages/planner-tools/src/plan.js` | `APPROOT`, `GRAPH`, `MAX_ATTEMPTS`, `planTool`, `runTool`, `writeRequest` | The tokenless plan step and the shared plan/execute loop. |
| `packages/planner-tools/src/paths.js` | `BOARD`, `BOARD_SIDECAR`, `COMPLETED`, `DOCS_INDEX`, `JOURNAL_DIR`, `TASK_SETTINGS`, `assertReadable`, `assertWritable`, `encodePath`, `isListing`, `isReadable`, `isWritable`, `journalPath` | The allowlist. |
| `packages/planner-tools/src/graph.js` | `graphClient` | Direct Graph executor; re-checks the item version after download so content and eTag belong together; writes only planned requests, only to allowlisted files it read itself. |
| `packages/planner-tools/src/auth.js` | `CLIENT_ID`, `SCOPES`, `deviceAuth`, `environmentAuth` | Delegated sign-in with the same public client as the web app, scoped to its app folder. |
| `packages/planner-tools/src/protocol.js` | `BROKER_TOOL`, `TOOL_DEFINITIONS`, `protocol` | MCP surface: full tools in direct mode, one `planner_plan` tool in broker mode. |
| `packages/planner-tools/src/docs.js` | `DOCS_APP_URL`, `SnapshotIo`, `docUrl`, `docsNeedsJournal`, `docsRead`, `draftSource`, `makeDocsPublish` | Docs operations. |
| `packages/planner-tools/src/errors.js` | `ToolError`, `requireValue`, `safeError` | Errors reported as JSON with no secrets. |
| `packages/planner-tools/bin/planner.js` | — | CLI entry: `plan`, `mcp [--broker \| --device-code]`, or one tool name reading JSON arguments from stdin. |
| `packages/planner-tools/scripts/pack.mjs` | `buildRelease`, `importClosure` | Release archive. |

</details>

> [!NOTE]
> **Technical detail: command line and plan protocol.** Optional invocation forms.

<details>
<summary><strong>Show the CLI forms and plan statuses</strong></summary>

```
planner plan < request.json          # {"tool","arguments","snapshots"} -> plan
planner mcp --broker                 # stdio MCP exposing planner_plan, tokenless
planner mcp [--device-code]          # stdio MCP, direct Graph access
planner <tool> [--device-code] < arguments.json
planner --version
```

A plan response is one of: more reads required, a read result, the exact conditional writes still required, or `already_applied`. Output is JSON on stdout; errors are JSON on stderr with exit code 1. Input over 6 MB is refused. The MCP loop handles one line at a time, one change at a time per process.

</details>

## Behavioural requirements

From `tools.test.js`, `docs.test.js` and `pack.test.js`:

- Reads resolve ids, parents and sections; `get_task` returns todos with indexes.
- `add_task` allocates ids past journals, task settings, archive and sync records, is idempotent by title, re-applies on a fresh read after a concurrent-edit failure keeping both changes, and rejects rows that would break the table.
- Priority sets by header cell; moves change section with Wake alignment.
- `append_journal` writes an agent-attributed idempotent note, creates a missing journal create-only, and refuses forged attribution, headings and reserved authors.
- `complete_task` stays completed when the app syncs a stale replica afterwards, even part-way through.
- Guardrails reject snapshots and writes outside the allowlist and never plan a write without a precondition.
- Broker transport walks read-required → write-required → already-applied without credentials, serves tool listing and `planner_plan`, and in broker mode never reads configuration.
- Docs: create, read comments, publish a revision with dispositions and remain consistent for `fp-docs`; an interrupted publish rolls forward rather than guessing; a stale base revision is refused and Docs must be enabled; broker mode asks for the review set in batches.
- The release archive is reproducible, self-contained and runs outside the repository.

## Failure modes

- A stale read produces a precondition failure; the loop retries up to six times and then reports an error rather than overwriting.
- A tool asked to touch a non-allowlisted path fails with a tool error, never silently.
- Journal-writing paths do not carry the overnight agent's own guards; bringing a Node journal-write CLI to parity with those guards is the opt-in work in #754.
- Shared-product convergence work (#755, #751, #753) tracks how these tools meet the single storage source; see [Roadmap](Roadmap).
