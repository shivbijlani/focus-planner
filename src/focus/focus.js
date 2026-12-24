import { parseMarkdownTable } from '../boardTable.js'

export const MODES = {
  focus: { label: 'Focus', minutes: 25 },
  short: { label: 'Short break', minutes: 5 },
  long: { label: 'Long break', minutes: 15 },
}

export function boardTasks(content) {
  const sections = String(content || '').split(/^## /m).slice(1)
  return sections.flatMap((section) => {
    const [title, ...lines] = section.split('\n')
    if (!['Today', 'Tomorrow', 'Deferred'].includes(title.trim())) return []
    return parseMarkdownTable(lines).rows
      .filter((row) => /^\d+$/.test(row.ID?.id || '') && row.Task)
      .map((row) => ({ id: row.ID.id, title: row.Task, section: title.trim() }))
  })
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
