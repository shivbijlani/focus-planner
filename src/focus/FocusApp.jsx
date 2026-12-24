import { useEffect, useRef, useState } from 'react'
import { bootStorage } from '#planner/docs-bootstrap'
import { deploymentProfile } from '#planner/deployment-profile'
import { useHost } from '#planner/host-provider'
import * as storage from '../storage/storage.js'
import { boardTasks, formatTime, MODES, remainingMs, sessionRecord } from './focus.js'

const freshTimer = (mode = 'focus', minutes = MODES[mode].minutes) => ({
  mode, status: 'idle', remainingMs: minutes * 60_000, durationMs: minutes * 60_000,
})

export default function FocusApp() {
  const host = useHost()
  const [boot, setBoot] = useState(null)
  const [tasks, setTasks] = useState([])
  useEffect(() => {
    const controller = new AbortController()
    bootStorage({ host, profile: deploymentProfile, signal: controller.signal }).then(async (result) => {
      if (result.hasSources && !result.activeId) throw new Error('The selected storage could not be restored. Reconnect it in Planner before using Focus.')
      const board = await storage.read(deploymentProfile.branding.planFile)
      if (!board) throw new Error('No planner board found. Open Planner and connect your storage first.')
      if (!controller.signal.aborted) { setTasks(boardTasks(board)); setBoot(result) }
    }).catch((error) => { if (!controller.signal.aborted) setBoot({ error: error.message }) })
    return () => controller.abort()
  }, [host])

  if (!boot) return <main className="focus-loading">Opening Focus…</main>
  if (boot.error) return <main className="focus-loading" role="alert"><p>{boot.error}</p><a href="/">Open Planner</a></main>
  return <FocusTimer key={JSON.stringify(boot.draftScope)} scope={boot.draftScope} tasks={tasks} warnings={boot.warnings || []} />
}

function FocusTimer({ scope, tasks, warnings }) {
  const key = `planner-focus-timer:${JSON.stringify(scope)}`
  const [timer, setTimer] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(key))
      return saved && MODES[saved.mode] && ['idle', 'running', 'paused', 'completed'].includes(saved.status)
        ? saved : freshTimer()
    } catch { return freshTimer() }
  })
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(null)
  const [now, setNow] = useState(Date.now())
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const saving = useRef(false)
  const audio = useRef(null)
  const remaining = remainingMs(timer, now)
  const locked = timer.status === 'running' || timer.status === 'paused'
  const activeTask = locked || timer.status === 'completed' ? timer.task : selected

  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(timer)) }
    catch (e) { setError(`Could not save timer state: ${e.message}`) }
  }, [key, timer])
  useEffect(() => {
    if (timer.status !== 'running') return undefined
    const tick = () => setNow(Date.now())
    tick()
    const interval = setInterval(tick, 250)
    return () => clearInterval(interval)
  }, [timer.status])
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
    if (timer.status !== 'completed' || timer.mode !== 'focus' || timer.saved || saving.current) return
    saving.current = true
    const record = sessionRecord(timer)
    storage.write(`focus/sessions/${record.id}.json`, `${JSON.stringify(record, null, 2)}\n`).then(() => {
      setError('')
      setTimer((current) => current.id === record.id ? { ...current, saved: true } : current)
    }).catch((e) => setError(`Could not save this session: ${e.message}`))
      .finally(() => { saving.current = false })
  }, [timer, retry])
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
    const deadline = Date.now() + timer.remainingMs
    setNow(Date.now())
    setTimer((current) => ({
      ...current, status: 'running', deadline,
      ...(current.status === 'idle' ? {
        id: crypto.randomUUID(), startedAt: new Date().toISOString(), task: selected,
      } : {}),
    }))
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
    setTimer(freshTimer(mode))
    setError('')
  }
  const matches = tasks.filter((task) => `${task.id} ${task.title}`.toLowerCase().includes(query.toLowerCase())).slice(0, 30)
  const pendingSave = timer.status === 'completed' && timer.mode === 'focus' && !timer.saved

  return <div className="focus-page">
    <header className="focus-header"><a href="/">← Planner</a><strong>Focus</strong><a href="/docs.html">Docs</a></header>
    <main className="focus-main">
      {warnings.map((warning) => <p role="status" className="focus-notice" key={warning}>{warning}</p>)}
      <div className="focus-card">
        <div className="focus-modes" aria-label="Timer mode">
          {Object.entries(MODES).map(([mode, info]) =>
            <button type="button" className={timer.mode === mode ? 'active' : ''} key={mode}
              disabled={pendingSave} onClick={() => reset(mode)}>{info.label}</button>)}
        </div>
        <div className="focus-time" aria-label={`${MODES[timer.mode].label} time remaining`}>{formatTime(remaining)}</div>
        {timer.status === 'idle' && <label className="focus-duration">Duration
          <input type="number" min="1" max="180" value={timer.durationMs / 60_000}
            onChange={(e) => {
              const value = Number(e.target.value)
              if (Number.isInteger(value) && value >= 1 && value <= 180) setTimer(freshTimer(timer.mode, value))
            }} /> min
        </label>}
        <div className="focus-controls">
          {timer.status === 'running' ? <button className="focus-primary" onClick={pause}>Pause</button>
            : timer.status !== 'completed' ? <button className="focus-primary" onClick={start}
              disabled={timer.mode === 'focus' && !selected && timer.status === 'idle'}>
              {timer.status === 'paused' ? 'Resume' : 'Start'}</button>
              : <button className="focus-primary" disabled={pendingSave} onClick={() => reset(timer.mode === 'focus' ? 'short' : 'focus')}>
                {timer.mode === 'focus' ? 'Take a break' : 'Start another focus'}</button>}
          {locked && <button className="focus-reset" onClick={() => reset()}>Reset</button>}
        </div>
        {timer.status === 'completed' && <p role="status">{pendingSave ? 'Saving session…' : timer.mode === 'focus' ? 'Focus complete. Session saved.' : 'Break complete.'}</p>}
      </div>
      {error && <div role="alert" className="focus-error">{error}{pendingSave && <button onClick={() => setRetry((n) => n + 1)}>Retry save</button>}</div>}
      <section className="focus-task">
        <h1>What are you focusing on?</h1>
        {activeTask && <p className="focus-selected">#{activeTask.id} · {activeTask.title}</p>}
        {!locked && timer.status !== 'completed' && <>
          <label htmlFor="focus-search">Search your tasks</label>
          <input id="focus-search" type="search" placeholder="Type a task name or ID…" value={query} onChange={(e) => setQuery(e.target.value)} />
          <div className="focus-task-list" role="group" aria-label="Choose a task">
            {matches.map((task) => <button key={`${task.section}-${task.id}`} type="button"
              aria-pressed={selected?.id === task.id} onClick={() => setSelected(task)}>
              <span>#{task.id} · {task.title}</span><small>{task.section}</small>
            </button>)}
            {!matches.length && <p>No matching tasks. Add one in Planner.</p>}
          </div>
        </>}
        <p className="focus-hint">Completed focus sessions are saved with their task for future reports. Breaks and discarded sessions are not recorded.</p>
      </section>
    </main>
  </div>
}
