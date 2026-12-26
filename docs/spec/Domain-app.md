# Domain: app

The `app` domain is the planner’s React front end plus the pure text-transformation core that keeps `planner.md`, `planner-completed.md`, and `journal/task-XX.md` coherent. It carries nearly all user-facing behaviour: board rendering, journal rendering, task mutation, read/unread state, saved-source switching, and the editors for agent-facing sidecar files. The design keeps board transformations pure and storage-independent. See [Architecture](Architecture), [Data-Formats](Data-Formats), and [Reliability](Reliability).

## Responsibility

`src/App.jsx` is the composition root. It imports storage, board parsing, journal rendering, read-state, sync diagnostics, and the settings editors, then wires them into views such as `FocusPlanView`, `TaskSection`, and `JournalChatView`. The rationale prose lives mostly in the small modules it depends on. `src/focusPlanOps.js` keeps board mutations pure and independent of storage. `src/boardRow.js` narrows the row/header alignment rule to a **single implementation** because “the reader agrees with the writer” only holds by construction. `src/readState/readStateService.js` similarly pushes all unread logic behind a swappable provider so UI code emits events rather than computing signatures itself.

## Principal modules

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Path | Role | Why it exists |
| --- | --- | --- |
| `src/App.jsx` | Main UI composition root. | Centralises view wiring for the active board, journals, sync, diagnostics, settings, and mobile affordances. |
| `src/focusPlanOps.js` | Pure board mutations. | Keeps add/move/snooze/complete/link operations independent of storage. |
| `src/boardRow.js` | Canonical row/header normalization. | Prevents reader/writer disagreement on ragged `Wake`/`Linked ID` tables. |
| `src/journalChat.js` | Journal chat parser/appender. | Implements the markdown-to-chat contract without React dependencies. |
| `src/journalLoadQueue.js` | Ordered, de-duplicated async queue. | Prevents 90+ rows from stampeding cloud storage with journal reads. |
| `src/readState/readStateService.js` | Read/unread controller. | Holds all signature, seeding, and “opened” event logic outside components. |
| `src/AgentGateEditor.jsx` | Editor for `agent-gate.md`. | Preserves the human-owned file shape while exposing two editable lists. |
| `src/AgentSettingsEditor.jsx` | Editor for `user-settings.md`. | Offers structured and raw editing for agent settings. |

</details>

## Public exports

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Path | Exports from `spec-facts.json` |
| --- | --- |
| `src/App.jsx` | `default` |
| `src/focusPlanOps.js` | `allocateNextId`, `buildCompletedRow`, `completedRowExistsForTask`, `findMalformedRows`, `nextWakeTimeoutMs`, `opAddAndPrioritize`, `opAddTask`, `opAppendToCompleted`, `opApplySnoozeTransitions`, `opBridgeLinks`, `opChangeLinkedId`, `opChangePriority`, `opDeleteTask`, `opLinkToAdoBugDb`, `opMoveBetweenSections`, `opMoveLinesBetweenSections`, `opPromoteToManagerPriority`, `opPromoteTodoToTask`, `opRemoveFromManagerPriority`, `opRemoveTaskFromFocusPlan`, `opRemoveTaskFromFocusPlanResult`, `opRenameTask`, `opSetTaskSnooze`, `opSnoozeTask`, `opUpdateManagerPriorities` |
| `src/boardRow.js` | `WAKE_COLUMN`, `alignRowToHeaders`, `cellByHeader`, `formatRow`, `isTableSeparatorCells`, `normalizeRowCells`, `recoverMisfiledLinkedId`, `rowCells`, `wakeSeamIndex` |
| `src/journalChat.js` | `AGENT_SENTINEL_RE`, `FROM_ME`, `appendJournalMessage`, `fencedLineMask`, `formatChatDay`, `formatCloseOutComment`, `localISODate`, `parseJournalChat`, `trimBlankEnds` |
| `src/journalLoadQueue.js` | `JOURNAL_LOAD_TIMEOUT_MS`, `createLoadQueue`, `enqueueJournalLoad`, `journalLoadQueue`, `waitForInitialJournalLoads` |
| `src/readState/readStateService.js` | `__resetForTests`, `completeInitialSeeding`, `emitJournalOpened`, `getReadStateProvider`, `isUnread`, `markSeen`, `migrateSeenState`, `registerInitialSeedCandidates`, `resolveInitialSeedCandidate`, `setReadStateProvider`, `subscribe`, `track` |
| `src/AgentGateEditor.jsx` | `GateList`, `default` |
| `src/AgentSettingsEditor.jsx` | `default` |

</details>

> [!NOTE]
> **Technical detail: concrete example** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

```js
export const FROM_ME = '<!-- from: me -->'

export function appendJournalMessage(content, text, today = localISODate()) {
  const body = (content || '').replace(/\s+$/, '')
  ...
  if (lastDate !== today) addition = `\n\n## ${today}\n\n${FROM_ME}\n${text}`
  else if (attributed) addition = `\n${text}`
  else addition = `\n\n${FROM_ME}\n${text}`
  return `${body}${addition}\n`
}
```


</details>
The snippet above from `src/journalChat.js` is the journal-writing contract: new user text is appended at the bottom, grouped under a `## YYYY-MM-DD` day heading, and stamped with `<!-- from: me -->` when attribution would otherwise be ambiguous.

## Focus timer (`/focus/`)

Focus is a second page of the same app, reached at `/focus/`, with links back to the Planner and to Docs. It is a Pomodoro-style timer **linked to a task** that records how long the user actually focused on it. It is deliberately a separate page with its own entry point, so it never touches the board's editing flow, and it **does not modify the board or any journal**: the board is only read, to offer the task list (issue #880).

What a person sees and what the system must do:

- **Choose a task by typing.** Suggestions appear only while searching, by task name or ID; selecting one fixes the task for the session, and dismissing the list loses nothing. Tasks come from the board's Today, Tomorrow and Deferred sections; there is no second task list.
- **Three modes with adjustable length.** Focus (25 minutes), short break (5) and long break (15) by default; the duration is an editable whole number of minutes from 1 to 180, and an invalid entry blocks starting.
- **Pause, resume, reset, chime.** Starting needs a task in Focus mode. Pausing keeps the remainder. Resetting a started session asks for confirmation and **records nothing**. Completion plays a short tone and, for a focus session, saves a record.
- **Wall-clock correctness.** A running timer is a deadline, not a counter, so a background tab, a reload or a sleeping device cannot drift it; the countdown survives a reload because its state is stored in the browser per storage scope. An unreadable or incomplete stored countdown is reset with a visible notice and **never** creates a session.
- **Full screen and Pop out.** The same countdown can go full screen or into a browser Picture-in-Picture window where supported. The pop-out and the page share one countdown and one saved session.
- **Report.** **Focus → Report** shows Today, Last 7 days or All time, grouped by task ID and local finish day, with each task expandable to its sessions. Totals are **recomputed from the session files every time**; no second report is stored.

Only completed **focus** sessions are recorded. Breaks and discarded sessions are never logged. Each record is one file written to the active planner source; its format is in [Data-Formats](Data-Formats).

Design decisions:

- **One file per session, never an append to a shared log.** Two devices finishing sessions at the same time cannot conflict, and a partial write damages at most one record. Rejected: a single log file, which would need merging across devices.
- **Totals derived, not stored.** A stored total could disagree with the sessions it summarises, and could not survive a rename or a deleted session file.
- **Duration is focused time, not elapsed time.** The report counts the recorded focused seconds, not elapsed wall time, and shows the latest recorded title is shown for a renamed task.
- **Unreadable sessions are counted, not hidden.** The report loads session files through the bounded journal load queue, reports how many could not be read.

> [!NOTE]
> **Technical detail: Focus modules.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show Focus modules and exports</strong></summary>

| Path | Exports | Role |
| --- | --- | --- |
| `src/focus/focus.js` | `MAX_MINUTES`, `MODES`, `SESSION_DIR`, `SESSION_FILE`, `boardTasks`, `formatTime`, `freshTimer`, `isFocusTask`, `parseStoredTimer`, `remainingMs`, `sessionRecord` | Timer state, stored-state validation, board task extraction and the session record. |
| `src/focus/report.js` | `formatDuration`, `loadSessions`, `summarizeSessions` | Reads session files and groups them by task and local finish day. |
| `src/focus/FocusApp.jsx` | `default` | Boot (storage, board, restore countdown), timer, save, pop-out. |
| `src/focus/FocusReport.jsx` | `default` | The report panel. |
| `src/focus/TaskPicker.jsx` | `default` | Type-ahead task search. |
| `src/focus/TimerViewControls.jsx` | `default` | Full-screen and Picture-in-Picture controls. |
| `src/focus/main.jsx` | — | Page entry, built from the `focus/index.html` entry point alongside the main and Docs pages. |
| `src/pipTimer.js` | `supportsTaskPiP`, `requestTaskPiPWindow`, `createTimerState` and related timer helpers | Picture-in-Picture window support detection and request. |

Constants: sessions are written under `focus/sessions` and the longest duration is 180 minutes. Stored timer state lives in browser storage under `planner-focus-timer:<draftScope>`.

</details>

## Behavioural requirements from tests

The strongest contracts come from `src/focusPlanOps.test.js`, `src/boardWakeMigration.test.js`, `src/raggedRow.test.js`, `src/misfiledLinkedId.test.js`, `src/journalChat.test.js`, `src/journalLoadQueue.test.js`, `src/journalHydrationWiring.test.js`, `src/unreachableJournals.test.js`, and `src/readState/readStateService.test.js`.

- Board rewrites **must migrate legacy snooze comments, never drop them**. `src/boardWakeMigration.test.js` requires preserved wake dates, header-width alignment, idempotent rewrites, safe section moves, and anomaly logging instead of silent loss.
- Reader and writer **must share one row-alignment rule**. `src/raggedRow.test.js` and `src/misfiledLinkedId.test.js` require a trailing field in a short Deferred row to bind to `Linked ID`, not `Wake`, and require a non-date wake value to be recovered into `Linked ID` without inventing a snooze.
- Journal parsing treats fenced code as **quoted text, not control markup**. `src/journalChat.test.js` requires quoted `<!-- from: me -->` and quoted `## 2026-12-25` examples to stay literal, preventing false authorship and fabricated day grouping.
- Journal hydration is **bounded and shareable**. `src/journalLoadQueue.test.js` requires concurrency limits, de-duplication by key/provider, cancellation, timeout, and that initial seeding stays open until queued work drains.
- Read/unread state is **event-driven and source-qualified**. `src/readState/readStateService.test.js` requires journals tracked before initial seeding to count as seen, later-appearing journals to count as unread, `emitJournalOpened()` to clear unread state, and source-qualified IDs to stay independent when switching saved providers.
- Live journals with no board row and no tombstone are an error condition. `src/unreachableJournals.test.js` requires the detector to report reachable-vs-unreachable status without flagging completed or deliberately deleted journals.

## Failure modes

This domain’s recurring failure mode is **two readers of the same markdown disagreeing**: row writers versus row readers, journal appenders versus journal parsers, and UI-local state versus persisted read-state. The code comments name the concrete user-visible outcomes: linked IDs slide into `Wake`, snoozing destroys parent links, quoted examples fabricate approvals, and concurrent journal loads stall the whole board. The mitigation pattern is consistent: put the rule in one small module, make it pure, and import it everywhere that needs the rule.
