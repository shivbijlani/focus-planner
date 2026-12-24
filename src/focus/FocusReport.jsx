import { memo, useEffect, useRef, useState } from 'react'
import * as storage from '../storage/storage.js'
import { SESSION_DIR } from './focus.js'
import { formatDuration, loadSessions, summarizeSessions } from './report.js'

const periods = [[1, 'Today'], [7, 'Last 7 days'], [0, 'All time']]
const finishTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const sessionCount = count => `${count} ${count === 1 ? 'session' : 'sessions'}`

function ReportBody({ savedId }) {
  const [days, setDays] = useState(1)
  const [data, setData] = useState(null)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    loadSessions(storage.getActiveProvider(), controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result)
    }).catch(error => {
      if (!controller.signal.aborted) setData({ error: error?.message || String(error) })
    })
    return () => controller.abort()
  }, [savedId, retry])

  if (!data) return <p role="status">Loading sessions…</p>
  const retryButton = <button type="button" onClick={() => { setData(null); setRetry(n => n + 1) }}>Retry</button>
  if (data.error) return <p className="focus-error" role="alert">Could not load sessions: {data.error} {retryButton}</p>

  const report = summarizeSessions(data.sessions, days)
  return <>
    <div className="focus-modes" role="group" aria-label="Report period">
      {periods.map(([value, label]) => <button key={value} type="button" aria-pressed={days === value}
        onClick={() => setDays(value)}>{label}</button>)}
    </div>
    {data.unread > 0 && <p role="alert" className="focus-error">
      Could not read {data.unread} session {data.unread === 1 ? 'file' : 'files'}. Totals may be incomplete. {retryButton}
    </p>}
    {report.count ? <>
      <p className="focus-report-total" aria-live="polite">
        <strong>{formatDuration(report.seconds)}</strong> across {sessionCount(report.count)}
      </p>
      <h3>Time by task</h3>
      {report.tasks.map(({ task, seconds, sessions }) => <details key={task.id}>
        <summary>
          <span>#{task.id} · {task.title}<small>{sessionCount(sessions.length)}</small></span>
          <strong>{formatDuration(seconds)}</strong>
        </summary>
        <ul>
          {sessions.map(session => <li key={session.id}>
            <time dateTime={session.endedAt}>{finishTime.format(new Date(session.endedAt))}</time>
            <span>{formatDuration(session.durationSeconds)}</span>
          </li>)}
        </ul>
      </details>)}
    </> : <p className="focus-report-empty" role="status">
      {data.unread ? 'No readable sessions in this period.' : 'No focus sessions completed in this period.'}
    </p>}
    <p className="focus-hint">Sessions count on the day they finish, in your local time. Pauses, breaks and discarded sessions don’t count.</p>
    <p className="focus-hint">Saved in {storage.folderName() || 'your planner folder'} · <code>{SESSION_DIR}/</code></p>
  </>
}

export default memo(function FocusReport({ savedId }) {
  const dialog = useRef(null)
  const [open, setOpen] = useState(false)
  return <>
    <button className="focus-report-button" type="button" aria-haspopup="dialog"
      onClick={() => { setOpen(true); dialog.current.showModal() }}>
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 17V9m6 8V3m6 14v-5" /></svg>
      Report
    </button>
    <dialog className="focus-report" ref={dialog} aria-labelledby="focus-report-title" onClose={() => setOpen(false)}>
      <header>
        <h2 id="focus-report-title">Focus report</h2>
        <button type="button" aria-label="Close report" onClick={() => dialog.current.close()}>Close</button>
      </header>
      {open && <div className="focus-report-body"><ReportBody savedId={savedId} /></div>}
    </dialog>
  </>
})
