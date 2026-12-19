import { describe, expect, it } from 'vitest'
import { addDays, buildReport, formatDuration, rangeBounds } from './timeReport.js'

const at = (day, h = 9, m = 0) => new Date(2026, 11, day, h, m).getTime()
const now = at(16, 15)

function entry(startedAt, minutes, extra = {}) {
  return {
    startedAt,
    seconds: minutes * 60,
    phase: 'focus',
    outcome: 'completed',
    taskId: '70',
    title: 'Write spec',
    priority: '🟡',
    ...extra,
  }
}

describe('rangeBounds', () => {
  it('covers whole local days ending tomorrow at midnight', () => {
    expect(rangeBounds('today', now)).toEqual({ from: at(16, 0), to: at(17, 0) })
    expect(rangeBounds('7d', now)).toEqual({ from: at(10, 0), to: at(17, 0) })
    expect(rangeBounds('all', now).from).toBe(-Infinity)
  })
})

describe('buildReport', () => {
  const bounds = rangeBounds('7d', now)

  it('reports an empty range', () => {
    const report = buildReport([], bounds)
    expect(report.isEmpty).toBe(true)
    expect(report.buckets).toEqual([])
  })

  it('totals focus and break time and counts only completed focus sessions', () => {
    const report = buildReport([
      entry(at(16, 9), 25),
      entry(at(16, 9, 25), 5, { phase: 'break' }),
      entry(at(16, 10), 10, { outcome: 'stopped' }),
      entry(at(16, 11), 15, { phase: 'longBreak' }),
    ], bounds)
    expect(report.totals).toMatchObject({ sessions: 1, activeDays: 1, taskCount: 1 })
    expect(report.totals.focusMs).toBe(35 * 60000)
    expect(report.totals.breakMs).toBe(20 * 60000)
  })

  it('fills every day of the range, including days with no activity', () => {
    const report = buildReport([entry(at(12), 25), entry(at(16), 50)], bounds)
    expect(report.unit).toBe('day')
    expect(report.buckets).toHaveLength(7)
    expect(report.buckets.map((b) => b.focusMs / 60000)).toEqual([0, 0, 25, 0, 0, 0, 50])
    expect(report.busiestDay).toEqual({ start: at(16, 0), focusMs: 50 * 60000 })
    expect(report.totals.activeDays).toBe(2)
  })

  it('splits a stretch that crosses midnight between the two days', () => {
    const report = buildReport([entry(at(15, 23, 50), 30)], bounds)
    const [day15, day16] = report.buckets.slice(-2)
    expect(day15.focusMs).toBe(10 * 60000)
    expect(day16.focusMs).toBe(20 * 60000)
    expect(report.totals.sessions).toBe(1)
  })

  it('clips stretches that start before the range', () => {
    const report = buildReport([entry(at(9, 23, 50), 30)], bounds)
    expect(report.totals.focusMs).toBe(20 * 60000)
  })

  it('ranks tasks by focus time and uses the newest title and priority', () => {
    const report = buildReport([
      entry(at(14), 25, { taskId: '1', title: 'Old name', priority: '⚪' }),
      entry(at(15), 25, { taskId: '1', title: 'New name', priority: '🔴' }),
      entry(at(15, 12), 60, { taskId: '2', title: 'Big one' }),
      entry(at(16), 5, { taskId: '', title: 'No id' }),
    ], bounds)
    expect(report.tasks.map((t) => [t.title, t.priority, t.focusMs / 60000, t.sessions])).toEqual([
      ['Big one', '🟡', 60, 1],
      ['New name', '🔴', 50, 2],
      ['No id', '🟡', 5, 1],
    ])
    expect(report.totals.taskCount).toBe(3)
  })

  it('groups into weeks past a month and months past a year', () => {
    const fromJan = buildReport([entry(new Date(2026, 0, 5, 9).getTime(), 25)], { from: new Date(2026, 0, 1).getTime(), to: at(17, 0) })
    expect(fromJan.unit).toBe('week')
    expect(fromJan.buckets.every((b) => new Date(b.start).getDay() === 1)).toBe(true)
    expect(fromJan.buckets.reduce((sum, b) => sum + b.focusMs, 0)).toBe(25 * 60000)

    const allTime = buildReport([entry(new Date(2024, 2, 5, 9).getTime(), 25), entry(at(16), 25)], { from: -Infinity, to: at(17, 0) })
    expect(allTime.unit).toBe('month')
    expect(allTime.buckets[0].start).toBe(new Date(2024, 2, 1).getTime())
    expect(allTime.totals.focusMs).toBe(50 * 60000)
  })

  it('keeps one bucket per calendar day across a daylight-saving change', () => {
    const march = { from: new Date(2026, 2, 5).getTime(), to: new Date(2026, 2, 20).getTime() }
    const report = buildReport([entry(new Date(2026, 2, 8, 12).getTime(), 25)], march)
    expect(report.buckets).toHaveLength(15)
    expect(report.buckets.every((b, i) => b.start === addDays(march.from, i))).toBe(true)
  })
})

describe('formatDuration', () => {
  it('reads like a person would say it', () => {
    expect([0, 30000, 25 * 60000, 60 * 60000, 125 * 60000].map(formatDuration)).toEqual(['0m', '<1m', '25m', '1h', '2h 5m'])
  })
})
