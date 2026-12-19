import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it } from 'vitest'
import { collectDocsRecoveryExport } from './recoveryExport.js'

async function seed(indexedDb, name, stores) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDb.open(name, 1)
    request.onupgradeneeded = () => {
      for (const [store, entries] of Object.entries(stores)) {
        const target = request.result.createObjectStore(store)
        for (const [key, value] of entries) target.put(value, key)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  db.close()
}

function storage(values) {
  const entries = Object.entries(values)
  return {
    get length() { return entries.length },
    key(i) { return entries[i]?.[0] ?? null },
    getItem(key) { return values[key] ?? null },
  }
}

describe('read-only Docs recovery export', () => {
  it('exports cached versions, pending changes and drafts but not tokens or planner files', async () => {
    const indexedDb = new IDBFactory()
    await seed(indexedDb, 'focus-planner', { files: [
      ['docs/index.json', 'local index'], ['sync-conflicts/docs/a.md', 'local conflict'], ['planner.md', 'private planner'],
    ] })
    await seed(indexedDb, 'folder-sync', {
      meta: [
        ['local:docs/index.json', { content: 'mirror index', mtime: 1 }],
        ['applied:docs/index.json', { content: 'previous index' }],
        ['pending:onedrive', ['docs/index.json', 'planner.md']],
        ['docs-binding:s1', 'account-hash'],
      ],
      queue: [['docs/index.json', { enqueuedAt: 1 }], ['planner.md', { enqueuedAt: 2 }]],
      tokens: [['onedrive', { accessToken: 'do-not-export' }]],
    })
    const local = storage({
      'fp-active-source': 's1',
      'fp-docs-drafts:d-example': '[{"body":"unsent"}]',
      'fp-docs-pending-send:v1:example': '{"rev":1}',
      'fp-file:docs/old.md': 'legacy local',
      'od_token': 'do-not-export',
    })
    const result = await collectDocsRecoveryExport({ indexedDb, local, origin: 'https://plannermd.com', now: () => new Date('2026-01-01T00:00:00Z') })
    expect(result.data.files).toEqual([
      ['docs/index.json', 'local index'], ['sync-conflicts/docs/a.md', 'local conflict'],
    ])
    expect(result.data.mirror).toContainEqual(['pending:onedrive', ['docs/index.json']])
    expect(result.data.queue).toEqual([['docs/index.json', { enqueuedAt: 1 }]])
    expect(result.data.localStorage).toContainEqual(['fp-docs-drafts:d-example', '[{"body":"unsent"}]'])
    expect(JSON.stringify(result)).not.toMatch(/do-not-export|private planner/)
    const again = await collectDocsRecoveryExport({ indexedDb, local, origin: 'https://plannermd.com', now: () => new Date('2026-01-01T00:00:00Z') })
    expect(again).toEqual(result)
  })

  it('refuses to export if the cache changes between reads', async () => {
    let reads = 0
    const local = {
      length: 1,
      key: () => 'fp-docs-drafts:d-example',
      getItem: () => String(++reads),
    }
    await expect(collectDocsRecoveryExport({ indexedDb: new IDBFactory(), local, origin: 'https://plannermd.com' }))
      .rejects.toThrow('changed during export')
  })

  it('refuses to export across a source switch', async () => {
    let reads = 0
    const local = {
      length: 1,
      key: () => 'fp-active-source',
      getItem: () => ++reads === 1 ? 's1' : 's2',
    }
    await expect(collectDocsRecoveryExport({ indexedDb: new IDBFactory(), local, origin: 'https://plannermd.com' }))
      .rejects.toThrow('changed during export')
  })

  it('does not imply a fence against an old tab writing after export', async () => {
    const indexedDb = new IDBFactory()
    await seed(indexedDb, 'focus-planner', { files: [['docs/index.json', 'before']] })
    const local = storage({})
    const exported = await collectDocsRecoveryExport({ indexedDb, local, origin: 'https://plannermd.com' })
    const db = await new Promise((resolve, reject) => {
      const request = indexedDb.open('focus-planner')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    await new Promise((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite')
      tx.objectStore('files').put('edited after export', 'docs/index.json')
      tx.oncomplete = resolve
      tx.onerror = () => reject(tx.error)
    })
    db.close()
    const current = await collectDocsRecoveryExport({ indexedDb, local, origin: 'https://plannermd.com' })
    expect(exported.data.files).toEqual([['docs/index.json', 'before']])
    expect(current.data.files).toEqual([['docs/index.json', 'edited after export']])
  })

  it('refuses malformed pending metadata rather than dropping it', async () => {
    const indexedDb = new IDBFactory()
    await seed(indexedDb, 'folder-sync', { meta: [['pending:onedrive', 'corrupt']], queue: [] })
    await expect(collectDocsRecoveryExport({ indexedDb, local: storage({}), origin: 'https://plannermd.com' }))
      .rejects.toThrow('Invalid pending sync metadata')
  })

  it('records absent databases without creating stores', async () => {
    const indexedDb = new IDBFactory()
    const result = await collectDocsRecoveryExport({ indexedDb, local: storage({}), origin: 'https://plannermd.com' })
    expect(result.data).toEqual({ localStorage: [], files: null, mirror: null, queue: null })
    expect(await indexedDb.databases()).toEqual([])
  })
})
