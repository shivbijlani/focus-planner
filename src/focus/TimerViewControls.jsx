import { useEffect, useState } from 'react'
import { requestTaskPiPWindow, supportsTaskPiP } from '../pipTimer.js'

export default function TimerViewControls({ popout, onPopout }) {
  const [fullscreen, setFullscreen] = useState(() => Boolean(document.fullscreenElement))
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const sync = () => setFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', sync)
    return () => document.removeEventListener('fullscreenchange', sync)
  }, [])

  useEffect(() => {
    if (!popout) return
    const closed = () => onPopout(null)
    popout.addEventListener('pagehide', closed)
    return () => {
      popout.removeEventListener('pagehide', closed)
      if (!popout.closed) popout.close()
    }
  }, [popout, onPopout])

  async function toggleFullscreen() {
    setError('')
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await document.documentElement.requestFullscreen()
    } catch (e) {
      setError(`Could not change full screen mode: ${e.message}`)
    }
  }

  async function togglePopout() {
    setError('')
    if (popout) {
      onPopout(null)
      return
    }
    setOpening(true)
    try {
      const win = await requestTaskPiPWindow()
      win.document.title = 'Focus · Planner'
      for (const style of document.querySelectorAll('link[rel="stylesheet"], style')) {
        win.document.head.appendChild(style.cloneNode(true))
      }
      onPopout(win)
    } catch (e) {
      setError(`Could not open picture-in-picture: ${e.message}`)
    } finally {
      setOpening(false)
    }
  }

  return <>
    <div className="focus-view-controls">
      {document.fullscreenEnabled && <button type="button" onClick={toggleFullscreen}>
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d={fullscreen ? 'M2 7h5V2m6 0v5h5M2 13h5v5m6 0v-5h5' : 'M7 3H3v4m14 0V3h-4M3 13v4h4m6 0h4v-4'} />
        </svg>
        {fullscreen ? 'Exit full screen' : 'Full screen'}
      </button>}
      {supportsTaskPiP() && <button type="button" onClick={togglePopout} disabled={opening}
        title="Picture-in-Picture">
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <rect x="1.5" y="3" width="17" height="14" rx="2" />
          <rect x="9" y="9" width="7" height="5.5" rx="1" fill="currentColor" />
        </svg>
        {popout ? 'Close pop-out' : 'Pop out'}
      </button>}
    </div>
    {error && <p className="focus-error" role="alert">{error}</p>}
  </>
}
