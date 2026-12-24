import { parseMarkdownTable } from '../boardTable.js'

export const SESSION_DIR = 'focus/sessions'
export const SESSION_FILE = /^[\w-]+\.json$/
export const MAX_MINUTES = 180

export const MODES = {
  focus: { label: 'Focus', minutes: 25 },
  short: { label: 'Short break', minutes: 5 },
  long: { label: 'Long break', minutes: 15 },
}

export function isFocusTask(task) {
  return typeof task?.id === 'string' && /^\d+$/.test(task.id)
    && typeof task.title === 'string' && task.title.trim().length > 0
}

export function boardTasks(content) {
  const sections = String(content || '').split(/^## /m).slice(1)
  return sections.flatMap((section) => {
    const [title, ...lines] = section.split('\n')
    if (!['Today', 'Tomorrow', 'Deferred'].includes(title.trim())) return []
    return parseMarkdownTable(lines).rows
      .map((row) => ({ id: row.ID?.id, title: row.Task, section: title.trim() }))
      .filter(isFocusTask)
  })
}

export function freshTimer(mode = 'focus', task = null, minutes = MODES[mode].minutes) {
  return { mode, task, status: 'idle', remainingMs: minutes * 60_000, durationMs: minutes * 60_000 }
}

export function parseStoredTimer(text) {
  if (text === null) return freshTimer()
  const timer = JSON.parse(text)
  if (typeof timer?.mode !== 'string' || !Object.hasOwn(MODES, timer.mode)
    || !['idle', 'running', 'paused', 'completed'].includes(timer.status)
    || !Number.isInteger(timer.durationMs) || timer.durationMs % 60_000 !== 0
    || timer.durationMs <= 0 || timer.durationMs > MAX_MINUTES * 60_000
    || !Number.isFinite(timer.remainingMs) || timer.remainingMs < 0 || timer.remainingMs > timer.durationMs) {
    throw new Error('Invalid timer state')
  }
  if (timer.status === 'idle') return freshTimer(timer.mode, timer.task, timer.durationMs / 60_000)
  if ((timer.status === 'completed') !== (timer.remainingMs === 0)
    || typeof timer.id !== 'string' || !SESSION_FILE.test(`${timer.id}.json`)
    || (timer.mode === 'focus' && !isFocusTask(timer.task))
    || typeof timer.startedAt !== 'string' || !Number.isFinite(timer.deadline)
    || !(Date.parse(timer.startedAt) <= new Date(timer.deadline).getTime())) {
    throw new Error('Incomplete session data')
  }
  return timer
}

export function remainingMs(timer, now = Date.now()) {
  return timer.status === 'running'
    ? Math.max(0, timer.deadline - now)
    : Math.max(0, timer.remainingMs)
}

export function formatTime(ms) {
  const seconds = Math.ceil(ms / 1000)
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

export function sessionRecord(timer) {
  return {
    version: 1,
    id: timer.id,
    task: timer.task,
    startedAt: timer.startedAt,
    endedAt: new Date(timer.deadline).toISOString(),
    durationSeconds: timer.durationMs / 1000,
  }
}
