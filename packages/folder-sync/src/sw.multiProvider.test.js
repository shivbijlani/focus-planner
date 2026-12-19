import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { idbDel, idbGet, idbKeys, idbSet } from './idb.js'
import { setTokens } from './auth/tokenStore.js'
import { enqueue } from './queue.js'
import { createSyncEngine } from './engine.js'
import { readLocalSnapshot, saveLocalReplica } from './localReplica.js'
import { mdTableCodec } from './codecs/mdTable.js'
import { reviewRecords } from '../../docs-core/src/reviewRecords.js'
import { docsManifest, queueDocsRecords, readDocsFile } from './docsCache.js'
import { IndexedDbProvider } from '../../../src/storage/indexeddb-provider.js'
import { createStore, get, set } from 'idb-keyval'
import { setActiveProvider } from '../../../src/storage/storage.js'
import { loadDoc, loadIndex, sendDrafts } from '../../../src/docs-app/docsStore.js'
import { getTaskDocs } from '../../../src/docsIndex.js'

const clouds = vi.hoisted(() => new Map())
const makeProvider = vi.hoisted(() => id => ({
  id,
  async captureDocsSession(provider) {
    const cloud = clouds.get(id)
    return { identity: cloud.account || 'account-a', provider: { ...provider, pinnedCloud: cloud } }
  },
  async listRemote(provider) {
    return [...(provider.pinnedCloud || clouds.get(id)).files].map(([name]) => ({ name, mtime: 1 }))
  },
  async readRemote(_provider, name) {
    const cloud = _provider.pinnedCloud || clouds.get(id)
    if (cloud.onRead) await cloud.onRead(name)
    if (cloud.error) throw cloud.error
    return cloud.files.get(name) ?? null
  },
  async writeRemote(_provider, name, content) {
    const cloud = _provider.pinnedCloud || clouds.get(id)
    if (cloud.onWrite) await cloud.onWrite(name)
    cloud.writes.push(name)
    cloud.files.set(name, content)
    return { mtime: Date.now() }
  },
  async createOnly(_provider, name, content) {
    const cloud = _provider.pinnedCloud || clouds.get(id)
    if (cloud.error) throw cloud.error
    if (cloud.files.has(name)) return { conflict: true }
    cloud.writes.push(name)
    cloud.files.set(name, content)
    return { mtime: Date.now() }
  },
  async deleteRemote(_provider, name) {
    const cloud = _provider.pinnedCloud || clouds.get(id)
    if (cloud.onDelete) await cloud.onDelete(name)
    cloud.files.delete(name)
  },
}))
vi.mock('./providers/oneDrive.js', () => ({ oneDriveProvider: () => makeProvider('onedrive') }))
vi.mock('./providers/googleDrive.js', () => ({ googleDriveProvider: () => makeProvider('google-drive') }))

const PATH = 'planner.md'
const plan = (...rows) => '## Today\n\n| ID | Task |\n|---|---|\n' + rows.map(([id, text]) => `| ${id} | ${text} |`).join('\n') + '\n\n## Priorities\n\n1. Keep my data\n'
const ids = content => Object.keys(mdTableCodec.parse(content).records).sort()
const fullBoard = plan(...Array.from({ length: 153 }, (_, i) => [i + 1, `Task ${i + 1}`]))
let events, statuses, posts

async function loadWorker() {
  events = new Map()
  vi.stubGlobal('self', {
    navigator: { onLine: true },
    addEventListener: (type, fn) => events.set(type, fn),
    clients: {
      claim: async () => {},
      matchAll: async () => [{ postMessage: msg => posts.push(msg) }],
    },
    registration: { sync: { register: vi.fn(async () => {}) } },
    skipWaiting: async () => {},
  })
  await import(`./sw.js`)
}

async function cycle(order = ['onedrive', 'google-drive'], sourceKey = 's1') {
  let work
  events.get('message')({
    data: { type: 'sync', providers: order.map(id => ({ id })), reason: 'test', sourceKey },
    waitUntil: promise => { work = promise },
  })
  await work
}

async function barrier(mode, paths = [], { sourceKey = 's1', provider = 'onedrive' } = {}) {
  let work
  let reply
  events.get('message')({
    data: { type: 'docs-barrier', provider: { id: provider }, mode, paths, sourceKey },
    ports: [{ postMessage: result => { reply = result } }],
    waitUntil: promise => { work = promise },
  })
  await work
  return reply
}

function device(initial = {}) {
  const files = new Map(Object.entries(initial))
  return {
    files,
    sourceKey: () => 's1',
    init: async () => true,
    readFile: async name => files.get(name) ?? '',
    writeFile: async (name, content) => { files.set(name, content) },
    deleteFile: async name => { files.delete(name) },
    listFiles: async () => [...files.keys()],
  }
}

const emptyIndex = JSON.stringify({ version: 1, docs: {}, tasks: {} })

function publish(cloud, rev) {
  const at = '2026-12-19T00:00:00Z'
  const index = JSON.stringify({
    version: 1, tasks: { 204: 'd-abcdef' },
    docs: { 'd-abcdef': { rev, task: 204, primary: true, title: 'PARS', updatedAt: at, links: [] } },
  })
  cloud.files.set('docs/index.json', index)
  cloud.files.set('docs/d-abcdef/doc.md', `<!-- docs v1 id=d-abcdef rev=${rev} published=${at} by=fp-docs -->\n# PARS\n\n<!-- @b1 -->\nBody ${rev}`)
  cloud.files.set('docs/d-abcdef/response.json', JSON.stringify({
    version: 1, rev, dispositions: {}, revisions: [{ rev, at, summary: 'Update' }],
  }))
  return index
}

async function queueReadReceipt() {
  const [record] = await reviewRecords(JSON.stringify({ version: 1, readRev: 1, comments: {}, reviews: {} }))
  const path = `docs/d-abcdef/${record.name}`
  await queueDocsRecords('s1', [{ name: path, content: record.content }])
  return { path, content: record.content }
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  statuses = []
  posts = []
  vi.stubGlobal('BroadcastChannel', class {
    postMessage(msg) { statuses.push(msg.status) }
    close() {}
  })
  for (const store of ['meta', 'queue', 'tokens']) {
    for (const key of await idbKeys(store)) await idbDel(store, key)
  }
  for (const id of ['onedrive', 'google-drive']) {
    clouds.set(id, { files: new Map(), writes: [], error: null, onRead: null })
    await setTokens(id, { accessToken: 'test', expiresAt: Date.now() + 3600_000 })
  }
  // Reevaluate the actual worker's event handlers/inFlight state, not a copy of
  // its algorithm. IndexedDB persists across these worker restarts.
  vi.resetModules()
  await loadWorker()
})

afterEach(() => {
  setActiveProvider(null)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  clouds.clear()
})

describe('actual service worker: device + OneDrive + Google Drive', () => {
  it('keeps old mirror files and queue entries out of both clouds while planner sync continues', async () => {
    const cloud = clouds.get('onedrive')
    cloud.files.set('docs/index.json', emptyIndex)
    cloud.files.set('note.md', 'remote note')
    await saveLocalReplica('docs/index.json', 'local index')
    await enqueue('docs/index.json')
    await saveLocalReplica('sync-conflicts/docs/private.md', 'old conflict')
    await idbSet('meta', 'pending:onedrive', ['sync-conflicts/docs/private.md'])
    await cycle()
    await cycle()
    expect((await readLocalSnapshot('note.md')).content).toBe('remote note')
    expect(clouds.get('google-drive').files.get('note.md')).toBe('remote note')
    expect(cloud.files.get('docs/index.json')).toBe(emptyIndex)
    expect(await readDocsFile('s1', 'docs/index.json')).toBe(emptyIndex)
    expect(cloud.files.has('sync-conflicts/docs/private.md')).toBe(false)
    expect(clouds.get('google-drive').files.has('docs/index.json')).toBe(false)
    expect(statuses.at(-1).providers.onedrive).toMatchObject({ state: 'synced' })
  })

  it('never overwrites OneDrive with a stale review from an old tab', async () => {
    const name = 'docs/d-abcdef/review.json'
    const cloud = clouds.get('onedrive')
    const makeReview = id => JSON.stringify({
      version: 1, readRev: 1,
      reviews: { [`rv_${id}`]: { submittedAt: '2026-12-19T00:00:00.000Z', rev: 1 } },
      comments: { [`c_${id}`]: { rev: 1, anchor: { block: 'b1', quote: 'Example' }, intent: 'note', body: id, createdAt: '2026-12-19T00:00:00.000Z', reviewId: `rv_${id}`, status: 'open', clock: 1 } },
    })

    cloud.files.set(name, makeReview('remote'))
    publish(cloud, 3)
    expect((await barrier('pull')).ok).toBe(true)
    await idbSet('meta', `mtime:onedrive:${name}`, 1)
    await saveLocalReplica(name, makeReview('local'))
    await enqueue(name)
    await cycle(['onedrive'])
    expect(cloud.files.get(name)).toBe(makeReview('remote'))
    expect(cloud.writes).toEqual([])
    expect((await readLocalSnapshot(name)).content).toBe(makeReview('local'))
    expect(await readDocsFile('s1', name)).toBe(makeReview('remote'))
  })

  it('refuses to upload account A records to B under the same source ID', async () => {
    expect(await barrier('pull')).toMatchObject({ ok: true })
    const { path } = await queueReadReceipt()
    clouds.set('onedrive', { account: 'account-b', files: new Map(), writes: [], error: null, onRead: null })
    expect((await barrier('pull')).ok).toBe(false)
    expect((await barrier('push', [path])).ok).toBe(false)
    expect([...clouds.get('onedrive').files.keys()]).toEqual([])
  })

  it('starts fresh from OneDrive and ignores late writes from old tabs even across restart', async () => {
    const name = 'docs/index.json'
    const legacy = createStore('focus-planner', 'files')
    await set(name, 'r1', legacy)
    await saveLocalReplica(name, 'r1')
    await idbSet('meta', 'docs-binding:s1', 'unverified old binding')
    const browser = new IndexedDbProvider()
    browser.setDocsSource('s1')
    expect(await browser.read(name)).toBe('')
    const index = publish(clouds.get('onedrive'), 3)
    expect((await barrier('pull')).ok).toBe(true)
    expect(await browser.read(name)).toBe(index)
    expect(await browser.read('docs/d-abcdef/doc.md')).toContain('Body 3')
    expect(await browser.listDir('docs')).toEqual(['index.json'])
    await set(name, 'late edit', legacy)
    await saveLocalReplica(name, 'late edit')
    await enqueue(name)
    vi.resetModules()
    await loadWorker()
    await cycle(['onedrive'])
    expect(await browser.read(name)).toBe(index)
    expect(await get(name, legacy)).toBe('late edit')
    expect(clouds.get('onedrive').writes).toEqual([])
    browser.setDocsSource('s2')
    expect(await browser.read(name)).toBe('')
  })

  it('retries only new pending records on the bound OneDrive after reconnect', async () => {
    expect(await barrier('pull')).toMatchObject({ ok: true })
    const { path, content } = await queueReadReceipt()
    const a = clouds.get('onedrive')
    const b = { account: 'account-b', files: new Map([['note.md', 'B note']]), writes: [], error: null }
    clouds.set('onedrive', b)
    await cycle(['onedrive'])
    expect([...b.files.keys()]).toEqual(['note.md'])
    expect((await docsManifest('s1')).pending).toEqual([path])
    expect((await readLocalSnapshot('note.md')).content).toBe('B note')
    expect(statuses.at(-1).providers.onedrive).toMatchObject({ state: 'error' })
    clouds.set('onedrive', a)
    vi.resetModules()
    await loadWorker()
    await cycle()
    expect(a.files.get(path)).toBe(content)
    expect(clouds.get('google-drive').files.has(path)).toBe(false)
    expect((await docsManifest('s1')).pending).toEqual([])
  })

  it('pins a Docs operation to A and fails its acknowledgment if the account changes mid-pull', async () => {
    const name = 'docs/d-abcdef/review.json'
    const a = clouds.get('onedrive')
    a.files.set(name, JSON.stringify({ version: 1, readRev: 1, comments: {}, reviews: {} }))
    const b = { account: 'account-b', files: new Map(), writes: [], error: null }
    a.onRead = async () => { clouds.set('onedrive', b) }
    const result = await barrier('pull')
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/account changed/) })
    expect([...b.files.keys()]).toEqual([])
    expect(a.writes).toEqual([])
    expect(await docsManifest('s1')).toBeUndefined()
  })

  it('keeps the last complete snapshot if a download fails mid-refresh', async () => {
    const cloud = clouds.get('onedrive')
    const index = publish(cloud, 3)
    expect((await barrier('pull')).ok).toBe(true)
    publish(cloud, 4)
    cloud.onRead = name => { if (name.endsWith('doc.md')) throw new Error('interrupted') }
    expect(await barrier('pull')).toMatchObject({ ok: false, error: 'interrupted' })
    expect(await readDocsFile('s1', 'docs/index.json')).toBe(index)
    expect(await readDocsFile('s1', 'docs/d-abcdef/doc.md')).toContain('Body 3')
  })

  it('does not acknowledge a partial publication as fresh or replace the offline copy', async () => {
    const cloud = clouds.get('onedrive')
    const index = publish(cloud, 3)
    cloud.files.delete('docs/d-abcdef/doc.md')
    expect((await barrier('pull')).ok).toBe(false)
    expect(await docsManifest('s1')).toBeUndefined()
    publish(cloud, 3)
    expect((await barrier('pull')).ok).toBe(true)
    const oldResponse = cloud.files.get('docs/d-abcdef/response.json')
    publish(cloud, 4)
    cloud.files.set('docs/d-abcdef/response.json', oldResponse)
    expect(await barrier('pull')).toMatchObject({ ok: false, error: expect.stringMatching(/revision does not match/) })
    expect(await readDocsFile('s1', 'docs/index.json')).toBe(index)
    expect(await readDocsFile('s1', 'docs/d-abcdef/doc.md')).toContain('Body 3')
    publish(cloud, 4)
    expect((await barrier('pull')).ok).toBe(true)
    expect(await readDocsFile('s1', 'docs/d-abcdef/doc.md')).toContain('Body 4')
  })

  it('preserves a queued record created by another tab during a pull', async () => {
    const cloud = clouds.get('onedrive')
    cloud.files.set('docs/index.json', emptyIndex)
    expect((await barrier('pull')).ok).toBe(true)
    let record
    cloud.onRead = async () => { record = await queueReadReceipt() }
    expect((await barrier('pull')).ok).toBe(true)
    expect((await docsManifest('s1')).pending).toEqual([record.path])
    expect(await readDocsFile('s1', record.path)).toBe(record.content)
  })

  it('does not bind a direct source or Google Drive', async () => {
    expect((await barrier('pull', [], { sourceKey: null })).ok).toBe(false)
    expect((await barrier('pull', [], { provider: 'google-drive' })).ok).toBe(false)
    expect(await docsManifest('s1')).toBeUndefined()
  })

  it('resolves the engine barrier only after the new cache is readable without replaying old browser files', async () => {
    const values = new Map([['folder-sync:intended-providers', '["onedrive"]']])
    vi.stubGlobal('localStorage', {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    })

    vi.stubGlobal('navigator', { serviceWorker: {
      addEventListener: () => {},
      getRegistrations: async () => [{ scope: 'https://example.test/folder-sync/', active: {
        postMessage: (data, ports = []) => events.get('message')({ data, ports, waitUntil: () => {} }),
      } }],
    } })
    const local = device({ 'docs/index.json': 'old index' })
    const engine = createSyncEngine({ localAdapter: local, providers: [{ id: 'onedrive' }], deferLocalInit: true, redirectUri: '' })
    await engine.initLocal()
    clouds.get('onedrive').files.set('docs/index.json', emptyIndex)
    let release, entered
    const reading = new Promise(resolve => { entered = resolve })
    const blocked = new Promise(resolve => { release = resolve })
    clouds.get('onedrive').onRead = async () => { entered(); await blocked }
    let settled = false
    const pulling = engine.docsBarrier('onedrive', 'pull').then(value => { settled = true; return value })
    await reading
    expect(settled).toBe(false)
    release()
    await pulling
    expect(await readDocsFile('s1', 'docs/index.json')).toBe(emptyIndex)
    expect(local.files.get('docs/index.json')).toBe('old index')
  })

  it('does not apply an in-flight Docs pull to a different active source', async () => {
    const values = new Map([['folder-sync:intended-providers', '["onedrive"]']])
    vi.stubGlobal('localStorage', { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) })
    let remoteUpdate
    vi.stubGlobal('navigator', { serviceWorker: {
      addEventListener: (_type, listener) => { remoteUpdate = listener },
      getRegistrations: async () => [{ scope: 'https://example.test/folder-sync/', active: {
        postMessage: (data, ports = []) => events.get('message')({ data, ports, waitUntil: () => {} }),
      } }],
    } })
    const a = device({ 'docs/index.json': 'same old index' })
    const b = device({ 'docs/index.json': 'same old index' })
    let active = a
    const adapter = {
      ...a,
      sourceIdentity: () => active,
      sourceKey: () => active === a ? 'source-a' : 'source-b',
      readFile: name => active.readFile(name),
      writeFile: (name, content) => active.writeFile(name, content),
      deleteFile: name => active.deleteFile(name),
      listFiles: () => active.listFiles(),
    }
    const engine = createSyncEngine({ localAdapter: adapter, providers: [{ id: 'onedrive' }], deferLocalInit: true, redirectUri: '' })
    await engine.initLocal()
    const cloud = clouds.get('onedrive')
    cloud.files.set('docs/index.json', emptyIndex)
    let release, entered
    const reading = new Promise(resolve => { entered = resolve })
    const blocked = new Promise(resolve => { release = resolve })
    cloud.onRead = async () => { entered(); await blocked }
    const pulling = engine.docsBarrier('onedrive', 'pull')
    await reading
    active = b
    release()
    await expect(pulling).rejects.toThrow('storage source changed')
    expect(await readDocsFile('source-b', 'docs/index.json')).toBeUndefined()
    expect(b.files.get('docs/index.json')).toBe('same old index')
    await remoteUpdate({ data: { type: 'remote-update', name: 'docs/index.json' } })
    expect(b.files.get('docs/index.json')).toBe('same old index')
    const restarted = createSyncEngine({ localAdapter: adapter, providers: [{ id: 'onedrive' }], deferLocalInit: true, redirectUri: '' })
    await restarted.initLocal()
    await remoteUpdate({ data: { type: 'remote-update', name: 'docs/index.json' } })
    expect(b.files.get('docs/index.json')).toBe('same old index')
  })

  it('reports an explicit failure instead of acknowledging a failed pull', async () => {
    const cloud = clouds.get('onedrive')
    cloud.files.set('docs/index.json', 'new index')
    cloud.error = new Error('network failed')
    expect(await barrier('pull')).toMatchObject({ ok: false, error: 'network failed' })
  })

  it('serializes concurrent Docs barriers', async () => {
    const cloud = clouds.get('onedrive')
    cloud.files.set('docs/index.json', emptyIndex)
    let release, entered
    const reading = new Promise(resolve => { entered = resolve })
    const blocked = new Promise(resolve => { release = resolve })
    let reads = 0
    cloud.onRead = async () => {
      reads++
      if (reads === 1) { entered(); await blocked }
    }
    const first = barrier('pull')
    await reading
    const second = barrier('pull')
    await Promise.resolve()
    expect(reads).toBe(1)
    release()
    expect((await first).ok).toBe(true)
    expect((await second).ok).toBe(true)
    expect(reads).toBe(2)
  })

  it('pushes immutable records before acknowledging and rejects invalid records', async () => {
    expect((await barrier('pull')).ok).toBe(true)
    const { path: name, content } = await queueReadReceipt()
    expect(await barrier('push', [name])).toMatchObject({ ok: true })
    expect(clouds.get('onedrive').files.get(name)).toBe(content)
    await expect(queueDocsRecords('s1', [{ name, content: 'invalid' }])).rejects.toThrow('Invalid Docs record')
    expect((await barrier('push', ['docs/d-abcdef/review.json'])).ok).toBe(false)
  })

  it('sends a new browser review in one batch and reads it back from OneDrive on a fresh device', async () => {
    const cloud = clouds.get('onedrive')
    publish(cloud, 3)
    const browser = new IndexedDbProvider()
    setActiveProvider(browser, 's1')
    expect((await barrier('pull')).ok).toBe(true)
    const draft = { id: 'c_new', rev: 3, intent: 'note', body: 'Check', anchor: { block: 'b1', quote: 'Body 3' } }
    const { paths } = await sendDrafts('d-abcdef', [draft], 3)
    expect(paths).toHaveLength(2)
    expect((await docsManifest('s1')).pending).toEqual(paths)
    expect(cloud.writes).toEqual([])
    expect((await barrier('push', paths)).ok).toBe(true)
    expect(cloud.writes).toEqual(paths)
    expect(cloud.files.has('docs/d-abcdef/review.json')).toBe(false)
    const [receipt] = await reviewRecords(JSON.stringify({ version: 1, readRev: 3, comments: {}, reviews: {} }))
    cloud.files.set(`docs/d-abcdef/${receipt.name}`, receipt.content)
    const other = new IndexedDbProvider()
    setActiveProvider(other, 's2')
    expect((await barrier('pull', [], { sourceKey: 's2' })).ok).toBe(true)
    const doc = await loadDoc('d-abcdef', await loadIndex())
    expect(doc.review.comments.c_new).toMatchObject({ rev: 3, body: 'Check' })
    expect((await getTaskDocs(other)).tasks[204]).toMatchObject({ unread: false, rev: 3 })
  })

  it('keeps failed sends pending through restart and only accepts an identical record on retry', async () => {
    const cloud = clouds.get('onedrive')
    publish(cloud, 3)
    expect((await barrier('pull')).ok).toBe(true)
    const { path, content } = await queueReadReceipt()
    cloud.error = new Error('offline')
    expect(await barrier('push', [path])).toMatchObject({ ok: false, error: 'offline' })
    vi.resetModules()
    await loadWorker()
    cloud.error = null
    cloud.files.set(path, 'conflicting content')
    expect(await barrier('push', [path])).toMatchObject({ ok: false, error: expect.stringMatching(/conflict/) })
    expect(cloud.files.get(path)).toBe('conflicting content')
    expect((await docsManifest('s1')).pending).toEqual([path])
    cloud.files.set(path, content)
    expect((await barrier('push', [path])).ok).toBe(true)
    expect((await docsManifest('s1')).pending).toEqual([])
    expect(cloud.writes).toEqual([])
  })

  it('still pushes an unrelated planner edit while a Docs refresh is stalled', async () => {
    const cloud = clouds.get('onedrive')
    publish(cloud, 3)
    let release, entered
    const reading = new Promise(resolve => { entered = resolve })
    const blocked = new Promise(resolve => { release = resolve })
    cloud.onRead = async name => { if (name === 'docs/index.json') { entered(); await blocked } }
    const pulling = barrier('pull')
    await reading
    await saveLocalReplica('note.md', 'new note')
    await enqueue('note.md')
    await cycle(['onedrive'])
    expect(cloud.files.get('note.md')).toBe('new note')
    release()
    expect((await pulling).ok).toBe(true)
  })

  it('resumes a large restore across bounded pull batches without losing downloaded progress', async () => {
    const cloud = clouds.get('onedrive')
    cloud.files.set('a.md', 'first cloud file')
    cloud.files.set('b.md', 'second cloud file')
    cloud.onRead = async () => { vi.setSystemTime(Date.now() + 60_001) }
    await cycle(['onedrive'])
    expect((await readLocalSnapshot('a.md')).content).toBe('first cloud file')
    expect((await readLocalSnapshot('b.md')).content).toBeNull()
    expect(statuses.at(-1).state).toBe('syncing')
    cloud.onRead = null
    await cycle(['onedrive'])
    expect((await readLocalSnapshot('b.md')).content).toBe('second cloud file')
    await cycle(['onedrive'])
    expect(statuses.at(-1).state).toBe('synced')
  })

  it('does not resurrect queued deletions when a bulk cleanup exceeds the push budget', async () => {
    const cloud = clouds.get('onedrive')
    for (const name of ['a.log', 'b.log']) {
      cloud.files.set(name, 'tool output')
      await idbSet('meta', `mtime:onedrive:${name}`, 1)
      await saveLocalReplica(name, null)
      await enqueue(name)
    }
    cloud.onDelete = async () => { vi.setSystemTime(Date.now() + 60_001) }
    cloud.onRead = vi.fn()
    await cycle(['onedrive'])
    expect(cloud.files.has('a.log')).toBe(false)
    expect(cloud.files.has('b.log')).toBe(true)
    expect((await readLocalSnapshot('a.log')).content).toBeNull()
    expect((await readLocalSnapshot('b.log')).content).toBeNull()
    expect(cloud.onRead).not.toHaveBeenCalled()
    expect(statuses.at(-1).state).toBe('syncing')
    expect(await idbGet('meta', 'pending:onedrive')).toEqual(['b.log'])
    cloud.onDelete = null
    await vi.advanceTimersByTimeAsync(1000)
    expect(statuses.filter(status => status.state === 'syncing' && !status.lastSync)).toHaveLength(2)
    await cycle(['onedrive'])
    expect(cloud.files.size).toBe(0)
    expect(statuses.at(-1).state).toBe('synced')
  })

  it('does not replace a pending local edit with the old cloud copy after the push budget', async () => {
    const cloud = clouds.get('onedrive')
    for (const name of ['a.md', 'b.md']) {
      cloud.files.set(name, 'old')
      await idbSet('meta', `mtime:onedrive:${name}`, 1)
      await saveLocalReplica(name, 'new')
      await enqueue(name)
    }
    cloud.onWrite = async () => { vi.setSystemTime(Date.now() + 60_001) }
    await cycle(['onedrive'])
    expect((await readLocalSnapshot('b.md')).content).toBe('new')
    expect(cloud.files.get('b.md')).toBe('old')
    cloud.onWrite = null
    await cycle(['onedrive'])
    expect(cloud.files.get('b.md')).toBe('new')
  })
  it('does not report backed up while a pull has queued changes for another pass', async () => {
    clouds.get('onedrive').files.set('journal/task-1.md', '# Remote journal')
    await cycle()
    const last = statuses.at(-1)
    expect(last.state).toBe('syncing')
    expect(last.providers.onedrive.pending).toBeGreaterThan(0)
    await cycle()
    expect(statuses.at(-1).state).toBe('synced')
    expect(statuses.at(-1).providers.onedrive.pending).toBe(0)
  })

  it('refuses reset while another app window can still write', async () => {
    self.clients.matchAll = async () => [{ id: 'reset' }, { id: 'another-tab' }]
    let work
    const reply = vi.fn()
    events.get('message')({
      data: { type: 'pause-for-reset' }, source: { id: 'reset' }, ports: [{ postMessage: reply }],
      waitUntil: promise => { work = promise },
    })
    await work
    expect(reply.mock.calls[0][0].error).toContain('Close other')
    await saveLocalReplica('note.md', 'still running', { importing: true })
    await cycle()
    expect(clouds.get('onedrive').files.get('note.md')).toBe('still running')
  })

  it('blocks sync before the first reset client check settles', async () => {
    await cycle(['onedrive'])
    const cloud = clouds.get('onedrive')
    cloud.files.set('junk.log', 'remote copy')
    await idbSet('meta', 'mtime:onedrive:junk.log', 1)
    await saveLocalReplica('junk.log', null)
    await enqueue('junk.log')
    let releaseClientCheck
    const clientCheck = new Promise(resolve => { releaseClientCheck = resolve })
    let clientChecks = 0
    self.clients.matchAll = async () => {
      clientChecks += 1
      if (clientChecks === 1) await clientCheck
      return [{ id: 'reset' }]
    }
    let stopping
    const reply = vi.fn()
    events.get('message')({
      data: { type: 'pause-for-reset' }, source: { id: 'reset' }, ports: [{ postMessage: reply }],
      waitUntil: promise => { stopping = promise },
    })
    await cycle(['onedrive'])
    expect(cloud.files.get('junk.log')).toBe('remote copy')
    releaseClientCheck()
    await stopping
    expect(reply).toHaveBeenCalledWith({ paused: true })
  })

  it('acknowledges reset only after the in-flight cycle settles and blocks later nudges', async () => {
    self.clients.matchAll = async () => [{ id: 'reset', postMessage: () => {} }]
    let release, entered
    const reading = new Promise(resolve => { entered = resolve })
    const blocked = new Promise(resolve => { release = resolve })
    clouds.get('onedrive').files.set('note.md', 'cloud note')
    clouds.get('onedrive').onRead = async () => { entered(); await blocked }
    const syncing = cycle(['onedrive'])
    await reading
    let stopping
    const reply = vi.fn()
    events.get('message')({
      data: { type: 'pause-for-reset' }, source: { id: 'reset' }, ports: [{ postMessage: reply }],
      waitUntil: promise => { stopping = promise },
    })
    await Promise.resolve()
    expect(reply).not.toHaveBeenCalled()
    release()
    await syncing
    await stopping
    expect(reply).toHaveBeenCalledWith({ paused: true })
    const count = statuses.length
    await cycle()
    expect(statuses).toHaveLength(count)
  })
  it.each([
    ['onedrive', 'google-drive'],
    ['google-drive', 'onedrive'],
  ])('onboards an empty second cloud without losing 153 rows (%s first)', async (first, second) => {
    const local = device({
      [PATH]: fullBoard,
      'planner-completed.md': plan([900, 'Completed task']),
      'journal/task-1.md': '# Task 1\nRecovered journal',
    })
    clouds.get(first).files.set(PATH, fullBoard)
    const engine = createSyncEngine({ localAdapter: local, deferLocalInit: true, redirectUri: '' })
    await engine.initLocal() // No edits: existing device files must still be seeded.
    await cycle([first, second])
    await cycle([first, second])
    expect(ids((await readLocalSnapshot(PATH)).content)).toEqual(ids(fullBoard))
    for (const id of [first, second]) {
      expect(ids(clouds.get(id).files.get(PATH))).toEqual(ids(fullBoard))
      expect(clouds.get(id).files.get('planner-completed.md')).toContain('Completed task')
      expect(clouds.get(id).files.get('journal/task-1.md')).toContain('Recovered journal')
    }
  })

  it('a scaffolded/empty Google copy with leftover alive metadata cannot delete the device rows', async () => {
    await saveLocalReplica(PATH, fullBoard, { importing: true })
    clouds.get('onedrive').files.set(PATH, fullBoard)
    clouds.get('google-drive').files.set(PATH, plan())
    clouds.get('google-drive').files.set(`${PATH}.sync.json`, (await readLocalSnapshot(PATH)).rawSidecar)
    await enqueue(PATH)
    await cycle()
    expect(ids((await readLocalSnapshot(PATH)).content)).toEqual(ids(fullBoard))
    expect(ids(clouds.get('google-drive').files.get(PATH))).toEqual(ids(fullBoard))
    const meta = JSON.parse((await readLocalSnapshot(PATH)).rawSidecar).entries
    expect(Object.values(meta).some(entry => entry.deleted)).toBe(false)
  })

  it('repairs an empty already-seeded provider without any pending user edits', async () => {
    await saveLocalReplica(PATH, fullBoard, { importing: true })
    await saveLocalReplica('journal/task-1.md', '# Recovered journal', { importing: true })
    await idbSet('meta', 'seeded:google-drive', 1)
    await idbSet('meta', 'mtime:google-drive:planner.md', 1)
    await idbSet('meta', 'pending:google-drive', [])
    await idbSet('meta', 'seeded:onedrive', 1)
    clouds.get('onedrive').files.set(PATH, fullBoard)
    await cycle()
    expect(ids(clouds.get('google-drive').files.get(PATH))).toEqual(ids(fullBoard))
    expect(clouds.get('google-drive').files.get('journal/task-1.md')).toBe('# Recovered journal')
  })

  it('preserves both journal versions rather than silently losing local content on first contact', async () => {
    await saveLocalReplica('journal/task-1.md', '# Device journal', { importing: true })
    clouds.get('google-drive').files.set('journal/task-1.md', '# Google journal')
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await cycle()
    await cycle()
    expect((await readLocalSnapshot('journal/task-1.md')).content).toBe('# Google journal')
    const conflictKeys = (await idbKeys('meta')).filter(key => key.startsWith('local:sync-conflicts/'))
    expect(conflictKeys).toHaveLength(1)
    expect((await idbGet('meta', conflictKeys[0])).content).toBe('# Device journal')
    const conflictPath = conflictKeys[0].slice('local:'.length)
    for (const cloud of clouds.values()) expect(cloud.files.get(conflictPath)).toBe('# Device journal')
    log.mockRestore()
  })

  it('repairs a missing cached board from the populated cloud, without manufacturing tombstones', async () => {
    await saveLocalReplica(PATH, fullBoard, { importing: true })
    await idbDel('meta', `local:${PATH}`) // content lost, sidecar survived
    clouds.get('onedrive').files.set(PATH, fullBoard)
    await cycle(['google-drive', 'onedrive'])
    await cycle(['google-drive', 'onedrive'])
    expect(ids((await readLocalSnapshot(PATH)).content)).toEqual(ids(fullBoard))
    for (const cloud of clouds.values()) expect(ids(cloud.files.get(PATH))).toEqual(ids(fullBoard))
  })

  it('forwards records learned from the last provider to the first, without another user edit', async () => {
    await saveLocalReplica(PATH, plan([1, 'Device row']), { importing: true })
    clouds.get('google-drive').files.set(PATH, plan([2, 'Google-only row']))
    await enqueue(PATH)
    await cycle()
    expect(self.registration.sync.register).toHaveBeenCalledOnce()
    expect(self.registration.sync.register).toHaveBeenCalledWith('folder-sync')
    let followUp
    events.get('sync')({ tag: 'folder-sync', waitUntil: work => { followUp = work } })
    await followUp
    expect(ids(clouds.get('onedrive').files.get(PATH))).toEqual(['1', '2'])
    expect(ids(clouds.get('google-drive').files.get(PATH))).toEqual(['1', '2'])
    expect(await idbKeys('queue')).toEqual([])
  })

  it('honors deliberate tombstones across both clouds, then survives a stale-device reload', async () => {
    const local = device({ [PATH]: plan([1, 'A'], [2, 'B']) })
    const engine = createSyncEngine({ localAdapter: local, deferLocalInit: true, redirectUri: '' })
    await engine.initLocal()
    await cycle()
    vi.setSystemTime(Date.now() + 1000)
    await engine.writeFile(PATH, plan([1, 'A']))
    await cycle()
    // A returning old device has B in its markdown but has the durable deletion
    // metadata. Startup must not restamp B alive just because it is present.
    local.files.set(PATH, plan([1, 'A'], [2, 'B']))
    const reloaded = createSyncEngine({ localAdapter: local, deferLocalInit: true, redirectUri: '' })
    await reloaded.initLocal()
    await cycle()
    for (const cloud of clouds.values()) {
      expect(ids(cloud.files.get(PATH))).toEqual(['1'])
      expect(JSON.parse(cloud.files.get(`${PATH}.sync.json`)).entries['2'].deleted).toBe(true)
    }
    expect(ids(local.files.get(PATH))).toEqual(['1'])
  })

  it('a genuinely stale second device cannot resurrect rows deleted through either cloud', async () => {
    const original = plan([1, 'A'], [2, 'B'])
    await saveLocalReplica(PATH, original, { importing: true })
    const staleDevice = await readLocalSnapshot(PATH)
    await enqueue(PATH)
    await cycle()
    vi.setSystemTime(Date.now() + 1000)
    await saveLocalReplica(PATH, plan([1, 'A']), { previousContent: original })
    await enqueue(PATH)
    await cycle()
    // Switch the test's local replica to a second device's old independent
    // content AND old sidecar, not just an old active-store markdown file.
    await idbSet('meta', `local:${PATH}`, staleDevice.file)
    await idbSet('meta', `local:${PATH}.sync.json`, staleDevice.sidecar)
    await enqueue(PATH)
    vi.setSystemTime(Date.now() + 1000)
    await cycle(['google-drive', 'onedrive'])
    expect(ids((await readLocalSnapshot(PATH)).content)).toEqual(['1'])
    for (const cloud of clouds.values()) expect(ids(cloud.files.get(PATH))).toEqual(['1'])
  })

  it('explicitly clearing the last row propagates tombstones rather than being mistaken for an empty provider', async () => {
    const original = plan([1, 'A'])
    const local = device({ [PATH]: original })
    const engine = createSyncEngine({ localAdapter: local, deferLocalInit: true, redirectUri: '' })
    await engine.initLocal()
    await cycle()
    vi.setSystemTime(Date.now() + 1000)
    await engine.deleteFile(PATH)
    await cycle()
    for (const cloud of clouds.values()) {
      expect(ids(cloud.files.get(PATH))).toEqual([])
      expect(JSON.parse(cloud.files.get(`${PATH}.sync.json`)).entries['1'].deleted).toBe(true)
    }
  })

  it('retries a stale worker snapshot when a user saves while remote reads are in flight', async () => {
    const initial = plan([1, 'A'])
    await saveLocalReplica(PATH, initial, { importing: true })
    await enqueue(PATH)
    let edited = false
    clouds.get('onedrive').onRead = async name => {
      if (name !== PATH || edited) return
      edited = true
      await saveLocalReplica(PATH, plan([1, 'Edited during sync'], [2, 'New']), { previousContent: initial })
    }
    await cycle()
    expect(ids((await readLocalSnapshot(PATH)).content)).toEqual(['1', '2'])
    for (const cloud of clouds.values()) {
      expect(cloud.files.get(PATH)).toContain('Edited during sync')
      expect(ids(cloud.files.get(PATH))).toEqual(['1', '2'])
    }
  })

  it.each(['reconnect-required', 'Drive read failed: 500', 'Network unavailable'])('does not turn %s into an empty cloud', async message => {
    await saveLocalReplica(PATH, fullBoard, { importing: true })
    await enqueue(PATH)
    clouds.get('google-drive').error = new Error(message)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await cycle()
    expect(ids((await readLocalSnapshot(PATH)).content)).toEqual(ids(fullBoard))
    expect(clouds.get('google-drive').writes).toEqual([])
    expect(await idbGet('meta', 'pending:google-drive')).toContain(PATH)
    expect(statuses.at(-1).providers['google-drive'].state).toBe(message === 'reconnect-required' ? 'reconnect-required' : 'error')
    clouds.get('google-drive').error = null
    await cycle()
    expect(ids(clouds.get('google-drive').files.get(PATH))).toEqual(ids(fullBoard))
    log.mockRestore()
  })
})
