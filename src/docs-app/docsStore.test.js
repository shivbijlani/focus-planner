import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DOCS_LIMITS, docPath, reviewPath, mergeReviewRecords } from '../../packages/docs-core/src/index.js'

const { files } = vi.hoisted(() => ({ files: {} }))
const provider = vi.hoisted(() => ({ current: null }))
vi.mock('../storage/storage.js', () => ({
  read: async (path) => files[path] ?? '',
  syncDocs: vi.fn(),
  getActiveProvider: () => provider.current,
}))

import { draftKey, draftScopeKey, loadDrafts, loadPendingSend, saveDrafts, loadReviewSummary, markRead, sendDrafts, updateReview, validateReviewSet } from './docsStore.js'

const at = '2026-10-01T12:00:00Z'
const primaryId = 'd-primary001'

function docEntry(id, primary, links = []) {
  return {
    title: primary ? 'Primary' : id,
    ...(primary ? { task: 845 } : {}),
    primary,
    rev: 1,
    updatedAt: at,
    links,
  }
}

function docText(id, title, body) {
  return `<!-- docs v1 id=${id} rev=1 published=${at} by=fp-docs -->\n# ${title}\n\n<!-- @b1 -->\n${body}\n`
}

describe('Docs storage readers', () => {
  beforeEach(() => {
    provider.current = {
      read: async path => files[path] ?? '',
      queueDocsRecords: async records => { for (const { name, content } of records) files[name] = content },
      listDir: async dir => Object.keys(files).filter(name => name.startsWith(`${dir}/`)).map(name => name.slice(dir.length + 1)),
    }
    for (const key of Object.keys(files)) delete files[key]
  })

  it('refuses an in-flight review write after the account/source provider changes', async () => {
    await expect(updateReview(primaryId, (review) => {
      provider.current = {}
      return review
    })).rejects.toThrow('Docs storage changed')
    expect(files[reviewPath(primaryId)]).toBeUndefined()
  })

  it('refuses a pending review write when its Docs session is unmounted', async () => {
    const controller = new AbortController()
    await expect(updateReview(primaryId, (review) => {
      controller.abort()
      return review
    }, { signal: controller.signal })).rejects.toThrow()
    expect(files[reviewPath(primaryId)]).toBeUndefined()
  })

  it('reads legacy Docs without writing records on a read-only source', async () => {
    delete provider.current.queueDocsRecords
    files[`docs/${primaryId}/response.json`] = JSON.stringify({
      version: 1, rev: 1, revisions: [{ rev: 1, at, summary: 'First' }], dispositions: {},
    })

    expect((await loadReviewSummary(primaryId)).review.comments).toEqual({})
    expect(Object.keys(files)).toEqual([`docs/${primaryId}/response.json`])
    await expect(markRead(primaryId, 1)).rejects.toThrow('cannot safely write')
  })

  it('does not import legacy records while reading an unverified source', async () => {
    files[`docs/${primaryId}/response.json`] = JSON.stringify({
      version: 1, rev: 1, revisions: [{ rev: 1, at, summary: 'First' }], dispositions: {},
    })
    files[reviewPath(primaryId)] = JSON.stringify({ version: 1, comments: {}, reviews: {}, readRev: 1 })
    const before = { ...files }
    await loadReviewSummary(primaryId)
    expect(files).toEqual(before)
  })

  describe('Scoped Docs drafts', () => {
    const a = { accountId: 'tenant/alice', sourceId: 'folder/one' }
    const b = { accountId: 'tenant/bob', sourceId: 'folder/one' }
    const c = { accountId: 'tenant/alice', sourceId: 'folder/two' }
    let stored

    beforeEach(() => {
      stored = new Map()
      vi.stubGlobal('localStorage', {
        getItem: (key) => stored.get(key) ?? null,
        setItem: (key, value) => stored.set(key, value),
        removeItem: (key) => stored.delete(key),
      })
    })

    it('isolates identical document IDs across accounts and sources', () => {
      saveDrafts(primaryId, [{ id: 'alice-one' }], a)
      saveDrafts(primaryId, [{ id: 'bob-one' }], b)
      saveDrafts(primaryId, [{ id: 'alice-two' }], c)
      expect(new Set([draftKey(primaryId, a), draftKey(primaryId, b), draftKey(primaryId, c)]).size).toBe(3)
      expect(loadDrafts(primaryId, a)).toEqual([{ id: 'alice-one' }])
      expect(loadDrafts(primaryId, b)).toEqual([{ id: 'bob-one' }])
      expect(loadDrafts(primaryId, c)).toEqual([{ id: 'alice-two' }])
    })

    it('does not attribute legacy consumer drafts to any account or source', () => {
      stored.set(`fp-docs-drafts:${primaryId}`, '[{"id":"legacy"}]')
      for (const scope of [a, b, c]) expect(loadDrafts(primaryId, scope)).toEqual([])
      expect(stored.get(`fp-docs-drafts:${primaryId}`)).toContain('legacy')
    })

    it('ignores previous draft and retry keys even when the scope matches', () => {
      const suffix = JSON.stringify([draftScopeKey(a), primaryId])
      stored.set(`fp-docs-drafts:v2:${suffix}`, '[{"id":"legacy"}]')
      stored.set(`fp-docs-pending-send:v1:${suffix}`, '{"rev":1}')
      expect(loadDrafts(primaryId, a)).toEqual([])
      expect(loadPendingSend(primaryId, a)).toBeNull()
      expect(stored.size).toBe(2)
    })

    it('refuses missing scope and delimiter collisions', () => {
      expect(() => loadDrafts(primaryId)).toThrow('accountId and sourceId')
      expect(draftKey(primaryId, { accountId: 'a:b', sourceId: 'c' }))
        .not.toBe(draftKey(primaryId, { accountId: 'a', sourceId: 'b:c' }))
    })

    it('reports malformed or inaccessible drafts instead of hiding data loss', () => {
      stored.set(draftKey(primaryId, a), '{}')
      expect(() => loadDrafts(primaryId, a)).toThrow("Couldn't load Docs drafts")
      vi.stubGlobal('localStorage', {
        getItem: () => { throw new Error('Access denied') },
        setItem: () => { throw new Error('Quota exceeded') },
        removeItem: () => { throw new Error('Access denied') },
      })
      expect(() => loadDrafts(primaryId, a)).toThrow('Access denied')
      expect(() => saveDrafts(primaryId, [{}], a)).toThrow('Quota exceeded')
      expect(() => saveDrafts(primaryId, [], a)).toThrow('Access denied')
    })
  })

  it('refuses a task review set larger than the aggregate body limit', async () => {
    const linkedIds = Array.from({ length: 9 }, (_, i) => `d-linked${String(i).padStart(3, '0')}`)
    const docs = { [primaryId]: docEntry(primaryId, true, linkedIds) }
    const texts = {
      [docPath(primaryId)]: docText(primaryId, 'Primary', 'x'.repeat(240_000)),
    }
    for (const id of linkedIds) {
      docs[id] = docEntry(id, false)
      texts[docPath(id)] = docText(id, id, 'x'.repeat(240_000))
    }
    const index = { version: 1, tasks: { '845': primaryId }, docs }
    await expect(validateReviewSet(index, primaryId, async (path) => texts[path]))
      .rejects.toThrow(`D07 size: task review set exceeds ${DOCS_LIMITS.reviewSetBytes} bytes`)
  })

  it('marks each opened revision read without moving readRev backwards', async () => {
    const path = reviewPath(primaryId)
    await markRead(primaryId, 2)
    await markRead(primaryId, 4)
    await markRead(primaryId, 3)
    expect(files[path]).toBeUndefined()
    const records = Object.entries(files).map(([name, content]) => ({ name: name.split('/').at(-1), content }))
    expect((await mergeReviewRecords(null, records)).readRev).toBe(4)
  })

  it('sends only the new batch, without importing the previous review or read receipt', async () => {
    files[reviewPath(primaryId)] = JSON.stringify({ version: 1, readRev: 1, reviews: {}, comments: {} })
    const draft = { id: 'c_new', anchor: { block: 'b1', quote: 'First' }, intent: 'note', body: 'New' }
    const { paths, review } = await sendDrafts(primaryId, [draft], 2)
    expect(review.readRev).toBe(1)
    expect(paths).toHaveLength(2)
    expect(paths.sort()).toEqual(Object.keys(files).filter(name => name.includes('review-record-')).sort())
    files[`docs/${primaryId}/response.json`] = JSON.stringify({
      version: 1, rev: 2, revisions: [{ rev: 2, at, summary: 'Second' }], dispositions: {},
    })
    expect((await loadReviewSummary(primaryId)).review.comments.c_new.body).toBe('New')
  })
})
