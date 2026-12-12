# Domain: planner-shared-core

`planner-shared-core` holds the pure decision logic that orders tasks on the board and works out what moves with a task. It is a small package with no file access and no host dependencies, so the public planner app and any other host that shows the same board (the enterprise variant named in the package README) compute the same order from the same rows.

## Responsibility

| Question | Answer owned here |
| --- | --- |
| In what order are rows shown inside a board section? | `sortTasksByPriority` |
| Which manager priority does a task serve, and how far away is it? | `resolveManagerPriority`, `getChainDepthToManagerPriority` |
| Is a task a prerequisite of an urgent task? | `isNeededForUrgentTask` |
| What does a task's numeric ID look like inside a parsed row? | `extractTaskId` |
| Which tasks travel together when a manager-priority root is deferred? | `computeMoveSet` |
| Which links would a move leave pointing at tasks left behind? | `computeBrokenLinks` |

The principal modules are `packages/planner-shared-core/src/taskSort.js` (ordering and priority resolution), `packages/planner-shared-core/src/taskMove.js` (move planning, which depends only on `taskSort.js`) and `packages/planner-shared-core/src/index.js` (the package root re-exports). The planner app keeps its own working copy of the sorter in `src/taskSort.js`, with tests in `src/taskSort.test.js`; the package exists as a pilot to prove that one copy can be consumed from two repositories before bigger modules are extracted (issue #650).

## Why it is a separate, pure package

The alternative — leaving the sort inside the app — means every host re-derives the ordering and the two drift apart; a board that looks different in two hosts is a correctness bug for a tool whose whole value is "the plan says what to do next". The sorter is chosen as the pilot because it is the lowest-risk extraction: no I/O, no formats, only arithmetic on rows. Functions never mutate their inputs and compare IDs as exact strings, so `'030'` and `'30'` are different tasks.

## Required behaviour

The sort key, applied to the rows of one section, is, in order:

1. Red urgent rows (`🔴`) before everything else.
2. Manager-priority rank: the position in the numbered `## Priorities` list of the entry the row resolves to, either directly or by following `Linked ID` parents; rows that reach none sort last.
3. Chain depth: within one manager priority, the row further down the chain sorts **first**, so prerequisites come before the tasks that depend on them; rows that reach no priority sort last.
4. Icon rank: `🔴`, `🐸`, `🟡`, `🔵`, `📖`, `⚪`, `✅`.
5. Ties keep their input order, and each row stays paired with its raw markdown line.

Further rules, each pinned by a test in `taskSort.test.js`:

- A direct manager priority beats an alias of it; an alias resolves at the current node and is not walked as another hop.
- Cycles in `Linked ID` never crash and never loop: a visited node ends the walk with "no priority".
- The walk is capped at 20 nodes by default, and chains longer than five hops still resolve.
- A snoozed row is **not** moved to the bottom of its section by the sort, and snooze markers in raw lines are ignored.
- `isNeededForUrgentTask` is true when any task on the upward chain is `🔴`, false when only the task itself is urgent, and false with no links or on cycles.
- `computeMoveSet` puts the root first, keeps the input order, deduplicates, and includes another active task only when that task resolves to the root as its manager priority. A root that is not a manager priority moves alone. Unresolved chains are excluded at the same depth cap.
- `computeBrokenLinks` reports only incoming links from tasks that stay behind; links inside the move set and unrelated links are omitted. A link to an alias of a moving task is reported with `resolvedToId`; a direct hit takes precedence over an alias hit. Null inputs return nothing.

How this ordering relates to the overnight agent's worklist is described in [Prioritisation](Prioritisation).

> [!NOTE]
> **Technical detail: function signatures.** Optional; the sections above state the behaviour.

<details>
<summary><strong>Show the public functions and their arguments</strong></summary>

```js
parseManagerPriorities(lines)                     // "1. Name" lines -> { Name: 1, ... }
resolveManagerPriority(taskId, linkedIdMap, managerPriorities, aliasMap = {}, maxDepth = 20)
  // -> { id, order } | null
getChainDepthToManagerPriority(taskId, linkedIdMap, managerPriorities, aliasMap = {}, maxDepth = 20)
  // -> number | null
isNeededForUrgentTask(taskId, linkedIdMap, taskPriorityLookup, maxDepth = 20)
extractTaskId(row)                                // row.ID may be a string or { id } -> "505" | null
sortTasksByPriority(rows, rawLines, headers, linkedIdMap, managerPriorities, aliasMap = {})
  // -> { sortedRows, sortedRawLines }
computeMoveSet(rootId, priorities, links, activeIds, aliases = {})   // -> Set<string>, root first
computeBrokenLinks(movingIds, links, nameLookup = {}, aliases = {})
  // -> [{ fromId, fromName, toId, resolvedToId? }]
```

</details>

## Failure modes

| Failure | Behaviour |
| --- | --- |
| Link cycle | The cycle is cut; the row sorts as having no manager priority. |
| Chain deeper than the cap | Treated as unresolved, and excluded from the move set. |
| Missing priorities or links | Treated as empty; rows keep their icon order. |
| Package copy and app copy diverge | Not detected mechanically; the package tests and the app's own sorter tests are the only guard, which is why the pilot is tracked as a distribution experiment rather than a finished extraction. |

See [Domain-app](Domain-app) for where the board consumes the sort and [Architecture](Architecture) for the wider module graph.
