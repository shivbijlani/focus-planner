import { createLoadQueue } from '../journalLoadQueue.js'
import { addDaysToDateString, getTodayDateString } from '../snooze.js'
import { isFocusTask, MAX_MINUTES, SESSION_DIR, SESSION_FILE } from './focus.js'

async function readSession(provider, name, signal) {
  signal?.throwIfAborted()
  const record = JSON.parse(await provider.read(`${SESSION_DIR}/${name}`, { signal }))
  if (record?.version !== 1 || typeof record.id !== 'string' || `${record.id}.json` !== name
    || !isFocusTask(record.task) || !Number.isSafeInteger(record.durationSeconds)
    || record.durationSeconds <= 0 || record.durationSeconds > MAX_MINUTES * 60
    || typeof record.startedAt !== 'string' || typeof record.endedAt !== 'string'
    || !(Date.parse(record.startedAt) <= Date.parse(record.endedAt))) {
    throw new Error(`Invalid focus session: ${name}`)
  }
  return record
}

export async function loadSessions(provider, signal) {
  if (typeof provider?.listDir !== 'function') throw new Error('This planner source cannot list focus sessions.')
  const files = await provider.listDir(SESSION_DIR)
  signal?.throwIfAborted()
  const names = [...new Set(files ?? [])].filter(name => SESSION_FILE.test(name))
  const queue = createLoadQueue()
  const results = await Promise.allSettled(names.map((name, i) =>
    queue.enqueue(name, i, () => readSession(provider, name, signal))))
  signal?.throwIfAborted()
  const sessions = results.filter(result => result.status === 'fulfilled').map(result => result.value)
  return { sessions, unread: results.length - sessions.length }
}

export function summarizeSessions(sessions, days, today = getTodayDateString()) {
  const since = days ? addDaysToDateString(today, 1 - days) : null
  const tasks = new Map()
  let count = 0
  let seconds = 0
  // Newest first so a renamed task uses its most recently recorded title.
  for (const session of [...sessions].sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt))) {
    const day = getTodayDateString(new Date(session.endedAt))
    if (day > today || (since && day < since)) continue
    const { task, durationSeconds } = session
    if (!tasks.has(task.id)) tasks.set(task.id, { task, seconds: 0, sessions: [] })
    const group = tasks.get(task.id)
    group.sessions.push(session)
    group.seconds += durationSeconds
    seconds += durationSeconds
    count++
  }
  return { seconds, count, tasks: [...tasks.values()].sort((a, b) => b.seconds - a.seconds) }
}

export function formatDuration(seconds) {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  const rest = seconds % 60
  return [hours && `${hours}h`, minutes && `${minutes}m`, rest && `${rest}s`].filter(Boolean).join(' ') || '0m'
}
