# Domain: planner-tools

`planner-tools` lets a remote agent change the planner without driving the web UI. It is a dependency-free Node 22 command-line tool and stdio MCP server that edits the planner's OneDrive app folder directly, using conditional writes so concurrent edits from the app survive. It exists for agents that run away from the user's machine and cannot reach the local sync folder; the origin is issue #836.

## What it does

| Capability | Tool |
| --- | --- |
| Find tasks by words or ID (mandatory first step; avoids duplicates) | `find_tasks` |
| Read one task with its journal and numbered todo list | `get_task` |
| Add a task, allocating the ID the way the app does; an active task with the same title is reported rather than duplicated | `add_task` |
| Change the priority icon | `set_priority` |
| Move between Today and Deferred, optionally with a wake date | `move_task` |
| Append an agent-attributed note to a journal | `append_journal` |
| Check or uncheck one journal todo | `set_todo` |
| Complete a task exactly as the app does: archive under this week, remove from the board, re-parent children | `complete_task` |
| Read a task's catch-up documents and open user comments | `docs_read` |
| Publish the next revision of a task's catch-up documents, answering each comment | `docs_publish` |

## Design decisions

**Every operation is a pure function of file snapshots.** An operation names the files it needs, then, given their content, returns a result and the ordered writes that would bring the folder to the requested state. An empty write list means "already applied", so the same call plans the change and verifies it afterwards, and retrying is always safe. The rejected alternative — an imperative tool that reads, mutates and writes in one step — cannot be replayed safely after a timeout.

**One planning path, two executors.** `planTool` never performs HTTP and never sees a credential. A credential broker (the Muse mode) executes the returned requests by substituting the authorisation header; direct mode runs the same requests through `runTool` with a Graph client. Two separate implementations would drift; one plan, two executors cannot. In broker mode the planner answers with one of four states: `read_required`, `read_complete`, `write_required`, or `already_applied`. **Only `already_applied` means a change is saved**; reporting `write_required` as done is the failure the protocol is built to prevent.

**Writes are conditional and re-planned, never re-sent.** Updates use `If-Match` with the eTag that was read; creates use `If-None-Match: *`. A conflict (409 or 412) triggers a fresh read and a fresh plan, up to six attempts, then a `CONCURRENT_UPDATE` error that claims nothing. Resending an old body would overwrite the app's concurrent edit.

**The tools reuse the app's own code.** Board and journal changes go through `src/focusPlanOps.js` and `src/journalChat.js`, and sidecar records through the sync engine's codec and merge metadata, so a change made by an agent is byte-for-byte a change the app could have made. The release archive is built from the exact import closure of the CLI, deterministically, with a manifest of hashes, so it can be pinned by checksum.

**A closed allowlist is the guardrail.** Only the board, its sync sidecar, the completed archive, per-task journals, and the Docs files are touchable; task settings and the journal listing are read-only. Policy and configuration files — the agent gate, user settings, `AGENTS.md`, plugin and MCP config — are not in the list, so no tool can read, write or delete them. Every caller-supplied snapshot, every planned write and every Graph request is checked against it.

**Agents never speak as the user.** Journal notes carry the agent's own name; `me`, `overnight-agent`, `oa`, `user`, `human` and similar authors are refused, as are HTML comments and `#`/`##` headings outside code fences, because those carry attribution and day grouping. This stops an agent note from posing as the user's approval (see [Prioritisation](Prioritisation) for why that matters).

**Docs reuse the sanctioned publisher.** `docs_read` and `docs_publish` run the Docs publisher and `docs-core` unchanged against an in-memory view of the OneDrive files; the publish becomes the exact file set it would have written, and the conditional PUTs replace the publisher's local process lock. See [Domain-docs-publisher](Domain-docs-publisher) and [Domain-docs](Domain-docs).

## Required behaviour

- `find_tasks` resolves IDs, parents and sections; `get_task` returns journal todos with indexes.
- `add_task` allocates an ID beyond every journal, task setting, archive row and sync record, is idempotent by title, re-applies after a concurrent edit while keeping both changes, and rejects rows that would break the table.
- Priority and section moves keep Wake-date alignment.
- `append_journal` is idempotent per `operationId`, creates a missing journal with `If-None-Match`, and refuses forged attribution, headings and reserved authors.
- `set_todo` targets a todo by index **and** exact text, and reports a stale reference (`STALE_TODO_REF`) with the current list when the journal changed.
- `complete_task` archives, tombstones, removes and re-parents (including Deferred rows) and verifies, and the task stays completed even if the app syncs a stale replica afterwards.
- The Docs loop creates, reads comments, publishes a revision with dispositions, and stays consistent with the `fp-docs` CLI; an interrupted publish rolls forward instead of guessing; a stale base revision is refused; Docs must be enabled; broker mode asks for the review set in batches and never reads configuration.
- The release archive is reproducible, self-contained, and runs outside the repository.

## Failure modes

Errors are structured `{ code, message }` objects. An unexpected failure is reported as `INTERNAL_ERROR` with the instruction to re-read and retry with the same `operationId`, never with internals. Other codes include `INVALID_INPUT`, `POLICY_DENIED` (allowlist breach), `BOARD_UNAVAILABLE` (no `## Today` section: wrong account or folder), `DUPLICATE_TASK_ID` (a human must repair the board first), and `CONCURRENT_UPDATE`.

> [!NOTE]
> **Technical detail: modules, entry points and operation arguments.** Optional; the sections above state the behaviour.

<details>
<summary><strong>Show the modules, command line and request envelope</strong></summary>

| Module | Role |
| --- | --- |
| `packages/planner-tools/bin/planner.js` | CLI: `plan`, `mcp`, `mcp --broker`, and one command per tool |
| `packages/planner-tools/src/operations.js` | `OPERATIONS` (name → `needs` / `compute`), `VERSION` |
| `packages/planner-tools/src/plan.js` | `planTool`, `runTool`, `writeRequest`, `GRAPH`, `APPROOT`, `MAX_ATTEMPTS` |
| `packages/planner-tools/src/protocol.js` | `TOOL_DEFINITIONS` (JSON schemas), `BROKER_TOOL` (`planner_plan`), `protocol` (JSON-RPC over stdio) |
| `packages/planner-tools/src/graph.js` | `graphClient`: reads return `{content, id, etag}` and re-check the item version after download |
| `packages/planner-tools/src/auth.js` | `deviceAuth`, `environmentAuth`, `CLIENT_ID`, `SCOPES`; tokens live only in memory, never in arguments |
| `packages/planner-tools/src/paths.js` | The allowlist: `assertReadable`, `assertWritable`, `journalPath`, path constants |
| `packages/planner-tools/src/docs.js` | `docsRead`, `makeDocsPublish`, `SnapshotIo`, `docUrl` |
| `packages/planner-tools/src/errors.js` | `ToolError`, `requireValue`, `safeError` |
| `packages/planner-tools/scripts/pack.mjs` | `buildRelease`, `importClosure`: deterministic archive with `MANIFEST.json` |

Broker request and a `write_required` reply shape:

```json
{ "tool": "complete_task",
  "arguments": { "taskId": "505", "operationId": "muse:2026-10-21:3f9c1d7e-0000", "timeZone": "America/Los_Angeles" },
  "snapshots": { "planner.md": { "content": "...", "id": "01ABC", "etag": "\"{...},3\"" } } }

{ "state": "write_required",
  "writes": [ { "filename": "planner.md", "purpose": "...",
    "request": { "method": "PUT", "url": ".../items/01ABC/content",
                 "headers": { "If-Match": "\"{...},3\"" }, "body": "..." } } ] }
```

A missing file is `{ "content": null, "id": null, "etag": null }`. `operationId` is 16–120 characters of letters, digits, `:`, `_`, `-` and must not contain the words `auto` or `agent` (journal block sentinels).

</details>

For the process boundary this tool sits behind, see [Architecture](Architecture).
