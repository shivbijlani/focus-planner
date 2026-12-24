export const PIP_TIMER_PREFERENCES_KEY = 'focus-planner:pip-timer:preferences'

const PHASES = new Set(['focus', 'break', 'longBreak'])
const STATUSES = new Set(['idle', 'paused', 'running'])
const MAX_CATCH_UP_TRANSITIONS = 10000

export function supportsTaskPiP() {
  return typeof window.documentPictureInPicture?.requestWindow === 'function'
}

export function requestTaskPiPWindow() {
  return window.documentPictureInPicture.requestWindow({ width: 420, height: 320 })
}

export function normalizeTimerSettings(value) {
  const isLongPreset = value?.focusMinutes === 50 && value?.breakMinutes === 10
  return {
    focusMinutes: isLongPreset ? 50 : 25,
    breakMinutes: isLongPreset ? 10 : 5,
    longBreakMinutes: 15,
    sessionsBeforeLongBreak: 4,
  }
}

export function timerDurationMs(phase, settings) {
  const minutes = phase === 'focus'
    ? settings.focusMinutes
    : phase === 'longBreak'
      ? settings.longBreakMinutes
      : settings.breakMinutes
  return minutes * 60 * 1000
}

export function createTimerState(settings) {
  return {
    phase: 'focus',
    status: 'idle',
    completedSessions: 0,
    remainingMs: timerDurationMs('focus', settings),
    deadline: null,
  }
}

export function normalizeTimerState(value, settings) {
  const initial = createTimerState(settings)
  if (!value || typeof value !== 'object') return initial

  const phase = PHASES.has(value.phase) ? value.phase : initial.phase
  const status = STATUSES.has(value.status) ? value.status : initial.status
  const duration = timerDurationMs(phase, settings)
  const remainingMs = Number.isFinite(value.remainingMs)
    ? Math.max(0, Math.min(duration, value.remainingMs))
    : duration
  const completedSessions = Number.isSafeInteger(value.completedSessions) && value.completedSessions >= 0
    ? value.completedSessions
    : 0
  const deadline = Number.isFinite(value.deadline) ? value.deadline : null

  if (status === 'running' && deadline !== null) {
    return { phase, status, completedSessions, remainingMs, deadline }
  }
  return { phase, status: status === 'running' ? 'paused' : status, completedSessions, remainingMs, deadline: null }
}

export function timerRemainingMs(state, now = Date.now()) {
  if (state.status === 'running' && Number.isFinite(state.deadline)) {
    return Math.max(0, state.deadline - now)
  }
  return Math.max(0, state.remainingMs)
}

function nextPhase(state, settings, now, countFocusSession) {
  let phase
  let completedSessions = state.completedSessions
  if (state.phase === 'focus') {
    if (countFocusSession) completedSessions += 1
    phase = countFocusSession && completedSessions % settings.sessionsBeforeLongBreak === 0
      ? 'longBreak'
      : 'break'
  } else {
    phase = 'focus'
  }

  const remainingMs = timerDurationMs(phase, settings)
  return {
    phase,
    status: state.status,
    completedSessions,
    remainingMs,
    deadline: state.status === 'running' ? now + remainingMs : null,
  }
}

export function startTimer(state, now = Date.now()) {
  if (state.status === 'running') return state
  const remainingMs = Math.max(0, state.remainingMs)
  return {
    ...state,
    status: 'running',
    remainingMs,
    deadline: now + remainingMs,
  }
}

export function pauseTimer(state, settings, now = Date.now()) {
  const current = advanceTimerToNow(state, settings, now)
  if (current.status !== 'running') return current
  const remainingMs = timerRemainingMs(current, now)
  return { ...current, status: 'paused', remainingMs, deadline: null }
}

export function resetTimer(settings) {
  return createTimerState(settings)
}

export function skipTimerPhase(state, settings, now = Date.now()) {
  const current = advanceTimerToNow(state, settings, now)
  return nextPhase(current, settings, now, false)
}

export function advanceTimerToNow(state, settings, now = Date.now()) {
  if (state.status !== 'running' || !Number.isFinite(state.deadline)) return state

  let current = state
  let transitions = 0
  while (current.deadline <= now && transitions < MAX_CATCH_UP_TRANSITIONS) {
    current = nextPhase(current, settings, current.deadline, current.phase === 'focus')
    transitions += 1
  }

  if (current.deadline <= now) {
    const reset = createTimerState(settings)
    return {
      ...reset,
      status: 'running',
      completedSessions: current.completedSessions,
      deadline: now + reset.remainingMs,
    }
  }
  return current
}
