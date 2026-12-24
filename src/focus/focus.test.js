import { describe, expect, it } from 'vitest'
import { boardTasks, formatTime, remainingMs, sessionRecord } from './focus.js'

describe('focus timer helpers', () => {
  it('uses the board reader for active task sections and ignores priorities', () => {
    const board = `## Today
| ID | 🎯 | Task | Priority | Added | Linked ID |
|---|---|---|---|---|---|
| 4,[123](https://example.com) | 🟡 | First task | - | - | |
## Deferred
| ID | 🎯 | Task | Priority | Added | Wake | Linked ID |
|---|---|---|---|---|---|---|
| 5 | 🔵 | Deferred task | - | - | 4 |
## Priorities
| ID | Task |
|---|---|
| 99 | Not a task |
`
    expect(boardTasks(board)).toEqual([
      { id: '4', title: 'First task', section: 'Today' },
      { id: '5', title: 'Deferred task', section: 'Deferred' },
    ])
  })

  it('uses wall clock deadlines and retains the actual completion time', () => {
    const timer = { status: 'running', deadline: 120_000, remainingMs: 60_000, durationMs: 60_000,
      id: 'abc', startedAt: new Date(0).toISOString(), task: { id: '4', title: 'First task' } }
    expect(remainingMs(timer, 90_001)).toBe(29_999)
    expect(formatTime(remainingMs(timer, 90_001))).toBe('00:30')
    expect(remainingMs(timer, 130_000)).toBe(0)
    expect(remainingMs({ ...timer, status: 'paused' }, 130_000)).toBe(60_000)
    expect(sessionRecord(timer)).toMatchObject({ durationSeconds: 60, endedAt: new Date(120_000).toISOString(), task: timer.task })
  })
})
