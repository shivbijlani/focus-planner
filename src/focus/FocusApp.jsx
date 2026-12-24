import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { bootStorage } from '#planner/docs-bootstrap'
import { deploymentProfile } from '#planner/deployment-profile'
import { useHost } from '#planner/host-provider'
import * as storage from '../storage/storage.js'
import { boardTasks, formatTime, freshTimer, MAX_MINUTES, MODES, parseStoredTimer, remainingMs, SESSION_DIR, sessionRecord } from './focus.js'
import FocusReport from './FocusReport.jsx'
import TaskPicker from './TaskPicker.jsx'
import TimerViewControls from './TimerViewControls.jsx'

export default function FocusApp() {
  const host = useHost()
  const [boot, setBoot] = useState(null)
  useEffect(() => {
    const controller = new AbortController()
    bootStorage({ host, profile: deploymentProfile, signal: controller.signal }).then(async (result) => {
      if (result.hasSources && !result.activeId) throw new Error('The selected storage could not be restored. Reconnect it in Planner before using Focus.')
      const board = await storage.read(deploymentProfile.branding.planFile)
      if (controller.signal.aborted) return
      if (!board) throw new Error('No planner board found. Open Planner and connect your storage first.')
      const timerKey = `planner-focus-timer:${JSON.stringify(result.draftScope)}`
      const warnings = [...(result.warnings || [])]
      let initialTimer
      try {
        initialTimer = parseStoredTimer(localStorage.getItem(timerKey))
      } catch {
        warnings.push('Could not restore the previous countdown. It was reset without recording a session.')
        initialTimer = freshTimer()
      }
      setBoot({ timerKey, initialTimer, tasks: boardTasks(board), warnings })
    }).catch((error) => { if (!controller.signal.aborted) setBoot({ error: error.message }) })
    return () => controller.abort()
  }, [host])

  if (!boot) return <main className="focus-loading">Opening Focus…</main>
  if (boot.error) return <main className="focus-loading" role="alert"><p>{boot.error}</p><a href="/">Open Planner</a></main>
  return <FocusTimer key={boot.timerKey} {...boot} />
}

function FocusTimer({ timerKey, initialTimer, tasks, warnings }) {
  const [timer, setTimer] = useState(initialTimer)
  const [invalidDuration, setInvalidDuration] = useState(null)
  const [popout, setPopout] = useState(null)
  const [now, setNow] = useState(Date.now())
  const [error, setError] = useState('')
  const [saveError, setSaveError] = useState('')
  const saving = useRef(false)
  const audio = useRef(null)
  const remaining = remainingMs(timer, now)
  const locked = timer.status === 'running' || timer.status === 'paused'
  // Keep the original task snapshot for a started session, not a stale one for the next run.
  const activeTask = timer.status === 'idle' ? tasks.find(task => task.id === timer.task?.id) : timer.task

  useEffect(() => {
    try { localStorage.setItem(timerKey, JSON.stringify(timer)) }
    catch (e) { setError(`Could not save timer state: ${e.message}`) }
  }, [timerKey, timer])
  useEffect(() => {
    if (timer.status !== 'running') return undefined
    // Keep one ticker, using the visible PiP window when the main tab is in the background.
    const host = popout || window
    const tick = () => setNow(Date.now())
    tick()
    const interval = host.setInterval(tick, 250)
    return () => host.clearInterval(interval)
  }, [timer.status, popout])
  useEffect(() => {
    if (timer.status !== 'running' || remaining > 0) return
    if (audio.current?.state === 'running') {
      const tone = audio.current.createOscillator()
      const gain = audio.current.createGain()
      tone.frequency.value = 660
      gain.gain.setValueAtTime(0.15, audio.current.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.001, audio.current.currentTime + 0.6)
      tone.connect(gain).connect(audio.current.destination)
      tone.start()
      tone.stop(audio.current.currentTime + 0.6)
    }
    setTimer((current) => current.status === 'running' && remainingMs(current) === 0
      ? { ...current, status: 'completed', remainingMs: 0 } : current)
  }, [timer.status, remaining])
  useEffect(() => {
    if (timer.status !== 'completed' || timer.mode !== 'focus' || timer.saved || saveError || saving.current) return
    saving.current = true
    const record = sessionRecord(timer)
    storage.write(`${SESSION_DIR}/${record.id}.json`, `${JSON.stringify(record, null, 2)}\n`).then(() => {
      setTimer((current) => current.id === record.id ? { ...current, saved: true } : current)
    }).catch((e) => setSaveError(`Could not save this session: ${e.message}`))
      .finally(() => { saving.current = false })
  }, [timer, saveError])
  useEffect(() => {
    document.title = `${formatTime(remaining)} · ${MODES[timer.mode].label} · Planner`
  }, [remaining, timer.mode])

  function start() {
    const Audio = window.AudioContext || window.webkitAudioContext
    try {
      if (Audio && !audio.current) audio.current = new Audio()
    } catch (e) {
      setError(`Sound is unavailable: ${e.message}`)
    }
    if (audio.current?.state === 'suspended') audio.current.resume().catch((e) => setError(`Sound is unavailable: ${e.message}`))
    const startTime = Date.now()
    setNow(startTime)
    setTimer({
      ...timer, status: 'running', deadline: startTime + timer.remainingMs,
      ...(timer.status === 'idle' ? {
        id: crypto.randomUUID(), startedAt: new Date(startTime).toISOString(), task: activeTask,
      } : {}),
    })
  }
  function pause() {
    setTimer((current) => {
      const left = remainingMs(current)
      return left === 0 ? { ...current, status: 'completed', remainingMs: 0 }
        : { ...current, status: 'paused', remainingMs: left }
    })
  }
  function reset(mode = timer.mode) {
    if (locked && !window.confirm('Discard this unfinished session? It will not be recorded.')) return
    setTimer(freshTimer(mode, activeTask))
    setInvalidDuration(null)
    setError('')
  }
  function changeDuration(event) {
    const input = event.currentTarget
    setInvalidDuration(input.validity.valid ? null : input.value)
    if (input.validity.valid) setTimer(freshTimer(timer.mode, activeTask, input.valueAsNumber))
  }

  const pendingSave = timer.status === 'completed' && timer.mode === 'focus' && !timer.saved
  const taskLabel = timer.mode === 'focus' && activeTask && <p className="focus-selected">#{activeTask.id} · {activeTask.title}</p>
  const clock = <div className="focus-time" aria-label={`${MODES[timer.mode].label} time remaining`}>{formatTime(remaining)}</div>
  const controls = <>
    <div className="focus-controls">
      {timer.status === 'running' ? <button className="focus-primary" onClick={pause}>Pause</button>
        : timer.status !== 'completed' ? <button className="focus-primary" onClick={start}
          disabled={invalidDuration !== null || (timer.mode === 'focus' && !activeTask)}>
          {timer.status === 'paused' ? 'Resume' : 'Start'}</button>
          : <button className="focus-primary" disabled={pendingSave} onClick={() => reset(timer.mode === 'focus' ? 'short' : 'focus')}>
            {timer.mode === 'focus' ? 'Take a break' : 'Start another focus'}</button>}
      {locked && <button className="focus-reset" onClick={() => reset()}>Reset</button>}
    </div>
    {timer.status === 'completed' && !saveError && <p role="status">{pendingSave ? 'Saving session…' : timer.mode === 'focus' ? 'Focus complete. Session saved.' : 'Break complete.'}</p>}
  </>
  const timerError = <>
    {error && <div role="alert" className="focus-error">{error}</div>}
    {saveError && <div role="alert" className="focus-error">
      {saveError}<button onClick={() => setSaveError('')}>Retry save</button>
    </div>}
  </>

  return <div className="focus-page">
    <header className="focus-header"><a href="/">← Planner</a><h1>Focus</h1><a href="/docs.html">Docs</a></header>
    <main className="focus-main">
      {warnings.map((warning) => <p role="status" className="focus-notice" key={warning}>{warning}</p>)}
      <div className="focus-toolbar">
        <FocusReport savedId={timer.saved ? timer.id : null} />
        <TimerViewControls popout={popout} onPopout={setPopout} />
      </div>
      <div className="focus-card">
        <div className="focus-modes" role="group" aria-label="Timer mode">
          {Object.entries(MODES).map(([mode, info]) =>
            <button type="button" aria-pressed={timer.mode === mode} key={mode}
              disabled={pendingSave} onClick={() => reset(mode)}>{info.label}</button>)}
        </div>
        {clock}
        {timer.status === 'idle' && <label className="focus-duration">Duration
          <input type="number" inputMode="numeric" required min="1" max={MAX_MINUTES}
            value={invalidDuration ?? timer.durationMs / 60_000} aria-invalid={invalidDuration !== null}
            aria-describedby={invalidDuration !== null ? 'focus-duration-error' : undefined} onChange={changeDuration} /> min
        </label>}
        {invalidDuration !== null && <p id="focus-duration-error" role="alert">Enter 1–{MAX_MINUTES} whole minutes.</p>}
        {timer.mode === 'focus' && <section className="focus-task">
          {timer.status === 'idle'
            ? <TaskPicker tasks={tasks} selected={activeTask} onSelect={task => setTimer({ ...timer, task })} />
            : taskLabel}
        </section>}
        {controls}
      </div>
      {timerError}
    </main>
    {popout && createPortal(<main className="focus-popout">
      <strong>{MODES[timer.mode].label}</strong>
      {invalidDuration !== null ? <p>Check the duration in Focus.</p> : taskLabel || (timer.mode === 'focus' && <p>Choose a task in Focus to start.</p>)}
      {clock}
      {controls}
      {timerError}
    </main>, popout.document.body)}
  </div>
}
