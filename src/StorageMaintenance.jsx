import { useState } from 'react'
import * as storage from './storage/storage.js'
import { cleanupCategory, downloadArchive, makeFileArchive } from './storage/fileCleanup.js'
import { RESET_CONFIRMED_KEY, RESET_CONFIRMATION } from './storage/reset.js'

export default function StorageMaintenance({ showClutter, onShowClutter, onDataChanged }) {
  const [candidates, setCandidates] = useState(null)
  const [selected, setSelected] = useState(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [archived, setArchived] = useState(false)
  // In-app confirmation: native confirm() is suppressed or auto-dismissed in
  // embedded and automated browsers, which made Reset look dead (#875).
  const [confirming, setConfirming] = useState(null)
  const canList = typeof storage.getActiveProvider()?.listAllPaths === 'function'
  const reset = () => {
    setConfirming(null)
    try {
      sessionStorage.setItem(RESET_CONFIRMED_KEY, '1')
      window.location.assign(`${import.meta.env.BASE_URL}reset.html`)
    } catch (error) {
      console.error('Could not start reset:', error)
      setError(error.message || 'Could not start reset')
    }
  }

  const run = async action => {
    setBusy(true)
    setError('')
    setMessage('')
    try { await action() }
    catch (error) {
      console.error('Planner maintenance failed:', error)
      setError(error.message || 'Maintenance failed')
    } finally { setBusy(false) }
  }
  const changeSelection = next => { setSelected(next); setArchived(false); setConfirming(null) }
  const scan = () => run(async () => {
    const paths = await storage.getActiveProvider().listAllPaths()
    setCandidates(paths.filter(path => cleanupCategory(path)).sort())
    changeSelection(new Set())
  })
  const archive = () => run(async () => {
    downloadArchive(await makeFileArchive([...selected], path => storage.read(path)))
    setArchived(true)
    setMessage('Recovery archive downloaded. Keep it before deleting these files.')
  })
  const remove = () => {
    setConfirming(null)
    if (!selected.size || !archived) return
    run(async () => {
      for (const path of selected) {
        await storage.remove(path)
        setCandidates(previous => previous.filter(item => item !== path))
        setSelected(previous => { const next = new Set(previous); next.delete(path); return next })
      }
      setArchived(false)
      setMessage('Selected files deleted locally. Wait for backup to finish before resetting so the deletions reach the cloud.')
      onDataChanged?.()
    })
  }

  return <div className="settings-dialog-section">
    <h3 className="settings-dialog-section-title">Clean up &amp; reset</h3>
    <label>
      <input type="checkbox" checked={showClutter} onChange={event => onShowClutter(event.target.checked)} />
      {' '}Show technical files in the sidebar
    </label>
    <p className="settings-dialog-subtle">Support view: list every file, including personal folders and read-only alternate boards. Hidden files are kept and still backed up.</p>
    {canList && <>
      <button className="storage-footer-btn sync-target-action" disabled={busy} onClick={scan}>Review cleanup candidates</button>
      {candidates && <>
        <p className="settings-dialog-subtle">{candidates.length} candidate files. Nothing is selected automatically. Conflict copies, Docs, and live task journals are not cleanup candidates. Old backups may contain unique edits.</p>
        <button className="storage-footer-btn sync-target-action" disabled={busy} onClick={() => changeSelection(new Set(candidates))}>Select all candidates</button>
        {['Tooling leftovers', 'Old backup copies'].map(category =>
          <button key={category} className="storage-footer-btn sync-target-action" disabled={busy} onClick={() => changeSelection(new Set(candidates.filter(path => cleanupCategory(path) === category)))}>
            Select {category.toLowerCase()}
          </button>,
        )}
        <ul className="settings-files-list">
          {candidates.map(path => <li key={path} className="settings-files-row">
            <label><input type="checkbox" disabled={busy} checked={selected.has(path)} onChange={event => {
              const next = new Set(selected)
              if (event.target.checked) next.add(path)
              else next.delete(path)
              changeSelection(next)
            }} /> {path}</label>
          </li>)}
        </ul>
        <p>{selected.size} selected</p>
        <button className="storage-footer-btn sync-target-action" disabled={busy || !selected.size} onClick={archive}>Download selected files for recovery</button>
        <button className="storage-footer-btn settings-files-clear" disabled={busy || !selected.size || !archived} onClick={() => setConfirming('delete')}>Delete selected files</button>
        {confirming === 'delete' && <div role="alertdialog" aria-label="Confirm deletion" className="settings-dialog-confirm">
          <p>Delete these {selected.size} selected files from the active source and connected backups? Keep the downloaded recovery archive. Journals and conflict copies not selected here stay intact. Wait for backup to finish before resetting.</p>
          <button className="storage-footer-btn settings-files-clear" disabled={busy} onClick={remove}>Delete {selected.size} files</button>
          <button className="storage-footer-btn sync-target-action" onClick={() => setConfirming(null)}>Cancel</button>
        </div>}
      </>}
    </>}
    {busy && <p role="status">Working...</p>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert" className="storage-footer-error">{error}</p>}
    <p className="settings-dialog-subtle">Clear this browser and sign out. Cloud backups are kept.</p>
    <button className="storage-footer-btn sync-target-action" disabled={busy} onClick={() => setConfirming('reset')}>Reset &amp; sign out</button>
    {confirming === 'reset' && <div role="alertdialog" aria-label="Confirm reset" className="settings-dialog-confirm">
      <p>{RESET_CONFIRMATION} You stay signed out afterwards, so you can clean up the cloud folder before signing in again.</p>
      <button className="storage-footer-btn settings-files-clear" onClick={reset}>Reset this browser now</button>
      <button className="storage-footer-btn sync-target-action" onClick={() => setConfirming(null)}>Cancel</button>
    </div>}
  </div>
}
