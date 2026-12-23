/**
 * Storage abstraction layer for focus-planner.
 * Supports: FSA (local), OneDrive, Google Drive.
 */
import {
  createSyncEngine,
  registerServiceWorker,
  oneDriveProvider,
  googleDriveProvider,
} from '../../packages/folder-sync/src/index.js'
import { createProvider, getProvider as getProviderDefinition, listProviders } from './registry.js'
import { PROVIDERS } from './providerTypes.js'
import { scaffoldAgentsDoc } from '../config/agentsDoc.js'
import { scaffoldAgentGate } from '../config/agentGate.js'
import { isAlternateBoardPath, PLAN_FILE } from '../config/branding.js'
import { getActiveTombstoneIds } from '../idTombstones.js'
import { recordDiagnosticEvent } from './diagnostics.js'

// Merge recently-deleted task IDs (tombstones) into a journal-ID skip set so a
// freed ID is not reused while it could still be resurrected by sync (#314).
function withTombstones(journalIds) {
  const out = new Set(journalIds || [])
  for (const id of getActiveTombstoneIds()) out.add(id)
  return out
}

export { parseTodos } from './fsa.js'

// Sync-target status vocabulary used by the planner UI. The service-worker
// engine reports lower-level states ({ connected, state }); the status shim
// below maps those onto these app-level values.
export const TARGET_STATUS = {
  DISCONNECTED: 'disconnected',
  PENDING: 'pending',
  SYNCING: 'syncing',
  SYNCED: 'synced',
  RECONNECT_NEEDED: 'reconnect-needed',
  ERROR: 'error',
}

export { PROVIDERS }

export function getProviderName(id) {
  return getProviderDefinition(id)?.label || id
}

export function getAvailableProviders() {
  return listProviders().map(provider => provider.type)
}

// ── Active provider singleton ──────────────────────────

let _provider = null
let _engine = null

const LOCAL_FOLDER_ID = 'browser-storage'

// OAuth client IDs — the same Microsoft/Google app registrations the planner
// has always used (redirect URI = origin + pathname, AppFolder scope), so the
// service-worker providers authenticate identically to the old main-thread ones.
const ONEDRIVE_CLIENT_ID = import.meta.env?.VITE_ONEDRIVE_CLIENT_ID
  || '4f22242f-c9a7-4a61-9208-8ca0e5ef8697'
const GOOGLE_CLIENT_ID = import.meta.env?.VITE_GOOGLE_CLIENT_ID
  || '1019840819252-jcrbpshgai7ror14pmimsv413qcuce17.apps.googleusercontent.com'

// Flat local adapter for the service-worker sync engine. It always delegates to
// the *current* active provider, so the engine's writes/reads, the IndexedDB
// mirror the SW pulls from, and the app's own reads all hit one source of truth.
const localAdapter = {
  id: 'planner-local',
  async init() { return true },
  async isReady() { return _provider != null },
  async getFolderName() {
    try { return _provider?.folderName?.() ?? 'Browser Storage' } catch { return 'Browser Storage' }
  },
  async readFile(name) {
    if (!_provider) return ''
    const v = await _provider.read(name)
    return v ?? ''
  },
  async writeFile(name, content) {
    if (!_provider) throw new Error('No provider set')
    try {
      await _provider.write(name, content)
    } catch (e) {
      // Surface quota/write failures in Diagnostics. QuotaExceededError here is
      // the classic "journals silently dropped because localStorage is full".
      const quota = e?.name === 'QuotaExceededError' || /quota/i.test(e?.message || '')
      recordDiagnosticEvent(
        quota ? 'quota' : 'write',
        `write failed: ${name}${quota ? ' (quota exceeded)' : ''} — ${e?.name || ''} ${e?.message || e}`.trim(),
      )
      throw e
    }
    return { mtime: Date.now() }
  },
  async deleteFile(name) {
    if (!_provider) return
    await _provider.remove(name)
  },
  async listFiles() {
    if (!_provider) return []
    if (typeof _provider.listAllPaths === 'function') return _provider.listAllPaths()
    return []
  },
}

// Options applied when the engine is first constructed. The Docs app (docs.html) sets
// `redirectUri` to the planner's root so an OAuth reconnect returns to the URI that is
// registered with Microsoft/Google (origin + '/'), not to /docs.html.
let _engineOpts = {}
export function configureEngine(opts = {}) {
  _engineOpts = { ..._engineOpts, ...opts }
}

function getEngine() {
  if (_engine) return _engine
  const providers = [oneDriveProvider({ clientId: ONEDRIVE_CLIENT_ID })]
  if (GOOGLE_CLIENT_ID) providers.push(googleDriveProvider({ clientId: GOOGLE_CLIENT_ID }))
  // Constructing the engine kicks off connected-flag refresh and OAuth-redirect
  // completion, and wires online/visibility nudges to the service worker.
  _engine = createSyncEngine({ localAdapter, providers, deferLocalInit: true, ..._engineOpts })
  // Record provider error transitions into Diagnostics (deduped per provider so
  // a stuck error doesn't spam the buffer). No-op unless diagnostics are enabled.
  try {
    const lastError = {}
    _engine.subscribe(s => {
      const provs = s?.providers || {}
      for (const [id, p] of Object.entries(provs)) {
        const msg = p?.state === 'error' ? (p.error || 'error') : ''
        if (msg && lastError[id] !== msg) {
          recordDiagnosticEvent('sync', `sync error [${id}]: ${msg}`)
        }
        lastError[id] = msg
      }
    })
  } catch { /* diagnostics must never break sync setup */ }
  return _engine
}

// ── Status shim ────────────────────────────────────────
// Map the SW engine's status `{ state, providers:{id:{connected,state,error}} }`
// onto the legacy shape App.jsx consumes:
// `{ aggregate, folders:{ [LOCAL_FOLDER_ID]:{ targets:{ id:{ status, message } } } } }`.

function mapTargetStatus(p, overall) {
  if (!p) return TARGET_STATUS.DISCONNECTED
  if (p.state === 'reconnect-required') return TARGET_STATUS.RECONNECT_NEEDED
  if (!p.connected) return TARGET_STATUS.DISCONNECTED
  if (overall === 'error' || p.state === 'error') return TARGET_STATUS.ERROR
  if (overall === 'syncing' || p.state === 'syncing') return TARGET_STATUS.SYNCING
  return p.state === 'synced' ? TARGET_STATUS.SYNCED : TARGET_STATUS.PENDING
}

const clock = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

// Neutral progress text for a target, separate from `message` (errors only):
// what the current cycle is doing, what is left, when it retries, and when it
// last finished a complete backup (#789).
function targetDetail(p, s, id) {
  if (!p?.connected) return ''
  const parts = []
  const progress = s?.state === 'syncing' && s?.progress?.provider === id ? s.progress : null
  if (progress?.phase === 'listing') parts.push('Checking for changes')
  else if (progress?.total) {
    parts.push(`${progress.phase === 'downloading' ? 'Downloading' : 'Uploading'} ${Math.min(progress.done, progress.total)} of ${progress.total}`)
  } else if (p.pending > 0) parts.push(`${p.pending} file(s) waiting`)
  if (p.retryAt && p.retryAt > Date.now()) parts.push(`retrying at ${clock(p.retryAt)}`)
  if (p.lastSuccess) parts.push(`last backed up ${clock(p.lastSuccess)}`)
  const text = parts.join(' · ')
  return text && text[0].toUpperCase() + text.slice(1)
}

// One line describing the last sync check, for verifying production behaviour:
// whether the cloud change probe worked, or why a full listing ran (#789).
export function describeCheck(c, s) {
  const running = s?.worker
  if (running && s?.expectedWorker && running !== s.expectedWorker) {
    return `Sync worker ${running} is out of date (this build needs ${s.expectedWorker}); updating`
  }
  if (!c) return `No sync check recorded yet · ${running || 'worker not reported yet'}`
  const secs = `${(c.ms / 1000).toFixed(1)} s`
  const probe = c.probe
    ? (c.probe.ok ? `delta ${c.probe.status} (${c.probe.items} item${c.probe.items === 1 ? '' : 's'}, ${c.probe.ms} ms)` : `delta failed: ${c.probe.error || c.probe.status}`)
    : 'no delta'
  const what = c.mode === 'unchanged'
    ? 'no remote changes, listing skipped'
    : c.mode === 'full'
      ? `full listing of ${c.files ?? '?'} files in ${((c.listMs || 0) / 1000).toFixed(1)} s (${c.why || 'first pass'})`
      : c.why || c.mode
  const moved = `↑${(c.uploaded || 0) + (c.deleted || 0)} ↓${c.downloaded || 0}`
  return `Last check ${clock(c.at)}: ${secs} · ${probe} · ${what} · ${moved} · ${c.worker || 'old worker'}`
}

function mapEngineStatus(s) {
  const provStates = s?.providers || {}
  const targets = {}
  for (const id of [PROVIDERS.ONEDRIVE, PROVIDERS.GOOGLE_DRIVE]) {
    const p = provStates[id]
    targets[id] = {
      status: mapTargetStatus(p, s?.state),
      message: p?.error || s?.error || '',
      detail: targetDetail(p, s, id),
      check: p?.connected ? describeCheck(p?.lastCheck, s) : '',
    }
  }
  const statuses = Object.values(targets).map(t => t.status)
  let aggregate = TARGET_STATUS.DISCONNECTED
  if (statuses.includes(TARGET_STATUS.RECONNECT_NEEDED)) {
    aggregate = TARGET_STATUS.RECONNECT_NEEDED
  } else if (s?.state === 'error' || statuses.includes(TARGET_STATUS.ERROR)) {
    aggregate = TARGET_STATUS.ERROR
  } else if (s?.state === 'syncing' || statuses.includes(TARGET_STATUS.SYNCING)) {
    aggregate = TARGET_STATUS.SYNCING
  } else if (statuses.includes(TARGET_STATUS.PENDING)) {
    aggregate = TARGET_STATUS.PENDING
  } else if (statuses.includes(TARGET_STATUS.SYNCED)) {
    aggregate = TARGET_STATUS.SYNCED
  }
  const detail = Object.values(targets).map(t => t.detail).find(Boolean) || ''
  return { aggregate, detail, folders: { [LOCAL_FOLDER_ID]: { targets } } }
}

export function setActiveProvider(p) { _provider = p }
export function getActiveProvider() { return _provider }
export function hasProvider() { return _provider !== null }

export function configureLocalFirstStorage() {
  const provider = createProvider(PROVIDERS.LOCAL_STORAGE)
  setActiveProvider(provider)
  return provider
}

export function getLocalFolderId() {
  return LOCAL_FOLDER_ID
}

export function getSyncStatus() {
  return mapEngineStatus(getEngine().status)
}

// Structural equality for the mapped status shape produced by mapEngineStatus:
// `{ aggregate, folders: { [id]: { targets: { [t]: { status, message } } } } }`.
// Used to dedupe the status stream (see subscribeSyncStatus).
export function syncStatusEqual(a, b) {
  if (a === b) return true
  if (!a || !b) return false
  if (a.aggregate !== b.aggregate) return false
  if ((a.detail || '') !== (b.detail || '')) return false
  const fa = a.folders || {}
  const fb = b.folders || {}
  const folderIds = new Set([...Object.keys(fa), ...Object.keys(fb)])
  for (const fid of folderIds) {
    const ta = fa[fid]?.targets || {}
    const tb = fb[fid]?.targets || {}
    const targetIds = new Set([...Object.keys(ta), ...Object.keys(tb)])
    for (const tid of targetIds) {
      if ((ta[tid]?.status || '') !== (tb[tid]?.status || '')) return false
      if ((ta[tid]?.message || '') !== (tb[tid]?.message || '')) return false
      if ((ta[tid]?.detail || '') !== (tb[tid]?.detail || '')) return false
      if ((ta[tid]?.check || '') !== (tb[tid]?.check || '')) return false
    }
  }
  return true
}

export function subscribeSyncStatus(listener) {
  // The service worker re-emits status on every sync nudge/retry, and
  // mapEngineStatus builds a fresh object each time. Forwarding those verbatim
  // makes React re-render the whole board on every tick; while a provider is
  // stuck in `syncing` ("Backing up…") this becomes a re-render storm that
  // keeps list rows from ever settling, so clicks and edits never land (#400).
  // Dedupe by value so the listener only fires when the meaningful status
  // actually changes. (Remote-change refreshes flow via onLocalChange, which
  // subscribes to the engine separately and is unaffected.)
  let prev = null
  return getEngine().subscribe(s => {
    const mapped = mapEngineStatus(s)
    if (prev !== null && syncStatusEqual(prev, mapped)) return
    prev = mapped
    try { listener(mapped) } catch { /* ignore */ }
  })
}

export async function restoreSyncTargets() {
  // Merely constructing the engine refreshes connected-provider flags and
  // completes any in-flight OAuth redirect; the SW handles push+pull from there.
  await getEngine().initLocal()
}

export function startAutoSync() {
  // No-op: the service worker drives sync via Background/Periodic Sync plus
  // online/visibility/write nudges. Kept for API compatibility with App.jsx.
  getEngine()
}

export async function connectSyncTarget(targetId) {
  // Redirects to the provider's sign-in; the flow resumes after redirect back.
  return getEngine().connect(targetId)
}

export async function disconnectSyncTarget(targetId) {
  return getEngine().disconnect(targetId)
}

export async function syncNow() {
  return getEngine().syncNow()
}

export function onLocalChange(listener) {
  let lastAt = 0
  return getEngine().subscribe(s => {
    const ru = s?.lastRemoteUpdate
    if (ru && ru.at && ru.at !== lastAt) {
      lastAt = ru.at
      try { listener(ru.name) } catch { /* ignore */ }
    }
  })
}

/**
 * Register the folder-sync service worker (served from the app origin at
 * /folder-sync/ by the copy-sw build step). Call once on app start.
 */
export async function registerSyncWorker() {
  const base = (import.meta.env?.BASE_URL || '/').replace(/\/$/, '')
  return registerServiceWorker(`${base}/folder-sync/sw.js`, {
    type: 'module',
    scope: `${base}/folder-sync/`,
    // Diagnostics and sync behavior live in imported modules. Bypass the HTTP
    // cache during update checks so a deployment cannot strand an older graph.
    updateViaCache: 'none',
  }).then(reg => {
    // register() with an unchanged URL never re-checks the script, and nothing
    // navigates into /folder-sync/, so check for a new sync worker on every app
    // load; a deploy must not leave the previous worker running (#789).
    reg?.update?.().catch(() => {})
    return reg
  })
}

/** Build identifier injected at build time (see vite.config.js). */
export function getBuildId() {
  /* global __APP_BUILD__ */
  try { return typeof __APP_BUILD__ !== 'undefined' ? __APP_BUILD__ : 'dev' } catch { return 'dev' }
}

/**
 * Force every registered service worker to check for a new version and take
 * over immediately, then resolve. The caller should reload the page afterwards
 * so the freshly-activated workers (and freshly-fetched assets) are in control.
 *
 * This is the user-facing fix for "my phone is on a stale build": installed
 * PWAs don't reliably check for SW updates on their own, so a manual nudge is
 * the most dependable way to pull the latest sync logic.
 *
 * @returns {Promise<{updated:boolean}>} updated=true if a new worker was found.
 */
export async function updateApp() {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) {
    return { updated: false }
  }
  let updated = false
  try {
    const regs = await navigator.serviceWorker.getRegistrations()
    await Promise.all(regs.map(async (reg) => {
      try {
        await reg.update()
        // A waiting/installing worker means a newer version was fetched. Both
        // our SWs call skipWaiting() on install, but nudge any waiting one too.
        const next = reg.waiting || reg.installing
        if (next) {
          updated = true
          try { next.postMessage?.({ type: 'skip-waiting' }) } catch { /* ignore */ }
        }
      } catch { /* ignore a single registration failure */ }
    }))
  } catch { /* ignore */ }
  return { updated }
}

// ── Delegating API (unchanged surface for App.jsx) ─────

export function isSupported() {
  // Always true — cloud providers are fallback for unsupported browsers
  return true
}

export function folderName() {
  return _provider?.folderName() ?? ''
}

export async function pick() {
  if (!_provider) throw new Error('No provider set')
  return _provider.pick()
}

export async function restore() {
  if (!_provider) return null
  return _provider.restore()
}

export async function scaffold() {
  if (!_provider) throw new Error('No provider set')
  return _provider.scaffold()
}

// Ensure the active source has an up-to-date AGENTS.md describing the data
// schema, so the folder is self-documenting for any external agent. Version-
// gated and idempotent: writes only when the file is missing or outdated.
// Also seeds the agent gate (#288) if the folder has none — that one is only
// ever created, never refreshed, because the user owns its contents.
export async function ensureAgentsDoc() {
  if (!_provider) return
  const read = (p) => _provider.read(p)
  const write = (p, c) => _provider.write(p, c)
  await scaffoldAgentsDoc(read, write)
  await scaffoldAgentGate(read, write)
}

export async function read(path) {
  if (!_provider) throw new Error('No provider set')
  return _provider.read(path)
}

export async function write(path, content) {
  if (!_provider) throw new Error('No provider set')
  if (isAlternateBoardPath(path)) {
    const message = `Alternate board ${path} is read-only in Planner. Use ${PLAN_FILE} for task edits.`
    recordDiagnosticEvent('write', message)
    throw new Error(message)
  }
  // Route through the engine: writes the active provider, mirrors to IndexedDB,
  // enqueues the file, and nudges the service worker to sync.
  await getEngine().writeFile(path, content)
}

export async function remove(path) {
  if (!_provider) throw new Error('No provider set')
  await getEngine().deleteFile(path)
}

export async function getFiles() {
  if (!_provider) throw new Error('No provider set')
  return _provider.getFiles()
}

export async function checkJournal(taskId) {
  if (!_provider) throw new Error('No provider set')
  return _provider.checkJournal(taskId)
}

export async function getTodos(path) {
  const content = await read(path)
  const { parseTodos } = await import('./fsa.js')
  return parseTodos(content)
}

export async function maxJournalId() {
  if (!_provider) throw new Error('No provider set')
  return _provider.maxJournalId()
}

export async function journalIds() {
  if (!_provider) throw new Error('No provider set')
  const ids = _provider.journalIds ? await _provider.journalIds() : new Set()
  return withTombstones(ids)
}
