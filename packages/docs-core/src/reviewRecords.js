import { emptyReview, mergeReviews, serializeReview } from './review.js'
import { validateReviewText } from './validate.js'

const RECORD_NAME = /^review-record-([a-f0-9]{64})\.json$/

export async function recordDigest(text) {
  const bytes = new TextEncoder().encode(text)
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Split a validated review into immutable, content-addressed records.
 * A changed comment produces a new record, so importing a later reopen cannot
 * replace an earlier snapshot of the same comment.
 */
export async function reviewRecords(text) {
  if (text != null && !String(text).trim()) throw new Error('Docs review is empty or truncated')
  const review = validateReviewText(text)
  const snapshots = []
  for (const [id, batch] of Object.entries(review.reviews)) {
    snapshots.push({ ...emptyReview(), reviews: { [id]: batch } })
  }
  for (const [id, comment] of Object.entries(review.comments)) {
    if (!review.reviews[comment.reviewId]) throw new Error(`Comment ${id} references a missing review`)
    snapshots.push({ ...emptyReview(), comments: { [id]: comment } })
  }
  if (review.readRev) snapshots.push({ ...emptyReview(), readRev: review.readRev })
  return Promise.all(snapshots.map(async snapshot => {
    const content = serializeReview(snapshot)
    return { name: `review-record-${await recordDigest(content)}.json`, content }
  }))
}

/** Merge a legacy seed and verified immutable records without changing either. */
export async function mergeReviewRecords(legacyText, records) {
  let review = validateReviewText(legacyText)
  for (const { name, content } of records) {
    const match = RECORD_NAME.exec(name)
    if (!match || await recordDigest(content) !== match[1]) throw new Error(`Invalid Docs review record: ${name}`)
    const record = validateReviewText(content)
    const items = Object.keys(record.comments).length + Object.keys(record.reviews).length + (record.readRev ? 1 : 0)
    if (items !== 1) throw new Error(`Invalid Docs review record contents: ${name}`)
    for (const [id, batch] of Object.entries(record.reviews)) {
      if (review.reviews[id] && JSON.stringify(review.reviews[id]) !== JSON.stringify(batch)) {
        throw new Error(`Conflicting Docs review batch: ${id}`)
      }
    }
    review = mergeReviews(review, record)
  }
  return review
}

export function isReviewRecord(name) {
  return RECORD_NAME.test(name)
}
