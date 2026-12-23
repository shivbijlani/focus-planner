import { describe, expect, it, vi } from 'vitest'

const engineStatus = vi.hoisted(() => ({ current: {}, writeFile: vi.fn() }))
vi.mock('../../packages/folder-sync/src/index.js', async importOriginal => ({
  ...await importOriginal(),
  createSyncEngine: () => ({
    get status() { return engineStatus.current },
    subscribe: listener => { listener(engineStatus.current); return () => {} },
    writeFile: engineStatus.writeFile,
  }),
}))

import { TARGET_STATUS, PROVIDERS, syncStatusEqual, getSyncStatus, setActiveProvider, read, write } from './storage.js'

const LOCAL_FOLDER_ID = 'browser-storage'

function status(oneDrive, googleDrive = TARGET_STATUS.DISCONNECTED, aggregate) {
  return {
    aggregate: aggregate ?? oneDrive,
    folders: {
      [LOCAL_FOLDER_ID]: {
        targets: {
          [PROVIDERS.ONEDRIVE]: { status: oneDrive, message: '' },
          [PROVIDERS.GOOGLE_DRIVE]: { status: googleDrive, message: '' },
        },
      },
    },
  }
}

describe('syncStatusEqual', () => {
  it('does not call an idle, connected provider backed up before a worker result', () => {
    engineStatus.current = { state: 'idle', providers: { onedrive: { connected: true, state: 'idle' } } }
    expect(getSyncStatus().aggregate).toBe(TARGET_STATUS.PENDING)
  })

  it('preserves readable alternate boards and rejects app writes before sync can queue them', async () => {
    const existing = new Map([['planner-rave.md', 'Existing alternate board']])
    setActiveProvider({ read: async path => existing.get(path) })
    engineStatus.writeFile.mockClear()
    try {
      expect(await read('planner-rave.md')).toBe('Existing alternate board')
      await expect(write('planner-rave.md', 'edit')).rejects.toThrow('is read-only')
      await expect(write('Planner-New-Machine.MD', 'new board')).rejects.toThrow('is read-only')
      expect(engineStatus.writeFile).not.toHaveBeenCalled()

      await write('planner.md', 'canonical board')
      await write('planner-completed.md', 'canonical archive')
      await write('Career/planner-notes.md', 'unrelated document')
      expect(engineStatus.writeFile.mock.calls).toEqual([
        ['planner.md', 'canonical board'],
        ['planner-completed.md', 'canonical archive'],
        ['Career/planner-notes.md', 'unrelated document'],
      ])
    } finally {
      setActiveProvider(null)
    }
  })
  it('shows pending counts and does not let a busy target hide another target failure', () => {
    engineStatus.current = { state: 'syncing', providers: {
      onedrive: { connected: true, state: 'syncing', pending: 141 },
      'google-drive': { connected: false, state: 'reconnect-required', error: 'reconnect-required' },
    } }
    const status = getSyncStatus()
    expect(status.aggregate).toBe(TARGET_STATUS.RECONNECT_NEEDED)
    expect(status.folders['browser-storage'].targets.onedrive.message).toBe('')
    expect(status.folders['browser-storage'].targets.onedrive.detail).toBe('141 file(s) waiting')
  })
  it('describes the last check so production can show whether the delta probe worked (#789)', () => {
    const at = new Date(2026, 11, 22, 15, 5).getTime()
    engineStatus.current = { state: 'synced', providers: {
      onedrive: { connected: true, state: 'synced', pending: 0, lastCheck: { at, ms: 420, mode: 'unchanged', probe: { ok: true, status: 200, items: 0, ms: 380 }, uploaded: 0, downloaded: 0, worker: 'sync-3' } },
    } }
    expect(getSyncStatus().folders['browser-storage'].targets.onedrive.check)
      .toMatch(/^Last check 3:05.*: 0\.4 s · delta 200 \(0 items, 380 ms\) · no remote changes, listing skipped · ↑0 ↓0 · sync-3$/)
    engineStatus.current.providers.onedrive.lastCheck = { at, ms: 9100, mode: 'full', why: 'delta refused: invalidRequest', probe: { ok: false, status: 400, error: 'invalidRequest' }, files: 1212, listMs: 8000, uploaded: 1, downloaded: 0, worker: 'sync-3' }
    expect(getSyncStatus().folders['browser-storage'].targets.onedrive.check)
      .toContain('delta failed: invalidRequest · full listing of 1212 files in 8.0 s (delta refused: invalidRequest) · ↑1 ↓0')
  })
  it('always shows which sync worker is running, and flags one left over from an older deploy (#789)', () => {
    engineStatus.current = { state: 'idle', expectedWorker: 'sync-4', providers: { onedrive: { connected: true, state: 'idle' } } }
    expect(getSyncStatus().folders['browser-storage'].targets.onedrive.check)
      .toBe('No sync check recorded yet · worker not reported yet')
    engineStatus.current = { state: 'syncing', worker: 'sync-3', expectedWorker: 'sync-4', providers: { onedrive: { connected: true, state: 'syncing', pending: 172 } } }
    expect(getSyncStatus().folders['browser-storage'].targets.onedrive.check)
      .toBe('Sync worker sync-3 is out of date (this build needs sync-4); updating')
    engineStatus.current = { state: 'synced', worker: 'sync-4', expectedWorker: 'sync-4', providers: { onedrive: { connected: true, state: 'synced', pending: 0 } } }
    expect(getSyncStatus().folders['browser-storage'].targets.onedrive.check)
      .toBe('No sync check recorded yet · sync-4')
  })
  it('shows live progress, the next retry, and the last complete backup (#789)', () => {
    const lastSuccess = new Date(2026, 11, 22, 14, 5).getTime()
    engineStatus.current = { state: 'syncing', progress: { provider: 'onedrive', phase: 'downloading', done: 12, total: 40 }, providers: {
      onedrive: { connected: true, state: 'syncing', pending: 3, lastSuccess },
    } }
    let status = getSyncStatus()
    expect(status.folders['browser-storage'].targets.onedrive.detail).toMatch(/^Downloading 12 of 40 · last backed up 2:05/)
    expect(status.detail).toBe(status.folders['browser-storage'].targets.onedrive.detail)
    engineStatus.current = { state: 'error', providers: {
      onedrive: { connected: true, state: 'error', error: '1 file(s) could not be backed up: journal/x.md (OneDrive write failed: 400)', pending: 1, retryAt: Date.now() + 60_000, lastSuccess },
    } }
    status = getSyncStatus()
    expect(status.folders['browser-storage'].targets.onedrive.message).toContain('journal/x.md')
    expect(status.folders['browser-storage'].targets.onedrive.detail).toMatch(/^1 file\(s\) waiting · retrying at .* · last backed up 2:05/)
  })
  it('surfaces local replica failures rather than showing idle connected targets as backed up', () => {
    engineStatus.current = {
      state: 'error',
      error: 'Local IndexedDB write failed',
      providers: {
        onedrive: { connected: true, state: 'idle' },
        'google-drive': { connected: true, state: 'idle' },
      },
    }
    const mapped = getSyncStatus()
    expect(mapped.aggregate).toBe(TARGET_STATUS.ERROR)
    for (const target of Object.values(mapped.folders[LOCAL_FOLDER_ID].targets)) {
      expect(target.status).toBe(TARGET_STATUS.ERROR)
      expect(target.message).toBe('Local IndexedDB write failed')
    }
  })
  it('treats two freshly-built identical statuses as equal (dedupe case)', () => {
    // The SW re-emits status on every nudge; mapEngineStatus returns a new
    // object each time. Different references, same meaning must compare equal.
    const a = status(TARGET_STATUS.SYNCING)
    const b = status(TARGET_STATUS.SYNCING)
    expect(a).not.toBe(b)
    expect(syncStatusEqual(a, b)).toBe(true)
  })

  it('detects a changed aggregate', () => {
    expect(
      syncStatusEqual(status(TARGET_STATUS.SYNCING), status(TARGET_STATUS.SYNCED)),
    ).toBe(false)
  })

  it('detects a changed per-target status', () => {
    const a = status(TARGET_STATUS.SYNCED, TARGET_STATUS.SYNCED, TARGET_STATUS.SYNCED)
    const b = status(TARGET_STATUS.SYNCED, TARGET_STATUS.ERROR, TARGET_STATUS.SYNCED)
    expect(syncStatusEqual(a, b)).toBe(false)
  })

  it('detects a changed per-target message', () => {
    const a = status(TARGET_STATUS.ERROR)
    const b = status(TARGET_STATUS.ERROR)
    b.folders[LOCAL_FOLDER_ID].targets[PROVIDERS.ONEDRIVE].message = 'quota exceeded'
    expect(syncStatusEqual(a, b)).toBe(false)
  })

  it('ignores non-status fields like lastRemoteUpdate', () => {
    // mapEngineStatus drops lastRemoteUpdate, but guard against a caller that
    // passes extra keys: equality is defined purely over aggregate + targets.
    const a = { ...status(TARGET_STATUS.SYNCING), lastRemoteUpdate: { name: 'a', at: 1 } }
    const b = { ...status(TARGET_STATUS.SYNCING), lastRemoteUpdate: { name: 'b', at: 2 } }
    expect(syncStatusEqual(a, b)).toBe(true)
  })

  it('handles null / identity', () => {
    const a = status(TARGET_STATUS.SYNCED)
    expect(syncStatusEqual(a, a)).toBe(true)
    expect(syncStatusEqual(null, a)).toBe(false)
    expect(syncStatusEqual(a, null)).toBe(false)
  })
})
