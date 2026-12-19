// Time history for the focus timer. Each device appends to its own file per month
// (time-log/2026-12.<device>.md) so folder sync, which is last-writer-wins per file, can never
// overwrite another device's history. Reports read every device's files and merge them.

export const TIME_LOG_DIR = 'time-log'
export const DEVICE_ID_KEY = 'fp-device-id'
export const PENDING_KEY = 'fp-time-log-pending'

const FILE_PATH = /^time-log\/(\d{4}-\d{2})\.([0-9a-f]{8})\.md$/
const PHASES = new Set(['focus', 'break', 'longBreak'])
const OUTCOMES = new Set(['completed', 'stopped'])
const COLUMNS = ['Start (UTC)', 'Secs', 'Phase', 'Ended', 'Task', 'Title', '🎯']
const MAX_TITLE_LENGTH = 200
const READ_CONCURRENCY = 4

const pad = (n) => String(n).padStart(2, '0')

export function monthKeyOf(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`
}

export function timeLogPath(month, deviceId) {
  return `${TIME_LOG_DIR}/${month}.${deviceId}.md`
}

export function getDeviceId(localStorage) {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY)
    if (/^[0-9a-f]{8}$/.test(existing || '')) return existing
    const bytes = new Uint8Array(4)
    globalThis.crypto.getRandomValues(bytes)
    const id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    localStorage.setItem(DEVICE_ID_KEY, id)
    return id
  } catch {
    return Array.from({ length: 8 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  }
}

function cleanText(value, max) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max)
}

// Turns a finished stretch of timer time into a log entry. The title and priority are copied so
// reports still read correctly after the task is renamed, completed or its ID is reused.
export function entryFromSegment(segment, task) {
  const startedAt = Math.floor(segment.startedAt / 1000) * 1000
  return {
    startedAt,
    seconds: Math.max(1, Math.round((segment.endedAt - startedAt) / 1000)),
    phase: segment.phase,
    outcome: segment.outcome,
    taskId: cleanText(task?.id, 40).replace(/\s+/g, ''),
    title: cleanText(task?.title, MAX_TITLE_LENGTH),
    priority: cleanText(task?.priority, 8),
  }
}

function entryKey(entry) {
  return `${entry.startedAt}|${entry.phase}|${entry.taskId}`
}

// Entries with the same start, phase and task are the same stretch seen twice (a retried write,
// or a file synced back). Keep the longest reading.
export function mergeEntries(...lists) {
  const byKey = new Map()
  for (const list of lists) {
    for (const entry of list) {
      const key = entryKey(entry)
      const existing = byKey.get(key)
      if (!existing || entry.seconds > existing.seconds) byKey.set(key, entry)
    }
  }
  return [...byKey.values()].sort((a, b) => a.startedAt - b.startedAt || a.phase.localeCompare(b.phase))
}

const escapeCell = (value) => String(value).replace(/\\/g, '\\\\').replace(/\|/g, '\\|')

function splitRow(line) {
  const cells = []
  let current = ''
  const text = line.trim().replace(/^\|/, '')
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\\' && (text[i + 1] === '|' || text[i + 1] === '\\')) {
      current += text[i + 1]
      i += 1
    } else if (ch === '|') {
      cells.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim() !== '') cells.push(current.trim())
  return cells
}

function toIso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

export function formatTimeLog(entries, { month, deviceId }) {
  const rows = mergeEntries(entries).map((e) => `| ${[
    toIso(e.startedAt),
    e.seconds,
    e.phase,
    e.outcome,
    escapeCell(e.taskId),
    escapeCell(e.title),
    escapeCell(e.priority),
  ].join(' | ')} |`)

  return [
    `# Time log ${month} (device ${deviceId})`,
    '',
    '<!-- fp-time-log@1',
    'Written by the Focus Planner focus timer. One row per stretch of timer time, UTC.',
    'Secs = seconds the timer ran. Ended = completed (phase ran out) or stopped (paused, reset or skipped).',
    'Each device keeps its own file so syncing never overwrites another device.',
    'This device rewrites the file when it logs more time this month, keeping every row that still parses.',
    '-->',
    '',
    `| ${COLUMNS.join(' | ')} |`,
    `|${COLUMNS.map(() => '---').join('|')}|`,
    ...rows,
    '',
  ].join('\n')
}

// Columns are matched by header name so later versions can add columns without breaking this
// reader. Rows that don't parse are counted, not fatal.
export function parseTimeLog(text) {
  const entries = []
  let skipped = 0
  let columns = null

  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue
    const cells = splitRow(line)
    if (!columns) {
      if (cells.includes('Start (UTC)')) columns = Object.fromEntries(cells.map((name, i) => [name, i]))
      continue
    }
    if (cells.every((cell) => /^:?-{1,}:?$/.test(cell))) continue

    const startedAt = Date.parse(cells[columns['Start (UTC)']] ?? '')
    const seconds = Number(cells[columns.Secs])
    const phase = cells[columns.Phase]
    const outcome = cells[columns.Ended]
    if (
      !Number.isFinite(startedAt)
      || !Number.isInteger(seconds) || seconds < 1
      || !PHASES.has(phase)
      || !OUTCOMES.has(outcome)
    ) {
      skipped += 1
      continue
    }
    entries.push({
      startedAt,
      seconds,
      phase,
      outcome,
      taskId: cells[columns.Task] ?? '',
      title: cells[columns.Title] ?? '',
      priority: cells[columns['🎯']] ?? '',
    })
  }
  return { entries, skipped }
}

// The Local Folder provider throws NotFoundError for a file (or folder) that doesn't exist yet where
// the others return ''. Any other failure must still stop the write so a good file isn't replaced.
async function readOrEmpty(storage, path) {
  try {
    return await storage.read(path)
  } catch (error) {
    if (error?.name === 'NotFoundError') return ''
    throw error
  }
}

function readPending(localStorage) {
  try {
    const parsed = JSON.parse(localStorage.getItem(PENDING_KEY) || '[]')
    return Array.isArray(parsed) ? parsed.filter((e) => e && Number.isFinite(e.startedAt) && PHASES.has(e.phase)) : []
  } catch {
    return []
  }
}

function writePending(localStorage, entries) {
  try {
    if (entries.length === 0) localStorage.removeItem(PENDING_KEY)
    else localStorage.setItem(PENDING_KEY, JSON.stringify(entries))
  } catch {
    // Storage full or unavailable: the entry still goes to the file on this flush attempt.
  }
}

// Entries are queued in localStorage before they touch the synced folder, so a closed tab, a
// failed write or a reload cannot lose them; the next flush retries. Flushes run one at a time
// (and across tabs of this device) because each one reads, merges and rewrites a whole month file.
export function createTimeLogRecorder({ storage, deviceId, localStorage, locks = globalThis.navigator?.locks }) {
  let chain = Promise.resolve()

  async function flushNow() {
    const pending = readPending(localStorage)
    if (pending.length === 0) return true

    const byMonth = new Map()
    for (const entry of pending) {
      const month = monthKeyOf(entry.startedAt)
      byMonth.set(month, [...(byMonth.get(month) ?? []), entry])
    }

    const written = new Set()
    let ok = true
    for (const [month, monthEntries] of byMonth) {
      const path = timeLogPath(month, deviceId)
      try {
        const existing = parseTimeLog(await readOrEmpty(storage, path)).entries
        await storage.write(path, formatTimeLog(mergeEntries(existing, monthEntries), { month, deviceId }))
        for (const entry of monthEntries) written.add(entryKey(entry))
      } catch (error) {
        ok = false
        console.warn('Could not save time log', error)
      }
    }

    writePending(localStorage, readPending(localStorage).filter((entry) => !written.has(entryKey(entry))))
    return ok
  }

  function flushPending() {
    const run = () => (locks?.request ? locks.request('fp-time-log', flushNow) : flushNow())
    const next = chain.then(run, run)
    chain = next.catch(() => {})
    return next
  }

  function record(segments, task) {
    if (!segments?.length) return Promise.resolve(true)
    const queued = readPending(localStorage)
    writePending(localStorage, [...queued, ...segments.map((segment) => entryFromSegment(segment, task))])
    return flushPending()
  }

  return { record, flushPending }
}

function findLogFiles(tree) {
  const dir = (tree ?? []).find((node) => node.type === 'directory' && node.name === TIME_LOG_DIR)
  return (dir?.children ?? [])
    .filter((node) => node.type === 'file')
    .map((node) => {
      const match = FILE_PATH.exec(node.path)
      return match ? { path: node.path, month: match[1], deviceId: match[2] } : null
    })
    .filter(Boolean)
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next
      next += 1
      results[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return results
}

// Reads every device's files for the months touching [from, to] (ms) and merges them. A file
// that can't be read is reported rather than hiding the rest of the history. Entries are filed
// by the month they started in, so the month before `from` can hold a stretch that runs into it.
export async function loadTimeLog({ storage, from = -Infinity, to = Infinity }) {
  const fromMonth = Number.isFinite(from) ? monthKeyOf(from - 24 * 60 * 60 * 1000) : ''
  const toMonth = Number.isFinite(to) ? monthKeyOf(to) : '9999-99'
  const files = findLogFiles(await storage.getFiles()).filter(
    (file) => file.month >= fromMonth && file.month <= toMonth,
  )

  let skipped = 0
  let failed = 0
  const lists = await mapLimit(files, READ_CONCURRENCY, async (file) => {
    try {
      const parsed = parseTimeLog(await storage.read(file.path))
      skipped += parsed.skipped
      return parsed.entries
    } catch {
      failed += 1
      return []
    }
  })

  return {
    entries: mergeEntries(...lists),
    deviceCount: new Set(files.map((file) => file.deviceId)).size,
    fileCount: files.length,
    skipped,
    failed,
  }
}
