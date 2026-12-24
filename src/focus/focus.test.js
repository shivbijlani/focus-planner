import { describe, expect, it } from 'vitest'
import { boardTasks, formatTime, remainingMs, sessionRecord } from './focus.js'
import { loadSessions, summarizeSessions } from './report.js'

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

  describe('focus report', () => {
    const session = sessionRecord({
      id: 'one', startedAt: '2026-03-01T10:00:00.000Z', deadline: Date.parse('2026-03-01T10:30:00Z'),
      durationMs: 25 * 60_000, task: { id: '4', title: 'Planning', section: 'Today' },
    })

    it('counts each session once, flags unreadable files and ignores unrelated paths', async () => {
      const provider = {
        listDir: async () => ['one.json', 'one.json', 'copy.json', 'bad.json', 'invalid.json', 'unreadable.json', '../plan.json', 'one.json.sync.json'],
        async read(path) {
          if (path === 'focus/sessions/unreadable.json') throw new Error('Offline')
          if (path === 'focus/sessions/bad.json') return '{'
          if (path === 'focus/sessions/invalid.json') return JSON.stringify({ ...session, id: 'invalid', durationSeconds: -1 })
          return JSON.stringify(session)
        },
      }
      await expect(loadSessions(provider)).resolves.toEqual({ sessions: [session], unread: 4 })
    })

    it('distinguishes a new folder from a failed listing', async () => {
      await expect(loadSessions({ listDir: async () => null })).resolves.toEqual({ sessions: [], unread: 0 })
      await expect(loadSessions({ async listDir() { throw new Error('Disconnected') } })).rejects.toThrow('Disconnected')
    })

    it('totals focused seconds by ID, not elapsed time, using the latest task name and local finish day', () => {
      const end = (day, hour) => new Date(2026, 2, day, hour).toISOString()
      const sessions = [
        { ...session, endedAt: end(2, 23) },
        { ...session, endedAt: end(3, 0) },
        { ...session, task: { id: '4', title: 'Plan launch' }, endedAt: end(9, 9) },
        { ...session, task: { id: '8', title: 'Planning' }, endedAt: end(9, 8), durationSeconds: 600 },
      ]
      const report = summarizeSessions(sessions, 7, '2026-03-09')
      expect(report).toMatchObject({ seconds: 3600, count: 3, tasks: [
        { task: { id: '4', title: 'Plan launch' }, seconds: 3000 },
        { task: { id: '8' }, seconds: 600 },
      ] })
      expect(report.tasks[0].sessions.map(s => s.endedAt)).toEqual([end(9, 9), end(3, 0)])
      expect(summarizeSessions(sessions, 1, '2026-03-09').seconds).toBe(2100)
      expect(summarizeSessions(sessions, 0, '2026-03-09').seconds).toBe(5100)
    })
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
