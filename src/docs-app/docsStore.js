// Docs data access: index/doc/review/response/history through the shared storage
// provider, plus on-device drafts. The on-disk format is plans/docs-app-design.md §4.
import * as storage from '../storage/storage.js'
import {
  DOCS_INDEX, docPath, reviewPath, responsePath, historyPath,
  parseIndex, serializeReview, mergeReviews, emptyReview, reviewRecords, mergeReviewRecords, isReviewRecord,
  dispositionRecords, mergeDispositionRecords, isDispositionRecord, isPublicationRecord,
  submitDrafts, reopenComment, reviewSet, DOCS_LIMITS, docBodyByteLength,
  validateDocText, validateReviewText, validateResponseText,
} from '../../packages/docs-core/src/index.js'

async function readText(path) {
  return (await storage.read(path)) ?? ''
}

export async function loadIndex() {
  return parseIndex(await readText(DOCS_INDEX))
}

export async function validateReviewSet(index, primaryId, read = readText) {
  const ids = reviewSet(index, primaryId)
  let totalBytes = 0
  const texts = new Map()
  for (const id of ids) {
    const text = await read(docPath(id))
    if (!text) throw new Error(`Missing document body for ${id}`)
    validateDocText(text, { docId: id, entry: index.docs[id] })
    totalBytes += docBodyByteLength(text)
    if (totalBytes > DOCS_LIMITS.reviewSetBytes) {
      throw new Error(`D07 size: task review set exceeds ${DOCS_LIMITS.reviewSetBytes} bytes`)
    }
    texts.set(id, text)
  }
  return texts
}

export async function loadDoc(docId, index, { importLegacy = false } = {}) {
  const entry = index?.docs?.[docId]
  if (!entry) throw new Error(`Document ${docId} is not listed in docs/index.json`)
  const primaryIds = Object.entries(index.docs)
    .filter(([id, doc]) => doc.primary && reviewSet(index, id).includes(docId))
    .map(([id]) => id)
  const bodies = new Map()
  for (const primaryId of primaryIds) {
    const set = await validateReviewSet(index, primaryId)
    for (const [id, text] of set) bodies.set(id, text)
  }
  const docText = bodies.get(docId) ?? await readText(docPath(docId))
  if (!docText) throw new Error(`Missing document body for ${docId}`)
  const [review, response] = await Promise.all([
    loadStoredReview(docId, { importLegacy }).then(result => result.review), loadStoredResponse(docId, { importLegacy }),
  ])
  return {
    id: docId,
    text: docText,
    parsed: validateDocText(docText, { docId, entry, response }),
    review,
    response,
  }
}

export async function loadHistory(docId, rev, entry) {
  const text = await readText(historyPath(docId, rev))
  return text ? validateDocText(text, { docId, entry, expectedRev: rev }) : null
}

export async function loadReviewSummary(docId, { importLegacy = false } = {}) {
  const [review, response] = await Promise.all([loadStoredReview(docId, { importLegacy }).then(result => result.review), loadStoredResponse(docId, { importLegacy })])
  return { review, response }
}

async function writeRecords(docId, records, provider, knownNames, signal) {
  if (provider.docsRecordsReadOnly) throw new Error('This storage source cannot safely write Docs review records')
  const directory = `docs/${docId}`
  for (const record of records) {
    signal?.throwIfAborted()
    if (storage.getActiveProvider() !== provider) {
      throw new Error('Docs storage changed while updating the review; retry in the current account and source')
    }
    if (knownNames.has(record.name)) continue
    await storage.write(`${directory}/${record.name}`, record.content)
    knownNames.add(record.name)
  }
}

async function loadStoredReview(docId, { signal, importLegacy = true } = {}) {
  const provider = storage.getActiveProvider()
  if (typeof provider?.listDir !== 'function') throw new Error('This storage source cannot list Docs review records')
  const directory = `docs/${docId}`
  const legacyText = await readText(reviewPath(docId))
  const names = new Set((await provider.listDir(directory) || []).filter(isReviewRecord))
  const records = await Promise.all([...names].map(async name => ({ name, content: await readText(`${directory}/${name}`) })))
  const legacy = validateReviewText(legacyText)
  const review = await mergeReviewRecords(legacyText, records)
  if (importLegacy && !provider.docsRecordsReadOnly) await writeRecords(docId, await reviewRecords(serializeReview(legacy)), provider, names, signal)
  return { review, names, provider }
}

async function loadStoredResponse(docId, { importLegacy = true } = {}) {
  const provider = storage.getActiveProvider()
  if (typeof provider?.listDir !== 'function') throw new Error('This storage source cannot list Docs disposition records')
  const directory = `docs/${docId}`
  const response = validateResponseText(await readText(responsePath(docId)))
  const names = new Set((await provider.listDir(directory) || []).filter(name => isDispositionRecord(name) || isPublicationRecord(name)))
  const records = await Promise.all([...names].map(async name => ({ name, content: await readText(`${directory}/${name}`) })))
  const merged = await mergeDispositionRecords(response, records)
  if (importLegacy && !provider.docsRecordsReadOnly) await writeRecords(docId, await dispositionRecords(response), provider, names)
  return merged
}

/**
 * Apply the mutation by creating immutable records. The legacy review remains
 * read-only and is continuously imported so old clients cannot erase a record.
 */
export async function updateReview(docId, mutate, { signal } = {}) {
  signal?.throwIfAborted()
  const { review, names, provider } = await loadStoredReview(docId, { signal })
  const next = mergeReviews(review, mutate(review) || review)
  validateReviewText(serializeReview(next))
  signal?.throwIfAborted()
  if (storage.getActiveProvider() !== provider) {
    throw new Error('Docs storage changed while updating the review; retry in the current account and source')
  }
  await writeRecords(docId, await reviewRecords(serializeReview(next)), provider, names, signal)
  return next
}

export function sendDrafts(docId, drafts, rev, options = {}) {
  let reviewId = null
  return updateReview(docId, (cur) => {
    const res = submitDrafts(cur, drafts, { rev, now: options.now, reviewId: options.reviewId })
    reviewId = res.reviewId
    return res.review
  }, options).then(async (review) => ({
    review,
    reviewId,
    paths: (await reviewRecords(serializeReview(review))).map(record => `docs/${docId}/${record.name}`),
  }))
}

export function markRead(docId, rev, options) {
  return updateReview(docId, (cur) => (cur.readRev >= rev ? cur : { ...cur, readRev: rev }), options)
}

export function reopen(docId, commentId, rev, options) {
  return updateReview(docId, (cur) => reopenComment(cur, commentId, { rev }), options)
}

// ── Drafts: on-device until "Send to agent" ────────────────────────────────

export function draftScopeKey(scope) {
  if (!scope || typeof scope.accountId !== 'string' || !scope.accountId.trim()
    || typeof scope.sourceId !== 'string' || !scope.sourceId.trim()) {
    throw new Error('Docs drafts require nonempty accountId and sourceId')
  }
  return JSON.stringify([scope.accountId, scope.sourceId])
}

export const draftKey = (docId, scope) => `fp-docs-drafts:v2:${JSON.stringify([draftScopeKey(scope), docId])}`
const pendingKey = (docId, scope) => `fp-docs-pending-send:v1:${JSON.stringify([draftScopeKey(scope), docId])}`

export function loadPendingSend(docId, scope) {
  const raw = localStorage.getItem(pendingKey(docId, scope))
  if (!raw) return null
  const value = JSON.parse(raw)
  if (!value || !Array.isArray(value.drafts) || !value.drafts.length || !Number.isInteger(value.rev)
    || !Number.isFinite(value.now) || typeof value.reviewId !== 'string'
    || (value.paths !== null && (!Array.isArray(value.paths) || !value.paths.every(path => typeof path === 'string')))) {
    throw new Error('Pending Docs send is invalid; keep this device and contact support')
  }
  return value
}

export function savePendingSend(docId, scope, value) {
  const key = pendingKey(docId, scope)
  if (value) localStorage.setItem(key, JSON.stringify(value))
  else localStorage.removeItem(key)
}

export function legacyDraftNotice(docId, scope) {
  try {
    const oldScope = scope?.sourceId ? { accountId: scope.legacyAccountId || 'consumer-browser', sourceId: scope.sourceId } : null
    return (localStorage.getItem(`fp-docs-drafts:${docId}`)
      || (oldScope && (localStorage.getItem(draftKey(docId, oldScope)) || localStorage.getItem(pendingKey(docId, oldScope)))))
      ? 'Older, unscoped drafts are retained on this device but cannot safely be attributed to this account and source. They have not been loaded or deleted.'
      : null
  } catch (error) {
    throw new Error(`Couldn't check older Docs drafts: ${error.message}`, { cause: error })
  }
}

export function loadDrafts(docId, scope) {
  const key = draftKey(docId, scope)
  try {
    const v = JSON.parse(localStorage.getItem(key) || '[]')
    if (!Array.isArray(v)) throw new Error('Stored drafts are not an array')
    return v
  } catch (error) {
    throw new Error(`Couldn't load Docs drafts: ${error.message}`, { cause: error })
  }
}

export function saveDrafts(docId, drafts, scope) {
  const key = draftKey(docId, scope)
  try {
    if (drafts.length) localStorage.setItem(key, JSON.stringify(drafts))
    else localStorage.removeItem(key)
  } catch (error) {
    throw new Error(`Couldn't save Docs drafts; keep this page open to retain unsent comments: ${error.message}`, { cause: error })
  }
}

export function draftCount(docId, scope) {
  return loadDrafts(docId, scope).length
}

export { emptyReview }
