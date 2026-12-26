# Domain: planner-shared-core

`planner-shared-core` is the one place where the board's **ordering rule** and its **move rule** are defined. It is a tiny, dependency-free package of pure functions. Anything that has to decide "which task comes first" or "which tasks travel together when a manager priority moves" imports it instead of re-deriving the answer, so the browser board and any other consumer cannot disagree. See [Prioritisation](Prioritisation) for how the same ordering is expressed to the user and consumed by the Overnight Agent, and [Domain-app](Domain-app) for the board that calls it.

## Responsibility

The package answers two questions about a board of tasks that link to one another through `Linked ID`:

1. **Order.** Given the rows of a section, which comes first? The answer is a fixed sort key, applied in this order:
   1. Urgent rows (🔴) float above every non-urgent row.
   2. Within the same urgency, rows are ordered by the rank of the **manager priority** they resolve to. A row resolves to a manager priority by walking its `Linked ID` chain until it reaches a task named in the `## Priorities` list. A row that resolves to none sorts after every row that does.
   3. Rows that resolve to the same manager priority are ordered by their **depth** in that chain, deepest first, so a prerequisite appears before the task that depends on it.
   4. The remaining ties fall back to the Eisenhower icon order: 🔴, 🐸, 🟡, 🔵, 📖, ⚪, ✅.
   5. Anything still tied keeps its original order, because the sort is stable.
2. **Move.** When a manager-priority root task is moved between sections, which other tasks move with it, and which links would be left dangling by that move?

## Design decisions and rejected alternatives

| Decision | Rejected alternative | Why |
| --- | --- | --- |
| Manager priority outranks dependency depth, which outranks the icon. | Sort by icon first and treat links as a tie-break. | A task the manager ranked first must not be buried under a higher-icon task from a lower priority. Tests pin that manager order stays ahead of depth and that red urgent rows still float above non-red rows. |
| Snoozed rows are **not** bottom-sorted, and snooze markers on raw rows are ignored. | Push snoozed rows to the end of their section. | Snoozing is carried by the board's own wake mechanics and section moves, so the ordering function does not read it; the same rows always sort the same way regardless of today's date. |
| Chain walks are cycle-guarded and capped at a default depth of 20 nodes. | Unbounded walks. | A hand-edited board can contain a cycle. A cyclic chain must resolve to "no manager priority", never hang, and the order must stay stable. Chains longer than five hops still resolve. |
| Aliases are an explicit, opt-in argument. External links resolve to a manager priority only when an alias map is supplied, and a direct manager priority beats its alias. | Always resolve aliases. | Existing callers must keep their results unchanged. An alias never adds a hop and is never traversed recursively. |
| The move set follows links, never aliases-of-aliases. | Chain aliases transitively. | A root moves exactly the tasks whose chains resolve **to that root**. A root that is not itself a manager priority moves alone. |

## Behaviour required by the tests

- A task that links directly or indirectly to an urgent task is "needed for urgent"; a task with no links, or whose chain has no urgent task, is not. An urgent task that links to a non-urgent one is not. Cycles terminate.
- Sorting keeps each row paired with its raw markdown line, so the caller can write rows back verbatim.
- Moving: the set always starts with the root, preserves root-first order, compares IDs as exact strings, deduplicates without reordering, and excludes chains that cannot resolve within the default depth cap.
- Broken links: only links **into** the move set **from** tasks left behind are reported; links inside the move set and unrelated links are not; entries keep input order; names default to empty text; a direct hit wins over an alias hit; an alias hit also reports the resolved target; null inputs give an empty result; frozen inputs are accepted and not mutated.
- Every export of the sorting module remains available unchanged at the package root.

## Public interface

> [!NOTE]
> **Technical detail: exports and module roles.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show modules and exports</strong></summary>

| Path | Exports | Role |
| --- | --- | --- |
| `packages/planner-shared-core/src/taskSort.js` | `extractTaskId`, `getChainDepthToManagerPriority`, `isNeededForUrgentTask`, `parseManagerPriorities`, `resolveManagerPriority`, `sortTasksByPriority` | The sort key and the chain walkers it uses. |
| `packages/planner-shared-core/src/taskMove.js` | `computeBrokenLinks`, `computeMoveSet` | Which tasks move with a root, and which links the move would break. |
| `packages/planner-shared-core/src/index.js` | `computeBrokenLinks`, `computeMoveSet` | Package entry; the sorting exports are re-exposed here as well. |

Shapes:

```text
parseManagerPriorities(lines)  -> { "<priority name>": 1-based rank }   // from "1. Name" lines
resolveManagerPriority(taskId, linkedIdMap, managerPriorities, aliasMapOrMaxDepth = {}, maxDepth = 20)
                               -> { id, order } | null
sortTasksByPriority(rows, rawLines, headers, linkedIdMap, managerPriorities, aliasMap = {})
                               -> { sortedRows, sortedRawLines }
computeMoveSet(rootId, priorities, links, activeIds, aliases = {})  -> Set of ids, root first
computeBrokenLinks(movingIds, links, nameLookup = {}, aliases = {})
                               -> [{ fromId, fromName, toId, resolvedToId? }]
```

The priority column is found as the header containing 🎯. The fourth argument of the resolvers is either a numeric depth limit or an alias map.

</details>

## Failure modes

- A board whose priority list is empty resolves nothing: every row sorts by icon alone.
- A row whose ID cell holds no number yields no task ID, so it resolves no manager priority and sorts after rows that do.
- A cycle in `Linked ID` yields "no manager priority" for every row on the cycle; the rows keep their relative order.

The package has two test files, `packages/planner-shared-core/src/taskSort.test.js` and `packages/planner-shared-core/src/taskMove.test.js`. Open work to add an explicit opt-in alias capability (#672) and to gate flag profiles with packed-package compatibility and rollback checks (#673) is tracked in [Roadmap](Roadmap).
