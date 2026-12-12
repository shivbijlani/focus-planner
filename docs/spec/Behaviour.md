# Behaviour
This page turns the named acceptance corpus in `spec-facts.json` into implementation-facing requirements. The snapshot records **83 test files / 1,220 named tests** across the app, sync engine, Telegram bridge, task-paper renderer, diagnostics, storage, config, and repository scripts. Use it with [Architecture](Architecture), [Domain-app](Domain-app), [Domain-folder-sync](Domain-folder-sync), [Domain-storage](Domain-storage), [Domain-task-paper](Domain-task-paper), and [Domain-telegram-bridge](Domain-telegram-bridge) when rebuilding the system.
The extraction shape is concrete. For example, `testFiles[]` contains entries like this, and the prose below simply restates them in “the system must …” form:
> [!NOTE]
> **Technical detail: concrete example** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

```json
{
  "path": "src/raggedRow.test.js",
  "tests": [
    "#426 reader: a ragged Deferred row keeps its Linked ID",
    "#426 snooze hazard: a misfiled value must never snooze a task",
    "#426 acceptance: the reader agrees with the writer"
  ],
  "domain": "app"
}
```

</details>
- `#426 reader: a ragged Deferred row keeps its Linked ID` → the system must preserve `Linked ID` on ragged Deferred rows.
- `#426 snooze hazard: a misfiled value must never snooze a task` → the system must not turn a misfiled value into an accidental snooze.
- `#426 acceptance: the reader agrees with the writer` → the reader and writer must agree on the row shape they support.

## App: board, task, and journal behaviour ([Domain-app](Domain-app))

These 35 suites define the planner UI and board model: task IDs, Today/Deferred board edits, link handling, journal chat parsing, file-tree refresh, unread state, and user-facing widgets.

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Source file | Suites present in `testFiles[]` | Required behaviour |
| --- | --- | --- |
| `src/AgentGateEditor.test.jsx` | `GateList rendering`, `GateList handlers`, `handleGateKeyDown` | The system must render the gate list line-by-line, show labelled remove controls and an add input, preserve empty-state behaviour, and handle Enter/add/remove interactions without losing the edited text. |
| `src/SkillsSection.test.jsx` | `SkillsSection rendering`, `SkillsTaskRefs`, `absent when the board has no Skills section (criterion 5)` | The system must render the board Skills section only when it exists, include task references in the rendered output, and suppress the widget entirely when the board has no renderable Skills block. |
| `src/allocateId.test.js` | `allocateNextId`, `opAddTask resists journal-driven ID inflation`, `opAddTask never reuses a live task ID (GH #528)` | The system must allocate the next task ID from the union of live rows and journal files, resist journal-driven inflation, and never reuse a live task ID. |
| `src/autoNumber.test.js` | `auto-numbering after adding an ADO-linked task` | The system must auto-number a newly added ADO-linked task so the row lands with the correct next local task number. |
| `src/boardSearch.test.js` | `normalizeQuery`, `boardSearchPlaceholder`, `isSearchExpanded`, `taskRowMatchesSearch`, `filterRowsAndRawLines` | The system must normalize search queries, expose the right placeholder and expanded/collapsed state, and filter rendered rows and raw source lines with the same matching rules. |
| `src/boardWakeMigration.test.js` | `#307 — a board rewrite must migrate legacy snooze comments, never drop them`, `#307 is LIVE, not historical — every new Deferred row hit the same defect`, `#307 — an un-migratable wake date is logged as an anomaly, never dropped silently`, `#307 — recovery of the two dates the rewrite already destroyed` | The system must migrate stored wake/snooze data during board rewrites instead of dropping it, log anomalies that cannot be migrated, and recover dates that earlier rewrites already damaged. |
| `src/fileTreeEqual.test.js` | `sameFileTree` | The system must treat file trees as equal only when their meaningful structure and entries are equal. |
| `src/fileTreeFilter.test.js` | `filterPlannerTree` | The system must filter the planner file tree down to planner-relevant files and folders while preserving the paths the UI should still expose. |
| `src/focusPlanOps.test.js` | `buildCompletedRow`, `opMoveLinesBetweenSections`, `opChangeLinkedId`, `snooze section moves`, `opBridgeLinks`, `opSetTaskSnooze`, `opRemoveTaskFromFocusPlanResult`, `completedRowExistsForTask`, `opAppendToCompleted` | The system must build completed-task rows correctly; move rows between sections; update linked IDs, snooze state, and bridge links; remove tasks cleanly from the board; and append completed rows without duplicating existing completions. |
| `src/idTombstones.test.js` | `id tombstones` | The system must keep tombstones for deleted IDs, respect their TTL, and ignore malformed tombstone entries instead of treating them as live reservations. |
| `src/journalAttachments.test.js` | `journal attachment helpers` | The system must derive stable journal attachment metadata and paths so attachments stay associated with the right task journal. |
| `src/journalChat.test.js` | `parseJournalChat`, `appendJournalMessage`, `appendJournalMessage provenance marker`, `agent sentinel detection (parse)`, `fenced code is quoted text, not markup (#320)`, `appendJournalMessage is fence-blind no more (#320 / #325)`, `formatCloseOutComment` | The system must parse journals into chat turns, append human and agent messages with explicit provenance markers, keep fenced code literal, detect agent sentinels accurately, and generate close-out comments in the expected format. |
| `src/journalCreateRefresh.test.js` | `journal creation refreshes the sidebar tree (#371)` | The system must refresh the sidebar tree after journal creation so the new journal becomes visible immediately. |
| `src/journalDelete.test.js` | `resolveJournalPathForDelete`, `deleteJournalForTask` | The system must resolve the correct journal path before deletion, delete even when row state is still loading, no-op cleanly when no journal exists, and surface lookup or storage failures instead of hiding them. |
| `src/journalFocusRefresh.test.js` | `sidebar tree refreshes on focus/visibility (#371)` | The system must refresh the sidebar tree on focus and visibility changes so externally created journals appear without a full reload. |
| `src/journalHydrationWiring.test.js` | `task-section journal wiring` | The system must create journals and register seed candidates for tasks even when a collapsed row is not currently rendered. |
| `src/journalLoadQueue.test.js` | `createLoadQueue` | The system must run journal loads through a bounded concurrent queue that preserves priority order, de-duplicates compatible reads, aborts stalled I/O, keeps seeding live, and handles remounts, provider changes, and failures without deadlocking. |
| `src/journalLoadState.test.js` | `journal load state` | The system must offer journal creation only after a successful absence check, never after a failed content read, and preserve previously known journal existence across retries. |
| `src/linkedNav.test.js` | `extractLinkedNum`, `shouldNavigateToCompleted`, `linkedNavFallbackFile` | The system must extract linked task numbers reliably, decide whether navigation should target the active or completed board, and fall back to the correct file when a preferred target is unavailable. |
| `src/misfiledLinkedId.test.js` | `#446 recoverMisfiledLinkedId`, `#446 the reader exposes the recovered link`, `#446 snoozing must not destroy the parent id`, `#446 normalizeRowCells composes both rules` | The system must recover a linked ID that was misfiled into the Wake column, expose the recovered link to readers, preserve it across later snoozes, and normalize rows with both recovery rules applied. |
| `src/missionStatement.test.js` | `mission statement` | The system must persist the mission statement in settings storage, trim and clear empty values, notify subscribers on change, load existing values on startup, and survive unavailable settings storage without throwing. |
| `src/raggedRow.test.js` | `#426 reader: a ragged Deferred row keeps its Linked ID`, `#426 alignment rule`, `#426 snooze hazard: a misfiled value must never snooze a task`, `#426 writers emit the shape their section header declares`, `#426 the single-source view must not reimplement the linked-id write`, `#426 acceptance: the reader agrees with the writer` | The system must preserve Linked ID on ragged Deferred rows, follow the section header’s declared column layout, avoid converting a misfiled value into an accidental snooze, and keep reader and writer behaviour aligned. |
| `src/readState/readStateService.test.js` | `readStateService seeding`, `read/unread lifecycle`, `subscribe`, `provider swappability` | The system must seed read-state from hydration, keep late-arriving journals unread, re-flag changed journals, clear unread on mark-seen/open events, notify only affected subscribers, support source-qualified IDs, and allow provider swapping. |
| `src/readState/signature.test.js` | `computeJournalSignature` | The system must compute a stable journal signature that changes when meaningful journal content changes and stays stable across irrelevant variation. |
| `src/scrollToTask.test.js` | `scrollToAndFlashTask` | The system must scroll to a requested task row and flash it in the UI so linked navigation visibly lands on the intended task. |
| `src/selfHealIds.test.js` | `detectOutlierIds`, `selfHealOutlierIds` | The system must detect outlier task IDs and self-heal them without disturbing unaffected rows. |
| `src/skillsSection.test.js` | `isSkillsSection`, `findSkillsSection`, `parseSkillsTable`, `parseSkillsSection / hasRenderableSkills`, `splitTaskRefs / extractTaskRefs`, `stripCode`, `board writes preserve the Skills section byte-for-byte` | The system must recognize the Skills section, parse its table and task references, extract linked task IDs from mixed markup, decide when the section is renderable, and preserve the original Skills bytes on board writes. |
| `src/snooze.test.js` | `snooze row markers`, `snooze date helpers` | The system must encode and decode snooze markers consistently and handle snooze-date helper logic correctly. |
| `src/sourcePath.test.js` | `source-qualified journal identity` | The system must treat journal identity as source-qualified so duplicate local task IDs from different sources remain distinct. |
| `src/taskSort.test.js` | `sortTasksByPriority`, `isNeededForUrgentTask` | The system must sort tasks deterministically from manager priority, urgency, and dependency chains; keep prerequisite chains in workable order; ignore irrelevant snooze markers during sort; and detect whether a task is needed for an urgent downstream task. |
| `src/unreachableJournals.test.js` | `findUnreachableLiveJournals — #190 in-app detection` | The system must detect live journals that no longer have a reachable board row instead of silently voiding them. |

</details>

## Configuration behaviour ([Domain-config](Domain-config))

The config suites pin the markdown documents and settings files the app and agent share.

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Source file | Suites present in `testFiles[]` | Required behaviour |
| --- | --- | --- |
| `src/config/agentGate.test.js` | `AGENT_GATE_DOC content`, `parseAgentGate`, `serializeAgentGate`, `serializeAgentGate preserves what the app did not write`, `addGateLine / removeGateLine`, `scaffoldAgentGate` | The system must render the AGENT_GATE_DOC scaffold correctly, parse and serialize gate documents, preserve lines the app did not author, support add/remove edits, and scaffold a new gate file with the expected shape. |
| `src/config/agentSettingsVisibility.test.js` | `classifyAgentSetting / isUserFacingSetting`, `partitionAgentSettings` | The system must classify which agent settings are user-facing and partition settings into visible vs internal buckets consistently. |
| `src/config/agentsDoc.test.js` | `AGENTS_DOC content`, `scaffoldAgentsDoc` | The system must generate AGENTS.md with the expected content and scaffold a fresh document in the expected format. |
| `src/config/aiSettings.test.js` | `aiSettings` | The system must write AI settings to user-settings.md, seed the template sections the agent expects to parse, and leave placeholders intact for the user to fill. |
| `src/config/userSettingsForm.test.js` | `parseSettingsForm`, `serializeSettingsForm — round trip identity`, `serializeSettingsForm — surgical edits`, `groupSettingsForm`, `hasSettingsForm` | The system must parse settings forms, round-trip them without drift, apply only surgical edits on serialization, group settings into the expected UI sections, and detect whether a file contains a settings form at all. |

</details>

## Storage behaviour ([Domain-storage](Domain-storage))

These suites define the browser/local storage surface that the app code expects before folder sync or remote providers enter the picture.

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Source file | Suites present in `testFiles[]` | Required behaviour |
| --- | --- | --- |
| `src/storage/cloud-provider.abort.test.js` | `cloud provider cancellation` | The system must propagate cancellation through the cloud-provider interface so stalled remote work can be aborted cleanly. |
| `src/storage/diagnostics.test.js` | `diagnostics enable flag`, `diagnostic event buffer`, `formatDiagnosticsReport` | The system must keep storage diagnostics disabled by default, record events only when enabled, cap the buffer size, and format reports without leaking token values. |
| `src/storage/fsa.test.js` | `parseTodos`, `listFiles` | The system must parse journal todos from markdown and enumerate files from the File System Access provider for the file tree. |
| `src/storage/indexeddb-provider.test.js` | `IndexedDbProvider` | The system must expose IndexedDB storage as always-ready browser storage, support read/write/delete/list operations, build a nested file tree, report journal existence and ID ranges, scaffold default plan files safely, and clear stored content when requested. |
| `src/storage/onedrive-provider.pagination.test.js` | `OneDriveProvider pagination (task #371)` | The system must read every page from OneDrive pagination so folder listings do not truncate after the first page. |
| `src/storage/settings.test.js` | `settings storage` | The system must round-trip settings storage and preserve expected defaults. |
| `src/storage/syncStatus.test.js` | `syncStatusEqual` | The system must compare sync-status objects structurally so equivalent status payloads coalesce and unequal ones remain distinguishable. |
| `src/storage/syncStatusCoalesce.test.js` | `sameSyncStatus`, `makeSyncStatusCoalescer` | The system must coalesce repeated sync-status updates, suppress no-op churn, and still emit meaningful state transitions in order. |
| `src/storage/taskSettings.test.js` | `pure helpers`, `active-source read/write` | The system must normalize missing or malformed task-settings files, preserve unknown keys, pretty-print normalized JSON, merge single-task edits without touching unrelated tasks, serialize concurrent writes safely, and refuse to overwrite malformed existing content. |

</details>

## Folder-sync behaviour ([Domain-folder-sync](Domain-folder-sync))

The folder-sync tests specify the record-based merge model that keeps planner markdown convergent across devices and providers.

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Source file | Suites present in `testFiles[]` | Required behaviour |
| --- | --- | --- |
| `packages/folder-sync/src/codecs/mdTable.test.js` | `mdTable codec` | The system must encode and decode markdown tables without losing row structure, cell values, or recognizable planner headings. |
| `packages/folder-sync/src/diagnosticVolume.test.js` | `sync diagnostic volume` | The system must keep sync diagnostics informative without exploding event volume during normal sync activity. |
| `packages/folder-sync/src/merge.test.js` | `mergeCollections — per-record LWW with tombstones`, `#280 zero-clock freeze — an implicit sentinel must not become durable state`, `stamp helpers`, `reconcileExternal — external/raw file edits become record ops`, `stampLocalChanges — detect adds/edits/deletes via fingerprint`, `#371 collapse guard — an empty record set must not wipe the board`, `gcTombstones`, `sidecar (de)serialization`, `#190 — a live meta entry must never be dropped with no tombstone (the silent void)`, `findAliveWithoutRecord — the in-app inconsistency detector (#190)` | The system must merge per-record state with last-writer-wins clocks and tombstones; translate raw external edits into record operations; detect adds, edits, and deletes from fingerprints; preserve live metadata even when a parsed row is missing; avoid zero-clock freezes; and guard against structured-empty inputs wiping the board. |
| `packages/folder-sync/src/providers/oneDrive.pagination.test.js` | `listFolderRecursive pagination` | The system must traverse paginated OneDrive folder listings recursively until the full remote tree is visible to sync. |
| `packages/folder-sync/src/reconcile.test.js` | `isConsumerVisibleMirrorPath`, `filesToDeleteLocally`, `planPlainPush`, `isMassDeletion`, `planMirrorSync`, `shouldPullRemote`, `mtimeKeysForProvider`, `isValidRemotePath` | The system must hide sync sidecars from consumer-visible mirrors, delete only genuinely removed tracked files, avoid deleting pending local edits or local-only files, plan plain pushes and deletions conservatively on first contact, detect mass deletions, and validate provider-specific remote paths and mtime keys. |
| `packages/folder-sync/src/records.test.js` | `reconcileRecordsFile — end-to-end record sync`, `#190 — reconcile surfaces an alive-but-recordless row instead of voiding it`, `frameHasStructure`, `preferStructuredFrame`, `framePriorityCount`, `preferPopulatedPriorityFrame` | The system must synchronize record sidecars end-to-end, preserve concurrent edits on different rows, propagate additions and deletions correctly across devices, converge on repeated no-op syncs, protect headings and priorities from blank local frames, and surface alive-without-record diagnostics instead of crashing or silently voiding content. |

</details>

## Task-paper behaviour ([Domain-task-paper](Domain-task-paper))

The task-paper package defines a deterministic, printable rendering of a task journal and its current ask.

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Source file | Suites present in `testFiles[]` | Required behaviour |
| --- | --- | --- |
| `packages/task-paper/src/comment.test.js` | `the shared writer is embedded, not reimplemented`, `the comment lands in the journal, so nothing new has to be detected`, `rendering stays deterministic`, `the feature is additive`, `the box degrades rather than lying` | The system must embed the shared journal writer rather than reimplementing it, write comments back into the journal, keep the output deterministic, make the feature additive, and degrade visibly instead of pretending a broken comment box worked. |
| `packages/task-paper/src/generate.test.js` | `paperFilename`, `generatePaper`, `generateAll` | The system must derive paper filenames predictably, generate a single paper from task data, and generate all papers for a collection without skipping or duplicating tasks. |
| `packages/task-paper/src/markdown.test.js` | `escapeHtml`, `renderInline`, `renderMarkdown` | The system must escape HTML safely, render inline markdown correctly, and render full markdown blocks without depending on unsafe or networked markup. |
| `packages/task-paper/src/paper.test.js` | `buildPaper`, `buildPaper — fenced examples are quoted text, not markup (#320/#325)`, `buildPaper — a quoted turn header does not fabricate a turn`, `buildPaper — journals with no agent turn`, `splitSections` | The system must build paper data from journal content, quote fenced examples as text rather than markup, avoid fabricating turns from quoted headers, handle journals with no agent turn, and split major sections consistently. |
| `packages/task-paper/src/render.test.js` | `renderPaper — document shape`, `renderPaper — collapsible sections`, `renderPaper — the ask is above the fold`, `renderPaper — history is present but out of the way`, `renderPaper — the user is the instruction channel`, `renderPaper — safety and determinism`, `renderPaper — a task with no agent turn yet` | The system must render a complete standalone HTML document with no network dependencies, stable anchors, above-the-fold open asks, appendix-only history, explicit instruction-channel guidance for the user, deterministic byte output, escaped prose, journal source links, and sensible framing even before the first agent turn exists. |

</details>

## Telegram bridge behaviour ([Domain-telegram-bridge](Domain-telegram-bridge))

These 15 suites specify how planner journals and board state project into Telegram topics, digests, reply routing, and doc-link posting.

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Source file | Suites present in `testFiles[]` | Required behaviour |
| --- | --- | --- |
| `packages/telegram-bridge/src/board.test.js` | `parseBoardOrder`, `boardRank`, `boardIndex`, `end-to-end ordering behaviour` | The system must parse board order, rank tasks consistently, compute board indices, and keep Telegram ordering aligned with the board’s own priority order. |
| `packages/telegram-bridge/src/bridge.test.js` | `collapsing superseded turns (#205)`, `rate limits do not duplicate messages (#172)`, `the collapse boundary is the reply counter, not userEngaged (#278)`, `syncUp`, `baseline (natural, no backfill)`, `duplicate-topic prevention`, `syncDown`, `syncUp does not disturb tasks the user has already closed`, `syncUp dual-board tasks (active board wins)`, `syncArchive (mirror completed board -> closed topics)`, `syncDigest privacy warning`, `syncDigest destination`, `syncDigest agent-block fallback`, `formatForTelegram (via syncUp)`, `long turns keep their ask (#210)`, `turn-end stamp does not re-post an already-delivered turn`, `rebaseline-turn-end migration`, `syncDigest reads the live status, not the frozen block header (#202)`, `syncDigest drops tasks the user has closed on the board (#174)` | The system must collapse superseded turns, avoid duplicate posts under rate limits, respect reply counters when deciding collapse boundaries, sync board state up and replies down, keep closed tasks untouched, resolve dual-board tasks toward the active board, mirror completed-board archives into closed topics, select the right digest destination, fall back safely when agent blocks are missing, preserve long-turn asks, and avoid re-posting already delivered turn-end stamps. |
| `packages/telegram-bridge/src/completed.test.js` | `parseCompletedTaskIds` | The system must parse completed-task IDs from the completed board reliably. |
| `packages/telegram-bridge/src/config.test.js` | `loadConfig collapseBoundTurns`, `loadConfig archiveCompleted`, `loadConfig digestEnabled`, `loadConfig digestTopic`, `loadConfig boardPath` | The system must load bridge configuration for collapse bounds, archive-completed mode, digest enablement, digest topic, and board path with the documented defaults and overrides. |
| `packages/telegram-bridge/src/deepLink.test.js` | `telegramDeepLink`, `parseTgMeta / parseTgLink`, `buildTgMetaMarker`, `upsertTgMetaMarker` | The system must build Telegram deep links, parse embedded metadata and links, and upsert metadata markers in journal content without corrupting surrounding text. |
| `packages/telegram-bridge/src/deleted.test.js` | `parseDeletedTaskIds` | The system must parse deleted-task IDs so the bridge can retire Telegram topics for deleted work. |
| `packages/telegram-bridge/src/digest.test.js` | `extractAsk`, `extractAskEntry source`, `newest-turn-wins (stale marker regression)`, `buildDigest`, `hashDigest`, `syncDigest`, `syncOnce`, `syncDigest ordering (board-aware)` | The system must extract the active ask from journal turns, keep newest-turn-wins semantics, build and hash digest content deterministically, sync digest posts, perform one-shot digest syncs, and order digest entries with board-aware priority. |
| `packages/telegram-bridge/src/docLink.test.js` | `#424 — the catch-up link replaces the per-turn post`, `#586 — rate limits are a pause, not an answer`, `#586 — the probe budget`, `#424 — the readers`, `#483 — pre-binding turns above the doc link`, `#588 — the link points at a WRITTEN doc, not merely a bound one` | The system must prefer a single catch-up doc link over repeated long turn posts, read the link state back correctly, tidy pre-binding turns when a task later becomes doc-bound, wait out a rate limit rather than guessing a probe's answer, bound each run's verification probes to a fixed budget oldest-verified-first, and defer the first link post until the bound doc has actually been written. |
| `packages/telegram-bridge/src/journal.test.js` | `parseTitle`, `latestAgentTurn`, `appendUserReply`, `topicName`, `filename helpers`, `hasAgentBlock`, `agentBlockText`, `the turn-end stamp is a boundary, not content`, `agentBlockStatus tolerates decoration before the status word (#174)` | The system must parse task titles and filenames, find the latest agent turn, append user replies, derive topic names, detect agent blocks, read agent-block text and status correctly, and treat a turn-end stamp as a boundary marker rather than visible message content. |
| `packages/telegram-bridge/src/liveStatus.test.js` | `normaliseStatus — the dialect fault (#202)`, `statusStampDate — the date the line asserts about itself`, `liveStatus — the staleness fault (#202)`, `liveStatus — a user reply ends the agent turn that precedes it`, `digestStatus — the fix may only ever ADD information (#202)` | The system must normalize status phrases from multiple human-written dialects, date status lines from the correct stamped segment, choose the newest status across headers and turns, stop status parsing at a user reply boundary, and let the live reader add fresher information without discarding valid header status. |
| `packages/telegram-bridge/src/pointerTurn.test.js` | `#425 pointer turn` | The system must emit and parse the pointer-turn form used to redirect discussion toward the bound doc or current task context. |
| `packages/telegram-bridge/src/routeReply.test.js` | `parseReplyRouting`, `coalesceByTask` | The system must parse reply-routing markers and coalesce multiple routed replies by task before writing them back to journals. |
| `packages/telegram-bridge/src/state.test.js` | `state reducers` | The system must apply bridge state reducers predictably so sync bookkeeping remains deterministic. |
| `packages/telegram-bridge/src/telegramClient.test.js` | `telegram client forum-topic archiving`, `telegram client request deadline`, `rate-limit errors carry structured data (#172)` | The system must archive forum topics through the Telegram client API, enforce request deadlines, and preserve structured rate-limit metadata for callers. |
| `packages/telegram-bridge/src/telegramFormat.test.js` | `extractLinks (#278 lossless collapse guard)`, `escapeHtml`, `mdToTelegramHtml` | The system must extract links without losing collapse boundaries, escape HTML safely, and convert markdown into Telegram-safe HTML. |

</details>

## Diagnostics, schema, and repository tooling ([Domain-diagnostics](Domain-diagnostics), [Domain-scripts](Domain-scripts), [Domain-mcp-cred-vault](Domain-mcp-cred-vault))

These suites pin the lower-level support systems that the app and plugins rely on: diagnostics fan-out, secret-pointer schema, and repository verification scripts.

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Source file | Suites present in `testFiles[]` | Required behaviour |
| --- | --- | --- |
| `packages/diagnostics/src/index.test.js` | `diagnostics` | The system must make diagnostics a cheap no-op when disabled; fan out enabled events to every sink; keep ring buffers bounded; avoid live console backpressure; preserve shared correlation fields; dump worker buffers only on request; and keep client enablement state coherent across tab closes and worker restarts. |
| `packages/mcp-cred-vault/src/schema.test.js` | `mcp-secrets pointer file schema` | The system must accept only the supported secret-pointer file schema and reject malformed pointer shapes. |
| `scripts/check-node-modules.test.js` | `classifyNodeModules`, `buildReport`, `checkNodeModules against a real directory` | The system must classify node_modules states accurately, build a user-facing report from that classification, and distinguish an empty install from a missing one against a real directory. |
| `scripts/merge-queue.test.js` | `VERIFIED_QUEUE`, `planStep`, `planQueue`, `parseTestCount` | The system must validate the verified merge queue, parse test counts, describe each queue step, and plan queue execution order without duplicates or invalid exclusions. |
| `scripts/spec/conflicts.test.js` | `tokenize`, `sameTarget`, `sentences`, `parseDuration`, `extractDirectives`, `extractSettings`, `extractLifecycle`, `findConflicts`, `buildDecisions`, `renderMarkdown` | The system must tokenize issue text, detect whether two issues target the same thing, parse durations and directives, extract settings and lifecycle signals, find actionable conflicts, build decisions, and render the resulting markdown report. |
| `scripts/spec/verifyParity.test.js` | `workflow reader`, `the spec branch is verified with exactly what CI runs`, `mutation check (each way the status could decay is caught)` | The system must read workflow definitions, verify that the spec branch is checked against exactly the same commands as CI, and fail on each mutation that would let workflow/spec parity silently decay. |

</details>

## Shared libraries, Docs, and remote tools ([Domain-planner-shared-core](Domain-planner-shared-core), [Domain-docs-core](Domain-docs-core), [Domain-docs-publisher](Domain-docs-publisher), [Domain-planner-tools](Domain-planner-tools))

These statements are derived from the suites of the four packages; each is an acceptance requirement.

**Task ordering and moves**

- Urgent (`🔴`) rows sort above all others; manager-priority rank outranks chain depth; within one priority a prerequisite sorts before the tasks that depend on it; icon order is the final tie-break.
- A direct manager priority beats an alias; aliases resolve at the current node and are not walked; cycles and chains past the depth cap never crash and resolve to "none".
- Snooze never changes a row's position within its section.
- A move set contains the root first, in input order, plus only the tasks that resolve to that root; broken links are reported only for tasks left behind, with `resolvedToId` for alias hits.

**Docs reading and review**

- A document parses with a BOM or CRLF; fences are literal; unanchored content lands in block `b0`; only new and edited blocks are flagged as changed; block ids carry over only across unique matches.
- Anchors disambiguate repeated quotes by context and offset, re-anchor same block, then anywhere, then become outdated, and support multi-block selections.
- Review files from two devices merge by id with the higher clock winning, commutatively and idempotently; a disposition resolves a comment and a reopen overrides older dispositions.
- Readers refuse oversized or schema-invalid index, review and response files, and a document whose stamp or title disagrees with its index entry.

**Docs publishing**

- Below the threshold nothing is created unless forced; a first publish is reader-valid; republishing carries block ids; only twenty history snapshots are kept.
- A changed stamp or body-only hand edit is refused unless adopted; a failed rename restores earlier files and removes new directories; a live lock is never reclaimed.
- Every open or reopened comment in the whole review set needs a disposition or an explicit partial reason; `needs-you` blocks.

**Remote agent tools**

- `find_tasks` is the first step; `add_task` is idempotent by title and allocates unused IDs; `append_journal` is idempotent per operation id and refuses forged attribution; `set_todo` reports stale references; `complete_task` stays completed even if a stale replica syncs afterwards.
- No snapshot, write or request outside the content allowlist is ever accepted, and no write is planned without a precondition.
- Broker mode walks `read_required`, `write_required`, `already_applied` without credentials; only `already_applied` means saved.
- The release archive is reproducible and runs outside the repository.

## Root: server and browser end-to-end ([Domain-root](Domain-root))

- The local API lists markdown files and folders only; reads return 404 for missing files and 400 without a path; writes round-trip; paths that escape the planner folder (sibling-prefix, absolute, encoded traversal) are refused; deletes remove the file; todos extract from checkboxes and `TODO:`/`DONE:`; journal-exists reports non-empty journals only.
- The browser suite exercises first run, add, priority, move, snooze, search, links, the journal thread, settings, the phone viewport, lanes, the agent session link and the Docs app, all against browser-only storage.

## Overnight-agent named-test inventory ([Domain-overnight-agent](Domain-overnight-agent))

The inventory includes two overnight-agent check files, but `spec-facts.json` captured zero named `tests[]` entries for them. The file presence still matters because the acceptance corpus expects these checks to exist.

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Source file | Suites present in `testFiles[]` | Required behaviour |
| --- | --- | --- |
| `plugins/overnight-agent/checks/stuck-run-sweep.test.mjs` | `(no named tests captured in spec-facts.json)` | The system must keep the stuck-run sweep present in the acceptance inventory; expose named cases in future spec snapshots so its required behaviour can be restated as testable prose. |
| `plugins/overnight-agent/checks/workflow-health-sweep.test.mjs` | `(no named tests captured in spec-facts.json)` | The system must keep the workflow-health sweep present in the acceptance inventory; expose named cases in future spec snapshots so its required behaviour can be restated as testable prose. |

</details>

`install-prompt` is listed in `domains`, but this snapshot contributes no `testFiles[]` rows for it. Its behaviour still belongs in the spec, but not in this test-derived acceptance page.
