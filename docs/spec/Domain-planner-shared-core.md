# Domain: planner-shared-core

`planner-shared-core` is the small, dependency-free package that holds the two ordering and grouping rules the planner must apply identically wherever it runs: **how a board section is sorted**, and **which tasks move together (and which links break) when a manager-priority task is moved**. It is pure computation over plain objects — no file access, no UI, no clock — so the browser board and any other consumer get the same answer from the same inputs. See [Architecture](Architecture) for where the board lives and [Prioritisation](Prioritisation) for the separate, richer ordering the Overnight Agent applies to the same board.

## Why a separate package

The sort order is the user's visible statement of "what matters first". If the board UI and another surface each reimplemented it, the same board would list tasks in different orders depending on who drew it. The rule therefore lives in one package with no dependencies, so it can be imported by anything without dragging the UI along. The alternative — keeping the comparator inside the board component — was rejected because it makes the rule unreachable to non-UI code and untestable without rendering.

## The board sort rule

Rows in a section are ordered by a four-step key, each step breaking ties left by the previous one:

1. **Urgent first.** A row whose priority cell carries the red icon (🔴) sorts above every non-red row.
2. **Manager priority.** Each task resolves to a manager priority by following its `Linked ID` parent chain until it reaches a task named in the manager-priority list (the numbered `## Priorities` list, read in order: the first entry ranks 1). A lower rank sorts first; a task that reaches no manager priority sorts after all that do.
3. **Chain depth, deepest first.** Among tasks under the same manager priority, the one farther from the manager-priority task sorts first, so prerequisites come before the work that depends on them. A task that does not reach any manager priority ranks below all that do.
4. **Eisenhower icon.** Remaining ties fall back to the icon order: 🔴, 🐸, 🟡, 🔵, 📖, ⚪, ✅.

Snoozed rows are not pushed to the bottom of their section, and snooze markers in raw rows are ignored by the sort. Cycles in links never crash the sort: a chain that revisits a task resolves to "no manager priority", and ties that remain keep their original order (the sort is stable). Chains longer than five hops still resolve; the traversal is capped at twenty nodes by default, and a caller may pass a different numeric cap.

Aliases exist so a task that is an external or alias link can inherit the rank of the task it mirrors. A direct manager priority wins over its alias, an alias resolves at the same depth as the task it stands for (no extra hop), and aliases are never followed recursively. Without an alias map, external links do not resolve.

## The move-set rule

When a manager-priority task moves between sections, everything that inherits its priority moves with it, and the user is warned about links that would be cut.

- **Move set.** The moving task plus every active task whose resolved manager priority is that task, root first, each exactly once, in the order the active list supplies. A root that is not itself a manager priority moves alone. A task that merely links to a moving task through an alias does not chain — links are followed, aliases are not stacked.
- **Broken links.** A link is reported as broken when its source stays behind and its target moves. A link wholly inside the moving set, or unrelated to it, is not reported. Where the target is an alias of a moving task, the report includes both the raw and resolved target. Entries keep link order, missing names default to empty, and a direct hit takes precedence over an alias hit. `null` inputs yield no broken links.

## Principal modules

> [!NOTE]
> **Technical detail: module paths and exports.** Optional implementation detail; the sections above state the behaviour.

<details>
<summary><strong>Show modules and exports</strong></summary>

| Path | Exports | Role |
| --- | --- | --- |
| `packages/planner-shared-core/src/taskSort.js` | `extractTaskId`, `getChainDepthToManagerPriority`, `isNeededForUrgentTask`, `parseManagerPriorities`, `resolveManagerPriority`, `sortTasksByPriority` | Comparator, chain resolution and the "needed for an urgent task" predicate. |
| `packages/planner-shared-core/src/taskMove.js` | `computeBrokenLinks`, `computeMoveSet` | Move set and broken-link reports; imports `resolveManagerPriority` from `taskSort.js`. |
| `packages/planner-shared-core/src/index.js` | `computeBrokenLinks`, `computeMoveSet` | Package entry; the sort exports remain reachable at the package root unchanged. |

</details>

> [!NOTE]
> **Technical detail: call shapes.** Optional implementation detail.

<details>
<summary><strong>Show the inputs each function expects</strong></summary>

```text
parseManagerPriorities(lines)          lines of "1. <task id or name>" → { "<entry>": rank }   (rank counts from 1)
resolveManagerPriority(id, links, priorities, aliases|maxDepth, maxDepth=20)
                                       → { id, order } | null
getChainDepthToManagerPriority(...)    same arguments → hops to the manager-priority task | null
isNeededForUrgentTask(id, links, priorityByTask, maxDepth=20)
                                       → true if any task above it (via Linked ID) is 🔴; a 🔴 task whose parents are not urgent → false
sortTasksByPriority(rows, rawLines, headers, links, priorities, aliases={})
                                       → { sortedRows, sortedRawLines }  (raw lines stay paired with their rows)
computeMoveSet(rootId, priorities, links, activeIds, aliases={})   → Set of ids
computeBrokenLinks(movingIds, links, names={}, aliases={})         → [{ fromId, fromName, toId, resolvedToId? }]
```

`links` maps a task id to its `Linked ID` parent id. The priority column is the header containing 🎯; a missing cell counts as ⚪.

</details>

## Behavioural requirements

These come from the package's tests and are the acceptance suite for a rebuild.

| Area | Requirement |
| --- | --- |
| Sorting | Dependency chains order prerequisite-first within one manager priority. |
| Sorting | Manager-priority order beats dependency depth. |
| Sorting | Red urgent rows float above non-red rows. |
| Sorting | When manager priority and depth match, the Eisenhower icon decides. |
| Sorting | Snoozed rows are not bottom-sorted; snooze markers in raw rows are ignored. |
| Sorting | Cyclic links do not crash; a stable order remains for ties. |
| Sorting | Chains longer than five hops still resolve to a manager priority. |
| Aliases | An external link resolves at its existing depth, no extra hop; without an alias map it does not resolve; cycles are guarded and aliases are not traversed recursively. |
| Aliases | Numeric fourth-argument depth limits are honoured and a fifth argument is ignored; the default cap is twenty nodes for both call forms. |
| Aliases | A direct manager priority is preferred to its alias, and aliases work at depth zero. |
| Urgency | A task is "needed for an urgent task" when it links, directly or indirectly, to a 🔴 task; not when nothing in its chain is urgent, when it is itself urgent but links to a non-urgent task, or when it has no links. Cycles terminate. |
| Move set | Root-first order is preserved, with omitted, undefined or empty aliases. |
| Move set | Empty and undefined roots are handled; a root absent from the active ids stays in the set. |
| Move set | IDs compare as exact strings, deduplicated, input order preserved. |
| Move set | Chains unresolved at the default depth cap are excluded; links are followed, aliases are not chained. |
| Broken links | B1 reports only incoming links from tasks left behind; B2 omits links within the move set; B3 omits unrelated links; B4 accepts frozen arrays and preserves exact ids and inputs; B5 reports raw and resolved targets only for alias hits. |

## Failure modes

The functions do not throw on malformed relationships; they degrade. A cycle or a missing parent yields "no manager priority", so the task sorts after ranked tasks rather than being dropped. A row with no readable id is given no manager rank and falls through to the icon order. The known gap is that this rule orders only the board; the Overnight Agent's worklist uses a larger key (section, `Work Priority`, row order) described in [Prioritisation](Prioritisation), so the two orders can legitimately differ.
