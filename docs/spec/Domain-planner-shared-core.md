# Domain: planner-shared-core

`planner-shared-core` is the one place where the board's **ordering rule** and its **move rule** are defined. Every surface that orders tasks or relocates a task together with its dependants imports these functions instead of reimplementing them, so the board, the sync-aware tools and the agent cannot disagree about which task comes first. It has no dependencies, no I/O and no state: every function is pure.

## Why a shared package

The planner is read and written by several programs (the board UI, the agent tools, the overnight agent's `scan`). Priority is the one rule on which they must agree exactly: if the board shows task A above task B and the agent works B first, the user's stated priority has been silently overridden. The rejected alternative is each surface carrying its own copy of the sort; copies drift, and the drift is invisible because each copy looks right in isolation. The direction in #650 is to prove consumption of the package from a second consumer, and #672 and #673 add an explicit opt-in alias capability and flag profiles with rollback checks before any behaviour change ships; both keep the existing exports unchanged.

## Responsibility

- **Ordering** of a section's rows by the full sort key described in [Prioritisation](Prioritisation).
- **Resolution** of a task to the manager priority it serves by following its `Linked ID` chain.
- **Move sets**: when a manager-priority root task moves between sections, which other tasks must move with it, and which remaining links would break.

## The sort key, in order

1. **Urgent first.** A row whose urgency icon is 🔴 sorts ahead of every non-🔴 row.
2. **Manager-priority rank.** Each task resolves, by following links up to a depth cap of 20 nodes, to an entry of the numbered `## Priorities` list; the lower the list position, the earlier the row. Rows that resolve to nothing sort after all rows that resolve.
3. **Chain depth, deeper first.** Among rows of the same rank, the row further from the priority root (a prerequisite) sorts before the row nearer to it, so prerequisites precede the work that needs them. A row with no chain ranks below any row with one.
4. **Urgency icon order:** 🔴, 🐸, 🟡, 🔵, 📖, ⚪, ✅.
5. **Stability.** Ties keep input order. Raw source lines travel paired with their parsed rows so reordering never separates a row from its markdown.

A direct manager priority takes precedence over an alias of it. Cycles never crash the sort and never loop: a visited-set stops the walk and the row simply resolves to nothing. Snooze markers are ignored by the sort; snoozed rows are not pushed to the bottom here (snoozing acts elsewhere; see [Prioritisation](Prioritisation)).

## Move rules

When a priority root moves, `computeMoveSet` returns the root plus every active task whose resolution lands on that root. It compares exact string ids, preserves root-first order, deduplicates, ignores a root that is not itself a manager priority (only the root moves), and excludes chains that exceed the depth cap. `computeBrokenLinks` reports links from tasks *left behind* into the moving set (and alias hits, with both the raw and the resolved target), and omits links inside the set or unrelated to it, so the UI can warn before a move strands a dependant.

## Principal modules

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Path | Exports | Role |
| --- | --- | --- |
| `packages/planner-shared-core/src/taskSort.js` | `extractTaskId`, `getChainDepthToManagerPriority`, `isNeededForUrgentTask`, `parseManagerPriorities`, `resolveManagerPriority`, `sortTasksByPriority` | The ordering rule and link-chain resolution. |
| `packages/planner-shared-core/src/taskMove.js` | `computeBrokenLinks`, `computeMoveSet` | The move rule, built on `resolveManagerPriority`. |
| `packages/planner-shared-core/src/index.js` | `computeBrokenLinks`, `computeMoveSet` | Package entry for the move functions. |

</details>

> [!NOTE]
> **Technical detail: function contracts.** Optional signatures and input shapes.

<details>
<summary><strong>Show the function contracts</strong></summary>

```
parseManagerPriorities(lines)                  -> { "<priority name>": order }   // order counts numbered lines "N. name" from 1
resolveManagerPriority(taskId, linkedIdMap, managerPriorities, aliasMapOrMaxDepth = {}, maxDepth = 20)
                                               -> { id, order } | null
getChainDepthToManagerPriority(...same...)     -> hops to the priority, or null
isNeededForUrgentTask(taskId, linkedIdMap, taskPriorityLookup, maxDepth = 20)
                                               -> true if any task up the chain from taskId's link target has 🔴
sortTasksByPriority(rows, rawLines, headers, linkedIdMap, managerPriorities, aliasMap = {})
                                               -> { sortedRows, sortedRawLines }
computeMoveSet(rootId, priorities, links, activeIds, aliases = {})        -> Set of ids
computeBrokenLinks(movingIds, links, nameLookup = {}, aliases = {})       -> [{ fromId, fromName, toId, resolvedToId? }]
```

The fourth argument of the resolvers is either a numeric depth limit or an alias map; a numeric value is the depth limit and aliases are then empty. The urgency column is the header containing 🎯.

</details>

## Behavioural requirements

From `taskSort.test.js` and `taskMove.test.js`:

- Dependency chains order prerequisite-first within the same manager priority; manager priority order stays ahead of dependency depth; red urgent rows still float above non-red rows; Eisenhower icon is the last tiebreak.
- Chains longer than five hops still resolve (the cap is 20); the 20-node cap applies to both calling forms; cycles do not crash and leave a stable order.
- An external link resolves at its existing depth with no extra hop; external links resolve only when aliases are supplied; aliases are never traversed recursively.
- Snoozed rows are not bottom-sorted, and snooze markers in raw rows are ignored.
- `isNeededForUrgentTask` is true for direct and indirect links to an urgent task, false when nothing in the chain is urgent, false when only the current task is urgent, false for unlinked tasks, and terminates on cycles.
- Move sets preserve root-first order and exact-string ids, and keep an unresolved chain out of the set. Broken-link reporting returns only incoming links from tasks left behind, never links inside the move set, tolerates frozen arrays and null inputs, and keeps every pre-existing sorting export unchanged at the package root.

## Failure modes

- **Silent divergence** if a consumer keeps a private copy of the sort: nothing detects it. The package exists to make that impossible; no consumer may reimplement it.
- **Unresolvable chain** (cycle, dangling link, depth cap): the row sorts as unranked, never throws.
- **Positional-argument drift**: the resolvers accept either a depth number or an alias map in one position, a legacy-shaped overload; #672 is the open work to replace it with an explicit opt-in capability. A rebuild should expose aliases as an explicit option.
