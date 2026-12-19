import { describe, it, expect } from 'vitest'
import {
  emptyReview, parseReview, serializeReview, mergeReviews, submitDrafts, reopenComment,
  commentStatus, deriveDocState, parseResponse, parseIndex,
} from './review.js'
import { mergeReviewRecords, reviewRecords } from './reviewRecords.js'
import { dispositionRecords, mergeDispositionRecords, publicationRecord } from './dispositionRecords.js'

const anchor = { block: 'b1', endBlock: 'b1', quote: 'q', prefix: '', suffix: '' }

describe('review.json merge', () => {
  it('unions comments from two devices by id', () => {
    const phone = submitDrafts(emptyReview(), [{ id: 'c_a', anchor, intent: 'question', body: 'why?' }], { rev: 2, now: 1000 }).review
    const desk = submitDrafts(emptyReview(), [{ id: 'c_b', anchor, intent: 'note', body: 'fyi' }], { rev: 2, now: 2000 }).review
    const m = mergeReviews(phone, desk)
    expect(Object.keys(m.comments).sort()).toEqual(['c_a', 'c_b'])
    expect(Object.keys(m.reviews)).toHaveLength(2)
    expect(mergeReviews(desk, phone)).toEqual(m)
  })

  it('newer clock wins for the same comment, and readRev takes the max', () => {
    const base = submitDrafts(emptyReview(), [{ id: 'c_a', anchor, intent: 'question', body: 'v1' }], { rev: 1, now: 1000 }).review
    const reopened = reopenComment({ ...base, readRev: 3 }, 'c_a', { rev: 2, now: 5000 })
    const m = mergeReviews(base, reopened)
    expect(m.comments.c_a.status).toBe('reopened')
    expect(m.readRev).toBe(3)
    expect(reopened.comments.c_a.reviewId).not.toBe(base.comments.c_a.reviewId)
    expect(reopened.comments.c_a.anchor).toEqual(base.comments.c_a.anchor)
    expect(reopened.comments.c_a.body).toBe('v1')
    expect(deriveDocState({ entry: { rev: 2 }, review: reopened,
      response: { rev: 2, ackedReview: base.comments.c_a.reviewId, dispositions: {} } }).pendingReviews)
      .toEqual([reopened.comments.c_a.reviewId])
  })

  it('uses the spec tie-break for equal clocks and is commutative and idempotent', () => {
    const common = {
      rev: 1, anchor, intent: 'note', createdAt: '2026-10-01T12:00:00Z',
      reviewId: 'rv_one', status: 'open', clock: 42,
    }
    const left = { ...emptyReview(), comments: { c_a: { ...common, body: 'alpha' } } }
    const right = { ...emptyReview(), comments: { c_a: { ...common, body: 'zeta' }, c_b: { ...common, body: 'separate id' } } }
    const merged = mergeReviews(left, right)
    expect(merged.comments.c_a.body).toBe('zeta')
    expect(Object.keys(merged.comments).sort()).toEqual(['c_a', 'c_b'])
    expect(mergeReviews(left, right)).toEqual(mergeReviews(right, left))
    expect(mergeReviews(merged, merged)).toEqual(merged)

    const tieBase = {
      rev: 1, anchor, intent: 'note', createdAt: '2026-10-01T12:00:00Z',
      reviewId: 'rv_one', status: 'open', body: 'same',
    }
    const orderedLeft = { ...tieBase, extension: 'a', clock: 42 }
    const orderedRight = { ...tieBase, clock: 42, extension: 'z' }
    const tie = mergeReviews(
      { ...emptyReview(), comments: { c_tie: orderedLeft } },
      { ...emptyReview(), comments: { c_tie: orderedRight } },
    )
    expect(JSON.stringify(orderedLeft) > JSON.stringify(orderedRight)).toBe(true)
    expect(tie.comments.c_tie).toEqual(orderedLeft)
  })

  it('serializes stably and parses defensively', () => {
    const r = submitDrafts(emptyReview(), [{ id: 'c_a', anchor, intent: 'approve' }], { rev: 1, now: 1 }).review
    const text = serializeReview(r)
    expect(text.endsWith('\n')).toBe(true)
    expect(parseReview(text)).toEqual(r)
    expect(parseReview('not json')).toEqual(emptyReview())
    expect(parseResponse('').dispositions).toEqual({})
    expect(parseIndex('')).toBeNull()
  })
})

describe('derived state', () => {
  it('resolves a comment when the agent dispositions it, and reopen overrides older dispositions', () => {
    const c = { reviewId: 'rv', status: 'open' }
    expect(commentStatus({ status: 'open' })).toBe('draft')
    expect(commentStatus(c)).toBe('open')
    expect(commentStatus(c, { status: 'answered', rev: 4 })).toBe('resolved')
    expect(commentStatus(c, { status: 'needs-you', rev: 4 })).toBe('needs-you')
    const re = { ...c, status: 'reopened', reopenedRev: 4 }
    expect(commentStatus(re, { status: 'done', rev: 4 })).toBe('open')
    expect(commentStatus(re, { status: 'done', rev: 5 })).toBe('resolved')
  })

  describe('immutable review records', () => {
    it('retains imported comments after a stale legacy overwrite and imports idempotently', async () => {
      const a = submitDrafts(emptyReview(), [{ id: 'c_a', anchor, intent: 'note', body: 'first' }], { rev: 1, now: 1000 }).review
      const b = submitDrafts(emptyReview(), [{ id: 'c_b', anchor, intent: 'question', body: 'second' }], { rev: 1, now: 2000 }).review
      const legacy = serializeReview(mergeReviews(a, b))
      const records = await reviewRecords(legacy)
      expect(await reviewRecords(legacy)).toEqual(records)
      const merged = await mergeReviewRecords(serializeReview(a), records)
      expect(Object.keys(merged.comments).sort()).toEqual(['c_a', 'c_b'])
      expect(await mergeReviewRecords(serializeReview(a), [...records, ...records])).toEqual(merged)
    })

    describe('immutable disposition records', () => {
      it('keeps imported dispositions and ignores records for unpublished revisions', async () => {
        const base = { version: 1, rev: 1, revisions: [{ rev: 1, at: '2026-10-01T12:00:00Z', summary: 'initial' }], dispositions: {} }
        const next = { ...base, rev: 2, dispositions: { c_a: { status: 'done', rev: 2, blocks: ['b1'] } } }
        const records = await dispositionRecords(next)
        expect((await mergeDispositionRecords(base, records)).dispositions).toEqual({})
        expect((await mergeDispositionRecords({ ...base, rev: 2 }, records)).dispositions).toEqual(next.dispositions)
        expect(await dispositionRecords(next)).toEqual(records)
      })

      it('does not apply an interrupted publication to a later revision with the same number', async () => {
        const response = { version: 1, rev: 2, revisions: [{ rev: 2, at: '2026-10-01T12:00:00Z', summary: 'other publication', op: 'other-op' }], dispositions: {} }
        const staged = { ...response, dispositions: { c_a: { status: 'done', rev: 2, blocks: ['b1'] } } }
        const records = await dispositionRecords(staged, { publicationId: 'failed-op', onlyRev: 2 })
        expect((await mergeDispositionRecords(response, records)).dispositions).toEqual({})
        expect((await mergeDispositionRecords(response, [...records, await publicationRecord('other-op', 2)])).dispositions).toEqual({})
        const committed = { ...response, revisions: [{ ...response.revisions[0], op: 'failed-op' }] }
        expect((await mergeDispositionRecords(committed, [...records, await publicationRecord('failed-op', 2)])).dispositions).toEqual(staged.dispositions)
        expect((await mergeDispositionRecords(response, [...records, await publicationRecord('failed-op', 2)])).dispositions).toEqual({})
      })

      it('retains committed dispositions after their revision leaves the bounded history', async () => {
        const old = { version: 1, rev: 2, revisions: [], dispositions: { c_a: { status: 'done', rev: 2, blocks: ['b1'] } } }
        const records = [
          ...await dispositionRecords(old, { publicationId: 'pub2', onlyRev: 2 }),
          await publicationRecord('pub2', 2, null),
          await publicationRecord('pub3', 3, 'pub2'),
        ]
        const latest = { version: 1, rev: 3, revisions: [{ rev: 3, op: 'pub3' }], dispositions: {} }
        expect((await mergeDispositionRecords(latest, records)).dispositions).toEqual(old.dispositions)
        const overwritten = { ...latest, revisions: [{ rev: 3, op: 'other' }] }
        await expect(mergeDispositionRecords(overwritten, records)).rejects.toThrow('publication ancestry is unavailable')
      })

      it.each([undefined, 'legacy-operation-5'])('retains a disposition across an old publisher with operation %s', async (op) => {
        const disposition = { status: 'done', rev: 4, blocks: ['b1'] }
        const records = [
          ...await dispositionRecords({ dispositions: { c_a: disposition } }, { publicationId: 'pub4', onlyRev: 4 }),
          await publicationRecord('pub4', 4),
          ...await dispositionRecords({ dispositions: { c_b: disposition } }, { publicationId: 'abandoned', onlyRev: 4 }),
          await publicationRecord('abandoned', 4),
        ]
        const response = {
          rev: 5, dispositions: {},
          revisions: [{ rev: 5, ...(op ? { op } : {}) }, { rev: 4, op: 'pub4' }],
        }
        expect((await mergeDispositionRecords(response, records)).dispositions).toEqual({ c_a: disposition })
      })

      it('refuses to silently hide a committed disposition when legacy revisions exceed retained history', async () => {
        const records = [
          ...await dispositionRecords({ dispositions: { c_a: { status: 'done', rev: 4, blocks: ['b1'] } } }, { publicationId: 'pub4' }),
          await publicationRecord('pub4', 4),
        ]
        await expect(mergeDispositionRecords({
          rev: 25, dispositions: {}, revisions: [{ rev: 25 }, { rev: 6 }],
        }, records)).rejects.toThrow('publication ancestry is unavailable')
      })
    })

    it('preserves later versions of a comment as separate immutable records', async () => {
      const original = submitDrafts(emptyReview(), [{ id: 'c_a', anchor, intent: 'note' }], { rev: 1, now: 1000 }).review
      const reopened = reopenComment(original, 'c_a', { rev: 2, now: 2000 })
      const records = [...await reviewRecords(serializeReview(original)), ...await reviewRecords(serializeReview(reopened))]
      const merged = await mergeReviewRecords(serializeReview(original), records)
      expect(merged.comments.c_a.status).toBe('reopened')
    })

    it('rejects a record with bytes that do not match its name', async () => {
      const review = submitDrafts(emptyReview(), [{ id: 'c_a', anchor, intent: 'note' }], { rev: 1, now: 1000 }).review
      const [record] = await reviewRecords(serializeReview(review))
      await expect(mergeReviewRecords(null, [{ ...record, content: `${record.content} ` }])).rejects.toThrow('Invalid Docs review record')
    })

    it('does not silently import a truncated legacy review as an empty one', async () => {
      await expect(reviewRecords('')).rejects.toThrow('empty or truncated')
    })
  })

  it('derives the lifecycle state from the files', () => {
    const { review, reviewId } = submitDrafts(emptyReview(), [{ id: 'c_a', anchor, intent: 'question' }], { rev: 3, now: 1000 })
    expect(deriveDocState({ entry: { rev: 3 }, review, response: { rev: 3, dispositions: {} } }))
      .toMatchObject({ state: 'review-submitted', unread: true, openCount: 1 })
    expect(deriveDocState({ entry: { rev: 3 }, review, response: { rev: 3, ackedReview: reviewId, dispositions: {} } }).state).toBe('working')
    const done = deriveDocState({ entry: { rev: 4 }, review: { ...review, readRev: 4 }, response: { rev: 4, ackedReview: reviewId, dispositions: { c_a: { status: 'needs-you', rev: 4 } } } })
    expect(done).toMatchObject({ state: 'awaiting-review', unread: false, needsYou: 1 })
  })
})
