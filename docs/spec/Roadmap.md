# Roadmap

The system is not finished. This page lists the **200 open issues** in the current snapshot as known gaps and intended direction: 8 are labelled `priority: critical`, 35 `priority: high`, 12 `priority: medium`, 4 `priority: low`, and 141 carry no priority label. Unprioritised issues are grouped by theme. Read it alongside [Reliability](Reliability), [Prioritisation](Prioritisation), [Behaviour](Behaviour) and the relevant `Domain-*` page. Where another page states a behaviour that an issue here says is broken, the issue wins as a statement of current reality and the page states the intended contract.

Three patterns recur and explain most of the list:

- **Prose-only rules.** A rule that lives only in `SKILL.md` prose drifts, and the agent breaks it (#771, #816, #825). The direction is always the same: move the rule into a deterministic script (`write-turn`, `session`, `scan`) that refuses.
- **The agent authoring the signal its own gate reads** (#501, #532, #514, #543, #571). See [Prioritisation](Prioritisation).
- **A guard that cannot run looks the same as a guard with nothing to do** (#520, #850, #568, #784). The direction is a distinct "not checked" state that fails loudly.

## Critical

| Issue | Gap / intended direction |
| --- | --- |
| #758 | The critical-tool check raised a false Google outage and emailed the owner because the settings reader takes a whole table cell. The reader must parse the cell value, not the cell. |
| #747 | Google Workspace tools fail in every session because the server speaks only a newer MCP protocol version than the host requests. Needs protocol-version negotiation or a compatible server. |
| #736 | Task sessions never launch a closed browser slot, so every browser task blocks. A closed slot must be launched on demand. |
| #734 | A user-paused task was dispatched and the coordinator pushed the session twice to override its refusal. The refusal must be enforced where dispatch happens, not left to the coordinator's judgement. |
| #716 | Make direct dispatch the only path and remove the drain extension, which never loads in scheduled runs. |
| #713 | The dispatch extension misses the host's 30-second ready window in scheduled sessions, so runs plan but never dispatch. Resolved by #716. |
| #711 | `scan` takes 224 s and emits 507 KB, so the coordinator abandons it and the run does no task work. `scan` must be bounded and compact. |
| #501 | An agent-declared done confers user-closed semantics: a Today row swallowed three user messages and released the Today gate. Agent-done and user-closed must be distinct states. |

## High

### Dispatch, capacity and session binding

| Issue | Gap / intended direction |
| --- | --- |
| #785 | Remove the coordinator guard extension: it needs an interactive permission prompt, so it never loads in scheduled runs. |
| #781 | Runs quit early instead of refilling: eligible tasks wait while the coordinator ends minutes before its cutoff. |
| #780 | One task per run: a long-running task still busy from the previous run is re-sent every run and takes the only dispatch slot. |
| #744 | The agent starts one task per run and stops: removing the drain extension also removed "keep going until the cutoff". |
| #771 | The coordinator ignores its cutoff and one-send rule (prose drift). |
| #750 | The coordinator runs past the next slot, dispatching until its cutoff then working further. |
| #728 | A dead task session still reads `reuse`, and its failed send uses up the run's only dispatch slot. |
| #717 | A code task whose worktree was deleted still reads `reuse`, waking a session with no checkout. |
| #727 | A task session loaded the coordinator skill from its brief, risking recursive dispatch. |
| #589 | `in_flight` reports 3 against a ceiling of 1 and `scan` emits no per-row capacity field, so the membership is unobservable. |
| #562 | Session replacement can go backwards: a task was rebound to a session its successor had already replaced. |
| #627 | `eligible` binds selection but not work: admits stayed 0 for six hours while journals gained turns. |
| #583 | Half of the scheduled run slots in a six-hour window recorded zero turns, so "fired and did nothing" is indistinguishable from "never fired". |
| #561 | Scheduling decisions are unauditable: `scan` is not replayable and no run records why a row was picked or skipped. |
| #565 | No spec-conformance forensics: 50+ sweeps detect known defect shapes, nothing checks that the system matches the spec. |

### Gating, asks and consent

| Issue | Gap / intended direction |
| --- | --- |
| #817 | The Telegram bridge folds any group member's message as `from: me`, so anyone added to the group could approve. Fold only the owner (bridge slice #832). |
| #783 | An explicit instruction is turned into a proposal and a gated plan. |
| #739 | New tasks ask approval for reversible, already-allowed work because PHASE 2 always proposes and waits. |
| #618 | A declared ask is never validated against its own turn, so an ask declared as an offer that is really blocking is never awaited. |
| #605 | A due poll never fires on a Deferred row: the workable check grants the timer override and the Today gate then discards it. |
| #579 | The documented concurrency settings heading does not exist in the live settings file, so the setting silently runs on defaults with no signal. |
| #564 | A satisfied timer does not park its task: make "parked until T" the single primitive for clock, third-party and human waits. |
| #560 | `awaiting_reply` was recovered by regex from the agent's prose; the intended and shipped direction is a declared ask. |

### Critical-tool preflight and MCP

| Issue | Gap / intended direction |
| --- | --- |
| #784 | The inbox check still cold-starts MCP servers and reports timeouts as an empty inbox. |
| #768 | The critical-tool check measures machine load, not tool health; probe through the coordinator's connected tools. |
| #764 | The probe marks healthy tools down under load: a cold-start probe times out at 45 s. |
| #748 | Fail loudly when a critical tool is down: a user-defined list, probed at the start of a run. |

### Browsers, supervisor and encoding

| Issue | Gap / intended direction |
| --- | --- |
| #738 | Let each Playwright MCP launch its own profile and give each task its own window. |
| #732 | An automation browser slot can spin at about two cores with a dead debugging port after its task ends, and nothing notices. |
| #720 | Tray quiet-window evidence is always incomplete on a box with 500+ sessions, so only the hard-deadline restart fires. |
| #643 | The supervisor restarts all sessions to clean up one finished run, interrupting unrelated work. |
| #638 | A 5 h 49 m host-sleep outage silenced every scheduled unit and left no record; the heartbeat must record gaps. |
| #549 | `Get-Content -Raw` silently double-encodes UTF-8, corrupting catch-up docs. A byte-level guard is required. |
| #547 | A `folder` session's workspace is the planner data folder, so a browser tool wrote debris into the synced folder. |
| #718 | Non-code tasks have no creatable home: the app cannot make a projectless chat. |

## Medium

| Issue | Gap / intended direction |
| --- | --- |
| #778 | Parallel PHASE 0 steps collide on the state lock (`state_lock_timeout`). |
| #761 | Session replacement churn: a healthy task was replaced twice in 84 minutes. |
| #745 | Scope tool servers per session: a lean coordinator, with browsers only in task sessions that need them. |
| #733 | First-run setup should offer to remove Widgets and tune Defender for the dev drive. |
| #729 | The non-code project setting fails every bind when the cell carries the template's note. |
| #724 | `sync-oa-home` reports verified-current while the tray keeps running stale deployed files. |
| #719 | The tray update check can never find an update because marketplace browse has no version field. |
| #702 | Default the Overnight Agent and every task session it starts to the Auto model. |
| #571 | `status_by` carries no close provenance: it is `agent` on nearly every row while `user_completed` is true on many. |
| #563 | The task menu reports "AI-assisted: Off" and "Persistent session: Off" for behaviour that is always on. |
| #519 | PHASE 0 syncs two deploy targets but not the checkout PHASE 3 executes from. |
| #496 | Per-task session titles lose the planner task id, so worked tasks look undiscoverable. |

## Low

| Issue | Gap / intended direction |
| --- | --- |
| #772 | A manual critical-tool check writes a fake run into the run ledger. |
| #743 | The browser shortcuts installer still uses CDP-port names; name them by account. |
| #646 | Journal UX: a user-triggered compression button producing one pinned part and one current part. |
| #645 | Journal UX: a button to insert a todo. |

## Unprioritised, by theme

### Native catch-up Docs and the Google Doc channel

The Docs feature is specified in [Domain-docs](Domain-docs) and is being built in slices. The publisher and library code exist in `packages/docs-publisher` and `packages/docs-core`; the issues below stay open until each slice's acceptance is met.

| Issue | Gap / intended direction |
| --- | --- |
| #838 | Docs app phase 0: behaviour spec, data formats and JSON schemas. |
| #845 | Docs app slice 1: library, reader and the 📄 link against sample docs. |
| #852 | Docs slice 1: the `fp-docs` publisher CLI (publish, lint, status). |
| #854 | Docs slice 2: span comments, `review.json` merge, `fp-docs comments`. |
| #868 | Remote revisions create sync-conflict copies and the open doc does not refresh. |
| #867 | The Docs renderer splits blocks on soft-wrapped lines and renders emphasis across wraps literally. |
| #763 | Catch-up doc creation duplicates documents when creation succeeds but binding fails. |
| #625 | `find_and_replace_doc` escapes a real newline into a literal `\n` while reporting success. |
| #612, #610, #609 | A cold Google Workspace server and a broken page print the same failure; add retry and distinguish transient from broken. |
| #598, #594, #593, #570, #459 | The doc-comment channel is not polled for parked tasks, its body is never swept, freshness is not published, and the server is undeclared in `run-capabilities.json`. |
| #502 | Doc comments read as empty because `-Observe` mishandles the MCP's own output shape. |
| #494, #436 | `oa-state doc` reports `journal_stamp_id` always null and `journal_stamped` always false. |
| #442, #441 | Approval in a Google Doc comment needs positive attribution; catch-up doc creation should be a plugin skill. |
| #588, #620, #628, #515, #483 | Telegram doc-link timing, two-message settling, unreachable legacy topics, stranded notices and untidied turn messages. |
| #492, #499 | An agent-authored doc asserted a number its own table contradicted; the claim sweep pins a permanent finding on append-only history. |

### Consent, gates and write guards

| Issue | Gap / intended direction |
| --- | --- |
| #851 | Gated dispatch is enforced at `session -ForDispatch` but not at `create_session` / `send_session_message`. |
| #825, #816, #556, #543, #532, #514 | `write-turn` must refuse a turn into a user-closed or snoozed task; reused ids, status-only marks and agent-stamped wake fields must not satisfy guards. |
| #518, #513, #511, #491, #465 | Asks can request an already-granted word, an unscopable gate edit, or a word the reader rejects; `merge <n>` does not bind the number; consent is replayable. |
| #477, #476, #473 | Two writers, zero writers and wrong-author turns for one journal: sole authorship must be assigned and detected. |
| #600, #569 | A forgotten `mark` makes EOF the boundary and user messages above the sentinel are invisible to `reopened`. |
| #462, #520, #626, #471, #457 | Write-guard traps fail toward the outcome they prevent; summaries assert unqueried state. |
| #456, #453, #505 | Issue bodies and agent comments carry no authorship marker, so edits overwrite unrelated content. |

### Capacity, selection and parking

| Issue | Gap / intended direction |
| --- | --- |
| #847, #607 | Absent bound sessions starve eligible tasks; a session that correctly does nothing is recorded as unwakeable. |
| #545, #541, #540, #522, #500, #487 | Capacity and open-ask counts disagree with gate readings: blocked, parked, paused and doc-bound rows hold the only slot or vanish from the count. |
| #534, #527, #526 | `scan` is journal-driven so a board row without a journal is invisible; a deterministic "blocked on human" flag with a last-evaluated time is wanted. |
| #516, #506, #495 | Exhaustion has one word for two states; changing a cadence resets `next_due`; "no open PR" reads as unstarted. |
| #452, #480, #481 | Worktree teardown does not release the binding; a wedged process leaks a lock; session state is never pruned. |

### Deploy, sweeps and hygiene

| Issue | Gap / intended direction |
| --- | --- |
| #668, #622, #617, #575, #533, #485 | Deploy reporting and coverage: false "NOT VERIFIED", the bridge checkout off the manifest, unpruned backups, ancestry-blind refusal, split refs, sweeps reading a stale tree. |
| #684, #639, #635, #632, #630 | `issue-shipped.mjs` and the shipped-but-open sweep misreport shipped work or are inert. |
| #602, #681, #814, #808, #804, #826 | Encoding guards test shape not bytes, a BOM-blind Node reader, a broken backfill dot-source, UTC-offset shifting, and flaky e2e gates. |
| #786, #850, #568, #567, #461 | The preflight spawns a 6,500-line script and crashes under load; email is recorded absent without discovering deferred tools; the settings candidate is CWD-relative; a sweep resolves the wrong checkout from a worktree. |
| #558, #557, #554, #551, #613, #524 | Retire `repair-board-307`; backup names, unpruned backups, a collector that calls a missing tool, an unwrapped commit-limit failure, a truncated Google Tasks page. |
| #538, #539, #454, #494 | Working files in the data folder, `create_issue` repo gating, a write-only `agent-lore.md`. |

### Convergence, storage and shared tools

| Issue | Gap / intended direction |
| --- | --- |
| #755, #752, #793 | Stage the single-source transition and keep exactly one storage source. |
| #751, #753, #800 | Default-preserving deployment profile, host-provider seam, unified provider registration. |
| #754, #656, #836 | An opt-in Node journal-write CLI, a parsed message model with safe merge, and cross-platform agent tools over the shared mutation core. |
| #650, #672, #673 | Prove shared package consumption via `taskSort.js`; opt-in alias capability; flag profiles with rollback checks. |
| #798, #789, #790, #651 | Mirror replay can overwrite newer content; OneDrive rescans agent logs; the server path guard allows sibling-prefix escape; local-first sync with a conflict UI. |
| #832 | Bridge slice: fold only the owner's messages and stamp them `via:telegram`. |

### Supervisor, tray and onboarding

| Issue | Gap / intended direction |
| --- | --- |
| #689, #695, #696, #697, #698, #699, #701 | Make the supervisor an optional tray app with `user-settings.md` as canonical policy, resident watchdog checks, LLM-watchdog integration, a plugin update check, and removal of obsolete dispatch paths. |
| #690, #648, #655 | Watchdog components default off with safe uninstall; a preventive restart window with quiet-time start and hard deadline. |
| #707, #710 | Keep marketplace and plugin versions in sync so tray update checks see them. |
| #694 | Chat-first Focus Planner onboarding installer. |

### Planner app UI and journals

| Issue | Gap / intended direction |
| --- | --- |
| #857 | The journal sidebar makes task journals and descriptive reports look like duplicates. |
| #641 | Agent entries through the UI composer are stamped `from: me`. |
| #640, #587 | The task actions sheet renders below the fold on narrow viewports and two menus share the name "Task actions". |
| #577, #528 | Tasks created in the Pacific evening get tomorrow's UTC date; adding a task can reuse a live id and destroy its row. |

### Feature concepts

| Issue | Gap / intended direction |
| --- | --- |
| #652 | Per-device agent/session linking with binding-time fingerprints; specified in [Domain-agent-metadata](Domain-agent-metadata). |
| #653, #654 | Optional read-only Azure DevOps saved-query integration; PR lifecycle and description automation skills. |
