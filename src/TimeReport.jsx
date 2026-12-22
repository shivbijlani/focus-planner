import { useCallback, useEffect, useState } from 'react'
import './TimeReport.css'
import { loadTimeLog } from './timeLog.js'
import {
  REPORT_RANGES,
  buildReport,
  formatBucketLabel,
  formatDuration,
  plural,
  rangeBounds,
  summaryLines,
} from './timeReport.js'

const TIME_REPORT_RANGE_KEY = 'fp-time-report-range'

const TASK_ROWS_COLLAPSED = 12

function barLabel(bucket, unit, count) {
  const d = new Date(bucket.start)
  if (unit === 'month') return d.toLocaleDateString(undefined, { month: 'short', year: '2-digit' })
  if (unit === 'week') return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  if (count <= 7) return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' })
  return String(d.getDate())
}

function shownLabelStep(count, unit) {
  if (unit === 'day' && count <= 7) return 1
  return Math.max(1, Math.ceil(count / 10))
}

function Chart({ report }) {
  const { buckets, unit } = report
  const tallest = Math.max(...buckets.map((b) => b.focusMs + b.breakMs), 1)
  const step = shownLabelStep(buckets.length, unit)
  const per = unit === 'day' ? 'day' : unit
  return (
    <figure className="time-report-chart">
      <figcaption className="time-report-chart-title">
        <span>Time per {per}</span>
        <span className="time-report-legend">
          <span className="time-report-legend-item"><span className="time-report-swatch is-focus" aria-hidden="true" />Focus</span>
          <span className="time-report-legend-item"><span className="time-report-swatch is-break" aria-hidden="true" />Break</span>
        </span>
      </figcaption>
      <div className="time-report-plot">
        <span className="time-report-scale" aria-hidden="true">{formatDuration(tallest)}</span>
        <ol className="time-report-bars" style={{ '--bar-count': buckets.length }}>
          {buckets.map((bucket, i) => {
            const label = formatBucketLabel(bucket.start, unit)
            const summary = bucket.focusMs + bucket.breakMs === 0
              ? 'no timer time'
              : `${formatDuration(bucket.focusMs)} focus, ${formatDuration(bucket.breakMs)} break`
            return (
              <li key={bucket.start} className="time-report-bar" title={`${label}: ${summary}`}>
                <span className="time-report-bar-track" aria-hidden="true">
                  {bucket.focusMs + bucket.breakMs > 0 && (
                    <span
                      className="time-report-bar-stack"
                      style={{ height: `${Math.max(1.5, ((bucket.focusMs + bucket.breakMs) / tallest) * 100)}%` }}
                    >
                      <span className="time-report-bar-fill is-break" style={{ flexGrow: bucket.breakMs }} />
                      <span className="time-report-bar-fill is-focus" style={{ flexGrow: bucket.focusMs }} />
                    </span>
                  )}
                </span>
                <span className="sr-only">{label}: {summary}</span>
                <span className="time-report-bar-label" aria-hidden="true">
                  {i % step === 0 ? barLabel(bucket, unit, buckets.length) : ''}
                </span>
              </li>
            )
          })}
        </ol>
      </div>
    </figure>
  )
}

function TaskTable({ report }) {
  const [showAll, setShowAll] = useState(false)
  const { tasks, totals } = report
  const rows = showAll ? tasks : tasks.slice(0, TASK_ROWS_COLLAPSED)
  const topMs = tasks[0]?.focusMs || 1
  return (
    <div className="time-report-tasks">
      <table>
        <caption>Focus time by task</caption>
        <thead>
          <tr>
            <th scope="col">Task</th>
            <th scope="col" className="is-num">Sessions</th>
            <th scope="col" className="is-num">Focus time</th>
            <th scope="col" className="time-report-share-col">Share</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((task) => (
            <tr key={task.key}>
              <th scope="row">
                {task.priority && <span className="time-report-priority" aria-hidden="true">{task.priority}</span>}
                <span className="time-report-task-title">{task.title || '(untitled task)'}</span>
                {task.taskId && <span className="time-report-task-id">#{task.taskId}</span>}
              </th>
              <td className="is-num">{task.sessions}</td>
              <td className="is-num">{formatDuration(task.focusMs)}</td>
              <td className="time-report-share-col">
                <span className="time-report-share-bar" aria-hidden="true">
                  <span style={{ width: `${(task.focusMs / topMs) * 100}%` }} />
                </span>
                <span className="time-report-share-pct">
                  {totals.focusMs > 0 ? `${Math.round((task.focusMs / totals.focusMs) * 100)}%` : ''}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {tasks.length > TASK_ROWS_COLLAPSED && (
        <button type="button" className="time-report-link" onClick={() => setShowAll((v) => !v)} aria-expanded={showAll}>
          {showAll ? 'Show fewer tasks' : `Show all ${tasks.length} tasks`}
        </button>
      )}
    </div>
  )
}

function rangeCaption(report, rangeId) {
  if (rangeId === 'today' || report.isEmpty) return ''
  const first = new Date(report.from).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: rangeId === 'all' ? 'numeric' : undefined })
  const last = new Date(report.to - 1).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  return `${first} – ${last}`
}

/** Presentational: everything it shows comes from props, so it renders the same in tests. */
export function TimeReportView({ rangeId, onRangeChange, status, report, meta, onRetry }) {
  const summary = status === 'ready' && !report.isEmpty ? summaryLines(report, rangeId) : null
  return (
    <section className="time-report" aria-labelledby="time-report-title" aria-busy={status === 'loading'}>
      <header className="time-report-header">
        <div>
          <h1 id="time-report-title" className="time-report-title">Time report</h1>
          {status === 'ready' && <p className="time-report-range-caption">{rangeCaption(report, rangeId)}</p>}
        </div>
        <div className="time-report-ranges" role="group" aria-label="Date range">
          {REPORT_RANGES.map((range) => (
            <button
              key={range.id}
              type="button"
              className="time-report-range"
              aria-pressed={range.id === rangeId}
              onClick={() => onRangeChange?.(range.id)}
            >{range.label}</button>
          ))}
        </div>
      </header>

      {status === 'loading' && <p className="time-report-note" role="status">Loading your time history…</p>}

      {status === 'error' && (
        <div className="time-report-note is-error" role="alert">
          <p>Couldn’t load your time history.</p>
          <button type="button" className="time-report-link" onClick={onRetry}>Try again</button>
        </div>
      )}

      {status === 'ready' && report.isEmpty && (
        <div className="time-report-note">
          <p className="time-report-empty-title">
            {rangeId === 'all' ? 'No timer time recorded yet.' : 'No timer time in this range.'}
          </p>
          <p>
            Right-click a task, choose <strong>Focus Sticky Note</strong>, turn on <strong>Focus timer</strong> and press
            Start. Each focus or break stretch is recorded when it ends or you pause.
          </p>
          {rangeId !== 'all' && (
            <button type="button" className="time-report-link" onClick={() => onRangeChange?.('all')}>Show all time</button>
          )}
        </div>
      )}

      {summary && (
        <>
          <div className="time-report-summary" aria-live="polite">
            <p className="time-report-headline">{summary.headline}</p>
            <p className="time-report-details">{summary.details}</p>
          </div>
          {report.buckets.length > 1 && <Chart report={report} />}
          <TaskTable report={report} />
        </>
      )}

      {status === 'ready' && (
        <footer className="time-report-footnote">
          {meta.failed > 0 && (
            <p className="time-report-warning" role="alert">
              {plural(meta.failed, 'log file')} could not be read, so totals may be low.
            </p>
          )}
          <p>
            History lives in <code>time-log/</code> as markdown, one file per device per month
            {meta.fileCount > 0 && <> ({plural(meta.fileCount, 'file')} from {plural(meta.deviceCount, 'device')} read)</>}.
            It syncs and backs up with the rest of your planner folder.
            {meta.skipped > 0 && <> {plural(meta.skipped, 'unreadable row')} skipped.</>}
          </p>
        </footer>
      )}
    </section>
  )
}

const EMPTY_META = { deviceCount: 0, fileCount: 0, skipped: 0, failed: 0 }

function savedRange() {
  try {
    const id = window.localStorage.getItem(TIME_REPORT_RANGE_KEY)
    return REPORT_RANGES.some((r) => r.id === id) ? id : '7d'
  } catch {
    return '7d'
  }
}

export default function TimeReport({ storage, beforeLoad }) {
  const [rangeId, setRangeId] = useState(savedRange)
  const [load, setLoad] = useState({ status: 'loading', report: null, meta: EMPTY_META })
  const [reloadToken, setReloadToken] = useState(0)

  const reload = useCallback(() => setReloadToken((n) => n + 1), [])

  useEffect(() => {
    let cancelled = false
    const bounds = rangeBounds(rangeId)
    Promise.resolve(beforeLoad?.())
      .catch(() => {})
      .then(() => loadTimeLog({ storage, from: bounds.from, to: bounds.to }))
      .then((result) => {
        if (cancelled) return
        const { entries, ...meta } = result
        setLoad({ status: 'ready', report: buildReport(entries, bounds), meta })
      })
      .catch((error) => {
        console.warn('Could not load time report', error)
        if (!cancelled) setLoad({ status: 'error', report: null, meta: EMPTY_META })
      })
    return () => { cancelled = true }
  }, [storage, beforeLoad, rangeId, reloadToken])

  // A timer running in a pop-out window logs while this view is open; refresh when coming back to it.
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') reload() }
    window.addEventListener('focus', reload)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', reload)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [reload])

  // History pulled from another device arrives as remote updates to time-log files.
  useEffect(() => {
    if (!storage.onLocalChange) return undefined
    let timer = null
    const unsubscribe = storage.onLocalChange((path) => {
      if (!String(path).startsWith('time-log/')) return
      clearTimeout(timer)
      timer = setTimeout(reload, 400)
    })
    return () => {
      clearTimeout(timer)
      if (typeof unsubscribe === 'function') unsubscribe()
    }
  }, [storage, reload])

  const changeRange = (id) => {
    try { window.localStorage.setItem(TIME_REPORT_RANGE_KEY, id) } catch { /* the choice just won't persist */ }
    setLoad({ status: 'loading', report: null, meta: EMPTY_META })
    setRangeId(id)
  }

  return (
    <TimeReportView
      rangeId={rangeId}
      onRangeChange={changeRange}
      status={load.status}
      report={load.report}
      meta={load.meta}
      onRetry={() => { setLoad({ status: 'loading', report: null, meta: EMPTY_META }); reload() }}
    />
  )
}
