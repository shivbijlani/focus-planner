// Docs data access: index/doc/review/response/history through the shared storage
// provider, plus on-device drafts. The on-disk format is plans/docs-app-design.md §4.
import * as storage from '../storage/storage.js'
import {
  DOCS_INDEX, docPath, reviewPath, responsePath, historyPath,
  parseIndex, serializeReview, mergeReviews, emptyReview, reviewRecords, mergeReviewRecords, isReviewRecord,
  mergeDispositionRecords, isDispositionRecord, isPublicationRecord,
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

export async function loadDoc(docId, index) {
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
  const { review, response } = await loadReviewSummary(docId)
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

async function readRecords(provider, docId, include) {
  if (typeof provider?.listDir !== 'function') throw new Error('This storage source cannot list Docs review records')
  const directory = `docs/${docId}`
  const names = (await provider.listDir(directory) || []).filter(include)
  return Promise.all(names.map(async name => ({ name, content: await provider.read(`${directory}/${name}`) })))
}

export async function loadReviewSummary(docId, provider = storage.getActiveProvider()) {
  const [reviewText, responseText, records] = await Promise.all([
    provider.read(reviewPath(docId)),
    provider.read(responsePath(docId)),
    readRecords(provider, docId, name => isReviewRecord(name) || isDispositionRecord(name) || isPublicationRecord(name)),
  ])
  const review = await mergeReviewRecords(reviewText, records.filter(record => isReviewRecord(record.name)))
  const response = await mergeDispositionRecords(validateResponseText(responseText), records.filter(record => !isReviewRecord(record.name)))
  return { review, response }
}

export async function updateReview(docId, mutate, { signal, deferPush = false } = {}) {
  signal?.throwIfAborted()
  const provider = storage.getActiveProvider()
  if (typeof provider?.queueDocsRecords !== 'function') throw new Error('This storage source cannot safely write Docs review records')
  const review = await mergeReviewRecords(await provider.read(reviewPath(docId)), await readRecords(provider, docId, isReviewRecord))
  const next = mergeReviews(review, mutate(review) || review)
  validateReviewText(serializeReview(next))
  const changes = emptyReview()
  if (next.readRev > review.readRev) changes.readRev = next.readRev
  for (const [id, comment] of Object.entries(next.comments)) {
    if (comment === review.comments[id]) continue
    changes.comments[id] = comment
    changes.reviews[comment.reviewId] = next.reviews[comment.reviewId]
  }
  const records = (await reviewRecords(serializeReview(changes))).map(({ name, content }) => ({ name: `docs/${docId}/${name}`, content }))
  signal?.throwIfAborted()
  if (storage.getActiveProvider() !== provider) {
    throw new Error('Docs storage changed while updating the review; retry in the current account and source')
  }
  if (records.length) {
    await provider.queueDocsRecords(records)
    if (!deferPush) await storage.syncDocs('push', records.map(record => record.name))
  }
  return next
}

export async function sendDrafts(docId, drafts, rev, options = {}) {
  const batch = submitDrafts(emptyReview(), drafts, { rev, now: options.now, reviewId: options.reviewId })
  const review = await updateReview(docId, () => batch.review, { ...options, deferPush: true })
  return {
    review,
    reviewId: batch.reviewId,
    paths: (await reviewRecords(serializeReview(batch.review))).map(record => `docs/${docId}/${record.name}`),
  }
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

export const draftKey = (docId, scope) => `fp-docs-drafts:v3:${JSON.stringify([draftScopeKey(scope), docId])}`
const pendingKey = (docId, scope) => `fp-docs-pending-send:v2:${JSON.stringify([draftScopeKey(scope), docId])}`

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
