import { describe, expect, it } from 'vitest'
import {
  advanceTimerToNow,
  createTimerState,
  normalizeTimerSettings,
  normalizeTimerState,
  pauseTimer,
  resetTimer,
  skipTimerPhase,
  startTimer,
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
    expect(pauseTimer(running, settings, 1000 + 10 * minute)).toMatchObject({
      status: 'paused',
      remainingMs: 15 * minute,
      deadline: null,
    })
  })

  it('auto-advances to a long break after four completed focus sessions', () => {
    const running = startTimer(createTimerState(settings), 0)
    const state = advanceTimerToNow(running, settings, 115 * minute)
    expect(state).toMatchObject({
      phase: 'longBreak',
      status: 'running',
      completedSessions: 4,
      deadline: 130 * minute,
    })
  })

  it('skips to the next phase without counting an incomplete focus session', () => {
    const running = startTimer(createTimerState(settings), 0)
    expect(skipTimerPhase(running, settings, 1000)).toMatchObject({
      phase: 'break',
      status: 'running',
      completedSessions: 0,
      deadline: 5 * minute + 1000,
    })
  })

  it('normalizes invalid persisted state and resets to a fresh focus', () => {
    expect(normalizeTimerState({ phase: 'unknown', status: 'running' }, settings)).toMatchObject({
      phase: 'focus',
      status: 'paused',
      remainingMs: 25 * minute,
      deadline: null,
    })
    expect(resetTimer(settings)).toEqual(createTimerState(settings))
  })
})
