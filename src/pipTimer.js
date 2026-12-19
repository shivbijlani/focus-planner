export const PIP_TIMER_PREFERENCES_KEY = 'focus-planner:pip-timer:preferences'

// A tick this long after the previous one means the device slept or the window was gone, not that
// the timer was throttled. The time in between is not counted as time spent.
export const STALE_GAP_MS = 2 * 60 * 1000
// Shorter runs are accidental clicks, not time worth logging.
export const MIN_SEGMENT_MS = 5 * 1000

const PHASES = new Set(['focus', 'break', 'longBreak'])
const STATUSES = new Set(['idle', 'paused', 'running'])
const MAX_CATCH_UP_TRANSITIONS = 10000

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
    runStartedAt: null,
    lastSeenAt: null,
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
  // States saved by the first release have neither field; such a run simply isn't logged.
  const runStartedAt = Number.isFinite(value.runStartedAt) ? value.runStartedAt : null
  const lastSeenAt = Number.isFinite(value.lastSeenAt) ? value.lastSeenAt : null

  if (status === 'running' && deadline !== null && runStartedAt !== null && lastSeenAt !== null) {
    return { phase, status, completedSessions, remainingMs, deadline, runStartedAt, lastSeenAt }
  }
  // A run saved by the first release has no heartbeat, so nothing says how long it really ran.
  // Pause it where its deadline left it instead of inventing the time since.
  const legacyRunning = status === 'running' && deadline !== null
  const legacyRemaining = legacyRunning && deadline > Date.now()
    ? Math.min(duration, deadline - Date.now())
    : remainingMs
  return {
    phase,
    status: status === 'running' ? 'paused' : status,
    completedSessions,
    remainingMs: legacyRunning ? legacyRemaining : remainingMs,
    deadline: null,
    runStartedAt: null,
    lastSeenAt: null,
  }
}

export function timerRemainingMs(state, now = Date.now()) {
  if (state.status === 'running' && Number.isFinite(state.deadline)) {
    return Math.max(0, state.deadline - now)
  }
  return Math.max(0, state.remainingMs)
}

// The stretch of time the timer actually ran in this phase, or nothing when it was too short or
// its start was never recorded.
function closeRun(state, endedAt, outcome) {
  if (state.status !== 'running' || !Number.isFinite(state.runStartedAt)) return []
  if (endedAt - state.runStartedAt < MIN_SEGMENT_MS) return []
  return [{ phase: state.phase, startedAt: state.runStartedAt, endedAt, outcome }]
}

function nextPhase(state, settings, at, countFocusSession) {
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

  const running = state.status === 'running'
  const remainingMs = timerDurationMs(phase, settings)
  return {
    phase,
    status: state.status,
    completedSessions,
    remainingMs,
    deadline: running ? at + remainingMs : null,
    runStartedAt: running ? at : null,
    lastSeenAt: state.lastSeenAt ?? null,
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
    runStartedAt: now,
    lastSeenAt: now,
  }
}

// Every change that can end a stretch of running time returns { state, segments } so the caller
// can log exactly what was measured.
export function advanceTimerToNow(state, settings, now = Date.now()) {
  if (state.status !== 'running' || !Number.isFinite(state.deadline)) return { state, segments: [] }

  let current = state
  const segments = []
  let transitions = 0
  while (current.deadline <= now && transitions < MAX_CATCH_UP_TRANSITIONS) {
    segments.push(...closeRun(current, current.deadline, 'completed'))
    current = nextPhase(current, settings, current.deadline, current.phase === 'focus')
    transitions += 1
  }

  if (current.deadline <= now) {
    const reset = createTimerState(settings)
    return {
      state: {
        ...reset,
        status: 'running',
        completedSessions: current.completedSessions,
        deadline: now + reset.remainingMs,
        runStartedAt: now,
        lastSeenAt: now,
      },
      segments,
    }
  }
  return { state: current, segments }
}

export function pauseTimer(state, settings, now = Date.now()) {
  const advanced = advanceTimerToNow(state, settings, now)
  const current = advanced.state
  if (current.status !== 'running') return advanced
  return {
    state: {
      ...current,
      status: 'paused',
      remainingMs: timerRemainingMs(current, now),
      deadline: null,
      runStartedAt: null,
    },
    segments: [...advanced.segments, ...closeRun(current, now, 'stopped')],
  }
}

export function resetTimer(state, settings, now = Date.now()) {
  const advanced = advanceTimerToNow(state, settings, now)
  return {
    state: createTimerState(settings),
    segments: [...advanced.segments, ...closeRun(advanced.state, now, 'stopped')],
  }
}

export function skipTimerPhase(state, settings, now = Date.now()) {
  const advanced = advanceTimerToNow(state, settings, now)
  return {
    state: nextPhase(advanced.state, settings, now, false),
    segments: [...advanced.segments, ...closeRun(advanced.state, now, 'stopped')],
  }
}

// The periodic heartbeat. Deadline math keeps a throttled tick exact; a gap longer than
// STALE_GAP_MS pauses the timer where it was last seen instead of counting the gap.
export function tickTimer(state, settings, now = Date.now()) {
  if (state.status !== 'running') return { state, segments: [], interrupted: false }

  const lastSeenAt = Number.isFinite(state.lastSeenAt) ? state.lastSeenAt : now
  if (now - lastSeenAt > STALE_GAP_MS) {
    return { ...pauseTimer(state, settings, lastSeenAt), interrupted: true }
  }

  const advanced = advanceTimerToNow(state, settings, now)
  return {
    state: advanced.state.status === 'running' ? { ...advanced.state, lastSeenAt: now } : advanced.state,
    segments: advanced.segments,
    interrupted: false,
  }
}

export const PIP_TIMER_STATE_PREFIX = 'focus-planner:pip-timer:task:'

function parseStored(text) {
  try {
    return JSON.parse(text || 'null')
  } catch {
    return null
  }
}

// A timer whose window vanished without pausing it (crash, killed tab, page reload) is still marked
// running in storage. Pause each such timer where it was last seen and hand back the time it
// measured so the caller can log it. Timers seen recently belong to a window that is still open.
export function recoverInterruptedTimers(localStorage, now = Date.now()) {
  const settings = normalizeTimerSettings(parseStored(localStorage.getItem(PIP_TIMER_PREFERENCES_KEY)))
  const keys = []
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i)
    if (key?.startsWith(PIP_TIMER_STATE_PREFIX)) keys.push(key)
  }

  const recovered = []
  for (const key of keys) {
    const saved = parseStored(localStorage.getItem(key))
    const state = normalizeTimerState(saved, settings)
    if (state.status !== 'running' || !Number.isFinite(state.lastSeenAt) || now - state.lastSeenAt <= STALE_GAP_MS) continue

    const paused = pauseTimer(state, settings, state.lastSeenAt)
    try {
      localStorage.setItem(key, JSON.stringify({ ...paused.state, task: saved?.task }))
    } catch {
      // Without the save the next recovery pass repeats this one; the log de-duplicates.
    }
    if (paused.segments.length > 0) recovered.push({ task: saved?.task, segments: paused.segments })
  }
  return recovered
}
