import { idbCompareAndSet, idbGet } from './idb.js'
import { recordDigest } from '../../docs-core/src/reviewRecords.js'
import { validateDocText, validateIndexText, validateResponseText } from '../../docs-core/src/validate.js'

export function isDocsSensitivePath(name) {
  return typeof name === 'string' && /^(?:sync-conflicts\/)*docs\//i.test(name)
}

export const REVIEW_RECORD = /^docs\/d-[a-z0-9]{6,40}\/review-record-([a-f0-9]{64})\.json$/
const PUBLISHED = /^(?:docs\/index\.json|docs\/d-[a-z0-9]{6,40}\/(?:doc\.md|response\.json|review\.json|history\/r\d{4,6}\.md))$/
const RECORD = /^docs\/d-[a-z0-9]{6,40}\/(?:review|disposition|publication)-record-([a-f0-9]{64})\.json$/

export function isDocsCachePath(name) {
  return PUBLISHED.test(name) || RECORD.test(name)
}

// Old tabs only know the planner files store and local:<path> mirror. Neither
// is a source of data for this cache, even when the selected source ID matches.
function key(sourceKey, name) {
  if (typeof sourceKey !== 'string' || !sourceKey) throw new Error('Docs storage source identity is unavailable')
  return `docs-v2:${JSON.stringify([sourceKey, name])}`
}

export const docsManifest = sourceKey => idbGet('meta', key(sourceKey))
export const readDocsFile = (sourceKey, name) => idbGet('meta', key(sourceKey, name))

export async function verifyRecord(name, content) {
  const digest = RECORD.exec(name)?.[1]
  if (!digest || typeof content !== 'string' || await recordDigest(content) !== digest) {
    throw new Error(`Invalid Docs record: ${name}`)
  }
}

async function updateManifest(sourceKey, change) {
  const manifestKey = key(sourceKey)
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await docsManifest(sourceKey)
    if (!current) throw new Error('Sync Docs with OneDrive before adding comments')
    const writes = change(current, manifestKey)
    if (!writes || await idbCompareAndSet('meta', [[manifestKey, current]], writes)) return
  }
  throw new Error('Docs changed during sync. Retry.')
}

export async function queueDocsRecords(sourceKey, records) {
  for (const { name, content } of records) {
    if (!REVIEW_RECORD.test(name)) throw new Error('Only immutable review records can be sent to OneDrive')
    await verifyRecord(name, content)
  }
  await updateManifest(sourceKey, (current, manifestKey) => {
    const next = { ...current, files: { ...current.files }, pending: [...current.pending] }
    const writes = []
    for (const { name, content } of records) {
      if (Object.hasOwn(next.files, name)) continue
      next.files[name] = null
      next.pending.push(name)
      writes.push([key(sourceKey, name), content])
    }
    if (writes.length) return [[manifestKey, next], ...writes]
  })
}

export async function acknowledgeDocsRecords(sourceKey, accountKey, sent) {
  await updateManifest(sourceKey, (current, manifestKey) => {
    if (current.accountKey !== accountKey) throw new Error('Docs storage account changed')
    const pending = current.pending.filter(name => !sent.has(name))
    if (pending.length === current.pending.length) return
    return [[manifestKey, { ...current, pending, revision: current.revision + 1 }]]
  })
}

export async function pullDocsSnapshot(provider, sourceKey, accountKey, current, verifyAccount, background) {
  const listing = await provider.listRemote(provider, 'docs')
  const files = {}
  const downloads = new Map()
  for (const { name, mtime } of listing) {
    if (!isDocsCachePath(name)) continue
    files[name] = mtime
    const unchanged = mtime && current?.files[name] === mtime
    if (unchanged && (background || RECORD.test(name) || name.includes('/history/'))) continue
    const text = await provider.readRemote(provider, name)
    if (text == null) throw new Error(`Docs file disappeared during sync: ${name}`)
    if (RECORD.test(name)) await verifyRecord(name, text)
    downloads.set(name, text)
  }
  // A publication spans several Graph writes. Do not replace a readable
  // snapshot with a new index and an old (or missing) body or response.
  const read = name => downloads.get(name) ?? (Object.hasOwn(files, name) ? readDocsFile(sourceKey, name) : null)
  const index = validateIndexText(await read('docs/index.json'))
  if (!index && (Object.hasOwn(files, 'docs/index.json') || Object.hasOwn(current?.files || {}, 'docs/index.json'))) {
    throw new Error('OneDrive did not return a complete Docs index')
  }
  for (const [docId, entry] of Object.entries(index?.docs || {})) {
    const response = validateResponseText(await read(`docs/${docId}/response.json`))
    validateDocText(await read(`docs/${docId}/doc.md`), { docId, entry, response })
  }
  const writes = Array.from(downloads, ([name, text]) => [key(sourceKey, name), text])
  for (const name of Object.keys(current?.files || {})) {
    if (!Object.hasOwn(files, name) && !current.pending.includes(name)) writes.push([key(sourceKey, name), null])
  }
  await verifyAccount()
  const manifestKey = key(sourceKey)
  // A tab may queue a batch while Graph is responding. Include that batch
  // in the same commit, but never replace a more recent pull or push.
  let expected = current
  for (let attempt = 0; attempt < 5; attempt++) {
    const next = { accountKey, files: { ...files }, pending: expected?.pending || [], revision: (current?.revision || 0) + 1 }
    for (const name of next.pending) next.files[name] ??= null
    if (await idbCompareAndSet('meta', [[manifestKey, expected]], [[manifestKey, next], ...writes])) return writes.length > 0
    expected = await docsManifest(sourceKey)
    if (expected?.revision !== current?.revision || expected?.accountKey !== accountKey) break
  }
  throw new Error('Docs changed during sync. Retry.')
}
