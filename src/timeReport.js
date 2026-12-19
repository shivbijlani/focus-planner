// Turns time-log entries into the numbers the Time report shows. Pure: no storage, no DOM.

// Not a file path: the report is a view the app routes to like a file. No file can have this name.
export const TIME_REPORT_VIEW = '@time-report'

export const REPORT_RANGES = [
  { id: 'today', label: 'Today', days: 1 },
  { id: '7d', label: '7 days', days: 7 },
  { id: '30d', label: '30 days', days: 30 },
  { id: '90d', label: '90 days', days: 90 },
  { id: 'all', label: 'All time', days: Infinity },
]

const MAX_DAILY_BUCKET_DAYS = 31
const MAX_WEEKLY_BUCKET_DAYS = 400

// Calendar math goes through Date's local constructor so days are 23 or 25 hours long across a
// daylight-saving change instead of drifting by an hour.
export function startOfDay(ms) {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

export function addDays(ms, days) {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime()
}

function startOfWeek(ms) {
  const d = new Date(startOfDay(ms))
  return addDays(ms, -((d.getDay() + 6) % 7))
}

function startOfMonth(ms) {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime()
}

function bucketer(unit) {
  if (unit === 'month') {
    return {
      start: startOfMonth,
      next: (ms) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() },
    }
  }
  if (unit === 'week') return { start: startOfWeek, next: (ms) => addDays(ms, 7) }
  return { start: startOfDay, next: (ms) => addDays(ms, 1) }
}

// [from, to) in ms. `from` is -Infinity for all time.
export function rangeBounds(rangeId, now = Date.now()) {
  const range = REPORT_RANGES.find((r) => r.id === rangeId) ?? REPORT_RANGES[1]
  const from = Number.isFinite(range.days) ? addDays(now, 1 - range.days) : -Infinity
  return { from, to: addDays(now, 1) }
}

// An entry is a continuous stretch; split it at local midnight so each day gets only its share.
function dayPieces(entry, from, to) {
  const end = entry.startedAt + entry.seconds * 1000
  const pieces = []
  let cursor = Math.max(entry.startedAt, from)
  const limit = Math.min(end, to)
  while (cursor < limit) {
    const dayStart = startOfDay(cursor)
    const stop = Math.min(limit, addDays(dayStart, 1))
    pieces.push({ dayStart, ms: stop - cursor })
    cursor = stop
  }
  return pieces
}

const isBreak = (phase) => phase === 'break' || phase === 'longBreak'
const taskKey = (entry) => entry.taskId || `title:${entry.title}`

export function buildReport(entries, { from, to }) {
  const inRange = entries.filter((e) => e.startedAt + e.seconds * 1000 > from && e.startedAt < to)
  if (inRange.length === 0) {
    return { from, to, unit: 'day', buckets: [], totals: emptyTotals(), tasks: [], busiestDay: null, isEmpty: true }
  }

  const rangeStart = Number.isFinite(from) ? startOfDay(from) : startOfDay(Math.min(...inRange.map((e) => e.startedAt)))
  const spanDays = Math.round((startOfDay(to - 1) - rangeStart) / 86400000) + 1
  const unit = spanDays <= MAX_DAILY_BUCKET_DAYS ? 'day' : spanDays <= MAX_WEEKLY_BUCKET_DAYS ? 'week' : 'month'

  const perDay = new Map()
  const tasks = new Map()
  const totals = emptyTotals()

  for (const entry of inRange) {
    const focus = entry.phase === 'focus'
    let task = null
    if (focus) {
      const key = taskKey(entry)
      task = tasks.get(key) ?? { key, taskId: entry.taskId, title: entry.title, priority: entry.priority, focusMs: 0, sessions: 0, lastAt: 0 }
      if (entry.startedAt >= task.lastAt) {
        task.title = entry.title || task.title
        task.priority = entry.priority
        task.lastAt = entry.startedAt
      }
      if (entry.outcome === 'completed' && entry.startedAt >= from) {
        task.sessions += 1
        totals.sessions += 1
      }
      tasks.set(key, task)
    }

    for (const { dayStart, ms } of dayPieces(entry, from, to)) {
      const day = perDay.get(dayStart) ?? { focusMs: 0, breakMs: 0 }
      if (focus) {
        day.focusMs += ms
        totals.focusMs += ms
        task.focusMs += ms
      } else if (isBreak(entry.phase)) {
        day.breakMs += ms
        totals.breakMs += ms
      }
      perDay.set(dayStart, day)
    }
  }

  let busiestDay = null
  for (const [start, day] of perDay) {
    if (day.focusMs > 0) totals.activeDays += 1
    if (day.focusMs > 0 && (!busiestDay || day.focusMs > busiestDay.focusMs)) busiestDay = { start, focusMs: day.focusMs }
  }

  const { start, next } = bucketer(unit)
  const byBucket = new Map()
  for (const [dayStart, day] of perDay) {
    const key = start(dayStart)
    const bucket = byBucket.get(key) ?? { focusMs: 0, breakMs: 0 }
    bucket.focusMs += day.focusMs
    bucket.breakMs += day.breakMs
    byBucket.set(key, bucket)
  }
  const buckets = []
  for (let cursor = start(rangeStart); cursor < to; cursor = next(cursor)) {
    buckets.push({ start: cursor, ...(byBucket.get(cursor) ?? { focusMs: 0, breakMs: 0 }) })
  }

  const taskList = [...tasks.values()].filter((t) => t.focusMs > 0).sort((a, b) => b.focusMs - a.focusMs || b.lastAt - a.lastAt)
  totals.taskCount = taskList.length

  return { from: rangeStart, to, unit, buckets, totals, tasks: taskList, busiestDay, isEmpty: false }
}

function emptyTotals() {
  return { focusMs: 0, breakMs: 0, sessions: 0, activeDays: 0, taskCount: 0 }
}

export function formatDuration(ms) {
  if (ms <= 0) return '0m'
  if (ms < 60000) return '<1m'
  const minutes = Math.round(ms / 60000)
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours === 0) return `${rest}m`
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`
}

export function formatBucketLabel(start, unit) {
  const d = new Date(start)
  if (unit === 'month') return d.toLocaleDateString(undefined, { month: 'short', year: 'numeric' })
  if (unit === 'week') return `Week of ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
}

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

// The two lines above the chart: what happened, then the supporting numbers.
export function summaryLines(report, rangeId) {
  const { totals, busiestDay } = report
  const when = rangeId === 'today' ? ' today' : ''
  const days = rangeId === 'today' ? '' : ` across ${plural(totals.activeDays, 'day')}`
  const headline = `Focused ${formatDuration(totals.focusMs)}${when}${days} on ${plural(totals.taskCount, 'task')}.`
  const details = [`${plural(totals.sessions, 'session')} finished`, `${formatDuration(totals.breakMs)} in breaks`]
  if (busiestDay && totals.activeDays > 1) {
    const day = new Date(busiestDay.start).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
    details.push(`busiest day ${day} (${formatDuration(busiestDay.focusMs)})`)
  }
  return { headline, details: details.join(' · ') }
}
