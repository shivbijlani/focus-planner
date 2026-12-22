import { describe, expect, it } from 'vitest'
import { filterPlannerTree, hideDocsFolder, hideAgentMetadataFolder } from './fileTreeFilter.js'

const file = path => ({ path, name: path.split('/').at(-1), type: 'file' })
const directory = (path, children) => ({ path, name: path.split('/').at(-1), type: 'directory', children })
const journal = directory('journal', [
  file('journal/task-17.md'),
  file('journal/task-17-report.md'),
  file('journal/task-17-report.bak-old.md'),
  file('journal/task-23.md'),
  file('journal/task-42.md'),
  file('journal/task-42-briefing.md'),
  file('journal/README.md'),
])
const sampleTree = [
  directory('Career', [file('Career/planner.md')]),
  directory('docs', []),
  directory('agent-metadata', []),
  file('AGENTS.md'),
  file('agent-gate.md'),
  file('focus-plan.md'),
  file('planner-board.md'),
  file('planner-rave-2.md'),
  file('planner-rave.md'),
  file('planner-shiv-devbox.md'),
  file('planner-completed.md'),
  journal,
  file('planner.md'),
]

describe('filterPlannerTree', () => {
  it('lists active task documents first and groups the rest under Completed journals', () => {
    const active = new Set(['17', '23'])
    const visible = filterPlannerTree(sampleTree, active)
    expect(visible.map(item => item.path)).toEqual(['planner.md', 'journal', 'planner-completed.md'])
    expect(visible[1].children.map(item => item.path)).toEqual([
      'journal/task-17.md', 'journal/task-17-report.md', 'journal/task-23.md', 'journal/.completed-journals',
    ])
    expect(visible[1].children.at(-1)).toMatchObject({ name: 'Completed journals', type: 'directory' })
    expect(visible[1].children.at(-1).children.map(item => item.path)).toEqual([
      'journal/task-42.md', 'journal/task-42-briefing.md',
    ])
  })

  it('keeps past journals reachable when no task is active and omits an empty journal folder', () => {
    const visible = filterPlannerTree(sampleTree, new Set(['9']))
    expect(visible.map(item => item.path)).toEqual(['planner.md', 'journal', 'planner-completed.md'])
    expect(visible[1].children.map(item => item.path)).toEqual(['journal/.completed-journals'])
    expect(filterPlannerTree([file('planner.md'), directory('journal', [file('journal/README.md')])], new Set()))
      .toEqual([file('planner.md')])
    expect(filterPlannerTree(undefined, new Set())).toEqual([])
  })
})

describe('special folders', () => {
  const tree = [
    directory('docs', []),
    directory('agent-metadata', []),
    directory('journal', [
      directory('journal/docs', []),
      directory('journal/agent-metadata', []),
    ]),
    file('planner.md'),
  ]

  it('hides only the top-level Docs and agent metadata directories in the technical tree', () => {
    expect(hideDocsFolder(tree)).toEqual(tree.slice(1))
    expect(hideAgentMetadataFolder(tree)).toEqual([tree[0], ...tree.slice(2)])
    expect(hideDocsFolder(undefined)).toBeUndefined()
    expect(hideAgentMetadataFolder(undefined)).toBeUndefined()
  })
})
