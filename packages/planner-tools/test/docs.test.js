import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runTool, planTool } from '../src/plan.js'
import { graphClient } from '../src/graph.js'
import { backupAndImportDocs } from '../src/docsMigration.js'
import { protocol } from '../src/protocol.js'
import { readStatus, readComments } from '../../docs-publisher/src/publisher.js'
import { emptyReview, mergeReviewRecords, reviewRecords, serializeReview, submitDrafts } from '../../docs-core/src/index.js'
import { BOARD, COMPLETED, JOURNAL_31, fakeGraph } from './fakeGraph.js'

const T0 = Date.parse('2026-10-21T16:00:00Z')

function setup() {
  const g = fakeGraph({
    'planner.md': BOARD,
    'planner-completed.md': COMPLETED,
    'journal/task-31.md': JOURNAL_31,
    'docs/index.json': '{\n  "version": 1,\n  "tasks": {},\n  "docs": {}\n}\n',
    'user-settings.md': 'Catch-up doc threshold: 1\n',
  })
  const client = graphClient({ getAccessToken: async () => 'token', fetchImpl: g.fetchImpl })
  let clock = T0
  const run = (tool, args) => runTool(client, { tool, arguments: args }, { now: () => (clock += 1000) })
  return { g, run }
}

const PRIMARY = `# Task 31: Book flights

**Status: first resume draft is ready for your comments.**

## What this is, with no prior context

Draft resume bullets for the flights role. The draft itself is in [the resume draft](doc:new:resume).

## Why it matters

Applications close Friday.

## What changed / what was done

Wrote the first draft from the journal notes.

## Evidence

The journal notes on this task.

## Where it stands

Comment on any line of the draft, press Send, then tell Muse.
`

const DRAFT_V1 = `# Resume draft

Led a team that leveraged cutting-edge synergies to deliver value.

Built the fare comparison tool used by 40 travel agents.
`

const DRAFT_V2 = `# Resume draft

Led four engineers to ship fare search in six weeks.

Built the fare comparison tool used by 40 travel agents.
`

function putReview(g, docId, rev, comments) {
  const at = '2026-10-21T17:00:00.000Z'
  const review = {
    version: 1,
    readRev: rev,
    reviews: { rv_phone1: { submittedAt: at, rev } },
    comments: Object.fromEntries(comments.map((c, i) => [c.id, {
      rev, anchor: { block: c.block, quote: c.quote, offset: 0 }, intent: c.intent, body: c.body,
      createdAt: at, reviewId: 'rv_phone1', status: 'open', clock: Date.parse(at) + i,
    }])),
  }
  g.put(`docs/${docId}/review.json`, `${JSON.stringify(review, null, 2)}\n`)
}

function dumpToDisk(g) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'planner-docs-'))
  for (const [name, file] of g.files) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), file.content)
  }
  return root
}

describe('Docs draft -> comment -> better draft loop', () => {
  it('keeps a concurrently sent comment on the revision the user actually saw', async () => {
    const { g, run } = setup()
    const created = await run('docs_publish', {
      taskId: '31', summary: 'First', draft: PRIMARY, force: true,
      linked: [{ alias: 'resume', draft: DRAFT_V1 }], operationId: 'muse:test:race-first',
    })
    const id = created.result.doc
    const text = g.read(`docs/${id}/doc.md`)
    const block = text.match(/<!-- @(b\d+) -->\nApplications close Friday/)[1]
    const draft = { id: 'c_race', rev: 1, anchor: { block, quote: 'Applications close Friday' }, intent: 'note', body: 'Check the date.' }
    const comment = submitDrafts(emptyReview(), [draft], { rev: 1, now: T0, reviewId: 'rv_race' }).review

    // The freshness check saw r1, but a publication commits r2 before upload.
    await run('docs_publish', { taskId: '31', summary: 'Second', baseRev: 1, operationId: 'muse:test:race-second' })
    for (const record of await reviewRecords(serializeReview(comment))) g.put(`docs/${id}/${record.name}`, record.content)

    const read = await run('docs_read', { taskId: '31' })
    expect(read.result.comments[0].comments[0]).toMatchObject({
      id: 'c_race', anchorRev: 1, outdated: true, quote: 'Applications close Friday',
    })
    const scan = await run('docs_comments', { status: 'open', taskIds: [31] })
    expect(scan.result[0]).toMatchObject({ commentId: 'c_race', rev: 1, currentRev: 2, outdated: true })
  })

  it('backs up and verifies every Docs file before an idempotent legacy import', async () => {
    const g = fakeGraph({
      'docs/index.json': '{"version":1,"tasks":{},"docs":{}}',
      'docs/d-aaaaaa/doc.md': '# Example',
      'docs/d-aaaaaa/history/r0001.md': '# Old',
    })
    putReview(g, 'd-aaaaaa', 1, [{ id: 'c_phone1', block: 'b1', quote: 'Example', intent: 'note', body: 'Keep me' }])
    const args = { backupId: '20261218T120000Z-task609', getAccessToken: async () => 'token', fetchImpl: g.fetchImpl }
    const first = await backupAndImportDocs(args)
    const backup = JSON.parse(g.read(first.backup))
    expect(backup.files.map(file => file.name).sort()).toEqual([
      'docs/d-aaaaaa/doc.md', 'docs/d-aaaaaa/history/r0001.md', 'docs/d-aaaaaa/review.json', 'docs/index.json',
    ])
    expect(backup.directories).toEqual(['docs/d-aaaaaa', 'docs/d-aaaaaa/history'])
    expect(first.recordsVerified).toBeGreaterThan(0)
    const originalBackup = g.read(first.backup)
    const recordPaths = [...g.files.keys()].filter(name => name.includes('/review-record-')).sort()
    g.put('docs/d-aaaaaa/review.json', JSON.stringify({ version: 1, comments: {}, reviews: {}, readRev: 0 }))
    await backupAndImportDocs(args)
    expect(g.read(first.backup)).toBe(originalBackup)
    expect([...g.files.keys()].filter(name => name.includes('/review-record-')).sort()).toEqual(recordPaths)
    const reader = graphClient({ getAccessToken: async () => 'token', fetchImpl: g.fetchImpl })
    const listing = await reader.read({ kind: 'listing', url: 'https://graph.microsoft.com/v1.0/me/drive/special/approot:/docs/d-aaaaaa:/children' })
    expect(listing.names.some(name => name.startsWith('review-record-'))).toBe(true)
    const records = listing.names.filter(name => name.startsWith('review-record-'))
      .map(name => ({ name, content: g.read(`docs/d-aaaaaa/${name}`) }))
    const merged = await mergeReviewRecords(g.read('docs/d-aaaaaa/review.json'), records)
    expect(merged.comments.c_phone1.body).toBe('Keep me')
    const saved = backup.files.find(file => file.name.endsWith('review.json'))
    expect(Buffer.from(saved.data, 'base64').toString('utf8')).toContain('Keep me')
  })

  it('refuses to import if the existing backup is corrupt', async () => {
    const backupId = '20261218T120000Z-task609'
    const g = fakeGraph({ [`docs-backup-${backupId}.sync.json`]: '{"version":1}', 'docs/d-aaaaaa/doc.md': '# Example' })
    putReview(g, 'd-aaaaaa', 1, [{ id: 'c_phone1', block: 'b1', quote: 'Example', intent: 'note', body: 'Keep me' }])
    await expect(backupAndImportDocs({ backupId, getAccessToken: async () => 'token', fetchImpl: g.fetchImpl })).rejects.toMatchObject({ code: 'DOCS_DATA' })
    expect([...g.files.keys()].some(name => name.includes('/review-record-'))).toBe(false)
  })

  it('creates, reads comments, publishes a revision with dispositions, and stays consistent for fp-docs', async () => {
    const { g, run } = setup()

    const created = await run('docs_publish', {
      taskId: '31', summary: 'First resume draft', draft: PRIMARY, force: true,
      linked: [{ alias: 'resume', draft: DRAFT_V1 }],
      author: 'muse', timeZone: 'America/Los_Angeles', operationId: 'muse:test:create-0001',
    })

    expect(created.state).toBe('already_applied')
    const primaryId = created.result.doc
    const draftId = created.result.linked[0].doc
    expect(created.result.rev).toBe(1)
    expect(created.result.url).toBe(`https://plannermd.com/docs.html#/d/${primaryId}`)
    expect(JSON.parse(g.read('docs/index.json')).tasks['31']).toBe(primaryId)
    expect(g.read(`docs/${primaryId}/doc.md`)).toContain(`doc:${draftId}`)
    expect(g.read('journal/task-31.md')).toMatch(/<!-- from: muse -->[\s\S]*Draft r1 is ready for your review/)

    // The user comments from the phone (the Docs app writes review.json).
    const draftDoc = g.read(`docs/${draftId}/doc.md`)
    const block = draftDoc.match(/<!-- @(b\d+) -->\nLed a team/)[1]
    putReview(g, draftId, 1, [{ id: 'c_phone1', block, quote: 'leveraged cutting-edge synergies', intent: 'do-more', body: 'Sounds like AI. Say what I actually did.' }])

    const read = await run('docs_read', { taskId: '31' })
    expect(read.state).toBe('read_complete')
    expect(read.result.protocolVersion).toBe(2)
    const doc = read.result.docs.find(d => d.id === draftId)
    expect(doc.pendingReviews).toEqual(['rv_phone1'])
    expect(doc.draft).toBe(DRAFT_V1)
    expect(read.result.comments).toEqual([expect.objectContaining({
      doc: draftId, comments: [expect.objectContaining({ id: 'c_phone1', body: 'Sounds like AI. Say what I actually did.', quote: 'leveraged cutting-edge synergies', state: 'open' })],
    })])

    // Publishing without answering the comment is refused by the publisher.
    await expect(run('docs_publish', {
      taskId: '31', summary: 'skip', baseRev: 1, linked: [{ id: draftId, baseRev: 1, draft: DRAFT_V2 }], operationId: 'muse:test:skip-00001',
    })).rejects.toMatchObject({ code: 'DOCS_REFUSED' })

    const putsBefore = g.state.calls.filter(c => c.method === 'PUT').length
    const revised = await run('docs_publish', {
      taskId: '31', summary: 'De-AI the lead bullet', baseRev: 1,
      linked: [{ id: draftId, baseRev: 1, draft: DRAFT_V2 }],
      dispositions: [{ doc: draftId, id: 'c_phone1', status: 'done', blocks: ['@1'], note: 'Rewrote with the real scope.' }],
      author: 'muse', timeZone: 'America/Los_Angeles', operationId: 'muse:test:rev2-00001',
    })
    expect(revised.state).toBe('already_applied')
    expect(revised.result).toMatchObject({ doc: primaryId, rev: 2, linked: [{ doc: draftId, rev: 2 }] })
    const puts = g.state.calls.filter(c => c.method === 'PUT').slice(putsBefore)
    expect(puts.every(c => c.url.startsWith('https://upload.example/') || c.headers['If-Match'] || c.headers['If-None-Match'] === '*')).toBe(true)
    expect(puts.some(c => /review\.json/.test(c.url))).toBe(false)
    expect(JSON.parse(g.read(`docs/${draftId}/response.json`))).toMatchObject({
      rev: 2, ackedReview: 'rv_phone1', dispositions: {},
    })
    expect([...g.files.keys()].some(name => name.startsWith(`docs/${draftId}/disposition-record-`))).toBe(true)

    // A retry with the same operationId changes nothing.
    const writes = g.state.calls.filter(c => c.method === 'PUT').length
    const retry = await run('docs_publish', {
      taskId: '31', summary: 'De-AI the lead bullet', baseRev: 1,
      linked: [{ id: draftId, baseRev: 1, draft: DRAFT_V2 }],
      dispositions: [{ doc: draftId, id: 'c_phone1', status: 'done', blocks: ['@1'] }],
      author: 'muse', timeZone: 'America/Los_Angeles', operationId: 'muse:test:rev2-00001',
    })
    expect(retry.state).toBe('already_applied')
    expect(g.state.calls.filter(c => c.method === 'PUT').length).toBe(writes)
    expect(g.read('journal/task-31.md').match(/Draft r2 is ready/g)).toHaveLength(1)

    const after = await run('docs_read', { taskId: '31', includeDrafts: false })
    expect(after.result.comments).toEqual([])

    // The sanctioned publisher reads the same files as consistent.
    const root = dumpToDisk(g)
    const status = await readStatus({ root, task: 31 })
    expect(status.primary).toMatchObject({ id: primaryId, rev: 2 })
    expect((await readComments({ root, task: 31 })).docs).toEqual([])
  })

  it('rolls an interrupted publish forward instead of guessing', async () => {
    const { g, run } = setup()
    const created = await run('docs_publish', {
      taskId: '31', summary: 'First', draft: PRIMARY, force: true, linked: [{ alias: 'resume', draft: DRAFT_V1 }], operationId: 'muse:test:torn-create1',
    })

    const primaryId = created.result.doc
    const indexAtRev1 = g.read('docs/index.json')
    await run('docs_publish', { taskId: '31', summary: 'Second', baseRev: 1, operationId: 'muse:test:torn-second' })
    // Simulate the index write never landing: body and response are at r2, index at r1.
    g.put('docs/index.json', indexAtRev1)
    const retried = await run('docs_publish', { taskId: '31', summary: 'Second', baseRev: 1, operationId: 'muse:test:torn-second' })
    expect(retried.state).toBe('already_applied')
    expect(JSON.parse(g.read('docs/index.json')).docs[primaryId].rev).toBe(2)
    expect((await readStatus({ root: dumpToDisk(g), task: 31 })).primary.rev).toBe(2)
  })

  it('recovers a committed revision whose publication marker upload failed', async () => {
    const { g, run } = setup()
    const created = await run('docs_publish', {
      taskId: '31', summary: 'First', draft: PRIMARY, force: true,
      linked: [{ alias: 'resume', draft: DRAFT_V1 }], operationId: 'muse:test:marker-create',
    })
    const id = created.result.doc
    const block = g.read(`docs/${id}/doc.md`).match(/<!-- @(b\d+) -->/)[1]
    putReview(g, id, 1, [{ id: 'c_phone1', block, quote: 'first resume draft', intent: 'note', body: 'Keep this visible' }])
    const args = {
      taskId: '31', summary: 'Answer', baseRev: 1, operationId: 'muse:test:marker-retry',
      dispositions: [{ doc: id, id: 'c_phone1', status: 'done', blocks: ['@1'] }],
    }
    let failed = false
    g.state.failUpload = path => {
      if (!failed && path.includes('/publication-record-')) { failed = true; return true }
      return false
    }
    await expect(run('docs_publish', args)).rejects.toMatchObject({ code: 'ONEDRIVE_ERROR' })
    const before = await run('docs_comments', { status: 'open', taskIds: ['31'] })
    expect(before.result).toEqual([expect.objectContaining({ commentId: 'c_phone1' })])
    g.state.failUpload = null
    expect((await run('docs_publish', args)).state).toBe('already_applied')
    const after = await run('docs_comments', { status: 'open', taskIds: ['31'] })
    expect(after.result).toEqual([])
  })

  it('refuses a stale base revision and needs Docs enabled', async () => {
    const { g, run } = setup()
    await run('docs_publish', { taskId: '31', summary: 'First', draft: PRIMARY, force: true, linked: [{ alias: 'resume', draft: DRAFT_V1 }], operationId: 'muse:test:stale-create' })
    await expect(run('docs_publish', { taskId: '31', summary: 'x', operationId: 'muse:test:stale-nobase' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(run('docs_publish', { taskId: '31', summary: 'x', baseRev: 7, operationId: 'muse:test:stale-base7' })).rejects.toMatchObject({ code: 'DOCS_REFUSED' })
    g.files.delete('docs/index.json')
    await expect(run('docs_read', { taskId: '31' })).rejects.toMatchObject({ code: 'DOCS_DISABLED' })
  })

  it('broker mode asks for the review set in batches and never reads configuration', async () => {
    const { run } = setup()
    await run('docs_publish', { taskId: '31', summary: 'First', draft: PRIMARY, force: true, linked: [{ alias: 'resume', draft: DRAFT_V1 }], operationId: 'muse:test:broker-make' })
    const first = await planTool({ tool: 'docs_read', arguments: { taskId: '31' }, snapshots: {} })
    expect(first.reads.map(r => r.filename)).toEqual(['docs/index.json'])
    const second = await planTool({ tool: 'docs_read', arguments: { taskId: '31' }, snapshots: { 'docs/index.json': { content: '{"version":1,"tasks":{"31":"d-aaaaaa"},"docs":{"d-aaaaaa":{"title":"T","task":31,"primary":true,"rev":1,"updatedAt":"2026-10-21T00:00:00Z","links":[],"nextBlockId":2}}}', id: 'i', etag: 'e' } } })
    expect(second.state).toBe('read_required')
    const names = second.reads.map(r => r.filename)
    expect(names).toEqual(expect.arrayContaining(['journal/task-31.md', 'docs/d-aaaaaa/doc.md', 'docs/d-aaaaaa/review.json', 'docs/d-aaaaaa/response.json']))
    expect(names.some(n => /settings|agent-gate|AGENTS/.test(n))).toBe(false)
    await expect(planTool({ tool: 'docs_read', arguments: { taskId: '31' }, snapshots: { 'user-settings.md': { content: '', id: 'x', etag: 'y' } } })).rejects.toMatchObject({ code: 'POLICY_DENIED' })
  })
})

describe('docs_comments', () => {
  const at = '2026-10-21T17:00:00.000Z'
  const newer = '2026-10-22T17:00:00.000Z'
  const primary = 'd-aaaaaa'
  const other = 'd-bbbbbb'
  const linked = 'd-cccccc'
  const entry = (title, extra = {}) => ({ title, primary: false, rev: 2, updatedAt: at, links: [], ...extra })
  const index = {
    version: 1, tasks: { 31: primary, 32: other },
    docs: {
      [primary]: entry('First', { primary: true, task: 31, links: [linked] }),
      [other]: entry('Second', { primary: true, task: 32, links: [linked] }),
      [linked]: entry('Supporting'),
    },
  }
  const comment = (body, extra = {}) => ({
    rev: 1, anchor: { block: 'b1', quote: `quote ${body}` }, intent: 'question', body,
    createdAt: at, reviewId: 'rv_test', status: 'open', clock: 1, ...extra,
  })
  const review = comments => JSON.stringify({ version: 1, readRev: 1, reviews: { rv_test: { rev: 1, submittedAt: at } }, comments })
  const response = dispositions => JSON.stringify({ version: 1, rev: 2, revisions: [{ rev: 2, at, summary: 'Updated' }], dispositions })
  function fixture() {
    const g = fakeGraph({
      'docs/index.json': JSON.stringify(index),
      [`docs/${primary}/review.json`]: review({ c_open: comment('open'), c_done: comment('done'), c_needs: comment('needs', { createdAt: newer }) }),
      [`docs/${primary}/response.json`]: response({ c_done: { status: 'done', rev: 2, blocks: ['b1'] }, c_needs: { status: 'needs-you', rev: 2, blocks: ['b1'] } }),
      [`docs/${other}/review.json`]: review({}),
      [`docs/${other}/response.json`]: response({}),
      [`docs/${linked}/review.json`]: review({ c_reopened: comment('reopened', { status: 'reopened', reopenedAt: newer, reopenedRev: 2 }) }),
      [`docs/${linked}/response.json`]: response({ c_reopened: { status: 'answered', rev: 2, blocks: ['b1'] } }),
    })
    const client = graphClient({ getAccessToken: async () => 'token', fetchImpl: g.fetchImpl })
    return { g, client, run: args => runTool(client, { tool: 'docs_comments', arguments: args }) }
  }

  it('scans linked and shared docs and imports legacy comments without rewriting them', async () => {
    const { g, run } = fixture()
    const res = await run({ status: 'open' })
    expect(res.state).toBe('read_complete')
    expect(res.result).toEqual([
      { taskId: '31', docId: primary, rev: 1, currentRev: 2, outdated: true, commentId: 'c_open', quote: 'quote open', intent: 'question', body: 'open', createdAt: at },
      { taskId: '31', docId: primary, rev: 1, currentRev: 2, outdated: true, commentId: 'c_needs', quote: 'quote needs', intent: 'question', body: 'needs', createdAt: newer },
      { taskId: '31', docId: linked, rev: 1, currentRev: 2, outdated: true, commentId: 'c_reopened', quote: 'quote reopened', intent: 'question', body: 'reopened', createdAt: at },
      { taskId: '32', docId: linked, rev: 1, currentRev: 2, outdated: true, commentId: 'c_reopened', quote: 'quote reopened', intent: 'question', body: 'reopened', createdAt: at },
    ])
    expect(g.state.calls.filter(c => c.method !== 'GET').every(c =>
      c.url.includes('-record-') || c.url.startsWith('https://upload.example/'))).toBe(true)
    expect(g.state.calls.some(c => /doc\.md|journal|planner\.md/.test(c.url))).toBe(false)
  })

  it('filters by task and inclusive creation time; empty and unknown task sets are empty', async () => {
    const { run } = fixture()
    expect((await run({ status: 'open', taskIds: ['031', '31'], since: newer })).result)
      .toEqual([{ taskId: '31', docId: primary, rev: 1, currentRev: 2, outdated: true, commentId: 'c_needs', quote: 'quote needs', intent: 'question', body: 'needs', createdAt: newer }])
    expect((await run({ status: 'open', taskIds: [] })).result).toEqual([])
    expect((await run({ status: 'open', taskIds: ['999'] })).result).toEqual([])
    expect((await run({ status: 'open', since: '2026-10-23T00:00:00Z' })).result).toEqual([])
  })

  it('discovers only required review and response files in broker mode', async () => {
    const first = await planTool({ tool: 'docs_comments', arguments: { status: 'open', taskIds: ['31'] } })
    expect(first.reads.map(r => r.filename)).toEqual(['docs/index.json'])
    const second = await planTool({ tool: 'docs_comments', arguments: { status: 'open', taskIds: ['31'] }, snapshots: {
      'docs/index.json': { content: JSON.stringify(index), id: 'index', etag: 'etag' },
    } })
    expect(second.reads.map(r => r.filename)).toEqual([
      `docs/${primary}/review.json`, `docs/${primary}/response.json`,
      `docs/${linked}/review.json`, `docs/${linked}/response.json`,
    ])
  })

  it('rejects invalid arguments and incomplete or invalid review data', async () => {
    const { g, run } = fixture()
    for (const args of [{}, { status: 'resolved' }, { status: 'open', since: '2026-02-30T00:00:00Z' }, { status: 'open', taskIds: ['x'] }, { status: 'open', taskIds: null }, { status: 'open', extra: 1 }]) {
      await expect(run(args)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    }
    g.files.delete(`docs/${linked}/response.json`)
    await expect(run({ status: 'open' })).rejects.toMatchObject({ code: 'DOCS_DATA' })
    g.put(`docs/${linked}/response.json`, JSON.stringify({ ...JSON.parse(response({})), rev: 3 }))
    await expect(run({ status: 'open' })).rejects.toMatchObject({ code: 'DOCS_DATA' })
    g.put(`docs/${linked}/response.json`, response({}))
    g.put(`docs/${linked}/review.json`, review({ c_bad: comment('bad', { reviewId: 'rv_missing' }) }))
    await expect(run({ status: 'open' })).rejects.toMatchObject({ code: 'DOCS_DATA' })
    g.files.delete('docs/index.json')
    await expect(run({ status: 'open' })).rejects.toMatchObject({ code: 'DOCS_DISABLED' })
  })

  it('exposes the read-only operation in direct and broker MCP', async () => {
    const { client } = fixture()
    const direct = protocol({ client })
    const list = await direct({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(list.result.tools.find(t => t.name === 'docs_comments')).toMatchObject({
      annotations: { readOnlyHint: false }, inputSchema: { required: ['status'] },
    })
    const reply = await direct({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'docs_comments', arguments: { status: 'open' } } })
    expect(reply.result.structuredContent.result).toHaveLength(4)
    const broker = await protocol({ brokerMode: true })({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    expect(broker.result.tools[0].inputSchema.properties.tool.enum).toContain('docs_comments')
  })
})
