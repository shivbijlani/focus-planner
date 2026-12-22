// Record-level reconcile for a single file.
//
// This is the operation that actually fixes the "deleted rows reappear" bug:
// instead of pushing/pulling an opaque whole file with last-write-wins, it
//   1. parses both local and remote into records (via a codec),
//   2. detects local changes and stamps logical clocks (sidecar meta),
//   3. merges per-record with tombstones (merge core),
//   4. writes the merged result back to whichever side(s) changed,
// so a stale replica can never resurrect a row another device deleted.
//
// It is transport-agnostic: callers supply plain async read/write closures for
// the local store and the remote target, plus read/write for each side's
// sidecar (the JSON file that carries per-record clocks + tombstones). That
// makes it equally usable from the service worker and the main-thread engine,
// and trivially testable with in-memory stubs.

import {
  mergeCollections,
  stampLocalChanges,
  gcTombstones,
  fingerprint,
  findAliveWithoutRecord,
  serializeSidecar,
  parseSidecar,
  assertSidecarClient,
  SYNC_CLIENT_LEVEL,
} from './merge.js'
import { FRAME_ID } from './codecs/mdTable.js'
import { diag, isDiagEnabled } from '../../diagnostics/src/index.js'

/** True if a codec frame carries real structure (at least one `## ` heading). */
export function frameHasStructure(frame) {
  return typeof frame === 'string' && /(^|\n)\s*##\s/.test(frame)
}

/**
 * Guard against an empty/structureless frame winning the merge. The codec stores
 * all section headings (## Today / ## Deferred / ## Priorities, table headers,
 * separators, the Priorities list, prose) in a single FRAME record that merges
 * by last-write-wins like any row. On the first sync a brand-new/empty local
 * file's empty frame is stamped `now` and beats the remote's good frame stamped
 * `0`, stripping every heading and leaving the rows orphaned — which renders as
 * a blank planner (title only). A frame with no `## ` heading carries no
 * structure and must never overwrite one that does.
 *
 * @returns {string|null} the structured frame to use instead, or null to keep
 *   the merged frame as-is (both sides structured, or both empty).
 */
export function preferStructuredFrame(localFrame, remoteFrame) {
  const l = frameHasStructure(localFrame)
  const r = frameHasStructure(remoteFrame)
  if (l && !r) return localFrame
  if (r && !l) return remoteFrame
  return null
}

// Section titles the app treats as the manager/work Priorities list. Kept in
// sync with src/focusPlanShared.js:isPrioritiesSection. The codec folds this
// ordered list into the FRAME record, so it merges by last-write-wins.
const PRIORITIES_TITLES = new Set(['Priorities', 'Work Priorities', 'Manager Priorities'])

/**
 * Count the ordered-list items (`1. ...`, `2. ...`) inside a frame's Priorities
 * section. Used to detect when a merge has emptied the list.
 */
export function framePriorityCount(frame) {
  if (typeof frame !== 'string') return 0
  let inPriorities = false
  let count = 0
  for (const line of frame.split('\n')) {
    const heading = line.match(/^##\s+(.+?)\s*$/)
    if (heading) {
      inPriorities = PRIORITIES_TITLES.has(heading[1].trim())
      continue
    }
    if (inPriorities && /^\s*\d+\.\s+\S/.test(line)) count++
  }
  return count
}

/**
 * Guard against a populated Priorities list being silently wiped by the frame's
 * last-write-wins merge. The whole `## Priorities` ordered list lives inside the
 * single FRAME record, so a side whose frame still HAS every `## ` heading but an
 * EMPTY Priorities section (e.g. a freshly-scaffolded source whose plan template
 * is `## Priorities\n\n`, or an external editor that dropped the list) can win on
 * a newer clock and erase the user's priorities — without tripping
 * `preferStructuredFrame`, which only catches a frame missing headings entirely.
 *
 * When the merged frame ended up with no Priorities items but exactly one side
 * still carried them, prefer that side's frame so the list survives. Mirrors the
 * structure guard's bias: the worst case is a harmless resurrected list (user-
 * fixable), never silent data loss. If both sides have items, the LWW winner is
 * already non-empty and we leave it alone.
 *
 * @returns {string|null} the frame to use instead, or null to keep the merged
 *   frame as-is.
 */
export function preferPopulatedPriorityFrame(localFrame, remoteFrame, mergedFrame) {
  if (framePriorityCount(mergedFrame) > 0) return null
  const l = framePriorityCount(localFrame)
  const r = framePriorityCount(remoteFrame)
  if (l > 0 && r === 0) return localFrame
  if (r > 0 && l === 0) return remoteFrame
  if (l > 0 && r > 0) return l >= r ? localFrame : remoteFrame
  return null
}

/** Convention: a file's sidecar lives next to it as `<path>.sync.json`. */
export function sidecarPath(path) {
  return `${path}.sync.json`
}

/** True if `path` is a sidecar file (so transports can skip listing them as data). */
export function isSidecarPath(path) {
  return path.endsWith('.sync.json')
}

function summarizeMeta(meta) {
  const entries = Object.entries(meta ?? {})
  let alive = 0
  let tombstones = 0
  let zeroClock = 0
  let withFp = 0
  for (const [, m] of entries) {
    if (m?.deleted) tombstones++
    else alive++
    if ((m?.clock ?? 0) === 0) zeroClock++
    if (m?.fp !== undefined) withFp++
  }
  return {
    count: entries.length,
    alive,
    tombstones,
    zeroClock,
    withFp,
    sample: entries.slice(0, 20).map(([id, m]) => ({
      id,
      clock: m?.clock ?? 0,
      deleted: !!m?.deleted,
      fp: m?.fp,
    })),
  }
}

function logSidecarRead(path, localRaw, remoteRaw, localMeta, remoteMeta) {
  if (!isDiagEnabled()) return
  diag('folder-sync.records', 'sidecar-read', {
    path,
    localBytes: typeof localRaw === 'string' ? localRaw.length : 0,
    remoteBytes: typeof remoteRaw === 'string' ? remoteRaw.length : 0,
    local: summarizeMeta(localMeta),
    remote: summarizeMeta(remoteMeta),
  })
}

function logSidecarWrite(side, path, sidecar, contentChanged, raw, meta) {
  if (!isDiagEnabled()) return
  diag('folder-sync.records', 'sidecar-write', {
    side,
    path,
    sidecar,
    contentChanged,
    bytes: typeof raw === 'string' ? raw.length : 0,
    meta: summarizeMeta(meta),
  })
}

// Fold the codec's frame into the record set so it merges by LWW like any other
// record, then split it back out for serialize().
export function toCollection(codec, content) {
  const { records, frame } = codec.parse(content ?? '')
  const all = { ...records }
  all[FRAME_ID] = { frame }
  return all
}

function fromCollection(codec, mergedRecords) {
  const records = {}
  let frame = ''
  for (const [id, rec] of Object.entries(mergedRecords)) {
    if (id === FRAME_ID) { frame = rec?.frame ?? ''; continue }
    records[id] = rec
  }
  return codec.serialize({ records, frame })
}

/**
 * @param {object} args
 * @param {string} args.path
 * @param {{parse:Function, serialize:Function}} args.codec
 * @param {object} args.local   - { readContent, writeContent, readSidecar, writeSidecar }
 * @param {object} args.remote  - { readContent, writeContent, readSidecar, writeSidecar }
 * @param {number} [args.now]
 * @returns {Promise<{changedLocal:boolean, changedRemote:boolean, content:string}>}
 */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  }
  return value
}

function sameSidecarEntries(raw, meta) {
  if (!raw) return false
  try {
    const parsed = JSON.parse(raw)
    if (Number(parsed.minClient) !== SYNC_CLIENT_LEVEL) return false
    return JSON.stringify(canonical(parsed.entries)) === JSON.stringify(canonical(meta))
  } catch { return false }
}

export async function reconcileRecordsFile({ path, codec, local, remote, now = Date.now(), inferLocalDeletes = true }) {
  const scPath = sidecarPath(path)
  const [localContent, remoteContent, localSidecar, remoteSidecar] = await Promise.all([
    local.readContent(path),
    remote.readContent(path),
    local.readSidecar(scPath),
    remote.readSidecar(scPath),
  ])

  const localRecords = toCollection(codec, localContent)
  const remoteRecords = toCollection(codec, remoteContent)
  assertSidecarClient(remoteSidecar)
  const localMeta = parseSidecar(localSidecar, { strict: true })
  const remoteMeta = parseSidecar(remoteSidecar, { strict: true })
  logSidecarRead(path, localSidecar, remoteSidecar, localMeta, remoteMeta)

  // Detect and stamp any local edits (from our UI *or* an external editor such
  // as the desktop server / OneDrive web) so they carry an honest clock.
  stampLocalChanges(localRecords, localMeta, now, {
    // A missing file is not an edit. Only an explicit save/delete may turn its
    // absence into tombstones. Ignore the structural frame in collapse checks.
    inferDeletes: inferLocalDeletes && localContent != null,
    ignoredIds: [FRAME_ID],
  })
  // Legacy imports lose conflicts to known device edits. Once metadata exists,
  // recognize edits made directly to cloud markdown, but never infer a delete
  // from a missing row/file. Older entries without fingerprints establish a
  // baseline at their existing clock instead of masquerading as fresh edits.
  if (!remoteSidecar) {
    stampLocalChanges(remoteRecords, remoteMeta, 0, { inferDeletes: false })
  } else {
    for (const [id, record] of Object.entries(remoteRecords)) {
      if (remoteMeta[id] && !remoteMeta[id].deleted && remoteMeta[id].fp === undefined) {
        remoteMeta[id].fp = fingerprint(record)
      }
    }
    stampLocalChanges(remoteRecords, remoteMeta, now, { inferDeletes: false })
  }

  const merged = mergeCollections(
    { records: localRecords, meta: localMeta },
    { records: remoteRecords, meta: remoteMeta },
    { now },
  )

  // Guard: never let an empty/structureless frame win. The FRAME record merges
  // by LWW; on a first sync a brand-new/empty local file (frame '') stamped
  // `now` beats the remote's structured frame stamped `0`, which would strip
  // every `## ` heading and orphan all the rows (blank-planner corruption).
  const localFrame = localRecords[FRAME_ID]?.frame ?? ''
  const remoteFrame = remoteRecords[FRAME_ID]?.frame ?? ''
  const mergedFrame = merged.records[FRAME_ID]?.frame ?? ''
  if (!frameHasStructure(mergedFrame)) {
    const better = preferStructuredFrame(localFrame, remoteFrame)
    if (better != null) {
      merged.records[FRAME_ID] = { frame: better }
      // Ensure the restored frame is treated as the live value going forward.
      if (merged.meta[FRAME_ID]) merged.meta[FRAME_ID].deleted = false
      else merged.meta[FRAME_ID] = { clock: now, deleted: false }
    }
  }

  // Guard: never let a populated Priorities list be wiped by the frame's LWW
  // merge. The whole `## Priorities` ordered list lives in the FRAME record, so a
  // structured-but-empty frame (e.g. a freshly-scaffolded source, or an external
  // edit that dropped the list) can win on a newer clock and erase the user's
  // priorities while still passing the structure guard above. Re-apply the side
  // that still has the list. Re-read the (possibly structure-restored) frame.
  {
    const curMergedFrame = merged.records[FRAME_ID]?.frame ?? ''
    const better = preferPopulatedPriorityFrame(localFrame, remoteFrame, curMergedFrame)
    if (better != null) {
      merged.records[FRAME_ID] = { frame: better }
      if (merged.meta[FRAME_ID]) merged.meta[FRAME_ID].deleted = false
      else merged.meta[FRAME_ID] = { clock: now, deleted: false }
    }
  }

  gcTombstones(merged.meta, now)
  // The merge core drops the change-detection fingerprint from winning entries;
  // recompute it from the merged content so the *next* sync can tell what truly
  // changed (otherwise every record looks edited and stale rows masquerade as
  // fresh writes, which both resurrects deletes and clobbers concurrent edits).
  for (const [id, rec] of Object.entries(merged.records)) {
    if (merged.meta[id]) merged.meta[id].fp = fingerprint(rec)
  }
  // #190 in-app detection: an id the merged sidecar still marks ALIVE but which
  // has no row in the merged content is an inconsistency the app can see for free
  // right here on the sync/load path — the residue #228 left behind (a live task
  // with no board row and no tombstone, invisible to Shiv and to every
  // board-gated sweep). Surface it as a diag anomaly instead of leaving an
  // external sweep as the only thing that ever notices. The FRAME_ID sentinel is
  // structural, not a task row, so it is excluded.
  if (isDiagEnabled()) {
    const orphanedMeta = findAliveWithoutRecord(merged.records, merged.meta)
      .filter((id) => id !== FRAME_ID)
    if (orphanedMeta.length) {
      diag('folder-sync.records', 'alive-without-record', { path, ids: orphanedMeta })
    }
  }
  const mergedContent = fromCollection(codec, merged.records)
  const mergedSidecar = serializeSidecar(merged.meta, now)

  const changedLocal = mergedContent !== (localContent ?? '') || merged.localChanged
  const changedRemote = mergedContent !== (remoteContent ?? '') || merged.remoteChanged

  if (local.commitSnapshot) {
    const committed = await local.commitSnapshot({
      content: mergedContent,
      sidecar: mergedSidecar,
      changedLocal,
    })
    if (!committed) throw new Error('local-snapshot-changed')
  } else if (changedLocal) {
    await local.writeContent(path, mergedContent)
    await local.writeSidecar(scPath, mergedSidecar)
    logSidecarWrite('local', path, scPath, true, mergedSidecar, merged.meta)
  } else {
    // Keep sidecars converged even when content is identical.
    await local.writeSidecar(scPath, mergedSidecar)
    logSidecarWrite('local', path, scPath, false, mergedSidecar, merged.meta)
  }
  if (changedRemote) {
    await remote.writeContent(path, mergedContent)
    await remote.writeSidecar(scPath, mergedSidecar)
    logSidecarWrite('remote', path, scPath, true, mergedSidecar, merged.meta)
  } else if (!sameSidecarEntries(remoteSidecar, merged.meta)) {
    // Converge metadata only when it differs. Rewriting an identical sidecar
    // (new updatedAt) uploaded two files on every idle cycle and kept backup
    // looking busy (#789).
    await remote.writeSidecar(scPath, mergedSidecar)
    logSidecarWrite('remote', path, scPath, false, mergedSidecar, merged.meta)
  }

  return { changedLocal, changedRemote, content: mergedContent }
}
