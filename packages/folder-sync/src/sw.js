// Service worker — drains the dirty-file queue and pulls remote changes.
// Registered with `{ type: 'module' }`.  Chromium / latest Firefox / Safari 16+.

import { enqueue, peekAll, dequeue, has as isQueued } from './queue.js'
import { getTokens } from './auth/tokenStore.js'
import { idbGet, idbSet, idbKeys, idbDel } from './idb.js'
import { reconcileRecordsFile, isSidecarPath } from './records.js'
import { filesToDeleteLocally, planPlainPush, planRemoteRepairSeed, remoteSumKey, shouldPullRemote, isMassDeletion, isSyncedPath, isValidRemotePath, planProviderPush, pendingKey, seededKey } from './reconcile.js'
import { matchesRemoteHash } from './contentHash.js'
import { assertSidecarClient } from './merge.js'
import { diag } from '../../diagnostics/src/index.js'
import { oneDriveProvider } from './providers/oneDrive.js'
import { googleDriveProvider } from './providers/googleDrive.js'
import { mockProvider } from './providers/mock.js'
import { RECORD_CODECS } from './recordCodecs.js'
import { WORKER_VERSION } from './workerVersion.js'
import { readLocalSnapshot, commitLocalSnapshot, preserveLocalConflict } from './localReplica.js'

const CHANNEL = 'folder-sync'
const META_STORE = 'meta'

const PROVIDER_FACTORIES = {
  'onedrive': oneDriveProvider,
  'google-drive': googleDriveProvider,
  'mock': mockProvider,
}

let currentProviders = []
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
        await inFlight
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
  if (msg.type === 'sync') {
    if (resetPaused) return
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
async function runSync(reason) {
  if (resetPaused) return
  if (inFlight) return inFlight
  followUpScheduled = false
  const cycleStarted = Date.now()
  inFlight = (async () => {
    // No "syncing" broadcast here: a cycle that only confirms nothing changed
    // must not flip the UI to "Backing up" (#789). reportProgress announces
    // real work (listing, uploads, downloads) when it starts.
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
      const fail = async (p, e) => {
        const msg = (e && e.message) || String(e)
        providerStatuses[p.id] = msg === 'reconnect-required'
          ? { connected: false, state: 'reconnect-required', error: msg }
          : { connected: true, state: 'error', error: msg, retryAt: await recordFailure(p.id, e) }
        console.error(`[folder-sync sw] ${p.id} sync error:`, e)
      }

      // A provider that failed recently waits out its backoff unless the user
      // asked to sync now, so a throttled or offline cloud is not hammered.
      const active = []
      for (const p of currentProviders) {
        const backoff = await idbGet(META_STORE, backoffKey(p.id))
        if (backoff && backoff.until > Date.now() && reason !== 'manual') {
          providerStatuses[p.id] = { connected: true, state: 'error', error: backoff.error, retryAt: backoff.until }
        } else active.push(p)
      }

      // Fan the shared dirty queue out to every active provider's own pending
      // list before anyone pushes, so each target gets every edit.
      await fanOutQueue(currentProviders)
      cycleProgress = { total: 0, done: 0, at: 0 }

      // Push to every provider first, then pull. A large pull on one target
      // (thousands of files) must not delay backing up fresh edits to another.
      const contexts = new Map()
      for (const p of active) {
        try {
          contexts.set(p.id, await pushProvider(p))
        } catch (e) { await fail(p, e) }
      }
      for (const p of active) {
        const ctx = contexts.get(p.id)
        if (!ctx) continue
        try {
          await pullProvider(p, ctx, reconcileDeletes)
          await saveManifest(p.id, ctx, { complete: ctx.complete && !ctx.pullFailures })
          providerStatuses[p.id] = ctx.complete
            ? { connected: true, state: 'synced', error: null }
            : { connected: true, state: 'syncing', error: null }
        } catch (e) { await fail(p, e) }
      }
      if (!reconcileDeletes && currentProviders.every(p => contexts.get(p.id)?.listed && !providerStatuses[p.id]?.error)) {
        await reconcileDeletesAcrossProviders(currentProviders, contexts)
      }
      const queued = await peekAll()
      let retryAt = null
      for (const p of currentProviders) {
        const ps = providerStatuses[p.id]
        if (!ps) continue
        ps.pending = new Set([...(await getPending(p.id)), ...await dropInSync(p.id, queued)]).size
        const stuck = Object.entries(await idbGet(META_STORE, stuckKey(p.id)) || {})
          .filter(([, entry]) => entry.count >= STUCK_AFTER)
        if (stuck.length) {
          ps.stuck = stuck.slice(0, 5).map(([name, entry]) => ({ name, error: entry.error, count: entry.count }))
          ps.stuckCount = stuck.length
        }
        if (ps.state === 'synced' && ps.pending > stuck.length) ps.state = 'syncing'
        else if (ps.state === 'synced' && stuck.length) {
          // Everything else is backed up; only files the cloud keeps rejecting
          // remain. Say which, and retry them on a backoff instead of a hot loop.
          ps.state = 'error'
          ps.error = `${stuck.length} file(s) could not be backed up: ${stuck[0][0]} (${stuck[0][1].error})`
          ps.retryAt = await recordFailure(p.id, new Error(ps.error))
        }
        if (ps.state === 'synced' || ps.state === 'syncing') await idbDel(META_STORE, backoffKey(p.id))
        if (ps.state === 'synced') await idbSet(META_STORE, lastSuccessKey(p.id), Date.now())
        ps.lastSuccess = (await idbGet(META_STORE, lastSuccessKey(p.id))) || null
        if (ps.retryAt) retryAt = Math.min(retryAt ?? Infinity, ps.retryAt)
        const ctx = contexts.get(p.id)
        ps.lastCheck = {
          at: Date.now(),
          ms: Date.now() - cycleStarted,
          reason,
          worker: WORKER_VERSION,
          ...(ctx?.listing?.check || { mode: 'skipped', why: ps.error || 'not attempted' }),
          ...(ctx?.stats || {}),
          pending: ps.pending,
          state: ps.state,
        }
        await recordCycle(p.id, ps.lastCheck)
      }
      const states = Object.values(providerStatuses).map(s => s.state)
      const overall = states.includes('reconnect-required')
        ? 'reconnect-required'
        : states.includes('error') ? 'error'
          : states.every(s => s === 'synced') ? 'synced' : 'syncing'
      await broadcast({ state: overall, lastSync: Date.now(), providers: providerStatuses, progress: null, reason })
      // A push budget ran out: schedule another cycle to keep draining.
      if (overall === 'syncing' || states.includes('syncing')) scheduleFollowUp()
      else if (retryAt) scheduleFollowUp(Math.max(1000, retryAt - Date.now()))
    } catch (error) {
      // Never leave the UI on "Backing up" because a cycle died outside the
      // per-provider handlers; report it and retry on a backoff (#789).
      console.error('[folder-sync sw] sync cycle failed:', error)
      const message = `Backup check failed: ${error?.message || error}`
      const providers = {}
      for (const p of currentProviders) {
        providers[p.id] = { connected: true, state: 'error', error: message, retryAt: await recordFailure(p.id, error).catch(() => null) }
      }
      await broadcast({ state: 'error', lastSync: Date.now(), providers, progress: null, reason }).catch(() => {})
      scheduleFollowUp(30_000)
    } finally {
      inFlight = null
    }
  })()
  return inFlight
}

// Last 20 cycle summaries per provider, readable in Settings and diagnostics,
// so a slow or full-listing cycle in production says why (#789).
const cycleLogKey = id => `cycle-log:${id}`
async function recordCycle(providerId, entry) {
  const log = (await idbGet(META_STORE, cycleLogKey(providerId))) || []
  log.push(entry)
  await idbSet(META_STORE, cycleLogKey(providerId), log.slice(-20))
  diag('folder-sync.sw', 'cycle', { provider: providerId, ...entry, probe: entry.probe && { ...entry.probe } })
}

let followUpScheduled = false
function scheduleFollowUp(delayMs = 1000) {
  if (resetPaused || followUpScheduled) return
  followUpScheduled = true
  const reg = self.registration
  // Only an immediate continuation uses Background Sync, which can fire at once;
  // a backoff retry must actually wait.
  if (delayMs <= 1000 && reg && reg.sync && typeof reg.sync.register === 'function') {
    reg.sync.register('folder-sync').catch(error => console.warn('[folder-sync sw] background retry registration failed:', error))
  }
  // Browsers may defer a successfully registered background event for minutes.
  // Try immediately too; the durable registration covers worker termination.
  setTimeout(() => runSync('follow-up').catch(error => console.error('[folder-sync sw] follow-up failed:', error)), delayMs)
}

// Root `planner-*.md` other than the completed archive: legacy forks (#875).
function isAlternateBoard(name) {
  return /^planner-[^/]+\.md$/i.test(name) && name.toLowerCase() !== 'planner-completed.md'
}

// ---- retry, stuck-file and progress bookkeeping (#789) ----

const STUCK_AFTER = 3
const backoffKey = id => `backoff:${id}`
const stuckKey = id => `stuck:${id}`
const lastSuccessKey = id => `last-success:${id}`

// Exponential backoff per provider (5 s doubling to 5 min), or the cloud's own
// Retry-After when it sent one. Returns the time of the next attempt.
async function recordFailure(providerId, error) {
  const prev = (await idbGet(META_STORE, backoffKey(providerId))) || { failures: 0 }
  const failures = prev.failures + 1
  const delay = error?.retryAfterMs ?? Math.min(5000 * 2 ** (failures - 1), 300_000)
  const until = Date.now() + delay
  await idbSet(META_STORE, backoffKey(providerId), { failures, until, error: error?.message || String(error) })
  return until
}

// Auth, throttling, timeouts, network and server errors mean the cloud, not
// the file, is the problem: stop this provider's cycle and back off. Anything
// else (a 4xx about one path) is that file's problem: record it and move on so
// one bad file cannot hold every other file behind it.
function isTransient(error) {
  if (!error) return true
  if (error.transient || error.message === 'reconnect-required') return true
  if (error.name === 'AbortError' || error.name === 'TimeoutError' || error instanceof TypeError) return true
  const status = Number((error.message || '').match(/failed: (\d{3})/)?.[1])
  return !status || status === 401 || status === 408 || status === 429 || status >= 500
}

async function noteFileFailure(providerId, name, error) {
  const all = (await idbGet(META_STORE, stuckKey(providerId))) || {}
  const entry = all[name] || { count: 0 }
  all[name] = { count: entry.count + 1, error: error.message || String(error), at: Date.now() }
  await idbSet(META_STORE, stuckKey(providerId), all)
  console.warn(`[folder-sync sw] ${providerId}: ${name} failed (${all[name].count}x): ${all[name].error}`)
}

async function clearFileFailure(providerId, name) {
  const all = await idbGet(META_STORE, stuckKey(providerId))
  if (!all || !all[name]) return
  delete all[name]
  await idbSet(META_STORE, stuckKey(providerId), all)
}

let cycleProgress = { total: 0, done: 0, at: 0 }
async function reportProgress(providerId, phase, delta = 0, addTotal = 0) {
  cycleProgress.done += delta
  cycleProgress.total += addTotal
  if (phase === 'checking' || (phase !== 'listing' && !cycleProgress.total)) return
  const now = Date.now()
  if (now - cycleProgress.at < 500 && cycleProgress.done < cycleProgress.total) return
  cycleProgress.at = now
  await broadcast({ state: 'syncing', progress: { provider: providerId, phase, done: cycleProgress.done, total: cycleProgress.total } })
}

// Concurrency for downloads. Graph answers content reads in ~0.5-1 s each, so a
// sequential restore of ~1,200 files took 10-20 minutes (#789).
const PULL_CONCURRENCY = 6
async function runPool(items, limit, worker) {
  let next = 0
  let failure = null
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failure && next < items.length) {
      const item = items[next++]
      try { if (await worker(item) === false) return } catch (error) { failure = failure || error }
    }
  })
  await Promise.all(lanes)
  if (failure) throw failure
}

async function pushProvider(rawProvider) {
  let provider = rawProvider
  const tok = await getTokens(provider.id)
  if (!tok) throw new Error('reconnect-required')

  // List the remote up front. Knowing what already exists in the cloud lets the
  // push step avoid clobbering pre-existing remote data on the FIRST sync after
  // a provider is connected (the data-loss-on-connect bug): queued local
  // deletes/overwrites must never destroy files we've never seen on this remote.
  const listing = await listOrReuse(provider)
  const remoteList = listing.items
  const remoteNames = new Set(remoteList.map(i => i.name))
  const remoteByName = new Map(remoteList.map(item => [item.name, item]))
  if (listing.listed) {
    await forgetUnsyncedTracking(provider.id)
    // Version fence: before uploading anything, refuse if a newer client has
    // raised the board sidecar's minimum level. A newer client's sidecar write
    // shows up as a remote change, so this runs whenever it could have moved.
    for (const name of Object.keys(RECORD_CODECS)) {
      const sidecar = `${name}.sync.json`
      if (remoteNames.has(sidecar)) assertSidecarClient(await provider.readRemote(provider, sidecar))
    }
  }
  // Record this cycle's own cloud writes so the next change probe does not
  // mistake them for another device's edits, and keep the manifest current.
  const selfChanges = []
  const base = name => name.split('/').pop()
  provider = {
    ...provider,
    async writeRemote(config, name, content) {
      const res = await config.__inner.writeRemote(config.__inner, name, content)
      selfChanges.push(`${base(name)}|${res.mtime}`)
      remoteByName.set(name, { name, mtime: res.mtime, hashes: res.hashes || null })
      return res
    },
    async deleteRemote(config, name) {
      await config.__inner.deleteRemote(config.__inner, name)
      selfChanges.push(`${base(name)}|deleted`)
      remoteByName.delete(name)
    },
    async readRemote(config, name) { return config.__inner.readRemote(config.__inner, name) },
    __inner: provider,
  }

  // 1) Push this provider's pending list (see fanOutQueue). Progress is saved
  // after every file so a service worker killed mid-cycle resumes where it
  // stopped, and a time budget leaves room for the other providers and the
  // pull phase; whatever is left simply carries over to the next cycle.
  // Missing remote files are not tombstones. Repair an empty/reset target even
  // if an older worker already marked its first-contact seed complete, but do
  // not re-upload a previously synced file that was deleted remotely (#875).
  const trackedNow = await trackedRemoteNames(provider.id)
  const trackedPlain = trackedNow.filter(name => !isSidecarPath(name) && !RECORD_CODECS[name])
  const remoteWiped = isMassDeletion({
    deletableCount: trackedPlain.length,
    toDeleteCount: trackedPlain.filter(name => !remoteNames.has(name)).length,
  })
  const pending = planProviderPush({
    pending: await getPending(provider.id),
    seed: planRemoteRepairSeed({
      mirror: (await localMirrorNames()).filter(isSyncedPath),
      remoteNames,
      tracked: trackedNow,
      isSidecar: isSidecarPath,
      isRecordFile: name => !!RECORD_CODECS[name],
    }),
    isRecordFile: name => !!RECORD_CODECS[name],
    isSidecar: isSidecarPath,
  })
  await setPending(provider.id, pending)
  const stats = { queued: pending.length, uploaded: 0, deleted: 0, downloaded: 0 }
  await reportProgress(provider.id, 'uploading', 0, pending.length)
  const startedAt = Date.now()
  let complete = true
  // Files the cloud rejected this cycle go to the back of the list rather than
  // blocking it; they are retried next cycle and reported once persistently stuck.
  const failed = []
  for (let i = 0; i < pending.length; i++) {
    const name = pending[i]
    if (Date.now() - startedAt > PUSH_BUDGET_MS) { complete = false; break }
    const done = async () => {
      await setPending(provider.id, [...pending.slice(i + 1), ...failed])
      await reportProgress(provider.id, 'uploading', 1)
    }
    // Sidecars are sync metadata, not user data — never push them directly.
    if (isSidecarPath(name)) { await done(); continue }
    // Tool output is outside sync (#789): drop it from the list silently.
    if (isValidRemotePath(name) && !isSyncedPath(name)) { await done(); continue }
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
    let action = planPlainPush({ localContent, tracked, remoteHas: remoteNames.has(name) })
    // A queued file that this device synced before and that is now gone from
    // the cloud was deleted there after it was queued. Re-uploading it is the
    // resurrection #875 kept seeing. Only a local edit made since the last
    // successful sync (local bytes differ from the stored checksum) may
    // recreate it. Unchanged or unprovable copies yield to the remote delete,
    // which pull-side reconciliation then applies locally.
    if (action === 'write' && tracked && !remoteNames.has(name) && !remoteWiped) {
      const stored = await getRemoteSum(provider.id, name)
      if (!stored || stored === await contentSum(localContent) || isAlternateBoard(name)) {
        diag('folder-sync.sw', 'remote-deleted-pending-skip', { name, provider: provider.id, edited: false })
        action = 'skip'
      }
    }
    // Legacy alternate boards (#875) are never created in a cloud that lacks them.
    if (action === 'write' && !remoteNames.has(name) && isAlternateBoard(name)) action = 'skip'
    try {
      if (action === 'delete') {
        stats.deleted++
        await provider.deleteRemote(provider, name)
        await clearRemoteMtime(provider.id, name)
        remoteNames.delete(name)
      } else if (action === 'write') {
        // A just-pulled or unchanged file is re-queued for the other targets; do
        // not upload identical bytes back to a remote that already has them.
        // The listing's own content hash proves that even for files synced
        // before this device stored a checksum (#789).
        const sum = await contentSum(localContent)
        const listed = remoteByName.get(name)
        if (tracked && remoteNames.has(name) && sum === await getRemoteSum(provider.id, name)) {
          // already there
        } else if (listed && await matchesRemoteHash(localContent, listed.hashes)) {
          await setRemoteMtime(provider.id, name, listed.mtime)
          await setRemoteSum(provider.id, name, sum)
        } else {
          stats.uploaded++
          const res = await provider.writeRemote(provider, name, localContent)
          await setRemoteMtime(provider.id, name, res.mtime)
          await setRemoteSum(provider.id, name, sum)
          remoteNames.add(name)
        }
      }
      await clearFileFailure(provider.id, name)
    } catch (error) {
      if (isTransient(error)) throw error
      await noteFileFailure(provider.id, name, error)
      failed.push(name)
    }
    // action === 'skip': first contact with pre-existing remote data — leave the
    // cloud copy intact; the pull step below downloads it (cloud wins).
    await done()
  }
  return { provider, remoteList, remoteNames, remoteByName, complete, listed: listing.listed, listing, selfChanges, stats }
}

// Full listing only when needed (#789): first contact, after reset or a
// provider switch (no manifest), a corrupt or stale (6 h) manifest, an expired
// change link, an incomplete earlier pass, or a change the probe reports.
// Otherwise the stored manifest stands in for the listing.
const manifestKey = id => `manifest:${id}`
const FULL_LIST_MAX_AGE_MS = 6 * 3600_000
async function listOrReuse(provider) {
  const manifest = await idbGet(META_STORE, manifestKey(provider.id))
  const usable = manifest && Array.isArray(manifest.items) && manifest.deltaLink &&
    Date.now() - manifest.listedAt < FULL_LIST_MAX_AGE_MS
  let deltaLink = null
  const check = { mode: 'full', why: '' }
  if (!manifest) check.why = 'no manifest'
  else if (!Array.isArray(manifest.items)) check.why = 'corrupt manifest'
  else if (!manifest.deltaLink) check.why = 'no change link'
  else if (!usable) check.why = 'manifest older than 6 h'
  if (provider.probeChanges) {
    await reportProgress(provider.id, 'checking')
    const started = Date.now()
    const probe = await provider.probeChanges(provider, usable ? { deltaLink: manifest.deltaLink, ignore: manifest.self || [] } : {})
    check.probe = { ...(probe.info || {}), ms: Date.now() - started, ok: !!probe.deltaLink }
    if (usable && probe.deltaLink && !probe.changed) {
      check.mode = 'unchanged'
      return { items: manifest.items, deltaLink: probe.deltaLink, listedAt: manifest.listedAt, listed: false, check }
    }
    if (usable) check.why = probe.deltaLink ? `remote changed: ${(probe.info?.changes || []).join(', ')}` : `delta refused: ${probe.info?.error || 'unknown'}`
    deltaLink = probe.deltaLink
  } else check.why = check.why || 'provider has no change feed'
  await reportProgress(provider.id, 'listing')
  const started = Date.now()
  const items = (await provider.listRemote(provider)).filter(item => isSyncedPath(item.name))
  check.listMs = Date.now() - started
  check.files = items.length
  return { items, deltaLink, listedAt: Date.now(), listed: true, check }
}

// Persist what this cycle learned. An incomplete pull, or downloads that failed,
// clears the change link so the next cycle lists fully and finishes the job.
async function saveManifest(providerId, ctx, { complete }) {
  await idbSet(META_STORE, manifestKey(providerId), {
    items: [...ctx.remoteByName.values()],
    deltaLink: complete ? ctx.listing.deltaLink : null,
    listedAt: ctx.listing.listedAt,
    self: ctx.selfChanges,
  })
}

// Older builds tracked tool output (e.g. `.playwright-mcp/`). It is no longer
// listed, so forget it rather than let deletion reconciliation treat it as
// removed from the cloud. Its local and cloud copies are left untouched.
async function forgetUnsyncedTracking(providerId) {
  for (const name of await trackedRemoteNames(providerId)) {
    if (!isSyncedPath(name)) await clearRemoteMtime(providerId, name)
  }
}

async function pullProvider(_provider, context, reconcileDeletes = false) {
  const { provider, remoteList, remoteNames } = context
  // Nothing changed in the cloud since the last complete pass: there is
  // nothing to download and no deletion to reconcile.
  if (!context.listed) return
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
  const downloads = []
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
    if (!shouldPullRemote({ lastSeen, remoteMtime: item.mtime, localPresent })) {
      // Backfill the checksum for files synced before checksums were stored,
      // from the listing's own hash, so later decisions can tell a local edit
      // from an unchanged copy (#875/#789).
      if (item.hashes && !(await getRemoteSum(provider.id, item.name)) && await matchesRemoteHash(snapshot.content, item.hashes)) {
        await setRemoteSum(provider.id, item.name, await contentSum(snapshot.content))
      }
      continue
    }
    // A newer mtime or a missing checksum record is not a content change when
    // the cloud's own hash matches the local copy (#789). Record it as synced
    // instead of downloading identical bytes.
    if (localPresent && await matchesRemoteHash(snapshot.content, item.hashes)) {
      await setRemoteMtime(provider.id, item.name, item.mtime)
      await setRemoteSum(provider.id, item.name, await contentSum(snapshot.content))
      continue
    }
    downloads.push(item)
  }

  context.stats.downloaded = downloads.length
  await reportProgress(provider.id, 'downloading', 0, downloads.length)
  let outOfBudget = false
  await runPool(downloads, PULL_CONCURRENCY, async (item) => {
    if (outOfTime()) { outOfBudget = true; return false }
    try {
      await pullOne(provider, item)
      await clearFileFailure(provider.id, item.name)
    } catch (error) {
      if (isTransient(error)) throw error
      context.pullFailures = (context.pullFailures || 0) + 1
      await noteFileFailure(provider.id, item.name, error)
    }
    await reportProgress(provider.id, 'downloading', 1)
  })
  if (outOfBudget) return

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
      isRecordFile: (name) => !!RECORD_CODECS[name],
    })
    // Mass-deletion circuit breaker: if EVERY sync-managed plain file we track
    // is suddenly absent from the remote, that's almost certainly a wiped or
    // partial remote listing — not the user deleting everything. Skip deletion
    // and let the push step re-upload. Worst case is a harmless ghost file.
    const deletableCount = [...candidates].filter(
      (name) => !isSidecarPath(name) && !RECORD_CODECS[name] && !pending.has(name),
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

// With several providers, absence from one cloud is not a deletion: another
// cloud may legitimately still hold the file, and propagating the delete would
// destroy data there. But a file this device synced that is now absent from
// EVERY connected cloud was deleted everywhere; drop the cached copy so it
// leaves the sidebar instead of lingering as a ghost (#875).
async function reconcileDeletesAcrossProviders(providers, contexts) {
  const remoteNames = new Set()
  const tracked = new Set()
  const pending = new Set(await peekAll())
  for (const p of providers) {
    const { remoteList, remoteNames: names } = contexts.get(p.id)
    if (!remoteList.length) return
    for (const name of names) remoteNames.add(name)
    for (const name of await trackedRemoteNames(p.id)) tracked.add(name)
    for (const name of await getPending(p.id)) pending.add(name)
  }
  const toDelete = filesToDeleteLocally({
    candidates: tracked,
    remoteNames,
    pending,
    isSidecar: isSidecarPath,
    isRecordFile: (name) => !!RECORD_CODECS[name],
  })
  const deletableCount = [...tracked].filter(
    (name) => !isSidecarPath(name) && !RECORD_CODECS[name] && !pending.has(name),
  ).length
  if (isMassDeletion({ deletableCount, toDeleteCount: toDelete.length })) {
    console.warn(`[folder-sync sw] skipping mass deletion of ${toDelete.length} file(s) absent from every cloud`)
    return
  }
  for (const name of toDelete) {
    await deleteLocal(name)
    for (const p of providers) await clearRemoteMtime(p.id, name)
  }
}

async function pullOne(provider, item) {
  const remoteContent = await provider.readRemote(provider, item.name)
  if (remoteContent == null) return
  const snapshot = await readLocalSnapshot(item.name)
  if (snapshot.content != null && snapshot.content !== remoteContent) {
    const conflictPath = await preserveLocalConflict(item.name, snapshot.content)
    await enqueueRemoteChange(conflictPath)
    await notifyLocalChange(conflictPath)
  }
  if (!await commitLocalSnapshot(item.name, snapshot, remoteContent)) {
    // A save happened after the download began. Keep it pending and retry;
    // do not clobber the new local value with this older remote snapshot.
    await enqueueRemoteChange(item.name)
    return
  }
  if (snapshot.content !== remoteContent) {
    await enqueueRemoteChange(item.name)
    await notifyLocalChange(item.name)
  }
  await setRemoteMtime(provider.id, item.name, item.mtime)
  await setRemoteSum(provider.id, item.name, await contentSum(remoteContent))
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
  await idbDel(META_STORE, remoteSumKey(providerId, name))
}
async function contentSum(content) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}
async function getRemoteSum(providerId, name) {
  return (await idbGet(META_STORE, remoteSumKey(providerId, name))) || null
}
async function setRemoteSum(providerId, name, sum) {
  await idbSet(META_STORE, remoteSumKey(providerId, name), sum)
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
  return Array.isArray(v) ? v : []
}
async function setPending(providerId, names) {
  await idbSet(META_STORE, pendingKey(providerId), names)
}

async function localMirrorNames() {
  const keys = await idbKeys(META_STORE)
  const names = []
  for (const k of keys) {
    if (typeof k !== 'string' || !k.startsWith('local:')) continue
    const rec = await idbGet(META_STORE, k)
    if (rec && !rec.deleted) names.push(k.slice('local:'.length))
  }
  return names
}

// Move every queued name into each active provider's pending list, seeding a
// full local snapshot the first time a provider is seen, then clear the shared
// queue. Names that were queued are pushed first (see planProviderPush).
async function fanOutQueue(providers) {
  const queued = await peekAll()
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
      queued: await dropInSync(p.id, queued),
      seed,
      isRecordFile: (name) => !!RECORD_CODECS[name],
      isSidecar: isSidecarPath,
    })
    await setPending(p.id, plan)
    if (!seeded) await idbSet(META_STORE, seededKey(p.id), Date.now())
  }
  for (const name of queued) await dequeue(name)
}

// A queued name whose cached bytes match what this provider last stored is
// already backed up there. Queuing it anyway (reload imports, pulled files fanned
// out for other targets) inflates "N pending" and the upload backlog (#875).
async function dropInSync(providerId, names) {
  const out = []
  let manifest
  for (const name of names) {
    if (!RECORD_CODECS[name] && !isSidecarPath(name) && await getRemoteMtime(providerId, name)) {
      const stored = await getRemoteSum(providerId, name)
      const content = await readLocal(name)
      if (content != null && stored && stored === await contentSum(content)) continue
      // Files synced before checksums were stored (#789): the cloud's own content
      // hash from the last listing proves they are already backed up.
      if (content != null && !stored) {
        manifest ??= new Map(((await idbGet(META_STORE, manifestKey(providerId)))?.items || []).map(i => [i.name, i]))
        const listed = manifest.get(name)
        if (listed?.hashes && await matchesRemoteHash(content, listed.hashes)) {
          await setRemoteSum(providerId, name, await contentSum(content))
          continue
        }
      }
    }
    out.push(name)
  }
  return out
}

async function broadcast(partial) {
  const bc = new BroadcastChannel(CHANNEL)
  bc.postMessage({ type: 'status', status: { ...partial, worker: WORKER_VERSION } })
  bc.close()
}
