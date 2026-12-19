// Service worker — drains the dirty-file queue and pulls remote changes.
// Registered with `{ type: 'module' }`.  Chromium / latest Firefox / Safari 16+.

import { enqueue, peekAll, dequeue, has as isQueued } from './queue.js'
import { getTokens } from './auth/tokenStore.js'
import { idbGet, idbSet, idbKeys, idbDel } from './idb.js'
import { reconcileRecordsFile, isSidecarPath } from './records.js'
import { filesToDeleteLocally, planPlainPush, shouldPullRemote, isMassDeletion, isValidRemotePath, planProviderPush, pendingKey, seededKey } from './reconcile.js'
import { oneDriveProvider } from './providers/oneDrive.js'
import { googleDriveProvider } from './providers/googleDrive.js'
import { mockProvider } from './providers/mock.js'
import { RECORD_CODECS } from './recordCodecs.js'
import { readLocalSnapshot, commitLocalSnapshot, preserveLocalConflict } from './localReplica.js'
import { recordDigest } from '../../docs-core/src/reviewRecords.js'
import {
  acknowledgeDocsRecords, docsManifest, isDocsCachePath, isDocsSensitivePath, pullDocsSnapshot,
  readDocsFile, REVIEW_RECORD, verifyRecord,
} from './docsCache.js'

const CHANNEL = 'folder-sync'
const META_STORE = 'meta'

const PROVIDER_FACTORIES = {
  'onedrive': oneDriveProvider,
  'google-drive': googleDriveProvider,
  'mock': mockProvider,
}

let currentProviders = []
let currentSourceKey = null
let resetPaused = false

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (evt) => evt.waitUntil(self.clients.claim()))

self.addEventListener('message', (evt) => {
  const msg = evt.data
  if (!msg) return
  if (msg.type === 'pause-for-reset') {
    const wasResetPaused = resetPaused
    resetPaused = true
    evt.waitUntil((async () => {
      try {
        const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' })
        if (!evt.source?.id || clients.some(client => client.id !== evt.source.id)) {
          resetPaused = wasResetPaused
          evt.ports[0]?.postMessage({ error: 'Close other Planner and Docs tabs or installed windows, then retry.' })
          return
        }
        await Promise.all([inFlight, docsInFlight])
        const remainingClients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' })
        if (remainingClients.some(client => client.id !== evt.source.id)) {
          resetPaused = wasResetPaused
          evt.ports[0]?.postMessage({ error: 'Another Planner or Docs window opened while backup stopped. Close it and retry.' })
          return
        }
        currentProviders = []
        evt.ports[0]?.postMessage({ paused: true })
      } catch (error) {
        resetPaused = wasResetPaused
        evt.ports[0]?.postMessage({ error: `Backup did not stop cleanly: ${error.message}` })
      }
    })())
    return
  }
  if (msg.type === 'docs-barrier') {
    evt.waitUntil((async () => {
      try {
        const result = await runDocsBarrier(msg)
        evt.ports[0]?.postMessage({ ok: true, ...result })
      } catch (error) {
        evt.ports[0]?.postMessage({ ok: false, error: error.message || String(error) })
      }
    })())
    return
  }
  if (msg.type === 'sync') {
    if (resetPaused) return
    currentSourceKey = msg.sourceKey || null
    currentProviders = (msg.providers || []).map(p => {
      const factory = PROVIDER_FACTORIES[p.id]
      return factory ? factory({ clientId: p.clientId }) : null
    }).filter(Boolean)
    evt.waitUntil(runSync(msg.reason || 'message'))
  }
})

// Background Sync API
self.addEventListener('sync', (evt) => {
  if (evt.tag === 'folder-sync') evt.waitUntil(runSync('background-sync'))
})
self.addEventListener('periodicsync', (evt) => {
  if (evt.tag === 'folder-sync') evt.waitUntil(runSync('periodic-sync'))
})

let inFlight = null
let docsInFlight = null

// Planner uploads must not be swallowed by a concurrent Docs barrier, and
// opening a document must not wait for an unrelated planner restore.
async function runDocsSync(configured, sourceKey, mode, paths) {
  while (docsInFlight) await docsInFlight.catch(() => {})
  if (resetPaused) throw new Error('Sync is paused')
  const run = syncDocs(configured, sourceKey, mode, paths)
  docsInFlight = run
  try { return await run } finally { if (docsInFlight === run) docsInFlight = null }
}

async function syncDocs(configured, sourceKey, mode, paths = []) {
  if (configured.id !== 'onedrive') throw new Error('Only OneDrive supports Docs sync')
  let current = await docsManifest(sourceKey)
  const { identity, provider } = await configured.captureDocsSession(configured)
  const accountKey = await recordDigest(identity)
  if (current && current.accountKey !== accountKey) {
    throw new Error('Docs storage is bound to a different OneDrive account; cached data was not synced')
  }
  const verifyAccount = async () => {
    const latest = await configured.captureDocsSession(configured)
    if (latest.identity !== identity) throw new Error('OneDrive account changed during Docs sync')
  }
  const background = mode === 'background'
  const pending = background ? current?.pending || [] : paths
  if (mode === 'push' || (background && pending.length)) {
    if (!current || !Array.isArray(pending) || !pending.length ||
        pending.some(name => !REVIEW_RECORD.test(name) || !Object.hasOwn(current.files, name))) {
      throw new Error('Docs push requires cached immutable review records')
    }
    const sent = new Set(pending)
    for (const name of sent) {
      const content = await readDocsFile(sourceKey, name)
      await createReviewRecord(provider, name, content)
    }
    await verifyAccount()
    await acknowledgeDocsRecords(sourceKey, accountKey, sent)
    if (!background) return { accountKey }
    current = await docsManifest(sourceKey)
  }
  const changed = await pullDocsSnapshot(provider, sourceKey, accountKey, current, verifyAccount, background)
  if (background && changed) await notifyLocalChange('docs/index.json')
  return { accountKey }
}

async function runDocsBarrier({ provider: config, mode, paths, sourceKey }) {
  if (resetPaused) throw new Error('Backup is paused')
  if (!self.navigator.onLine) throw new Error('Offline')
  const factory = config && PROVIDER_FACTORIES[config.id]
  if (!factory || !['pull', 'push'].includes(mode)) throw new Error('Invalid Docs sync request')
  const configured = factory({ clientId: config.clientId })
  if (!await getTokens(configured.id)) throw new Error('reconnect-required')
  return runDocsSync(configured, sourceKey, mode, paths)
}

async function runSync(reason) {
  if (resetPaused) return
  if (inFlight) return inFlight
  const sourceKey = currentSourceKey
  followUpScheduled = false
  inFlight = (async () => {
    await broadcast({ state: 'syncing', error: null })
    try {
      if (!currentProviders.length) {
        await broadcast({ state: 'idle' })
        return
      }
      if (!self.navigator.onLine) {
        await broadcast({ state: 'offline' })
        return
      }
      const providerStatuses = {}
      // Only reconcile remote deletions when exactly one provider is syncing.
      // With multiple targets a file may legitimately live on one and not the
      // other, so auto-deleting on absence could destroy data.
      const reconcileDeletes = currentProviders.length === 1
      const fail = (p, e) => {
        const msg = (e && e.message) || String(e)
        providerStatuses[p.id] = msg === 'reconnect-required'
          ? { connected: false, state: 'reconnect-required', error: msg }
          : { connected: true, state: 'error', error: msg }
        console.error(`[folder-sync sw] ${p.id} sync error:`, e)
      }

      // Fan the shared dirty queue out to every active provider's own pending
      // list before anyone pushes, so each target gets every edit.
      await fanOutQueue(currentProviders)

      // Push to every provider first, then pull. A large pull on one target
      // (thousands of files) must not delay backing up fresh edits to another.
      const contexts = new Map()
      for (const p of currentProviders) {
        try {
          contexts.set(p.id, await pushProvider(p))
        } catch (e) { fail(p, e) }
      }
      for (const p of currentProviders) {
        const ctx = contexts.get(p.id)
        if (!ctx) continue
        try {
          await pullProvider(p, ctx, reconcileDeletes)
          if (sourceKey && p.id === 'onedrive' && !docsInFlight) {
            const cache = await docsManifest(sourceKey)
            const changed = ctx.docs.length !== Object.keys(cache?.files || {}).length ||
              ctx.docs.some(({ name, mtime }) => !mtime || cache?.files[name] !== mtime)
            if (cache?.pending.length || (changed && ctx.docs.some(item => item.name === 'docs/index.json'))) {
              await runDocsSync(p, sourceKey, 'background')
            }
          }
          providerStatuses[p.id] = ctx.complete
            ? { connected: true, state: 'synced', error: null }
            : { connected: true, state: 'syncing', error: null }
        } catch (e) { fail(p, e) }
      }
      const queued = (await peekAll()).filter(name => !isDocsSensitivePath(name))
      for (const p of currentProviders) {
        const ps = providerStatuses[p.id]
        if (!ps) continue
        ps.pending = new Set([...(await getPending(p.id)), ...queued]).size
        if (sourceKey && p.id === 'onedrive') ps.pending += (await docsManifest(sourceKey))?.pending.length || 0
        if (ps.state === 'synced' && ps.pending > 0) ps.state = 'syncing'
      }
      const states = Object.values(providerStatuses).map(s => s.state)
      const overall = states.includes('reconnect-required')
        ? 'reconnect-required'
        : states.includes('error') ? 'error'
          : states.every(s => s === 'synced') ? 'synced' : 'syncing'
      await broadcast({ state: overall, lastSync: Date.now(), providers: providerStatuses, reason })
      // A push budget ran out: schedule another cycle to keep draining.
      if (overall === 'syncing') scheduleFollowUp()
    } finally {
      inFlight = null
    }
  })()
  return inFlight
}

let followUpScheduled = false
function scheduleFollowUp() {
  if (resetPaused || followUpScheduled) return
  followUpScheduled = true
  const reg = self.registration
  if (reg && reg.sync && typeof reg.sync.register === 'function') {
    reg.sync.register('folder-sync').catch(error => console.warn('[folder-sync sw] background retry registration failed:', error))
  }
  // Browsers may defer a successfully registered background event for minutes.
  // Try immediately too; the durable registration covers worker termination.
  setTimeout(() => runSync('follow-up').catch(error => console.error('[folder-sync sw] follow-up failed:', error)), 1000)
}

async function pushProvider(provider) {
  const tok = await getTokens(provider.id)
  if (!tok) throw new Error('reconnect-required')

  // List the remote up front. Knowing what already exists in the cloud lets the
  // push step avoid clobbering pre-existing remote data on the FIRST sync after
  // a provider is connected (the data-loss-on-connect bug): queued local
  // deletes/overwrites must never destroy files we've never seen on this remote.
  const listing = await provider.listRemote(provider)
  const remoteList = listing.filter(item => !isDocsSensitivePath(item.name))
  const remoteNames = new Set(remoteList.map(i => i.name))

  // 1) Push this provider's pending list (see fanOutQueue). Progress is saved
  // after every file so a service worker killed mid-cycle resumes where it
  // stopped, and a time budget leaves room for the other providers and the
  // pull phase; whatever is left simply carries over to the next cycle.
  // Missing remote files are not tombstones. Repair an empty/reset target even
  // if an older worker already marked its first-contact seed complete.
  const pending = planProviderPush({
    pending: await getPending(provider.id),
    seed: (await localMirrorNames()).filter(name => !remoteNames.has(name)),
    isRecordFile: name => !!RECORD_CODECS[name],
    isSidecar: isSidecarPath,
  })
  await setPending(provider.id, pending)
  const startedAt = Date.now()
  let complete = true
  for (let i = 0; i < pending.length; i++) {
    const name = pending[i]
    if (Date.now() - startedAt > PUSH_BUDGET_MS) { complete = false; break }
    const done = async () => { await setPending(provider.id, pending.slice(i + 1)) }
    // Sidecars are sync metadata, not user data — never push them directly.
    if (isSidecarPath(name)) { await done(); continue }
    // Drop names that can't legally exist on a remote (e.g. a source-scoped key
    // like `s2:focus-plan.md` that leaked into the queue). Pushing one would 400
    // on every sync and wedge backup behind a permanent "Backup failed" state.
    // Dequeue so a single poison entry can't block syncing of everything else.
    if (!isValidRemotePath(name)) {
      console.warn(`[folder-sync sw] skipping unsyncable filename: ${JSON.stringify(name)}`)
      await done()
      continue
    }
    const codec = RECORD_CODECS[name]
    if (codec) {
      // Record-level merge: deletions are carried as tombstones, so pushing
      // can never resurrect a row another device deleted.
      await reconcileRecord(provider, name, codec)
      await done()
      continue
    }
    const localContent = await readLocal(name)
    const tracked = !!(await getRemoteMtime(provider.id, name))
    const action = planPlainPush({ localContent, tracked, remoteHas: remoteNames.has(name) })
    if (action === 'delete') {
      await provider.deleteRemote(provider, name)
      await clearRemoteMtime(provider.id, name)
      remoteNames.delete(name)
    } else if (action === 'write') {
      const res = await provider.writeRemote(provider, name, localContent)
      await setRemoteMtime(provider.id, name, res.mtime)
      remoteNames.add(name)
    }
    // action === 'skip': first contact with pre-existing remote data — leave the
    // cloud copy intact; the pull step below downloads it (cloud wins).
    await done()
  }
  return { remoteList, remoteNames, complete, docs: listing.filter(item => isDocsCachePath(item.name)) }
}

async function pullProvider(provider, context, reconcileDeletes = false) {
  const { remoteList, remoteNames } = context
  const pendingPush = new Set(await getPending(provider.id))
  const startedAt = Date.now()
  let pulled = 0
  const outOfTime = () => {
    if (pulled > 0 && Date.now() - startedAt > PULL_BUDGET_MS) {
      context.complete = false
      return true
    }
    pulled++
    return false
  }

  // 2) Pull: compare mtimes against the up-front listing, download newer. Files
  // we just created/updated in the push step are now tracked with an mtime >=
  // the listed one, so they're skipped; files we 'skip'-ped are untracked and
  // get pulled here so the cloud copy is preserved locally.
  for (const item of remoteList) {
    if (isSidecarPath(item.name)) continue
    // The listing predates this cycle's pushes. Do not fetch a file just
    // deleted remotely, or overwrite an edit/delete waiting for the next budget.
    if (!remoteNames.has(item.name) || pendingPush.has(item.name) || await isQueued(item.name)) continue
    const codec = RECORD_CODECS[item.name]
    if (codec) {
      if (outOfTime()) return
      await reconcileRecord(provider, item.name, codec)
      await setRemoteMtime(provider.id, item.name, item.mtime)
      continue
    }
    const lastSeen = await getRemoteMtime(provider.id, item.name)
    // Pull when the remote is newer OR when we have no local copy (a stale
    // mtime must not strand a file that isn't actually present locally — the
    // "journals don't come down on reconnect" bug). readRemote returning null
    // (file vanished between list and read) still guards against resurrecting a
    // remote deletion.
    const snapshot = await readLocalSnapshot(item.name)
    const localPresent = snapshot.content != null
    if (!shouldPullRemote({ lastSeen, remoteMtime: item.mtime, localPresent })) continue
    if (outOfTime()) return
    const remoteContent = await provider.readRemote(provider, item.name)
    if (remoteContent != null) {
      if (snapshot.content != null && snapshot.content !== remoteContent) {
        const conflictPath = await preserveLocalConflict(item.name, snapshot.content)
        await enqueueRemoteChange(conflictPath)
        await notifyLocalChange(conflictPath)
      }
      if (!await commitLocalSnapshot(item.name, snapshot, remoteContent)) {
        // A save happened after the download began. Keep it pending and retry;
        // do not clobber the new local value with this older remote snapshot.
        await enqueueRemoteChange(item.name)
        continue
      }
      if (snapshot.content !== remoteContent) {
        await enqueueRemoteChange(item.name)
        await notifyLocalChange(item.name)
      }
      await setRemoteMtime(provider.id, item.name, item.mtime)
    }
  }

  // 3) Reconcile remote deletions: a file we PREVIOUSLY SYNCED with this
  // provider (proven by a tracked remote mtime) that has now vanished from the
  // remote listing was deleted on another device — remove our local copy so it
  // doesn't reappear as a ghost on next launch.
  //
  // CRITICAL: only files we've actually synced (tracked mtime) are eligible.
  // We must NOT consider the whole local mirror here: on a freshly-connected
  // provider that already holds a file or two, every local-only file (e.g.
  // journals never pushed yet) is absent from the remote listing and would be
  // wiped — which is exactly the "connecting OneDrive blew away my files" bug.
  // Untracked local files are pushed up by the push step instead, never deleted.
  if (reconcileDeletes && remoteList.length > 0) {
    const pending = new Set([...(await peekAll()), ...(await getPending(provider.id))])
    const candidates = new Set(await trackedRemoteNames(provider.id))
    const toDelete = filesToDeleteLocally({
      candidates,
      remoteNames,
      pending,
      isSidecar: isSidecarPath,
      isRecordFile: (name) => !!RECORD_CODECS[name] || isDocsSensitivePath(name),
    })
    // Mass-deletion circuit breaker: if EVERY sync-managed plain file we track
    // is suddenly absent from the remote, that's almost certainly a wiped or
    // partial remote listing — not the user deleting everything. Skip deletion
    // and let the push step re-upload. Worst case is a harmless ghost file.
    const deletableCount = [...candidates].filter(
      (name) => !isSidecarPath(name) && !RECORD_CODECS[name] && !isDocsSensitivePath(name) && !pending.has(name),
    ).length
    if (!isMassDeletion({ deletableCount, toDeleteCount: toDelete.length })) {
      for (const name of toDelete) {
        await deleteLocal(name)
        await clearRemoteMtime(provider.id, name)
      }
    } else {
      console.warn(`[folder-sync sw] ${provider.id}: skipping mass deletion of ${toDelete.length} file(s) — remote looks wiped/partial`)
    }
  }
}

async function createReviewRecord(provider, name, content) {
  if (!provider.createOnly) throw new Error(`${provider.id} cannot safely create Docs review records`)
  await verifyRecord(name, content)
  const result = await provider.createOnly(provider, name, content)
  if (result.conflict) {
    const existing = await provider.readRemote(provider, name)
    if (existing !== content) throw new Error(`Docs record conflict at ${name}`)
  }
}

// Record-level reconcile for one file, symmetric across push and pull: parses
// both sides into records, merges per-row with tombstones, writes the merged
// result + sidecar back to whichever side changed.
async function reconcileRecord(provider, name, codec) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const snapshot = await readLocalSnapshot(name)
    try {
      const result = await reconcileRecordsFile({
        path: name,
        codec,
        // Page saves stamp deliberate row deletes. A missing/partial mirror is
        // not evidence of deletion and must not manufacture fresh tombstones.
        inferLocalDeletes: false,
        local: {
          readContent: async () => snapshot.content,
          readSidecar: async () => snapshot.rawSidecar,
          commitSnapshot: ({ content, sidecar }) => commitLocalSnapshot(name, snapshot, content, sidecar),
        },
        remote: {
          // Providers return null ONLY for not-found. Auth, network and API
          // failures must abort, not masquerade as an empty cloud snapshot.
          readContent: p => provider.readRemote(provider, p),
          writeContent: (p, content) => provider.writeRemote(provider, p, content),
          readSidecar: p => provider.readRemote(provider, p),
          writeSidecar: (p, content) => provider.writeRemote(provider, p, content),
        },
      })
      if (result.changedLocal) {
        await enqueueRemoteChange(name)
        await notifyLocalChange(name)
      }
      return result
    } catch (error) {
      if (error.message === 'local-snapshot-changed') continue
      throw error
    }
  }
  throw new Error(`Local replica changed repeatedly while syncing ${name}; retry sync`)
}

// ---- local I/O from SW context ----
// The SW has no direct adapter reference. It uses a *shared protocol*:
//  - For browserStorage we can't access localStorage from a SW, so we proxy
//    through clients via postMessage. For now we restrict the SW to working
//    on shared IndexedDB-mirrored data: we keep a mirror of writes in the
//    'meta' store keyed by `local:<name>` so the SW can read latest content
//    even when no client is open. Writes from the engine update both.
//
// (When a future FSA adapter is involved, the engine can pass a sharable
// directory handle via postMessage — out of scope for v0.0.1.)
//
// To keep things simple and working today: engine mirrors every write to
// IndexedDB under store 'meta' key `local:<name>` and deletes mark it null.

async function readLocal(name) {
  const rec = await idbGet(META_STORE, `local:${name}`)
  if (!rec) return null
  return rec.deleted ? null : rec.content
}
async function enqueueRemoteChange(name) {
  // A pull/merge is a local replica change too: fan it out to every other
  // provider next cycle, including ones that were offline during this cycle.
  await enqueue(name)
}

async function notifyLocalChange(name) {
  // Notify clients so they can refresh their in-memory state / re-read via adapter.
  // Use `includeUncontrolled: true` because the SW's scope is narrow
  // (`/folder-sync/`) and the app page may not be controlled by this SW.
  const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' })
  for (const c of clients) c.postMessage({ type: 'remote-update', name })
}
async function deleteLocal(name) {
  // Tombstone the mirror entry and tell clients to drop the file from the
  // active store. The engine's `remote-update` handler sees the tombstone
  // (mirror reads null) and calls the local adapter's deleteFile.
  await idbSet(META_STORE, `local:${name}`, { deleted: true, mtime: Date.now() })
  if (isSidecarPath(name)) return
  const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' })
  for (const c of clients) c.postMessage({ type: 'remote-update', name })
}
async function getRemoteMtime(providerId, name) {
  return (await idbGet(META_STORE, `mtime:${providerId}:${name}`)) || null
}
async function setRemoteMtime(providerId, name, mtime) {
  await idbSet(META_STORE, `mtime:${providerId}:${name}`, mtime)
}
async function clearRemoteMtime(providerId, name) {
  await idbDel(META_STORE, `mtime:${providerId}:${name}`)
}

// Names of files we've previously synced with a provider (have a stored remote
// mtime). Used to scope deletion reconciliation to sync-managed files only.
async function trackedRemoteNames(providerId) {
  const prefix = `mtime:${providerId}:`
  const keys = await idbKeys(META_STORE)
  const names = []
  for (const k of keys) {
    if (typeof k === 'string' && k.startsWith(prefix)) names.push(k.slice(prefix.length))
  }
  return names
}

// ---- per-provider push bookkeeping ----

// Time a single cycle may spend pushing to one provider before moving on. The
// browser stops a service worker event after about 5 minutes; a first-contact
// seed of a large folder can take longer, so it is spread over several cycles.
const PUSH_BUDGET_MS = 60_000
const PULL_BUDGET_MS = 60_000

async function getPending(providerId) {
  const v = await idbGet(META_STORE, pendingKey(providerId))
  return Array.isArray(v) ? v.filter(name => !isDocsSensitivePath(name)) : []
}
async function setPending(providerId, names) {
  await idbSet(META_STORE, pendingKey(providerId), names)
}

async function localMirrorNames() {
  const keys = await idbKeys(META_STORE)
  const names = []
  for (const k of keys) {
    if (typeof k !== 'string' || !k.startsWith('local:') || isDocsSensitivePath(k.slice(6))) continue
    const rec = await idbGet(META_STORE, k)
    if (rec && !rec.deleted) names.push(k.slice('local:'.length))
  }
  return names
}

// Move every queued name into each active provider's pending list, seeding a
// full local snapshot the first time a provider is seen, then clear the shared
// queue. Names that were queued are pushed first (see planProviderPush).
async function fanOutQueue(providers) {
  const queued = (await peekAll()).filter(name => !isDocsSensitivePath(name))
  let mirror = null
  for (const p of providers) {
    const seeded = await idbGet(META_STORE, seededKey(p.id))
    let seed = []
    // Only a true first contact (nothing ever synced with this provider) gets a
    // full seed. A provider that already tracks files is in steady state; seeding
    // it would rewrite every tracked file.
    if (!seeded && (await trackedRemoteNames(p.id)).length === 0) {
      mirror = mirror || await localMirrorNames()
      seed = mirror
    }
    const plan = planProviderPush({
      pending: await getPending(p.id),
      queued,
      seed,
      isRecordFile: (name) => !!RECORD_CODECS[name],
      isSidecar: isSidecarPath,
    })
    await setPending(p.id, plan)
    if (!seeded) await idbSet(META_STORE, seededKey(p.id), Date.now())
  }
  for (const name of queued) await dequeue(name)
}

async function broadcast(partial) {
  const bc = new BroadcastChannel(CHANNEL)
  bc.postMessage({ type: 'status', status: partial })
  bc.close()
}
