import { describe, expect, it } from 'vitest'
import {
  PIP_TIMER_STATE_PREFIX,
  STALE_GAP_MS,
  advanceTimerToNow,
  createTimerState,
  normalizeTimerSettings,
  normalizeTimerState,
  pauseTimer,
  recoverInterruptedTimers,
  resetTimer,
  skipTimerPhase,
  startTimer,
  tickTimer,
  timerRemainingMs,
} from './pipTimer.js'

const settings = normalizeTimerSettings()
const minute = 60 * 1000

describe('PiP focus timer', () => {
  it('uses the 25/5 default and restores the 50/10 preset', () => {
    expect(settings).toMatchObject({ focusMinutes: 25, breakMinutes: 5, longBreakMinutes: 15 })
    expect(normalizeTimerSettings({ focusMinutes: 50, breakMinutes: 10 })).toMatchObject({
      focusMinutes: 50,
      breakMinutes: 10,
    })
  })

  it('calculates remaining time from its deadline and pauses without drift', () => {
    const running = startTimer(createTimerState(settings), 1000)
    expect(timerRemainingMs(running, 1000 + 10 * minute)).toBe(15 * minute)
    const { state, segments } = pauseTimer(running, settings, 1000 + 10 * minute)
    expect(state).toMatchObject({ status: 'paused', remainingMs: 15 * minute, deadline: null, runStartedAt: null })
    expect(segments).toEqual([
      { phase: 'focus', startedAt: 1000, endedAt: 1000 + 10 * minute, outcome: 'stopped' },
    ])
  })

  it('auto-advances to a long break after four completed focus sessions', () => {
    const running = startTimer(createTimerState(settings), 0)
    const { state, segments } = advanceTimerToNow(running, settings, 115 * minute)
    expect(state).toMatchObject({
      phase: 'longBreak',
      status: 'running',
      completedSessions: 4,
      deadline: 130 * minute,
    })
    expect(segments.map(({ phase, outcome }) => `${phase}:${outcome}`)).toEqual([
      'focus:completed', 'break:completed',
      'focus:completed', 'break:completed',
      'focus:completed', 'break:completed',
      'focus:completed',
    ])
    expect(segments[0]).toMatchObject({ startedAt: 0, endedAt: 25 * minute })
    expect(segments[1]).toMatchObject({ startedAt: 25 * minute, endedAt: 30 * minute })
  })

  it('skips to the next phase without counting an incomplete focus session', () => {
    const running = startTimer(createTimerState(settings), 0)
    const { state, segments } = skipTimerPhase(running, settings, 10 * minute)
    expect(state).toMatchObject({
      phase: 'break',
      status: 'running',
      completedSessions: 0,
      deadline: 15 * minute,
      runStartedAt: 10 * minute,
    })
    expect(segments).toEqual([{ phase: 'focus', startedAt: 0, endedAt: 10 * minute, outcome: 'stopped' }])
  })

  it('reset closes the running segment and returns a fresh timer', () => {
    const running = startTimer(createTimerState(settings), 0)
    const { state, segments } = resetTimer(running, settings, 3 * minute)
    expect(state).toEqual(createTimerState(settings))
    expect(segments).toEqual([{ phase: 'focus', startedAt: 0, endedAt: 3 * minute, outcome: 'stopped' }])
  })

  it('does not log accidental runs shorter than a few seconds', () => {
    const running = startTimer(createTimerState(settings), 0)
    expect(pauseTimer(running, settings, 2000).segments).toEqual([])
  })

  it('pauses a run saved before logging existed instead of crediting the time since', () => {
    const restored = normalizeTimerState(
      { phase: 'focus', status: 'running', completedSessions: 2, remainingMs: 25 * minute, deadline: 1000 },
      settings,
    )
    expect(restored).toMatchObject({ status: 'paused', runStartedAt: null, deadline: null, completedSessions: 2 })
    expect(tickTimer(restored, settings, 10 * minute).segments).toEqual([])
  })

  it('normalizes invalid persisted state', () => {
    expect(normalizeTimerState({ phase: 'unknown', status: 'running' }, settings)).toMatchObject({
      phase: 'focus',
      status: 'paused',
      remainingMs: 25 * minute,
      deadline: null,
    })
  })

  describe('tickTimer', () => {
    it('keeps exact time through a throttled tick and records the heartbeat', () => {
      const running = startTimer(createTimerState(settings), 0)
      const tick = tickTimer(running, settings, 90 * 1000)
      expect(tick.interrupted).toBe(false)
      expect(tick.state.lastSeenAt).toBe(90 * 1000)
      expect(timerRemainingMs(tick.state, 90 * 1000)).toBe(25 * minute - 90 * 1000)
    })

    it('pauses where it was last seen when the device slept past the stale gap', () => {
      const running = { ...startTimer(createTimerState(settings), 0), lastSeenAt: 10 * minute }
      const tick = tickTimer(running, settings, 10 * minute + STALE_GAP_MS + 1)
      expect(tick.interrupted).toBe(true)
      expect(tick.state).toMatchObject({ status: 'paused', remainingMs: 15 * minute })
      expect(tick.segments).toEqual([{ phase: 'focus', startedAt: 0, endedAt: 10 * minute, outcome: 'stopped' }])
    })

    it('completes a phase on its deadline and keeps running', () => {
      const running = { ...startTimer(createTimerState(settings), 0), lastSeenAt: 25 * minute - 1000 }
      const tick = tickTimer(running, settings, 25 * minute + 500)
      expect(tick.state).toMatchObject({ phase: 'break', status: 'running', completedSessions: 1 })
      expect(tick.segments).toEqual([{ phase: 'focus', startedAt: 0, endedAt: 25 * minute, outcome: 'completed' }])
    })

    it('ignores timers that are not running', () => {
      const paused = createTimerState(settings)
      expect(tickTimer(paused, settings, 1).state).toBe(paused)
    })
  })

  describe('recoverInterruptedTimers', () => {
    function fakeStorage(entries) {
      const data = new Map(Object.entries(entries).map(([k, v]) => [k, JSON.stringify(v)]))
      return {
        get length() { return data.size },
        key: (i) => [...data.keys()][i] ?? null,
        getItem: (k) => data.get(k) ?? null,
        setItem: (k, v) => data.set(k, String(v)),
      }
    }
    const task = { id: '7', title: 'Write', priority: '🔴' }
    const running = (lastSeenAt, extra = {}) => ({
      ...startTimer(createTimerState(settings), 0),
      lastSeenAt,
      task,
      ...extra,
    })

    it('pauses an abandoned timer at its last heartbeat and returns what it measured', () => {
      const ls = fakeStorage({ [`${PIP_TIMER_STATE_PREFIX}7`]: running(12 * minute), other: { a: 1 } })
      const recovered = recoverInterruptedTimers(ls, 12 * minute + STALE_GAP_MS + 1)
      expect(recovered).toEqual([{
        task,
        segments: [{ phase: 'focus', startedAt: 0, endedAt: 12 * minute, outcome: 'stopped' }],
      }])
      const saved = JSON.parse(ls.getItem(`${PIP_TIMER_STATE_PREFIX}7`))
      expect(saved).toMatchObject({ status: 'paused', remainingMs: 13 * minute, task })
      expect(recoverInterruptedTimers(ls, 99 * minute)).toEqual([])
    })

    it('leaves a recently seen timer alone because its window is still open', () => {
      const ls = fakeStorage({ [`${PIP_TIMER_STATE_PREFIX}7`]: running(12 * minute) })
      expect(recoverInterruptedTimers(ls, 12 * minute + 5000)).toEqual([])
      expect(JSON.parse(ls.getItem(`${PIP_TIMER_STATE_PREFIX}7`)).status).toBe('running')
    })

    it('skips corrupt or paused entries', () => {
      const ls = fakeStorage({ [`${PIP_TIMER_STATE_PREFIX}1`]: createTimerState(settings) })
      ls.setItem(`${PIP_TIMER_STATE_PREFIX}2`, '{nope')
      expect(recoverInterruptedTimers(ls, 99 * minute)).toEqual([])
    })
  })
})
