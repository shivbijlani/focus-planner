import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { TimeReportView } from './TimeReport.jsx'
import { buildReport, rangeBounds, summaryLines } from './timeReport.js'

const now = new Date(2026, 11, 16, 15).getTime()
const at = (day, h = 9) => new Date(2026, 11, day, h).getTime()
const entry = (startedAt, minutes, extra = {}) => ({
  startedAt,
  seconds: minutes * 60,
  phase: 'focus',
  outcome: 'completed',
  taskId: '70',
  title: 'Write spec',
  priority: '🟡',
  ...extra,
})

const meta = { deviceCount: 2, fileCount: 3, skipped: 0, failed: 0 }
const render = (props) => renderToStaticMarkup(
  <TimeReportView rangeId="7d" status="ready" meta={meta} {...props} />,
)

describe('Time report view', () => {
  const entries = [
    entry(at(15), 25),
    entry(at(16), 50, { taskId: '71', title: 'Plan <b>launch</b>' }),
    entry(at(16, 11), 5, { phase: 'break' }),
  ]
  const report = buildReport(entries, rangeBounds('7d', now))

  it('summarizes the range in a sentence', () => {
    expect(summaryLines(report, '7d')).toEqual({
      headline: 'Focused 1h 15m across 2 days on 2 tasks.',
      details: expect.stringMatching(/^2 sessions finished · 5m in breaks · busiest day .+ \(50m\)$/),
    })
    expect(summaryLines(buildReport([entries[1]], rangeBounds('today', now)), 'today').headline)
      .toBe('Focused 50m today on 1 task.')
  })

  it('shows the chart, tasks, range buttons and where the history lives', () => {
    const html = render({ report })
    expect(html).toContain('Focused 1h 15m across 2 days on 2 tasks.')
    expect(html.match(/class="time-report-bar"/g)).toHaveLength(7)
    expect(html).toContain('Focus time by task')
    expect(html).toContain('aria-pressed="true">7 days</button>')
    expect(html).toContain('aria-pressed="false">Today</button>')
    expect(html).toContain('<code>time-log/</code>')
    expect(html).toContain('3 files from 2 devices read')
  })

  it('escapes task titles', () => {
    const html = render({ report })
    expect(html).not.toContain('<b>launch</b>')
    expect(html).toContain('Plan &lt;b&gt;launch&lt;/b&gt;')
  })

  it('gives every chart bar a text equivalent', () => {
    expect(render({ report })).toContain('class="sr-only">')
  })

  it('explains how to start when nothing is recorded and offers all time', () => {
    const html = render({ report: buildReport([], rangeBounds('7d', now)) })
    expect(html).toContain('No timer time in this range.')
    expect(html).toContain('Focus Sticky Note')
    expect(html).toContain('Show all time')
  })

  it('warns when log files could not be read', () => {
    expect(render({ report, meta: { ...meta, failed: 1, skipped: 2 } }))
      .toMatch(/1 log file could not be read.*2 unreadable rows skipped/s)
  })

  it('reports loading and failure states', () => {
    expect(render({ status: 'loading', report: null })).toContain('Loading your time history')
    expect(render({ status: 'error', report: null })).toContain('Try again')
  })

  it('collapses a long task list behind a toggle', () => {
    const many = Array.from({ length: 15 }, (_, i) => entry(at(16, 1 + i), 10, { taskId: String(i), title: `Task ${i}` }))
    const html = render({ report: buildReport(many, rangeBounds('7d', now)) })
    expect(html).toContain('Show all 15 tasks')
    expect(html.match(/class="time-report-task-title"/g)).toHaveLength(12)
  })
})
