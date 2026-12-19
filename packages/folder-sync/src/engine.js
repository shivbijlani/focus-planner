// Engine — the consumer-facing API.
// - All reads/writes go to the local adapter immediately.
// - Writes enqueue the filename for the SW to sync.
// - OAuth consent flows are launched here (main thread).
// - Status events come back from the SW via BroadcastChannel.

import { enqueue, peekAll } from './queue.js'
import { getTokens, clearTokens } from './auth/tokenStore.js'
import { idbGet, idbKeys, idbDel } from './idb.js'
import { isConsumerVisibleMirrorPath, syncStateKeysForProvider, planMirrorSync } from './reconcile.js'
import { diag } from '../../diagnostics/src/index.js'
import { readLocalSnapshot, saveLocalReplica, readAppliedContent, rememberAppliedContent } from './localReplica.js'
import { docsBindingKey, docsOwnerKey, isDocsSensitivePath } from './docsOwnership.js'

const CHANNEL = 'folder-sync'
const META_STORE = 'meta'
const INTENDED_KEY = 'folder-sync:intended-providers'
const AUTO_RECONNECT_FLAG = 'folder-sync:auto-reconnected'
const AUTO_RECONNECT_LOG = 'folder-sync:auto-reconnect-log'
const AUTO_RECONNECT_WINDOW_MS = 10 * 60_000
const AUTO_RECONNECT_MAX = 2

export function recentAutoReconnects(providerId, now = Date.now()) {
  try {
    const raw = sessionStorage.getItem(`${AUTO_RECONNECT_LOG}:${providerId}`)
    const list = raw ? JSON.parse(raw) : []
    return Array.isArray(list) ? list.filter(t => now - t < AUTO_RECONNECT_WINDOW_MS) : []
  } catch { return [] }
}

function readIntended() {
  if (typeof localStorage === 'undefined') return new Set()
  try {
    const raw = localStorage.getItem(INTENDED_KEY)
    return new Set(raw ? JSON.parse(raw) : [])
  } catch { return new Set() }
}
function writeIntended(set) {
  if (typeof localStorage === 'undefined') return
  try { localStorage.setItem(INTENDED_KEY, JSON.stringify([...set])) } catch { /* ignore */ }
}
function addIntended(id) {
  const s = readIntended(); s.add(id); writeIntended(s)
}
function removeIntended(id) {
  const s = readIntended(); s.delete(id); writeIntended(s)
}

// Clear a provider's sync state: per-file remote mtimes (`mtime:<id>:<name>`),
// its pending push list and its first-contact seed marker. Called on disconnect
// so a later reconnect re-compares against the remote from scratch (and re-seeds
// a full backup) instead of trusting stale state from the previous session.
async function clearProviderSyncMeta(providerId) {
  try {
    const keys = await idbKeys(META_STORE)
    for (const k of syncStateKeysForProvider(keys, providerId)) {
      await idbDel(META_STORE, k)
    }
  } catch { /* ignore */ }
}

// Parse an OAuth redirect response from the current URL. Auth-code flows put
// `code` + `state` in the query string; the token model (Google) puts
// `access_token` or `error` + `state` in the fragment. Returns a
// URLSearchParams (with a `fromFragment` flag) or null when there is none.
export function readAuthResponseParams(location) {
  if (!location) return null
  const query = new URLSearchParams(location.search || '')
  if (query.has('code') && query.has('state')) {
    query.fromFragment = false
    return query
  }
  const hash = (location.hash || '').replace(/^#/, '')
  if (!hash) return null
  const frag = new URLSearchParams(hash)
  if (frag.has('state') && (frag.has('access_token') || frag.has('error'))) {
    frag.fromFragment = true
    return frag
  }
  return null
}

function isEditingText() {
  if (typeof document === 'undefined') return false
  const el = document.activeElement
  if (!el || el === document.body) return false
  if (el.isContentEditable) return true
  const tag = (el.tagName || '').toLowerCase()
  return tag === 'textarea' || tag === 'input' || tag === 'select'
}

export function createSyncEngine({ localAdapter, providers = [], deferLocalInit = false, redirectUri = (typeof window !== 'undefined' ? window.location.origin + window.location.pathname : '') }) {
  if (!localAdapter) throw new Error('createSyncEngine: localAdapter is required')

  const providerMap = new Map(providers.map(p => [p.id, p]))
  const listeners = new Set()
  let status = {
    state: 'idle',
    lastSync: null,
    error: null,
    providers: {}, // providerId -> { connected, state, error }
  }
  let resolveLocalReady
  const localReady = new Promise(resolve => { resolveLocalReady = resolve })
  let preparingLocal = null
  let followUpTimer = null
  function reportLocalError(error) {
    console.error('[folder-sync] local replica failed:', error)
    status = { ...status, state: 'error', error: error.message || String(error) }
    emit()
  }

  // Listen for SW status broadcasts.
  if (typeof BroadcastChannel !== 'undefined') {
    const bc = new BroadcastChannel(CHANNEL)
    bc.onmessage = (evt) => {
      if (!evt.data || evt.data.type !== 'status') return
      const prev = status
      status = { ...status, ...evt.data.status }
      emit()
      maybeAutoReconnect()
      // A sync cycle just reported back (it carries a lastSync timestamp). The
      // SW pulls remote changes into the IDB mirror and relies on a live
      // `remote-update` message to copy them into the active store — but that
      // message is easily missed on mobile/background. Replay the mirror into
      // the active store so pulled files (e.g. journals) actually surface.
      const newStatus = evt.data.status || {}
      clearTimeout(followUpTimer)
      followUpTimer = null
      // Background Sync registration is durable, not an immediate scheduler.
      // Keep budget-limited batches moving while an app window is still open.
      if (newStatus.lastSync && newStatus.state === 'syncing') {
        followUpTimer = setTimeout(() => {
          followUpTimer = null
          nudgeSW('pending').catch(reportLocalError)
        }, 1000)
      }
      if (newStatus.lastSync && newStatus.lastSync !== prev.lastSync) {
        reconcileMirrorToLocal().catch(() => {})
      }
    }
  }

  // Listen for "remote-update" messages: SW pulled a remote change into
  // the IDB mirror; sync it back into the consumer-visible local adapter.
  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', async (evt) => {
      const msg = evt.data
      if (!msg || msg.type !== 'remote-update') return
      await localReady
      try { await reconcileMirrorEntry(msg.name) } catch (error) { reportLocalError(error); return }
      // Tell consumer to refresh
      for (const fn of listeners) {
        try { fn({ ...status, lastRemoteUpdate: { name: msg.name, at: Date.now() } }) } catch { /* ignore */ }
      }
    })
  }

  function emit() {
    for (const fn of listeners) {
      try { fn(status) } catch { /* ignore */ }
    }
  }

  // ONE lane for every operation that touches both the active store and the mirror: a local
  // write/delete (active first, then mirror) and the two mirror→active replays below. Without it a
  // replay that lands between a local write's two awaits sees active ≠ mirror and copies the OLD
  // mirror content back over the new active file -- a lost write the UI then re-reads (#826: a
  // task added within a second of load vanished from the board).
  let lane = Promise.resolve()
  function exclusive(fn) {
    const run = lane.then(fn, fn)
    lane = run.then(() => {}, () => {})
    return run
  }

  function reconcileMirrorEntry(name, verifySource = () => {}) {
    return exclusive(async () => {
      verifySource()
      const rec = await idbGet(META_STORE, `local:${name}`)
      if (!rec) return 'skip'
      const owner = await idbGet(META_STORE, docsOwnerKey(name))
      if (isDocsSensitivePath(name) && (!owner || !localAdapter.sourceKey || localAdapter.sourceKey() !== owner)) {
        throw new Error(`Docs mirror belongs to a different storage source: ${name}`)
      }
      verifySource()
      const activeContent = await localAdapter.readFile(name)
      const applied = await readAppliedContent(name)
      verifySource()
      // Divergence from the last copy we applied means the file was edited or
      // recovered externally. Import it instead of replaying older cached data.
      if (activeContent !== '' && activeContent != null &&
          activeContent !== rec.content && (!applied || activeContent !== applied.content)) {
        const merged = await saveLocalReplica(name, activeContent, { importing: true, sourceKey: isDocsSensitivePath(name) ? owner : undefined })
        verifySource()
        if (merged !== activeContent) await localAdapter.writeFile(name, merged)
        await rememberAppliedContent(name, merged)
        await enqueue(name)
        nudgeSW('external-edit').catch(reportLocalError)
        return 'write'
      }
      const action = planMirrorSync({
        mirrorDeleted: !!rec.deleted,
        mirrorContent: rec.content,
        activeContent,
      })
      if (action === 'write') await localAdapter.writeFile(name, rec.content)
      else if (action === 'delete') await localAdapter.deleteFile(name)
      await rememberAppliedContent(name, rec.deleted ? null : rec.content)
      return action
    })
  }

  // Replay the SW's IDB mirror into the consumer-visible active store. This
  // repairs the case where the SW pulled remote files into the mirror but the
  // live `remote-update` message never reached a window (background sync, no
  // controlled client) — the classic "journals synced but I don't see them"
  // bug. Safe: only rehydrates/updates diverged files and propagates missed
  // deletions; it never clobbers an up-to-date file (see planMirrorSync).
  let reconcilingMirror = false
  async function reconcileMirrorToLocal() {
    await localReady
    if (reconcilingMirror) return
    reconcilingMirror = true
    try {
      const keys = await idbKeys(META_STORE)
      const changed = []
      let scanned = 0
      let skipped = 0
      let writes = 0
      let deletes = 0
      for (const k of keys) {
        if (typeof k !== 'string' || !k.startsWith('local:')) continue
        const name = k.slice('local:'.length)
        // Sidecars are service-worker merge metadata. Copying their routine
        // rewrites into the app store only triggers a no-op file-tree refresh.
        if (!isConsumerVisibleMirrorPath(name)) continue
        scanned++
        let outcome
        try { outcome = await reconcileMirrorEntry(name) } catch (error) {
          if (!isDocsSensitivePath(name)) throw error
          reportLocalError(error)
          continue
        }
        if (outcome === 'write') { changed.push(name); writes++ } else if (outcome === 'delete') { changed.push(name); deletes++ } else skipped++
      }
      diag('folder-sync.reconcile', 'mirror-reconcile-summary', {
        scanned,
        skipped,
        writes,
        deletes,
      })
      // Notify listeners so the UI re-reads affected files and refreshes the
      // tree. Use a strictly increasing timestamp so per-file dedupe downstream
      // (storage.onLocalChange tracks the last `at`) fires for every change.
      let at = Date.now()
      for (const name of changed) {
        const snapshot = { ...status, lastRemoteUpdate: { name, at: at++ } }
        for (const fn of listeners) {
          try { fn(snapshot) } catch { /* ignore */ }
        }
      }
    } catch (error) { reportLocalError(error) } finally {
      reconcilingMirror = false
    }
  }

  async function getSyncSwRegistration() {
    if (typeof navigator === 'undefined' || !navigator.serviceWorker) return null
    try {
      const regs = await navigator.serviceWorker.getRegistrations()
      // Prefer the SW whose scope ends with '/folder-sync/' (our registered scope).
      return regs.find(r => r.scope && r.scope.includes('/folder-sync/')) || null
    } catch {
      return null
    }
  }

  async function nudgeSW(reason = 'write') {
    await localReady
    const reg = await getSyncSwRegistration()
    if (!reg) return
    const sw = reg.active || reg.waiting || reg.installing
    if (!sw) return
    const intended = readIntended()
    const providerConfigs = providers
      .filter(p => intended.has(p.id))
      .map(p => ({ id: p.id, clientId: p.clientId }))
    sw.postMessage({ type: 'sync', reason, providers: providerConfigs, sourceKey: localAdapter.sourceKey?.() })
  }

  async function docsBarrier(providerId, mode, paths = []) {
    const source = localAdapter.sourceIdentity?.()
    const sourceKey = localAdapter.sourceKey?.()
    const verifySource = () => {
      if (localAdapter.sourceIdentity && localAdapter.sourceIdentity() !== source) {
        throw new Error('Docs storage source changed during sync; retry in the current source')
      }
      if (localAdapter.sourceKey && localAdapter.sourceKey() !== sourceKey) {
        throw new Error('Docs storage source changed during sync; retry in the current source')
      }
    }
    await localReady
    verifySource()
    const provider = providerMap.get(providerId)
    if (!provider || !readIntended().has(providerId)) throw new Error('Connect the Docs storage backup before syncing')
    let legacySeeds
    let localDocs
    if (mode === 'pull' && sourceKey && localAdapter.listFiles) {
      legacySeeds = {}
      const names = await localAdapter.listFiles()
      verifySource()
      localDocs = names.filter(name => name.startsWith('docs/'))
      for (const name of names.filter(name => /^docs\/d-[a-z0-9]{6,40}\/review\.json$/.test(name))) {
        legacySeeds[name] = await localAdapter.readFile(name)
        verifySource()
      }
    }
    const reg = await getSyncSwRegistration()
    const sw = reg?.active
    if (!sw) throw new Error('Docs sync worker is unavailable')
    const channel = new MessageChannel()
    let timer
    const reply = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Docs sync timed out; retry')), 180000)
      channel.port1.onmessage = event => {
        if (event.data?.ok) resolve(event.data)
        else reject(new Error(event.data?.error || 'Docs sync failed'))
      }
      channel.port1.onmessageerror = () => reject(new Error('Invalid Docs sync response'))
    })
    try {
      sw.postMessage({
        type: 'docs-barrier',
        provider: { id: provider.id, clientId: provider.clientId },
        mode,
        paths,
        sourceKey,
        legacySeeds,
        localDocs,
      }, [channel.port2])
      const result = await reply
      verifySource()
      for (const name of result.changed || []) {
        const before = await readLocalSnapshot(name)
        verifySource()
        await reconcileMirrorEntry(name, verifySource)
        const after = await readLocalSnapshot(name)
        const active = await localAdapter.readFile(name)
        if (before.content !== after.content || (active ?? '') !== (after.content ?? '')) {
          throw new Error(`Docs file changed while applying sync: ${name}`)
        }
      }
      return result
    } finally {
      clearTimeout(timer)
      channel.port1.close()
    }
  }

  async function refreshConnectedFlags() {
    const connected = {}
    for (const p of providers) {
      const tok = await getTokens(p.id)
      connected[p.id] = { connected: !!tok, state: tok ? 'idle' : 'disconnected', error: null }
      // Backfill: any provider with stored tokens is presumed intentionally
      // connected. Ensures the auto-reconnect-on-load behaviour also kicks
      // in for users who connected before this feature shipped.
      if (tok) addIntended(p.id)
    }
    status = { ...status, providers: connected }
    emit()
  }

  // Handle OAuth redirect: if the URL carries an auth response (query-string
  // `code` for the auth-code flow, or a fragment `access_token`/`error` for the
  // token model) plus `state`, let the provider that owns the state consume it.
  async function maybeCompleteOAuthRedirect() {
    if (typeof window === 'undefined') return
    const params = readAuthResponseParams(window.location)
    if (!params) return
    let consumed = false
    for (const p of providers) {
      try {
        const ok = await p.completeAuth(params, redirectUri)
        if (ok) {
          consumed = true
          window.history.replaceState({}, document.title, window.location.pathname)
          addIntended(p.id)
          // Allow auto-reconnect to fire again on future breakages this session.
          try { sessionStorage.removeItem(`${AUTO_RECONNECT_FLAG}:${p.id}`) } catch { /* ignore */ }
          await refreshConnectedFlags()
          await nudgeSW('post-auth')
          return
        }
      } catch (e) {
        console.error(`[folder-sync] ${p.id} completeAuth failed:`, e)
      }
    }
    // Never leave an unconsumed auth response (e.g. a failed silent renewal's
    // `#error=interaction_required`, or a token for a stale state) in the URL.
    if (!consumed && params.fromFragment) {
      window.history.replaceState({}, document.title, window.location.pathname + window.location.search)
    }
  }

  // If a provider the user previously connected is reporting it can no
  // longer sync (token expired / refresh revoked / tokens missing), redirect
  // them to sign in on page load. This prevents the user from editing data
  // locally while sync is broken — those edits would later clobber changes
  // made on another device once sync resumes. Providers that support silent
  // auth (Google's token model, whose access tokens last about an hour) are
  // renewed with a no-UI redirect instead, which returns straight back to the
  // app while the user is still signed in to the IdP.
  //
  // Skipped when:
  //   - offline (can't reach the IdP),
  //   - returning from an OAuth redirect (URL has code/state/token),
  //   - the user voluntarily disconnected (provider not in intended set),
  //   - we already auto-redirected this session (avoid loops if the user
  //     cancels the sign-in screen or silent renewal needs interaction),
  //   - it already auto-redirected twice in the last 10 minutes, even if both
  //     sign-ins "succeeded" (e.g. the IdP issues tokens the API then rejects),
  //     so a success-then-reject cycle can never become a redirect loop.
  // Deferred (retried on blur / tab switch) while the user is typing in an
  // editable field, so a renewal never navigates away mid-edit.
  let autoReconnectAttempted = false
  function maybeAutoReconnect() {
    if (autoReconnectAttempted) return
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return
    if (!navigator.onLine) return
    if (readAuthResponseParams(window.location)) return
    const params = new URLSearchParams(window.location.search)
    if (params.has('code') || params.has('state') || params.has('error')) return
    const intended = readIntended()
    if (intended.size === 0) return
    for (const p of providers) {
      if (!intended.has(p.id)) continue
      const ps = status.providers?.[p.id]
      if (!ps || ps.state !== 'reconnect-required') continue
      const flagKey = `${AUTO_RECONNECT_FLAG}:${p.id}`
      try { if (sessionStorage.getItem(flagKey)) continue } catch { /* ignore */ }
      const recent = recentAutoReconnects(p.id)
      if (recent.length >= AUTO_RECONNECT_MAX) continue
      if (isEditingText()) return
      autoReconnectAttempted = true
      try {
        sessionStorage.setItem(flagKey, '1')
        sessionStorage.setItem(`${AUTO_RECONNECT_LOG}:${p.id}`, JSON.stringify([...recent, Date.now()]))
      } catch { /* ignore */ }
      const opts = p.supportsSilentAuth ? { silent: true } : undefined
      Promise.resolve(p.startAuth(redirectUri, opts)).catch(err => {
        console.warn('[folder-sync] auto-reconnect failed:', err)
      })
      return
    }
  }

  // Periodic + event-driven nudges
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => nudgeSW('online'))
    document.addEventListener?.('visibilitychange', () => {
      if (document.visibilityState === 'visible') nudgeSW('visibility')
      maybeAutoReconnect()
    })
    document.addEventListener?.('focusout', () => {
      setTimeout(maybeAutoReconnect, 0)
    })
  }

  // Kick-off
  refreshConnectedFlags()
  maybeCompleteOAuthRedirect()
  // Drain any queued writes from a previous session (e.g. the user reloaded
  // before sync finished). Wait one tick so the SW has time to register.
  setTimeout(() => { nudgeSW('init').catch(() => {}) }, 500)
  // Rehydrate the active store from the mirror on load, in case a prior
  // session pulled files (e.g. journals) that never reached a window.
  setTimeout(() => { reconcileMirrorToLocal().catch(() => {}) }, 800)
  if (!deferLocalInit) prepareLocal().catch(() => {}) // prepareLocal reports failures

  async function prepareLocal() {
    if (preparingLocal) return preparingLocal
    preparingLocal = exclusive(async () => {
      await localAdapter.init?.()
      // Import every existing file BEFORE the worker can seed a new target or
      // replay an older mirror. Absence during startup is never a deletion.
      const names = await localAdapter.listFiles()
      for (const name of names) {
        if (!isConsumerVisibleMirrorPath(name)) continue
        const sourceKey = isDocsSensitivePath(name) ? localAdapter.sourceKey?.() : undefined
        if (isDocsSensitivePath(name) && (!sourceKey || await idbGet(META_STORE, docsOwnerKey(name)) !== sourceKey)) continue
        const content = await localAdapter.readFile(name)
        const snapshot = await readLocalSnapshot(name)
        const applied = await readAppliedContent(name)
        if (snapshot.content === content) {
          await rememberAppliedContent(name, content)
          continue
        }
        if (applied && content === applied.content) continue // unapplied remote update
        const merged = await saveLocalReplica(name, content, { importing: true, sourceKey })
        if (merged != null && merged !== content) await localAdapter.writeFile(name, merged)
        await rememberAppliedContent(name, merged)
        await enqueue(name)
      }
      // Conflict copies created during import must reach existing targets too.
      for (const k of await idbKeys(META_STORE)) {
        if (typeof k === 'string' && k.startsWith('local:sync-conflicts/')) await enqueue(k.slice('local:'.length))
      }
      resolveLocalReady()
      return true
    }).catch(error => {
      preparingLocal = null
      reportLocalError(error)
      throw error
    })
    return preparingLocal
  }

  async function assertLocalDocsWrite(name, sourceKey, previousContent) {
    if (!sourceKey || !await idbGet(META_STORE, docsBindingKey(sourceKey))) {
      throw new Error('Docs storage account is not verified; cached data is read-only')
    }
    const owner = await idbGet(META_STORE, docsOwnerKey(name))
    const snapshot = await readLocalSnapshot(name)
    if ((owner && owner !== sourceKey) ||
      ((previousContent || snapshot.content != null) && owner !== sourceKey)) {
      throw new Error(`Docs cache has unknown or different storage ownership: ${name}`)
    }
  }

  return {
    // ---- local I/O (always immediate) ----
    async readFile(name) {
      return localAdapter.readFile(name)
    },
    async writeFile(name, contents) {
      const res = await exclusive(async () => {
        const previousContent = await localAdapter.readFile(name)
        const sourceKey = isDocsSensitivePath(name) ? localAdapter.sourceKey?.() : undefined
        if (isDocsSensitivePath(name)) await assertLocalDocsWrite(name, sourceKey, previousContent)
        const r = await localAdapter.writeFile(name, contents)
        const merged = await saveLocalReplica(name, contents, { previousContent, sourceKey })
        if (merged !== contents) await localAdapter.writeFile(name, merged)
        await rememberAppliedContent(name, merged)
        return r
      }).catch(error => { reportLocalError(error); throw error })
      await enqueue(name)
      nudgeSW('write')
      return res
    },
    async deleteFile(name) {
      await exclusive(async () => {
        const previousContent = await localAdapter.readFile(name)
        const sourceKey = isDocsSensitivePath(name) ? localAdapter.sourceKey?.() : undefined
        if (isDocsSensitivePath(name)) await assertLocalDocsWrite(name, sourceKey, previousContent)
        await localAdapter.deleteFile(name)
        // Record files retain row tombstones even when the markdown is removed.
        // Plain files carry an explicit durable file tombstone.
        await saveLocalReplica(name, null, { previousContent, sourceKey })
        await rememberAppliedContent(name, null)
      }).catch(error => { reportLocalError(error); throw error })
      await enqueue(name) // SW will see local missing → delete remote
      nudgeSW('delete')
    },
    async listFiles() {
      return localAdapter.listFiles()
    },
    async getFolderName() {
      return localAdapter.getFolderName()
    },
    async initLocal() {
      return prepareLocal()
    },
    localAdapter,

    // ---- cloud sync targets ----
    listProviders() {
      return providers.map(p => ({ id: p.id, displayName: p.displayName }))
    },
    async connect(providerId) {
      const p = providerMap.get(providerId)
      if (!p) throw new Error(`Unknown provider: ${providerId}`)
      // Record user intent up-front so a successful sign-in (which redirects
      // away from the app and back) is recognised as intentional. Without
      // this, the post-redirect handler still marks them intended on
      // completeAuth — but recording it here is harmless and covers any
      // provider that may not strictly return through completeAuth.
      addIntended(providerId)
      await p.startAuth(redirectUri) // redirects; flow resumes via maybeCompleteOAuthRedirect
    },
    async disconnect(providerId) {
      removeIntended(providerId)
      try { sessionStorage.removeItem(`${AUTO_RECONNECT_FLAG}:${providerId}`) } catch { /* ignore */ }
      await clearTokens(providerId)
      await clearProviderSyncMeta(providerId)
      await refreshConnectedFlags()
      await nudgeSW('disconnect')
    },
    async isConnected(providerId) {
      return !!(await getTokens(providerId))
    },
    async syncNow() {
      await nudgeSW('manual')
    },
    docsBarrier,
    async pendingFiles() {
      return peekAll()
    },

    // ---- status ----
    get status() { return status },
    subscribe(fn) {
      listeners.add(fn)
      fn(status)
      return () => listeners.delete(fn)
    },
  }
}

/**
 * Helper for consumers: register the package's service worker.
 * The SW file must be served from the app's origin — copy
 * `packages/folder-sync/src/sw.js` (and its imports) into your public/ dir
 * during build, then call this with the served path.
 */
export async function registerServiceWorker(url, options = { type: 'module' }) {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) {
    console.warn('[folder-sync] service worker not supported')
    return null
  }
  try {
    const reg = await navigator.serviceWorker.register(url, options)
    return reg
  } catch (e) {
    console.error('[folder-sync] SW registration failed:', e)
    return null
  }
}
